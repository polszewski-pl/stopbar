// PROBE: stateful probing with a reference model. A target generates runs (a seed and a list of actions, pure data),
// executes them against the real thing and compares every step with its model. The runner spreads seeds over worker
// processes, replays saved regressions, shrinks a failing run to a minimal one and writes it as JSON.
// Targets: "wrapper" (the Stopbar hooks themselves, in TARGETS), a file of any TS/JS project
// (`stopbar probe --target path/to/x.probe.ts`, usually written with defineModel from `stopbar/probe`) or a program in
// any language that speaks NDJSON on stdin/stdout (`stopbar probe --cmd "python x_probe.py"`, see stdio.ts).
// With --check-mutants every mutant the target declares must be caught; a result is recorded in events.jsonl.
import {spawn} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {registerHooks} from 'node:module'
import {availableParallelism, tmpdir} from 'node:os'
import {basename, isAbsolute, join, relative, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {PKG_ROOT} from '../pkg.ts'
import {findRepo, snapshot} from '../repo.ts'
import {appendEvent, paths, readConfig, readState, withLock} from '../store.ts'
import {unguardedModels} from '../models.ts'
import {type CaseOwner, closeCase, openCases, otherCode, readRegression, regressionFiles, samePath, sha, writeCase} from './cases.ts'
import {actionName, failureKey, groupFailures, mergeGroups, sameFailure, survivalText, type Variant, variantsOf, Walk, type WalkReport} from './failures.ts'
import type {Mismatch, Outcome, ProbeRun, ProbeTarget} from './sdk.ts'
import {AnsweredError, CmdClient, commandFile, ProbeError} from './stdio.ts'
export {keepCase} from './cases.ts'

export type {Mismatch, Outcome, ProbeRun, ProbeTarget} from './sdk.ts'
export {ProbeError} from './stdio.ts'

export const TARGETS: Record<string, () => Promise<ProbeTarget<ProbeRun>>> = {
  wrapper: async () => {
    const verifier = (await import('../verifier.ts')).verifierCheck()
    if (verifier.status !== 'OK') throw new ProbeError(verifier.detail)
    return (await import('./wrapper.ts')).wrapperTarget
  },
}


function isTarget(v: unknown): v is ProbeTarget<ProbeRun> {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return typeof x.name === 'string' && !!x.name && typeof x.description === 'string' &&
    typeof x.generate === 'function' && typeof x.execute === 'function' &&
    (x.mutants === undefined || (Array.isArray(x.mutants) && x.mutants.every((m: unknown) => typeof m === 'string')))
}

/** What the runner drives: a ProbeTarget, or a --cmd target whose generate answers asynchronously and that must be closed. */
export type Runnable = Omit<ProbeTarget<ProbeRun>, 'generate'> & {generate(seed: number): ProbeRun | Promise<ProbeRun>; close?(): Promise<void>}
/** `file` is hashed for the evidence. `model` decides what the probe can find: with --cmd, the first file in the command
 *  (null when there is none: --target-file may name the code under test). */
export type Resolved = {t: Runnable; spec: string; file: string | null; model: string | null; sha256: string | null; cmd?: string}

let probeHook = false
/** `import ... from 'stopbar/probe'` in a target file resolves to this package's SDK, also where no node_modules on the
 *  way from the file has stopbar (a global install, a copy outside the project). Every other specifier resolves as
 *  Node resolves it. Synchronous module hooks (node:module registerHooks, Node >= 22.15), registered once per process
 *  (the runner and each worker). */
function resolveStopbarProbe() {
  if (probeHook) return
  probeHook = true
  const sdk = pathToFileURL(join(PKG_ROOT, 'dist', 'probe', 'sdk.js')).href
  registerHooks({resolve: (specifier, context, nextResolve) => (specifier === 'stopbar/probe' ? {url: sdk, shortCircuit: true} : nextResolve(specifier, context))})
}

/** A name in TARGETS, else a .ts/.mts/.js/.mjs file (absolute, or relative to `cwd`, then to `repo`) that exports a
 *  ProbeTarget as `default` or as `target`. */
export async function loadTarget(spec: string, cwd = process.cwd(), repo?: string): Promise<Resolved> {
  if (Object.hasOwn(TARGETS, spec)) return {t: await TARGETS[spec](), spec, file: null, model: null, sha256: null}
  const cands = isAbsolute(spec) ? [spec] : [resolve(cwd, spec), ...(repo ? [resolve(repo, spec)] : [])]
  const file = cands.find((f) => existsSync(f))
  if (!file) throw new ProbeError(`probe target ${JSON.stringify(spec)} is neither a known target (${Object.keys(TARGETS).join(', ')}) nor an existing file`)
  if (!/\.(ts|mts|js|mjs)$/.test(file)) throw new ProbeError(`probe target ${file}: the file must end in .ts, .mts, .js or .mjs`)
  resolveStopbarProbe()
  let mod: {default?: unknown; target?: unknown} | null
  try { mod = await import(pathToFileURL(file).href) as {default?: unknown; target?: unknown} | null } catch (e) {
    throw new ProbeError(`probe target ${file} does not load: ${(e as Error)?.message ?? e}`)
  }
  const t = isTarget(mod?.default) ? mod.default : isTarget(mod?.target) ? mod.target : null
  if (!t) throw new ProbeError(`probe target ${file} has no valid export: export default (or export const target) an object with name, description, generate(seed) and execute(run, dir), e.g. defineModel({...}) from 'stopbar/probe'`)
  return {t, spec: file, file, model: file, sha256: sha(readFileSync(file))}
}

/** A --cmd target: asks the program for info (it is started now and again on demand after `close`). `targetFile`
 *  (absolute, or relative to `cwd`, then to `repo`) is hashed; else the first existing file in the command, else none. */
export async function loadCmd(cmd: string, o: {cwd?: string; repo?: string; targetFile?: string; timeoutMs?: number} = {}): Promise<Resolved> {
  const cwd = o.cwd ?? process.cwd()
  let file: string | null = null
  if (o.targetFile !== undefined) {
    const cands = isAbsolute(o.targetFile) ? [o.targetFile] : [resolve(cwd, o.targetFile), ...(o.repo ? [resolve(o.repo, o.targetFile)] : [])]
    file = cands.find((f) => existsSync(f)) ?? null
    if (!file) throw new ProbeError(`--target-file ${JSON.stringify(o.targetFile)} does not exist`)
  } else file = commandFile(cmd, cwd)
  const c = new CmdClient(cmd, {cwd, timeoutMs: o.timeoutMs})
  let info
  try { info = await c.info() } catch (e) { await c.close(); throw e }
  const t: Runnable = {
    name: info.name, description: info.description, ...(info.mutants ? {mutants: info.mutants} : {}),
    generate: (seed) => c.generate(seed),
    execute: (run, dir, mutant) => c.execute(run, dir, mutant),
    close: () => c.close(),
  }
  return {t, spec: info.name, file, model: commandFile(cmd, cwd), sha256: file ? sha(readFileSync(file)) : null, cmd}
}

/** Every execute starts in an empty scratch directory. */
async function exec(t: Runnable, run: ProbeRun, dir: string, mutant?: string): Promise<Outcome> {
  rmSync(dir, {recursive: true, force: true, maxRetries: 5}); mkdirSync(dir, {recursive: true})
  // A custom target may mutate its input. Shrinking and replay must see the original data.
  const input = structuredClone(run)
  return mutant === undefined ? t.execute(input, dir) : t.execute(input, dir, mutant)
}

/** Delta debugging: the shortest sequence that still fails the same way. Deterministic order. `same` decides (default: the
 *  same `what`), and `stop` ends the search early with the best sequence so far.
 *  0: cut after the failing step; 1: remove blocks of len/2, len/4, ... (>= 2), from the largest again after every
 *  success; 2: single deletions from the end, to a fixed point. */
export async function shrink<R extends ProbeRun>(t: Runnable, run: R, dir: string, what: string,
  same = (m: Mismatch) => m.what === what, stop = () => false): Promise<R> {
  let cur = run
  const fails = async (r: R) => { if (stop()) return false; const x = await exec(t, r, dir); return !x.ok && same(x.mismatch) }
  const end = await exec(t, cur, dir)
  if (end.ok || !same(end.mismatch)) return run
  if (end.mismatch.step + 1 < cur.actions.length) {
    const prefix = {...cur, actions: cur.actions.slice(0, end.mismatch.step + 1)}
    if (await fails(prefix)) cur = prefix
  }
  phase1: while (cur.actions.length > 2) {
    for (let size = Math.floor(cur.actions.length / 2); size >= 2; size = Math.floor(size / 2)) {
      for (let at = 0; at < cur.actions.length; at += size) {
        const cand = {...cur, actions: [...cur.actions.slice(0, at), ...cur.actions.slice(at + size)]}
        if (cand.actions.length && await fails(cand)) { cur = cand; continue phase1 }
      }
    }
    break
  }
  for (let changed = true; changed;) {
    changed = false
    for (let i = cur.actions.length - 1; i >= 0; i--) {
      const cand = {...cur, actions: cur.actions.filter((_, j) => j !== i)}
      if (cand.actions.length && await fails(cand)) { cur = cand; changed = true }
    }
  }
  return cur
}

/** `until`: no sequence starts after this time (ms since the epoch). `shrink`: the failure of the only seed. */
type Part = {target: string; cmd?: string; timeoutMs?: number; seeds: number[]; regs: string[]; work: string; mutant?: string; until?: number; shrink?: Mismatch}

/** Worker process: runs its share and prints one JSON line with the results (or {error} for a ProbeError). With
 *  `mutant` it runs the seeds in order against that mutant and stops at the first one that fails (no shrinking). With
 *  `shrink` it shortens the failure of one seed. Past `until` the rest of the share is left out.
 *  A --cmd target is one process for the whole share, closed at the end. */
export async function worker(p: Part) {
  let t: Runnable | null = null
  try {
    t = (p.cmd !== undefined ? await loadCmd(p.cmd, {timeoutMs: p.timeoutMs}) : await loadTarget(p.target)).t
    process.stdout.write(JSON.stringify(await share(t, p)) + '\n')
  } catch (e) {
    if (!(e instanceof ProbeError)) throw e
    process.stdout.write(JSON.stringify({error: e.message}) + '\n')
  } finally { await t?.close?.() }
}

const CANNOT_REPLAY = 'cannot replay', PROGRAM_FAILED = 'the program failed'
async function share(t: Runnable, p: Part): Promise<unknown[]> {
  const res: unknown[] = []
  const late = () => p.until !== undefined && Date.now() >= p.until
  const clean = (dir: string) => rmSync(dir, {recursive: true, force: true, maxRetries: 5})
  if (p.mutant !== undefined) {
    const walk = new Walk(Array.isArray(t.actionNames) ? t.actionNames : [])
    let tried = 0
    for (const seed of p.seeds) {
      if (late()) break
      tried++
      const dir = join(p.work, `mut-${process.pid}-${seed}`)
      const run = await t.generate(seed)
      const x = await exec(t, run, dir, p.mutant)
      clean(dir)
      if (!x.ok) { res.push({mutant: p.mutant, killed: true, seed, tried, mismatch: x.mismatch}); break }
      walk.add(run, x.reached)
    }
    if (!res.length) res.push({mutant: p.mutant, killed: false, tried, walk: walk.report()})
    return res
  }
  if (p.shrink) return [await shorten(t, p.seeds[0], p.shrink, join(p.work, `run-${p.seeds[0]}`), late)]
  for (const f of p.regs) {
    if (late()) return res
    let run: ProbeRun | undefined
    const dir = join(p.work, `reg-${process.pid}-${res.length}`)
    try {
      run = readRegression(f)
      const x = await exec(t, run, dir)
      res.push({regression: f, seed: run.seed, ...x, ...(x.ok ? {} : {run})})
    } catch (e) {
      // the model changed since, or the case breaks the target: it fails by name, and the rest still runs
      res.push({regression: f, seed: run?.seed ?? 0, run, ok: false, mismatch: {step: -1, action: null, what: e instanceof AnsweredError ? CANNOT_REPLAY : PROGRAM_FAILED, expected: 'a sequence that this target can run', actual: e instanceof Error ? e.message : String(e)}})
    }
    clean(dir)
  }
  for (const seed of p.seeds) {
    if (late()) return res
    const dir = join(p.work, `run-${seed}`)
    res.push({seed, ...await exec(t, await t.generate(seed), dir)})
    clean(dir)
  }
  return res
}

/** The shortest sequence for the failure of one seed, confirmed by one more run. At the time limit, the best one so far. */
async function shorten(t: Runnable, seed: number, mismatch: Mismatch, dir: string, late: () => boolean): Promise<Shortened> {
  const run = await t.generate(seed)
  let last: Mismatch | undefined // of the last sequence that failed the same way: the shortest one
  const same = (m: Mismatch) => { if (!sameFailure(m, mismatch)) return false; last = m; return true }
  try {
    const min = await shrink(t, run, dir, mismatch.what, same, late)
    if (late()) return last ? {seed, minimal: min, minimalMismatch: last, cutShort: true} : {seed, run, unconfirmed: true}
    const again = last ? await exec(t, min, dir) : null // without a failure so far, nothing was shortened
    if (again && !again.ok && same(again.mismatch)) return {seed, minimal: min, minimalMismatch: again.mismatch}
    // Keep the failure, but never advertise a passing or unrelated sequence as its reproduction.
    const original = await exec(t, run, dir)
    return {seed, run, unconfirmed: original.ok || !same(original.mismatch)}
  } finally { rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
}

export type ProbeOptions = {target?: string; cmd?: string; targetFile?: string; cmdTimeoutMs?: number; runs?: number; seed?: number; maxTime?: number; jobs?: number; work?: string; out?: string; regressions?: string; regressionsOnly?: boolean
  checkMutants?: boolean; mutantRuns?: number; repo?: string; record?: boolean; log?: (s: string) => void}

/** <git-dir>/stopbar/probe in a repository with Stopbar, else a temporary directory (a project without Stopbar gets
 *  no .git/stopbar from the prober). */
function defaultWork(dir: string): string {
  try { const r = findRepo(dir); if (existsSync(r.stateDir)) return join(r.stateDir, 'probe') } catch { /* not a git repository */ }
  return join(tmpdir(), `stopbar-probe-${process.pid}`)
}

/** A worker gets its share in a file in `work` (`--worker-file <path>`): the seeds as one argv JSON overflow the command
 *  line (Windows ~32 KB, Linux 128 KB per argument) at large --runs or --mutant-runs. The file goes when the worker ends. */
let workerFiles = 0
/** One result line of a worker (see share): a run or a saved case, a shortened failure, or a mutant with `mutant` set. */
type RunResult = Outcome & {seed: number; regression?: string; run?: ProbeRun}
type Shortened = {seed: number; run?: ProbeRun; minimal?: ProbeRun; minimalMismatch?: Mismatch; unconfirmed?: boolean; cutShort?: boolean}
/** One kind of failure in summary.json. `repro`: the file in `out`. */
type FailureReport = {what: string; action: string; count: number; seeds: number[]; steps: number | null; repro: string | null; unconfirmed?: true
  /** At most 100 of `variantCount`. */
  variants: Variant[]; variantCount: number}
type MutantResult = {mutant: string; killed: true; seed: number; tried: number; mismatch: Mismatch} | {mutant: string; killed: false; tried: number; walk: WalkReport}

function spawnWorker<T extends RunResult | Shortened | MutantResult>(p: Part): Promise<T[]> {
  return new Promise<T[]>((ok, bad) => {
    const file = join(p.work, `worker-${process.pid}-${++workerFiles}.json`)
    writeFileSync(file, JSON.stringify(p))
    const ch = spawn(process.execPath, [join(PKG_ROOT, 'bin', 'stopbar.mjs'), 'probe', '--worker-file', file], {stdio: ['ignore', 'pipe', 'inherit']})
    const share = p.mutant === undefined ? p.regs.length + p.seeds.length : 1
    const fits = (n: number) => n === share || (p.until !== undefined && n < share && Date.now() >= p.until)
    let s = ''
    ch.stdout.on('data', (d) => { s += d })
    ch.on('error', (e) => { rmSync(file, {force: true}); bad(e) })
    ch.on('close', (code) => {
      rmSync(file, {force: true, maxRetries: 5})
      let v: unknown
      try { v = JSON.parse(s.trim().split('\n').pop()!) } catch { return bad(new Error(`probe worker exit ${code}: ${s.slice(0, 500)}`)) }
      const error = v && typeof v === 'object' && !Array.isArray(v) ? (v as {error?: unknown}).error : undefined
      if (typeof error === 'string') bad(new ProbeError(error))
      else if (code === 0 && Array.isArray(v) && fits(v.length)) ok(v as T[])
      else bad(new Error(`probe worker exit ${code}: not a result list: ${s.slice(0, 500)}`))
    })
  })
}

/** At most `jobs` promises at a time; results in input order. */
async function pool<T, U>(xs: T[], jobs: number, f: (x: T) => Promise<U>): Promise<U[]> {
  const out: U[] = new Array(xs.length)
  let next = 0
  await Promise.all(Array.from({length: Math.min(jobs, xs.length)}, async () => { while (next < xs.length) { const i = next++; out[i] = await f(xs[i]) } }))
  return out
}

export async function probe(o: ProbeOptions = {}) {
  const log = o.log ?? ((s: string) => process.stdout.write(s + '\n'))
  const repoDir = o.repo ?? process.cwd()
  if (o.cmd !== undefined && o.target !== undefined) throw new ProbeError('--target and --cmd exclude each other: give a file or name with --target, or a command with --cmd')
  if (o.targetFile !== undefined && o.cmd === undefined) throw new ProbeError('--target-file needs --cmd (a --target file is hashed anyway)')
  // a run that stops with an error must not leave the result of another
  rmSync(join(o.out ?? join(o.work ?? defaultWork(repoDir), 'out'), 'summary.json'), {force: true})
  const R = o.cmd !== undefined ? await loadCmd(o.cmd, {repo: o.repo, targetFile: o.targetFile, timeoutMs: o.cmdTimeoutMs}) : await loadTarget(o.target ?? 'wrapper', process.cwd(), o.repo)
  // the main process needs only info from a --cmd target: its process is not kept while the workers run
  await R.t.close?.()
  try { return await probeWith(R, o, log, repoDir) } finally { await R.t.close?.() }
}

/** The size of a group and how else its sequences failed. */
function groupText(members: RunResult[], variants: Variant[]): string {
  const seen = members.filter((m) => m.regression === undefined).map((m) => m.seed)
  const more = (n: number, shown: number, where = '') => n > shown ? ` and ${n - shown} more${where}` : ''
  const lines = [`  ${members.length} sequence${members.length > 1 ? 's fail' : ' fails'} at this check${seen.length ? `, seeds ${seen.slice(0, 10).join(', ')}${more(seen.length, 10)}` : ''}`]
  if (variants.length > 1) {
    lines.push('  with different values, which can be different bugs:', ...variants.slice(0, 6).map((v) => `    ${v.text}: ${v.count} sequence${v.count > 1 ? 's' : ''}, ${v.seed === undefined ? `case ${basename(v.file!)}` : `first seed ${v.seed}`}`))
    if (variants.length > 6) lines.push(`   ${more(variants.length, 6, variants.length > 100 ? ' (the first 100 are in summary.json)' : ' in summary.json')}`)
  }
  return lines.join('\n')
}

async function probeWith(R: Resolved, o: ProbeOptions, log: (s: string) => void, repoDir: string) {
  const t = R.t
  const mutantNames = t.mutants ?? []
  if (o.checkMutants && !mutantNames.length) throw new ProbeError(`--check-mutants: target ${t.name} declares no mutants (add mutants: {...} to defineModel, or drop --check-mutants)`)
  const runs = o.runs ?? 200, seed0 = o.seed ?? 1, mutantRuns = o.mutantRuns ?? 50
  if (o.checkMutants && mutantRuns < 1) throw new ProbeError('--mutant-runs must be at least 1')
  if (o.maxTime !== undefined && o.maxTime < 1) throw new ProbeError('--max-time must be at least 1 second')
  const t0 = Date.now(), until = o.maxTime === undefined ? undefined : t0 + o.maxTime * 1000
  const jobs = Math.max(1, o.jobs ?? Math.min(16, Math.max(1, availableParallelism() - 2)))
  const work = o.work ?? defaultWork(repoDir), out = o.out ?? join(work, 'out')
  // a file target replays only the regressions the user names; the wrapper also has Stopbar's own
  const regDir = o.regressions ?? (R.file || R.cmd !== undefined ? null : join(PKG_ROOT, 'tests', 'regressions'))
  const regs = regDir === null ? [] : regressionFiles(regDir)
  const seeds = o.regressionsOnly ? [] : Array.from({length: runs}, (_, i) => seed0 + i)
  if (!regs.length && !seeds.length) throw new ProbeError('no probe cases: specify --runs or a nonempty --regressions directory')
  mkdirSync(work, {recursive: true}); mkdirSync(out, {recursive: true})
  for (const f of readdirSync(work)) if (/^(run|reg|mut|worker)-/.test(f)) rmSync(join(work, f), {recursive: true, force: true, maxRetries: 5})
  const replayInPlace = regDir !== null && samePath(regDir, out)
  const targetPath = R.file ? relPath(repoDir, R.file) : t.name, modelPath = R.model ? relPath(repoDir, R.model) : null
  // a failing regression leaves a copy in `out`: the regression itself is replayed, so the copy goes
  const kept = new Set(regs.map((f) => JSON.stringify(readRegression(f))))
  const owner: CaseOwner = {name: t.name, path: modelPath, file: R.model, code: R.cmd !== undefined && R.file && !(R.model && samePath(R.file, R.model)) ? R.file : null, root: rootOf(repoDir)}
  const open = replayInPlace || o.regressionsOnly ? [] : openCases(out, owner, log).filter((f) => {
    if (!kept.has(JSON.stringify(readRegression(f)))) return true
    rmSync(f)
    return false
  })
  const cmdField = R.cmd !== undefined ? {targetCmd: R.cmd} : {}
  const shared = {target: R.spec, work, ...(until === undefined ? {} : {until}), ...(R.cmd !== undefined ? {cmd: R.cmd, ...(o.cmdTimeoutMs !== undefined ? {timeoutMs: o.cmdTimeoutMs} : {})} : {})}
  log(`probe ${t.name}: ${t.description}; ${seeds.length} random runs + ${regs.length} regression(s)${open.length ? ` + ${open.length} open case(s)` : ''}, ${jobs} jobs${R.cmd !== undefined ? `\n  command ${R.cmd}` : ''}` +
    `${R.sha256 ? `\n  target ${R.file} sha256 ${R.sha256}` : R.cmd !== undefined ? '\n  target sha256 none (no file found in the command; name one with --target-file)' : ''}`)
  const parts: Part[] = Array.from({length: jobs}, () => ({...shared, seeds: [], regs: []}))
  seeds.forEach((s, i) => parts[i % jobs].seeds.push(s))
  ;[...open, ...regs].forEach((f, i) => parts[i % jobs].regs.push(f))
  const results = (await Promise.all(parts.filter((p) => p.seeds.length || p.regs.length).map((p) => spawnWorker<RunResult>(p)))).flat()
    .sort((a, b) => (a.regression ? 0 : 1) - (b.regression ? 0 : 1) || a.seed - b.seed)
  type Failed = RunResult & {ok: false}
  const failed = results.filter((r): r is Failed => !r.ok)

  // Saved cases are short already. A new sequence that fails like one of them needs no report of its own.
  const saved = failed.filter((f) => f.regression !== undefined)
  const known = mergeGroups(saved.map((f) => ({first: f, members: [f], minimal: f.mismatch.what === CANNOT_REPLAY || f.mismatch.what === PROGRAM_FAILED ? undefined : f.run})).filter((g) => open.includes(g.first.regression!)))
    .concat(saved.filter((f) => !open.includes(f.regression!)).map((f) => ({first: f, members: [f]})))
  const fresh = groupFailures(failed.filter((f) => f.regression === undefined)).filter((g) => {
    const same = known.find((k) => failureKey(k.first.mismatch) === failureKey(g.first.mismatch))
    same?.members.push(...g.members)
    return !same
  })
  // A failure that comes and goes may not repeat for one sequence: the next shortest ones of the group get a try too.
  const short = new Map<number, Shortened>(), late = () => until !== undefined && Date.now() >= until
  await pool(fresh, jobs, async (g) => {
    if (late()) return
    for (const f of g.members.toSorted((a, b) => a.mismatch.step - b.mismatch.step).slice(0, 3)) {
      const [s] = await spawnWorker<Shortened>({...shared, seeds: [f.seed], regs: [], shrink: f.mismatch})
      short.set(f.seed, s)
      if (!s.unconfirmed) g.first = f
      if (!s.unconfirmed || late()) break
    }
  })
  const groups = [...known, ...mergeGroups(fresh.map((g) => ({...g, minimal: short.get(g.first.seed)?.minimal})))]

  const failures: FailureReport[] = []
  for (const {first: f, members} of groups) {
    const s = f.regression === undefined ? short.get(f.seed) : undefined // a saved case can share its seed with a random run
    const isOpen = f.regression !== undefined && open.includes(f.regression)
    const m = s?.minimalMismatch ?? f.mismatch, variants = variantsOf(members)
    const report: FailureReport = {what: m.what, action: actionName(m.action), count: members.length, seeds: members.map((x) => x.seed), steps: null, repro: null,
      variants: variants.slice(0, 100), variantCount: variants.length}
    failures.push(report)
    const about = groupText(members, variants)
    const title = `FAIL seed ${f.seed}${f.regression === undefined ? '' : isOpen ? ` (open case ${basename(f.regression)})` : ` (regression ${f.regression})`}: ${m.what} at step ${m.step}`
    if (m.what === CANNOT_REPLAY || (m.what === PROGRAM_FAILED && f.regression !== undefined)) {
      report.repro = basename(f.regression!)
      log(`FAIL ${isOpen ? 'open case' : 'regression'} (${f.regression}): ${m.what}: ${m.actual}${m.what === CANNOT_REPLAY ? '\n  The model may have changed since. If the case has no meaning now, delete the file' : ''}`)
      continue
    }
    if (s?.unconfirmed) {
      report.unconfirmed = true
      log(`${title} (unconfirmed on replay; no reproduction saved)\n${about}`)
      continue
    }
    const run = s?.minimal ?? f.run ?? s?.run ?? await t.generate(f.seed)
    report.steps = run.actions.length
    const details = `${title} ${JSON.stringify(m.action)}\n  expected ${JSON.stringify(m.expected)}\n  actual   ${JSON.stringify(m.actual)}\n`
    if (f.regression !== undefined && (replayInPlace || isOpen)) {
      report.repro = basename(f.regression)
      log(details + about)
      continue
    }
    report.repro = writeCase(out, f.seed, JSON.stringify([f.regression ?? null, run]),
      JSON.stringify({target: t.name, ...(R.file ? {targetPath} : {}), ...cmdField, ...(cmdField.targetCmd !== undefined && modelPath ? {modelPath} : {}), found: new Date().toISOString(), mismatch: m, run}, null, 1) + '\n', !replayInPlace)
    const kind = f.regression !== undefined ? 'reproduction' : !s ? 'reproduction, not shortened because of the time limit'
      : s.cutShort ? 'reproduction, shortened until the time limit' : s.minimal ? 'minimal reproduction' : 'reproduction, not shortened: no shorter sequence fails every time'
    log(`${details}  ${kind} (${run.actions.length} steps): ${join(out, report.repro)}\n${about}`)
  }
  const replayed = results.filter((r) => r.regression !== undefined && open.includes(r.regression))
  const fixed = replayed.filter((r) => r.ok).map((r) => r.regression!).filter((f) => {
    const other = otherCode(f, owner)
    if (other) log(`note: the open case ${basename(f)} passes here, but it is a case of ${other}. It stays: run it with --target-file ${other}`)
    return !other
  })
  for (const f of fixed) log(`fixed: the open case ${basename(f)} passes now and moved to ${closeCase(f)}`)
  const planned = seeds.length + regs.length + open.length
  const ok = results.filter((r): r is RunResult & {ok: true} => r.ok)
  const coverage: Record<string, number> = {}
  for (const r of ok) for (const [k, v] of Object.entries(r.cov)) coverage[k] = (coverage[k] ?? 0) + v

  // mutants: only on a passing original; each mutant in its own worker, seeds in order, the first failure kills it
  let mutants: {total: number; killed: number; survived: string[]; unfinished?: string[]; runsPerMutant: number; details: Record<string, unknown>[]} | null = null
  let finished = results.length === planned
  if (o.checkMutants && failed.length) log(`mutants: not checked, the original fails`)
  else if (o.checkMutants && !finished) log(`mutants: not checked, the time limit ended the run`)
  else if (o.checkMutants) {
    const mseeds = Array.from({length: mutantRuns}, (_, i) => seed0 + i)
    const res = (await pool(mutantNames, jobs, (m) => spawnWorker<MutantResult>({...shared, seeds: mseeds, regs: [], mutant: m}))).flat()
    const details = res.map((r) => r.killed
      ? {name: r.mutant, status: 'KILLED', seed: r.seed, step: r.mismatch.step, what: r.mismatch.what, action: r.mismatch.action, runs: r.tried}
      : {name: r.mutant, status: r.tried < mutantRuns ? 'UNFINISHED' : 'SURVIVED', runs: r.tried, ...r.walk})
    finished = details.every((d) => d.status !== 'UNFINISHED')
    const named = (status: string) => details.filter((d) => d.status === status).map((d) => d.name as string)
    const survived = named('SURVIVED'), unfinished = named('UNFINISHED')
    mutants = {total: details.length, killed: named('KILLED').length, survived, ...(unfinished.length ? {unfinished} : {}), runsPerMutant: mutantRuns, details}
    for (const d of details) log(d.status === 'KILLED' ? `  mutant ${d.name}: KILLED at seed ${d.seed}, step ${d.step}: ${d.what} ${JSON.stringify(d.action)}`
      : d.status === 'UNFINISHED' ? `  mutant ${d.name}: UNFINISHED after ${d.runs} of ${mutantRuns} runs (time limit)`
      : `  mutant ${d.name}: SURVIVED ${d.runs} runs: ${survivalText(d.runs, d as unknown as WalkReport)}`)
    log(`MUTANTS ${survived.length ? 'FAIL' : unfinished.length ? 'INCOMPLETE' : 'PASS'}: ${mutants.killed}/${mutants.total} killed${survived.length ? `; survived: ${survived.join(', ')}` : ''}${unfinished.length ? `; unfinished: ${unfinished.join(', ')}` : ''} (up to ${mutantRuns} runs each)`)
  }

  // a run that the time limit cut short proves less than a full one, so it never passes
  const failedAny = failed.length > 0 || !!mutants?.survived.length, passOk = finished && !failedAny
  const ran = {seeds: results.filter((r) => r.regression === undefined).length, regs: results.filter((r) => r.regression !== undefined).length - replayed.length}
  const summary = {target: t.name, ...(R.file ? {targetPath} : {}), ...cmdField, targetSha256: R.sha256, ok: passOk, complete: finished, runs: ran.seeds, regressions: ran.regs,
    passed: results.filter((r) => r.ok).length, failed: failed.length, unconfirmed: failures.filter((x) => x.unconfirmed).reduce((n, x) => n + x.count, 0), failures,
    ...(open.length ? {open: {replayed: replayed.length, failing: replayed.filter((r) => !r.ok).length, fixed: fixed.length}} : {}),
    steps: ok.reduce((s, r) => s + r.steps, 0), hookCalls: ok.reduce((s, r) => s + (r.hooks ?? 0), 0), seeds: seeds.length ? `${seed0}..${seed0 + seeds.length - 1}${ran.seeds < seeds.length ? ' (not all)' : ''}` : '-',
    jobs, seconds: Math.round((Date.now() - t0) / 1000), coverage, ...(mutants ? {mutants} : {})}
  const summaryFile = join(out, 'summary.json'), summaryText = JSON.stringify(summary, null, 1) + '\n'
  writeFileSync(summaryFile, summaryText)
  log(`PROBE ${passOk ? 'PASS' : failedAny ? 'FAIL' : 'INCOMPLETE'}: ${summary.passed}/${planned} sequences (${summary.runs} random, ${summary.regressions} regression${open.length ? `, ${open.length} open` : ''})${finished ? '' : `, ended by --max-time ${o.maxTime}`}, ` +
    `${summary.steps} steps${summary.hookCalls ? `, ${summary.hookCalls} hook calls` : ''}, ${summary.seconds} s, ${jobs} jobs\n  coverage ${JSON.stringify(coverage)}\n  summary ${summaryFile}`)
  for (const f of readdirSync(work)) if (/^(run|reg|mut|worker)-/.test(f)) rmSync(join(work, f), {recursive: true, force: true, maxRetries: 5})

  if (modelPath && unguardedModels(repoDir, [modelPath]).length) {
    log(`note: ${modelPath} is not guarded: an agent can weaken this model without a review. A human adds it to paths.tests in config.json`)
  }
  const recorded = o.record === false ? null : record(repoDir, {target: t.name, targetPath, ...(modelPath ? {modelPath} : {}), ...cmdField, targetSha256: R.sha256, runs: summary.runs, regressions: summary.regressions,
    passed: summary.passed, failed: summary.failed, steps: summary.steps, ok: passOk, ...(finished ? {} : {complete: false}), kinds: failures.length, mutants: mutants ? {killed: mutants.killed, total: mutants.total, survived: mutants.survived, ...(mutants.unfinished ? {unfinished: mutants.unfinished} : {})} : null,
    summarySha256: sha(summaryText)})
  if (recorded) log(`recorded probe:result in ${recorded}`)
  return {ok: passOk, summary, recorded}
}

const rootOf = (dir: string) => { try { return findRepo(dir).root } catch { return dir /* not a git repository */ } }
const relPath = (repoDir: string, file: string) => {
  return relative(rootOf(repoDir), file).replace(/\\/g, '/') || file
}

/** Appends `probe:result` to events.jsonl if `dir` is in a repository with a valid Stopbar config and state. No `req`:
 *  not a kernel step, state.json is not touched. Anything else (no git, no Stopbar, damaged files) records nothing. */
function record(dir: string, entry: Record<string, unknown>): string | null {
  let repo
  try { repo = findRepo(dir) } catch { return null }
  const p = paths(repo)
  if (!existsSync(p.config) || !existsSync(p.state)) return null
  try {
    return withLock(repo, () => {
      readConfig(repo); readState(repo)
      appendEvent(repo, {source: 'probe:result', target: entry.target, targetPath: entry.targetPath, targetSha256: entry.targetSha256, treeSnapshot: snapshot(repo).id,
        ...Object.fromEntries(Object.entries(entry).filter(([k]) => !['target', 'targetPath', 'targetSha256'].includes(k)))})
      return p.events
    })
  } catch { return null }
}
