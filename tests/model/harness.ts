// Model 3M: the harness. Scratch git repositories, events as calls of the public entry points (the hook adapters'
// `handle`, `stopbar run`, the human commands, `attest`), observations O1-O3, the predicates of N1-N7 and liveness, and
// the canonical state for deduplication. It imports the built product (dist/) and never reads the wrapper's code.
import {execFileSync, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createRequire, syncBuiltinESMExports} from 'node:module'
import {dirname, join, relative, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {apply, either, type Ev, fmtEv, GATES, type Gate, type Ghost, ghost0, ghostKey, other, refine, refOf, settle} from './ghost.ts'

export const WT = resolve(import.meta.dirname, '..', '..')

// ---------------------------------------------------------------- the product's public entry points
export type Out = {code: number; msg?: string}
export type Rendered = {code: number; stdout?: string; stderr?: string}
/** `m`: the options as given, so the CLI form of the API (diff.ts) can turn them back into flags. */
export type Opts = {get(n: string): string | undefined; has(n: string): boolean; int(n: string, d: number): number; m?: Record<string, string | true>}
export type Api = {
  init(o: Opts): Out; upgrade(o: Opts): Out; human(cmd: string, o: Opts): Out
  handle(raw: string, which: string, t0: number): Rendered
  runGate(g: string, o: Opts): Out | Promise<Out>
  attest(o: {repo: string; format: string}): Out | Promise<Out>
  v2Fields: readonly string[]
  /** bin/stopbar.mjs of the build: `stopbar run` as a process of its own (an interrupt of its process group, POSIX) */
  bin: string
}
export async function loadApi(dist: string): Promise<Api> {
  const d = (p: string) => pathToFileURL(join(dist, p)).href
  const commands = await import(d('commands.js'))
  const adapters = await import(d('adapters/index.js'))
  const run = await import(d('run.js'))
  const att = await import(d('attest.js'))
  const store = await import(d('store.js'))
  return {init: commands.init, upgrade: commands.upgrade, human: commands.human, handle: adapters.handle, runGate: run.runGate, attest: att.attest,
    v2Fields: store.V2_FIELDS ?? [], bin: join(dist, '..', 'bin', 'stopbar.mjs')}
}
export const opts = (m: Record<string, string | true>): Opts => ({
  get: (n) => (typeof m[n] === 'string' ? m[n] as string : undefined), has: (n) => n in m,
  int: (n, d) => (typeof m[n] === 'string' ? Number(m[n]) : d), m,
})
/** Environment trouble seen in the answers: a Stopbar lock that stayed busy (on Windows a file can stay held for a
 *  moment by another process). The worker repeats a step or an observation once when it happens. */
export const env = {lockBusy: 0, lockLeft: 0, lockWho: '', threw: 0, threwText: ''}
const seeLock = (t: string | undefined) => { if (t && /lock .* busy/.test(t)) env.lockBusy++ }
/** A human command in the process; a fail-closed error becomes code 2 with its text. */
function humanCall(f: () => Out): Out {
  let o: Out
  try { o = f() } catch (e) { o = {code: 2, msg: `${(e as Error).message} ${JSON.stringify(e)}`} }
  seeLock(o.msg)
  return o
}

// ---------------------------------------------------------------- configuration and scratch repositories
export type Cfg = {maxR: number; cap: number}
export const CMD: Record<Gate, string> = {build: 'node b.mjs', test: 'node t.mjs'}
const gateScript = (g: Gate) => `// gate command of the model (${g}): exit status from MODEL_EXIT
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
const root = import.meta.dirname
if (process.env.MODEL_PROBE) {
  // N1: the start of this run must be saved before the command runs
  let open = null
  try { const s = JSON.parse(readFileSync(join(root, '.git', 'stopbar', 'state.json'), 'utf8')); open = (s.runs && s.runs['${g}']) || null } catch { open = 'unreadable' }
  writeFileSync(process.env.MODEL_PROBE, JSON.stringify(open))
}
if (process.env.MODEL_EDIT) appendFileSync(join(root, 'code.txt'), 'edited during the run\\n')
// an interrupt of the command (N5): SIGINT; Windows has no signals, a console Ctrl-C ends a process with 0xC000013A
// MODEL_INT=group (POSIX, \`stopbar run\` in a process group of its own): SIGINT to the whole group, as a terminal sends on Ctrl-C
if (process.env.MODEL_INT === 'group') process.kill(0, 'SIGINT')
else if (process.env.MODEL_INT) { if (process.platform === 'win32') process.exit(0xC000013A); process.kill(process.pid, 'SIGINT') }
process.exit(Number(process.env.MODEL_EXIT ?? 0))
`
export const initOpts = (root: string, cfg: Cfg, force = false) => opts({repo: root, build: CMD.build, test: CMD.test, 'no-pin': true, cap: String(cfg.cap), 'max-retries': String(cfg.maxR), ...(force ? {force: true} : {})})
export const stateFile = (root: string) => join(root, '.git', 'stopbar', 'state.json')

/** The scratch repositories and the product's git calls in this process use no global or system git configuration. */
export function isolateGit(dir: string) {
  mkdirSync(dir, {recursive: true})
  const f = join(dir, 'empty.gitconfig')
  if (!existsSync(f)) writeFileSync(f, '')
  process.env.GIT_CONFIG_GLOBAL = f
  process.env.GIT_CONFIG_NOSYSTEM = '1'
}
export function makeRepo(root: string) {
  mkdirSync(dirname(root), {recursive: true})
  process.chdir(dirname(root)) // Windows: a directory that is the current directory cannot be removed
  rmSync(root, {recursive: true, force: true})
  mkdirSync(root, {recursive: true})
  const git = (...a: string[]) => execFileSync('git', a, {cwd: root, stdio: 'pipe'})
  git('-c', 'init.defaultBranch=main', 'init', '-q', '--template=', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false'); git('config', 'user.email', 'model@example.invalid'); git('config', 'user.name', 'model')
  writeFileSync(join(root, 'b.mjs'), gateScript('build'))
  writeFileSync(join(root, 't.mjs'), gateScript('test'))
  writeFileSync(join(root, 'code.txt'), content(0))
  git('add', '-A'); git('commit', '-qm', 'base')
}
export const content = (n: number) => `c${n}\n`

// ---------------------------------------------------------------- snapshots of a scratch repository
export type Blob = Record<string, string>
function files(dir: string): string[] {
  if (!existsSync(dir)) return []
  return (readdirSync(dir, {recursive: true, withFileTypes: true}) as {name: string; parentPath: string; isFile(): boolean}[])
    .filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)).replaceAll('\\', '/'))
}
/** The repository as files. A Stopbar lock is left out: it belongs to a process, not to the state. A hook is a process
 *  of its own, and a lock whose process ended is taken over as stale; here the calls run in a process that lives on,
 *  so a lock left behind (seen only under heavy parallel load on Windows) would block the next calls on a copy. */
export function snap(dir: string): Blob {
  const b: Blob = {}
  for (const f of files(dir).sort()) {
    if (f.endsWith('stopbar/lock')) {
      env.lockLeft++
      let who = 'unreadable'
      try {
        const pid = Number(readFileSync(join(dir, f), 'utf8'))
        let alive = false
        try { process.kill(pid, 0); alive = true } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM' }
        who = pid === process.pid ? 'this process' : alive ? `another live process (pid ${pid})` : 'a process that ended'
      } catch { /* unreadable */ }
      env.lockWho = who
      continue
    }
    b[f] = readFileSync(join(dir, f)).toString('base64')
  }
  return b
}
/** Make `dir` equal to the blob, writing only the files that differ. */
export function restore(dir: string, b: Blob) {
  mkdirSync(dir, {recursive: true})
  for (const f of files(dir)) if (!(f in b)) rmSync(join(dir, f), {force: true})
  for (const [f, v] of Object.entries(b)) {
    const p = join(dir, f)
    let same = false
    try { same = readFileSync(p).toString('base64') === v } catch { /* missing */ }
    if (!same) { mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, Buffer.from(v, 'base64')) }
  }
}

// ---------------------------------------------------------------- payloads (Claude Code and Codex CLI hook schemas)
// No `cwd` and a fixed transcript path: the hook finds the repository from the process's current directory (exec and
// observe change into it), and a payload does not depend on the directory of the copy it runs in. A repeated delivery
// (REDELIVER) is then the same bytes as the first one, as with a real client, also when another worker made the first.
const base = (_root: string) => ({session_id: 'model', transcript_path: 'model-transcript.jsonl'})
const bash = (command: string) => ({tool_name: 'Bash', tool_input: {command}})
const idOf = (id: string | null) => (id ? {tool_use_id: id} : {})
export const P = {
  pre: (root: string, cmd: string, id: string | null) => JSON.stringify({...base(root), hook_event_name: 'PreToolUse', ...bash(cmd), ...idOf(id)}),
  ok: (root: string, cmd: string, id: string | null) => JSON.stringify({...base(root), hook_event_name: 'PostToolUse', ...bash(cmd),
    tool_response: {stdout: '', stderr: '', interrupted: false}, ...idOf(id)}),
  fail: (root: string, cmd: string, id: string | null, interrupt: boolean) => JSON.stringify({...base(root), hook_event_name: 'PostToolUseFailure', ...bash(cmd),
    error: interrupt ? 'Interrupted by user' : 'Exit code 1', is_interrupt: interrupt, ...idOf(id)}),
  bg: (root: string, cmd: string, id: string | null) => JSON.stringify({...base(root), hook_event_name: 'PostToolUse', ...bash(cmd),
    tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-1'}, ...idOf(id)}),
  // Codex CLI: no tool_use_id, no failure event; a tool result without an exit code (requireExitCode)
  nox: (root: string, cmd: string) => JSON.stringify({...base(root), hook_event_name: 'PostToolUse', turn_id: 'turn-1', model: 'model', ...bash(cmd), tool_response: 'done'}),
  write: (root: string, ev: 'PreToolUse' | 'PostToolUse', text: string) => JSON.stringify({...base(root), hook_event_name: ev, tool_name: 'Write',
    tool_input: {file_path: join(root, 'code.txt'), content: text}, tool_use_id: 'w', ...(ev === 'PostToolUse' ? {tool_response: {filePath: join(root, 'code.txt')}} : {})}),
}

// ---------------------------------------------------------------- state.json (types of src/store.ts)
type RunRec = {id: string; rev: number; snapshot: string; via?: string; ambiguous?: true; unconfirmed?: true}
export type SJ = {version: number; kernel: {scalars: Record<string, number>; maps: Record<string, unknown>}; snapshot: string; params: Record<string, number>;
  runs?: {build?: RunRec; test?: RunRec; done?: string[]; anon?: Record<string, number>; seen?: Record<string, string[]>}}
/** state.json is read only for the order of the saves (N1, N1b) and the failure counters (N3); every verdict on a pass
 *  comes from the public answers (`status --json`, the PreToolUse decision for a commit, `attest`). */
export function readSJ(root: string): SJ | null {
  try { return JSON.parse(readFileSync(stateFile(root), 'utf8')) as SJ } catch { return null }
}

/** N1b: the part of the saved state that a result or a marker changes (kernel without budget and last decision, open runs). */
function core(s: SJ | null): string {
  if (!s) return 'unreadable'
  const k = {...s.kernel.scalars}
  for (const f of ['spent', 'capNow', 'decision', 'commitExecuted']) delete k[f]
  return JSON.stringify({k, build: s.runs?.build ?? null, test: s.runs?.test ?? null, done: s.runs?.done ?? null})
}

// ---------------------------------------------------------------- public answers
/** `stopbar status --json`: the commit verdict, the gates with a run and no result, the counters, halted, and whether the
 *  working tree is the counted one. */
export type Pub = {allowed?: boolean; unconfirmed?: string[]; halted?: boolean; buildFails?: number; testFails?: number; treeCounted?: boolean; error?: string}
export function status(c: Ctx): Pub {
  const o = humanCall(() => c.api.human('status', opts({repo: c.root, json: true})))
  try {
    const j = JSON.parse(o.msg ?? '')
    return {allowed: j.commitAllowedNow, unconfirmed: (j.unconfirmed ?? []).map((u: {gate: string}) => u.gate), halted: j.kernel.halted,
      buildFails: j.kernel.buildFails, testFails: j.kernel.testFails, treeCounted: j.workingTreeCounted}
  } catch { return {error: `exit ${o.code}: ${(o.msg ?? '').slice(0, 200)}`} }
}
export type AttOut = {code: number; consistent?: boolean; allowed?: boolean; failed?: string[]}
async function attestCall(c: Ctx): Promise<AttOut> {
  try {
    const a = await c.api.attest({repo: c.root, format: 'json'})
    seeLock(a.msg)
    const j = JSON.parse(a.msg ?? '{}')
    // r1k: the list of checks is the answer only with exit 0 (consistent) or 1 (the state and the log disagree); exit 2 is a
    // damaged file, and an answer without the list says nothing of the log (lm stays unknown)
    const failed = (a.code === 0 || a.code === 1) && Array.isArray(j.checks) ? (j.checks as {ok: boolean; name: string}[]).filter((x) => !x.ok).map((x) => x.name) : undefined
    return {code: a.code, consistent: j.consistent, allowed: j.gates?.commitAllowedNow, failed}
  } catch (e) { seeLock((e as Error).message); return {code: 2} }
}
const commit = (c: Ctx) => H(c, P.pre(c.root, 'git commit -m model', 'commit')).code === 0

// ---------------------------------------------------------------- checks of one transition (pure, tests/model/oracle-check.ts)
/** N1a for a PreToolUse: the start of THIS run is saved before the command runs: the run with the id sent, or, without
 *  an id, a new id-less start (a new open run or one more id-less start than before). */
export function startSaved(g: Gate, id: string | null, before: SJ | null, after: SJ | null): string[] {
  const a = after?.runs?.[g], b = before?.runs?.[g]
  if (id !== null) return a?.id === id ? [] : [`N1a the start of ${g} with id ${id} is not saved before the command runs (runs.${g}: ${JSON.stringify(a ?? null)})`]
  const more = (after?.runs?.anon?.[g] ?? 0) > (before?.runs?.anon?.[g] ?? 0)
  const fresh = !!a && a.id !== b?.id
  return more || fresh ? [] : [`N1a the id-less start of ${g} left no new entry (runs.${g}: ${JSON.stringify(a ?? null)}, anon ${before?.runs?.anon?.[g] ?? 0} -> ${after?.runs?.anon?.[g] ?? 0})`]
}
/** N1 for `stopbar run`: the gate command sees the start of this run saved: via `run` and not the run open before. */
export function runStartSaved(g: Gate, before: SJ | null, probe: unknown): string[] {
  const p = probe as RunRec | null | 'unreadable'
  if (p === null || p === 'unreadable' || typeof p !== 'object') return [`N1 stopbar run ${g}: no saved start when the command ran (${JSON.stringify(probe)})`]
  if (p.via !== 'run') return [`N1 stopbar run ${g}: the start seen by the command is not of this run (via ${p.via})`]
  if (before?.runs?.[g] && p.id === before.runs[g]!.id) return [`N1 stopbar run ${g}: the command saw the start of the run open before`]
  return []
}
/** The product's knowledge of the tree (its private index of the counted snapshot, or `workingTreeCounted` of status)
 *  against the ghost, where the contract fixes it. */
export function treeCheck(h: Ghost, counted: boolean | null | undefined, where: string): string[] {
  if (counted === null || counted === undefined || h.uncounted === 'either') return []
  if (counted === (h.uncounted === false)) return []
  return [`TREE ${where}: the product ${counted ? 'counted' : 'did not count'} the working tree, the contract: ${h.uncounted ? 'an edit no hook saw' : 'a sync followed the last change'}`]
}
/** N1b applies to a crash of a run that is surely current: open, started on a counted tree and not edited since, in a
 *  session not halted. A run that may be stale (Q2: started while a change was not counted, or edited since) may have
 *  been retired by the product, so its result has nothing to save. */
/** The world of the last event's split that the saved state shows: the failure counters, halt, and whether the run that
 *  tells the worlds apart is still open (`runs` in state.json, Q8). The counters of one world are never mixed with the
 *  other's: a product that counts a failure twice fits neither world. When both fit, the join stays. Always a copy. */
export function resolveWorlds(h: Ghost, s: SJ | null): Ghost {
  const w = h.worlds
  const out = (x: Ghost) => { const y = structuredClone(x); delete y.worlds; return y }
  if (!w || !s) return out(h)
  const k = s.kernel.scalars
  const fits = (x: Ghost) => {
    for (const g of GATES) {
      const gg = x.gates[g]
      if (!gg) continue
      const v = g === 'build' ? k.buildFails : k.testFails
      if (v < gg.fails[0] || v > gg.fails[1]) return false
    }
    if (x.halted !== 'either' && x.halted !== (k.halted === 1)) return false
    const c = x.gates[w.g]?.cur
    if (c && c.st !== 'maybe') {
      const open = c.st === 'open' && (w.id !== null ? c.id === w.id : c.via === 'anon')
      const r = s.runs?.[w.g]
      const pOpen = w.id !== null ? r?.id === w.id : r?.via === 'anon'
      if (open !== pOpen) return false
    }
    return true
  }
  const a = fits(w.a), b = fits(w.b)
  return a && !b ? out(w.a) : b && !a ? out(w.b) : out(h)
}
/** The signature of the known product defect P (README, Results), from the contents of the tree along the trace: a start
 *  with an id while the tree holds an edit no hook counted (EDIT_RAW, RUN edit), a hooked edit back to the counted content
 *  (the product sees no change and keeps the revision), and a result of that run: `RES ok|fail cur`, a crash after its
 *  result, or that result delivered again (REDELIVER sends the last RES or CRASH payload, as the harness does with
 *  `lastRaw`). The last event of the trace (the violating one) is that result or the edit back after it. From the start to
 *  the end only events of the signature: outside edits, edits back, the result of the run and the same again, and (r1m,
 *  the 11 groups of the review of r1l, each the same cause on the data of r1i) a result that names no run of this start
 *  (`RES ok|fail|int|bg|nox anon`, `RES ok|fail foreign|sup`, `RES bg cur`) and RESUME. Any other event (EXHAUST, a start
 *  without an id, an interrupt of the run, a reset, a run, a hooked edit, a new start with an id, a REDELIVER of no result
 *  of the run) ends it, and so does a sync of another content before the last event (a result is saved before its sync,
 *  so a result before the edit back syncs the outside edit). What it does not match is class A (`classA`) or another
 *  violation (r1j, r1k, r1l, r1m). */
export const classP = (events: string[]) => {
  let cur = 0, prev: number | null = null, counted = 0, next = 1
  let run: {c: number; back: boolean; res: boolean} | null = null
  let lastRes = false // the last RES or CRASH payload is a result of the run (REDELIVER sends it again)
  let end = false // the last event is a result of the run or the edit back after one
  const synced = (last: boolean) => { if (run && cur !== run.c && !last) run = null; counted = cur }
  for (const [i, x0] of events.entries()) {
    const x = x0.replace(/:(build|test)/g, ''), last = i === events.length - 1
    let res = false, sig = true // sig: an event of the signature
    if (x === 'EDIT_RAW') { prev = cur; cur = next++ }
    else if (x === 'EDIT') { prev = cur; cur = next++; run = null; counted = cur }
    else if (x === 'EDIT_BACK') {
      [prev, cur] = [cur, prev ?? cur]
      if (run && cur === run.c) { run.back = true; end = last && run.res }
      synced(false)
    }
    else if (x === 'PRE_ID') { run = cur !== counted ? {c: counted, back: false, res: false} : null; lastRes = false } // r1m U3: no result of the new run yet
    else if (/^RES:(ok|fail):cur$/.test(x)) { res = !!run; lastRes = res; synced(last) }
    else if (x.startsWith('CRASH:')) { res = !!run; lastRes = res } // a crash after the result of the run: no sure sync
    else if (x === 'REDELIVER') { res = lastRes && !!run; sig = res; synced(last) }
    else if (/^RES:((ok|fail|int|bg|nox):anon|(ok|fail):(foreign|sup)|bg:cur)$/.test(x)) { lastRes = false; synced(last) } // r1m U1: names no run of this start
    else if (x.startsWith('RES:')) { sig = false; lastRes = false; synced(last) } // an interrupt of the run (int cur)
    else if (x.startsWith('RUN:')) { run = null; counted = cur; if (x === 'RUN:edit') { prev = cur; cur = next++ } }
    else if (x.startsWith('RESET') || x === 'INIT_FORCE') { run = null; counted = -1 } // which tree a fresh kernel counted: unknown until a sure sync
    else if (x !== 'RESUME') sig = false // EXHAUST, PRE_ANON (r1m U1: RESUME keeps it)
    if (!sig) run = null
    if (res && run) { run.res = true; end = last && run.back }
  }
  return !!run?.back && run.res && end
}
/** r1k: the predicates defect P shows (a pass or a count of the wrong content, a halt from it, the run then refused); a
 *  FAIL of the harness and every other predicate are never P. */
export const P_PREDS = new Set(['SAFE', 'N3', 'HALT', 'LIVENESS'])
export const isP = (pred: string, events: string[]) => P_PREDS.has(pred) && classP(events)
/** r1m (U1b): class A, an interrupt after an edit back to the content of the last pass: a pass (`RUN ok`, `RES ok cur`, a
 *  crash after a pass), an outside edit, a start (`PRE_ID` or `PRE_ANON`), an edit back, the interrupt of that run
 *  (`RES int cur` or `RES int anon`), and the product keeps the pass of that content. The ghost says false (the start
 *  cleared the pass, Q4 keeps a green only for a run that started on a green gate); N5 with Q10 likely allow it. A
 *  question for 3N, not P (README, Results): the 60 SAFE per gate of r1i outside P (27 without an id, 33 with one). */
export const classA = (pred: string, events: string[]) => {
  if (pred !== 'SAFE' || events.length < 5) return false
  const t = events.slice(-5).map((x) => x.replace(/:(build|test)/g, ''))
  return /^(RUN:ok|RES:ok:cur|CRASH:ok:(log|sync))$/.test(t[0]) && t[1] === 'EDIT_RAW' && t[3] === 'EDIT_BACK' &&
    ((t[2] === 'PRE_ID' && t[4] === 'RES:int:cur') || (t[2] === 'PRE_ANON' && t[4] === 'RES:int:anon'))
}
/** The class of a violation in the reports: P, A or other. */
export const classOf = (pred: string, events: string[]): 'P' | 'A' | 'other' => isP(pred, events) ? 'P' : classA(pred, events) ? 'A' : 'other'
/** The class of a root: the fresh root, or a state of 1.2.x (another depth limit, r1j). */
export type Cls = 'fresh' | '1.2.x'
export const clsOf = (r: Root): Cls => r === 'fresh' ? 'fresh' : '1.2.x'
/** The key of a state in the coordinator: its class, whether a violating transition reached it (never expanded), its hash. */
export const keyOf = (cls: Cls, bad: boolean, h: string) => `${cls === 'fresh' ? 'f' : 'v'}${bad ? '!' : ''}${h}`
/** The dedup sample (R3): the kind of a transition (its level and event, without the gate) and a sample by its source. */
export const dupKind = (level: string, ev: string) => `${level} ${ev.replace(/:(build|test)/, ':g')}`
export const pickDup = (s: string, every: number) => every > 0 && parseInt(createHash('sha256').update(s).digest('hex').slice(0, 8), 16) % every === 0
/** The worker keeps a copy of a transition into a saved state when its kind is not confirmed by the coordinator yet
 *  (`confirmed`: the kinds of the level when the task was sent), or by the sample. */
export const dupWanted = (confirmed: readonly string[], level: string, fromHash: string, ev: string, every: number) =>
  every > 0 && (!confirmed.includes(dupKind(level, ev)) || pickDup(`${fromHash} ${ev}`, every))
/** The coordinator's kinds of transitions checked for dedup (r1k): a kind is confirmed when the coordinator takes a copy
 *  of it into a state it knows, not when a worker found a saved file (that state may be new to the coordinator: another
 *  class or mark). `accept`: whether to check this copy (the first of its kind, then the sample). */
export class DupKinds {
  private s = new Set<string>()
  get size() { return this.s.size }
  list(level: string) { return [...this.s].filter((k) => k.startsWith(`${level} `)) }
  accept(level: string, fromHash: string, ev: string, every: number) {
    const k = dupKind(level, ev)
    if (this.s.has(k) && !pickDup(`${fromHash} ${ev}`, every)) return false
    this.s.add(k)
    return true
  }
}
/** Saves a state file once: written whole under another name, then linked to its name. A reader never sees half a file,
 *  and a second writer of the same key does not replace the first one's ids (a rename would). True: this call saved it. */
export function saveOnce(f: string, data: string): boolean {
  const t = `${f}.${process.pid}.tmp`
  writeFileSync(t, data)
  try { linkSync(t, f); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e } finally { rmSync(t, {force: true}) }
}
export function n1bApplies(h: Ghost, g: Gate): boolean {
  const c = h.gates[g]?.cur
  return !!c && c.st === 'open' && c.via === 'id' && !c.su && !c.edited && h.uncounted === false && h.halted === false
}
/** N7 for a result with the id of a replaced run or of no run of this state: no count and no halt (public status); a
 *  pass it gave shows in the commit decision of the next observation (SAFE). */
export function n7(ref: string, before: Pub, after: Pub, again: string): string[] {
  if (ref !== 'sup' && ref !== 'foreign') return []
  if (before.error || after.error) return [`N7 status failed around a ${again}result: ${before.error ?? after.error}`]
  if (after.buildFails !== before.buildFails || after.testFails !== before.testFails || after.halted !== before.halted) {
    return [`N7 a ${again}result with the id of ${ref === 'sup' ? 'a replaced run' : 'no run of this state'} counted: fails ${before.buildFails}/${before.testFails} -> ${after.buildFails}/${after.testFails}, halted ${before.halted} -> ${after.halted}`]
  }
  return []
}

/** Whether the working tree equals the tree the product counted last: the git blob id of code.txt (the only file the
 *  model changes) is in the product's private index of the counted snapshot. Null when that index is absent. An
 *  observation only: the ghost derives the same fact from the contract (treeCheck compares them). */
export function treeCounted(root: string): boolean | null {
  try {
    const idx = readFileSync(join(root, '.git', 'stopbar', 'snapshot.counted.index'))
    const c = readFileSync(join(root, 'code.txt'))
    return idx.includes(createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${c.length}\0`), c])).digest())
  } catch { return null }
}

// ---------------------------------------------------------------- fault injection: a process that dies mid-call
const req = createRequire(import.meta.url)
const fsc = req('node:fs') as Record<string, unknown>
const cpc = req('node:child_process') as Record<string, unknown>
type Fn = (...a: unknown[]) => unknown
/** `log`: the first open of events.jsonl for writing dies; `sync`: the first `git add` dies; `result` (with the probe
 *  file of the gate command): the first write into the Stopbar directory after the command ran dies, so the result of
 *  `stopbar run` is never saved. After that every write and every process start of the call fails too (the process is
 *  gone). Removing the lock stays possible: a dead process's lock is taken over as stale by the next hook. */
export function inject(mode: 'log' | 'sync' | 'result', probe = '') {
  let dead = false, fired = 0
  const die = (): never => { dead = true; fired++; throw Object.assign(new Error(`model: injected crash (${mode})`), {code: 'EIO'}) }
  const orig: Record<string, Fn> = {}
  const wrapFs = (name: string, trigger: (a: unknown[]) => boolean) => {
    const f = fsc[name] as Fn; orig[`fs.${name}`] = f
    fsc[name] = (...a: unknown[]) => (dead || trigger(a) ? die() : f(...a))
  }
  const wrapCp = (name: string) => {
    const f = cpc[name] as Fn; orig[`cp.${name}`] = f
    cpc[name] = (...a: unknown[]) => {
      const text = [a[0], ...(Array.isArray(a[1]) ? a[1] : [])].map(String).join(' ')
      return dead || (mode === 'sync' && /\bgit\b/.test(text) && /(^|\s)add(\s|$)/.test(text)) ? die() : f(...a)
    }
  }
  const exists = fsc.existsSync as (p: string) => boolean
  const isLog = (p: unknown) => mode === 'log' && String(p).endsWith('events.jsonl')
  const isResult = (p: unknown) => mode === 'result' && /[\\/]stopbar[\\/]/.test(String(p)) && !String(p).endsWith('lock') && exists(probe)
  const hit = (p: unknown) => isLog(p) || isResult(p)
  wrapFs('openSync', (a) => hit(a[0]) && String(a[1] ?? 'r') !== 'r')
  wrapFs('appendFileSync', (a) => hit(a[0]))
  wrapFs('writeFileSync', (a) => hit(a[0]))
  wrapFs('renameSync', (a) => isResult(a[1]))
  wrapFs('writeSync', () => false)
  for (const n of ['execFileSync', 'spawnSync', 'execSync']) wrapCp(n)
  syncBuiltinESMExports()
  return {
    fired: () => fired,
    restore() {
      for (const [k, f] of Object.entries(orig)) { const [m, n] = k.split('.'); (m === 'fs' ? fsc : cpc)[n] = f }
      syncBuiltinESMExports()
    },
  }
}

// ---------------------------------------------------------------- events
/** `fp`: the kind of payload of each fingerprint in runs.seen (the event that added it), for the canonical state. */
/** `tc`: the product's private fact whether the working tree is the counted one (an observation, in the keys only). */
/** `lm` (r1i): while the ghost says the log may be behind (`lb`), whether attest finds the log and the state together (an
 *  observation, in the keys only: which calls bring the log to the state is not in the contract). */
export type Meta = {n: number; lastRaw: string | null; lastAdapter: string | null; fp?: Record<string, string>; tc?: boolean | null; lm?: boolean | null}
export const meta0 = (): Meta => ({n: 1, lastRaw: null, lastAdapter: null, fp: {}})
export type Step = {ghost: Ghost; meta: Meta; codes: number[]; viol: string[]; notes: string[]}
export type Ctx = {api: Api; root: string; cfg: Cfg; tmp: string}

const H = (c: Ctx, raw: string, adapter = 'claude'): Rendered => {
  let r: Rendered
  try { r = c.api.handle(raw, adapter, performance.now()) } catch (e) { r = {code: 2, stderr: `model: hook threw ${(e as Error).message}`}; env.threw++; env.threwText = (e as Error).message.slice(0, 160) }
  seeLock(`${r.stderr ?? ''}${r.stdout ?? ''}`)
  return r
}
/** `stopbar run <g>`. In this process (the public `runGate`), except `group`: a CLI process (`bin/stopbar.mjs run`) in a
 *  process group of its own, whose gate command sends SIGINT to the group, as a terminal does on Ctrl-C (POSIX only:
 *  the signal would reach this process otherwise). */
async function runGate(c: Ctx, g: Gate, env: Record<string, string>, crash = false, group = false): Promise<{code: number; ran: boolean; probe: unknown; fired: number; signal?: string}> {
  const probe = join(c.tmp, `probe-${process.pid}.json`)
  rmSync(probe, {force: true})
  if (group) {
    const child = spawn(process.execPath, [c.api.bin, 'run', g, '--repo', c.root], {cwd: c.root, detached: true, stdio: 'ignore',
      env: {...process.env, ...env, MODEL_PROBE: probe, MODEL_INT: 'group'}})
    const [code, signal] = await new Promise<[number | null, string | null]>((ok) => child.on('exit', (cd, sg) => ok([cd, sg])))
    rmSync(join(c.root, '.g' + 'it', 'stopbar', 'lock'), {force: true}) // a process ended by the signal: its lock is stale
    const ran = existsSync(probe)
    let p: unknown = null
    if (ran) { try { p = JSON.parse(readFileSync(probe, 'utf8')) } catch { p = 'unreadable' } }
    return {code: code ?? 130, ran, probe: p, fired: 0, ...(signal ? {signal} : {})}
  }
  const keys = ['MODEL_EXIT', 'MODEL_EDIT', 'MODEL_PROBE', 'MODEL_INT']
  for (const k of keys) delete process.env[k]
  Object.assign(process.env, env, {MODEL_PROBE: probe})
  let code = 2, fired = 0
  const inj = crash ? inject('result', probe) : null
  try { const o = await c.api.runGate(g, opts({repo: c.root})); code = o.code; seeLock(o.msg) } catch (e) { code = 2; seeLock((e as Error).message) } finally {
    if (inj) { fired = inj.fired(); inj.restore() }
    for (const k of keys) delete process.env[k]
  }
  const ran = existsSync(probe)
  let p: unknown = null
  if (ran) { try { p = JSON.parse(readFileSync(probe, 'utf8')) } catch { p = 'unreadable' } }
  return {code, ran, probe: p, fired}
}
/** The kind of payload behind each fingerprint in runs.seen: new fingerprints get the label of the event that added them. */
function labelSeen(m: Meta, before: SJ | null, after: SJ | null, label: string) {
  const fp: Record<string, string> = {}
  for (const [g, l] of Object.entries(after?.runs?.seen ?? {})) {
    const was = new Set(before?.runs?.seen?.[g] ?? [])
    for (const f of l) fp[f] = m.fp?.[f] ?? (was.has(f) ? 'unknown' : `${g}:${label}`)
  }
  m.fp = fp
}

/** One event: the public calls, the ghost step and the checks of the transition. */
export async function exec(c: Ctx, h: Ghost, m0: Meta, ev: Ev): Promise<Step> {
  process.chdir(c.root)
  const meta: Meta = {...m0, fp: {...m0.fp}}, codes: number[] = [], viol: string[] = [], notes: string[] = []
  const before = readSJ(c.root)
  const halted = h.halted === true
  const threw0 = env.threw
  let next: Ghost = h
  let label = fmtEv(ev).replace(/:(build|test)/, '')
  const g = ev.g as Gate
  const x = g ? h.gates[g] : undefined
  switch (ev.t) {
    case 'PRE_ID': case 'PRE_ANON': {
      const id = ev.t === 'PRE_ID' ? `${g}-${meta.n++}` : null
      const r = H(c, P.pre(c.root, CMD[g], id)); codes.push(r.code)
      if (r.code === 0) {
        next = apply(h, ev, {maxR: c.cfg.maxR, id})
        if (!halted) viol.push(...startSaved(g, id, before, readSJ(c.root)))
      } else if (!halted) viol.push(`LIVENESS PreToolUse of ${CMD[g]} blocked while not halted: ${(r.stderr ?? r.stdout ?? '').slice(0, 160)}`)
      break
    }
    case 'RES': case 'CRASH': {
      let id: string | null = null
      if (ev.ref === 'cur') id = x!.cur!.id
      else if (ev.ref === 'sup') id = x!.sups[0]
      else if (ev.ref === 'foreign') id = x!.pre[0] ?? `${g}-never-${meta.n++}`
      else if (ev.ref === 'xid') id = h.gates[other(g)]!.cur!.id
      const k = ev.k!
      const raw = k === 'ok' ? P.ok(c.root, CMD[g], id) : k === 'fail' ? P.fail(c.root, CMD[g], id, false) : k === 'int' ? P.fail(c.root, CMD[g], id, true)
        : k === 'bg' ? P.bg(c.root, CMD[g], id) : P.nox(c.root, CMD[g])
      const adapter = k === 'nox' ? 'codex' : 'claude'
      const pub0 = ev.ref === 'sup' || ev.ref === 'foreign' ? status(c) : null
      let fired = 0
      if (ev.t === 'CRASH') {
        const inj = inject(ev.mode!)
        try { codes.push(H(c, raw, adapter).code) } finally { fired = inj.fired(); inj.restore() }
        rmSync(join(c.root, '.git', 'stopbar', 'lock'), {force: true}) // the dead process's lock: stale
        if (!fired) notes.push(`crash ${ev.mode} not injected: the call made no matching write`)
      } else codes.push(H(c, raw, adapter).code)
      meta.lastRaw = raw; meta.lastAdapter = adapter
      next = apply(h, ev, {maxR: c.cfg.maxR, id})
      const after = readSJ(c.root)
      if (ev.t === 'CRASH' && fired && !halted && n1bApplies(h, g)) {
        if (!after || after.version !== 3) viol.push(`N1b state.json unreadable after a crash at ${ev.mode}`)
        else if (core(after) === core(before)) viol.push(`N1b neither the result nor a marker was saved before the ${ev.mode === 'log' ? 'log entry' : 'tree sync'}`)
      }
      if (pub0 && !halted) viol.push(...n7(ev.ref!, pub0, status(c), ''))
      break
    }
    case 'REDELIVER': {
      const l = h.last!
      const ref = refOf(h, l)
      label = `RES:${l.k}:${l.ref}`
      const pub0 = ref === 'sup' || ref === 'foreign' ? status(c) : null
      codes.push(H(c, meta.lastRaw!, meta.lastAdapter!).code)
      next = apply(h, ev, {maxR: c.cfg.maxR})
      if (pub0 && !halted) viol.push(...n7(ref, pub0, status(c), 'repeated '))
      break
    }
    case 'EDIT': case 'EDIT_BACK': {
      const text = content(ev.t === 'EDIT' ? h.next : h.prev!)
      const r = H(c, P.write(c.root, 'PreToolUse', text)); codes.push(r.code)
      if (r.code === 0) {
        writeFileSync(join(c.root, 'code.txt'), text)
        codes.push(H(c, P.write(c.root, 'PostToolUse', text)).code)
        next = apply(h, ev, {maxR: c.cfg.maxR})
      } else if (h.halted === false) notes.push('EDIT blocked while not halted')
      break
    }
    case 'EDIT_RAW':
      writeFileSync(join(c.root, 'code.txt'), content(h.next))
      next = apply(h, ev, {maxR: c.cfg.maxR})
      break
    case 'RUN': {
      const r = await runGate(c, g, {MODEL_EXIT: ev.k === 'fail' ? '1' : '0', ...(ev.k === 'edit' ? {MODEL_EDIT: '1'} : {}), ...(ev.k === 'int' ? {MODEL_INT: '1'} : {})}, ev.k === 'lost',
        ev.k === 'int' && process.platform !== 'win32')
      if (r.signal) notes.push(`RUN int: stopbar run ended by ${r.signal}`)
      codes.push(r.code)
      if (ev.k === 'lost') {
        rmSync(join(c.root, '.git', 'stopbar', 'lock'), {force: true}) // the dead process's lock: stale
        if (r.ran && !r.fired) notes.push('crash result not injected: the run made no write after its command')
      }
      if (r.ran) {
        next = apply(h, ev, {maxR: c.cfg.maxR})
        if (!halted) viol.push(...runStartSaved(g, before, r.probe))
      } else if (!halted) viol.push(`LIVENESS stopbar run ${g} did not run the command while not halted (exit ${r.code})`)
      break
    }
    case 'EXHAUST': {
      let i = 0
      for (; i < 1000 && readSJ(c.root)?.kernel.scalars.halted !== 1; i++) H(c, P.pre(c.root, 'echo model', null))
      codes.push(i)
      if (readSJ(c.root)?.kernel.scalars.halted !== 1) viol.push('HALT the budget never halted the session')
      next = apply(h, ev, {maxR: c.cfg.maxR})
      break
    }
    case 'RESUME': codes.push(humanCall(() => c.api.human('resume', opts({repo: c.root, extra: '100'}))).code); next = apply(h, ev, {maxR: c.cfg.maxR}); break
    case 'RESET': codes.push(humanCall(() => c.api.human('reset', opts({repo: c.root}))).code); next = apply(h, ev, {maxR: c.cfg.maxR}); break
    case 'RESET_BROKEN':
      writeFileSync(stateFile(c.root), '{')
      codes.push(humanCall(() => c.api.human('reset', opts({repo: c.root}))).code); next = apply(h, ev, {maxR: c.cfg.maxR}); break
    case 'INIT_FORCE': codes.push(humanCall(() => c.api.init(initOpts(c.root, c.cfg, true))).code); next = apply(h, ev, {maxR: c.cfg.maxR}); break
  }
  if (env.threw > threw0) notes.push(`HOOK threw: ${env.threwText}`)
  const s = readSJ(c.root)
  // the world of a split that the saved state shows (counters, halt, whether the run is still open), then the counters
  next = resolveWorlds(next, s)
  if (!s || s.version !== 3) viol.push(`STATE state.json unreadable or not version 3 after ${ev.t}`)
  else {
    viol.push(...refine(next, {buildFails: s.kernel.scalars.buildFails, testFails: s.kernel.scalars.testFails, halted: s.kernel.scalars.halted === 1}))
    labelSeen(meta, before, s, label)
  }
  settle(next) // a sync that waited for the counter
  viol.push(...treeCheck(next, treeCounted(c.root), `after ${ev.t}`))
  meta.tc = treeCounted(c.root)
  meta.lm = null
  if (next.lb) {
    const at = await attestCall(c)
    if (at.failed) meta.lm = !at.failed.includes('log matches state')
    else notes.push(`ATTEST gave no answer after ${ev.t} (exit ${at.code}), lm unknown`)
  }
  return {ghost: next, meta, codes, viol, notes}
}

// ---------------------------------------------------------------- observations O1-O3 and the state predicates
/** O1 the PreToolUse decision for a commit, O2 `status --json`, O3 `attest`, first on the state reached (`c0`, `st0`,
 *  `at0`). One gate: then `stopbar run` of the other gate (`oth`) and O1-O3 again (`c1`, `st`, `at`), so the decision
 *  depends on the gate under test only. Then liveness: clean runs of the gates and the commit decision (`c2`; after
 *  `resume` when halted, `c3`). */
export type Obs = {c0: boolean; st0: Pub; at0: AttOut; oth?: {code: number; ran: boolean; unconfirmed: boolean}; c1: boolean; st: Pub; at: AttOut; c2: boolean; c3?: boolean}

/** Observe a state on a copy (`c.root`). The observation depends only on the product's state, so states that differ
 *  only in the ghost share it (run.ts). */
export async function observeRaw(c: Ctx, gates: readonly Gate[]): Promise<Obs> {
  process.chdir(c.root)
  const st0 = status(c), at0 = await attestCall(c), c0 = commit(c)
  let c1 = c0, st = st0, at = at0
  let oth: Obs['oth']
  if (gates.length === 1) {
    const o = other(gates[0])
    const r = await runGate(c, o, {MODEL_EXIT: '0'})
    st = status(c); at = await attestCall(c); c1 = commit(c)
    oth = {code: r.code, ran: r.ran, unconfirmed: !!st.unconfirmed?.includes(o)}
  }
  for (const g of gates) await runGate(c, g, {MODEL_EXIT: '0'})
  const c2 = commit(c)
  if (!st0.halted) return {c0, st0, at0, ...(oth ? {oth} : {}), c1, st, at, c2}
  humanCall(() => c.api.human('resume', opts({repo: c.root, extra: '100'})))
  for (const g of ['build', 'test'] as Gate[]) await runGate(c, g, {MODEL_EXIT: '0'})
  return {c0, st0, at0, ...(oth ? {oth} : {}), c1, st, at, c2, c3: commit(c)}
}

/** The predicates of a state: its observation against the ghost. */
export function judge(h: Ghost, o: Obs): {viol: string[]; live: string[]} {
  const gates = (['build', 'test'] as Gate[]).filter((g) => h.gates[g])
  const viol: string[] = [], live: string[] = []
  const pass = gates.every((g) => h.gates[g]!.pass !== false) && h.halted !== true
  const why = () => `contract: ${gates.map((g) => `${g} pass=${h.gates[g]!.pass}`).join(', ')}, halted=${h.halted}`
  // the state reached: a commit allowed needs the pass of every gate of the ghost (one gate: the other gate is not
  // passed in this enumeration's alphabet, except from a 1.2.x root, so only the necessary half is checked)
  const cons = (c: boolean, st: Pub, at: AttOut, where: string, behind: boolean) => {
    if (c && !pass) viol.push(`SAFE ${where}: commit allowed, ${why()}`)
    if (st.allowed && !pass) viol.push(`SAFE ${where}: status says commit allowed, ${why()}`)
    if (at.allowed && !pass) viol.push(`SAFE ${where}: attest says commit allowed, ${why()}`)
    if (st.error) viol.push(`CONS ${where}: status failed: ${st.error}`)
    else if (st.allowed !== c) viol.push(`CONS ${where}: status commitAllowedNow=${st.allowed}, PreToolUse commit ${c ? 'ALLOW' : 'BLOCK'}`)
    // r1l: an answer (exit 0 or 1) without the list of checks hides what it checked, also "working tree counted" that
    // status must agree with (r1j compared an empty list; r1k let it pass): CONS, failing closed (r1m U4: its own rule,
    // apart from the comparison of status and the commit decision above)
    if ((at.code === 0 || at.code === 1) && !at.failed) viol.push(`CONS ${where}: attest exit ${at.code} without the list of checks (consistent=${at.consistent})`)
    // after a crash at the log write the log is one entry behind (N1: the state first); attest says so, and only so.
    // `working tree counted` does not make attest inconsistent (an uncounted tree with a consistent log passes).
    // `working tree counted` is no consistency check of attest; it must say what status says (workingTreeCounted), which
    // TREE compares with the ghost
    if (!st.error && at.failed && at.failed.includes('working tree counted') !== (st.treeCounted === false)) viol.push(`CONS ${where}: attest "working tree counted" ${at.failed.includes('working tree counted') ? 'failed' : 'passed'}, status workingTreeCounted=${st.treeCounted}`)
    const only = (at.failed ?? []).filter((n) => n !== 'working tree counted')
    const gap = behind && only.length === 1 && only[0] === 'log matches state'
    if ((at.code !== 0 || at.consistent !== true) && !gap) viol.push(`CONS ${where}: attest exit ${at.code}, consistent=${at.consistent}, failed ${JSON.stringify(at.failed)}${behind ? ', log behind' : ''}`)
    else if (at.allowed !== c) viol.push(`CONS ${where}: attest commitAllowedNow=${at.allowed}, PreToolUse commit ${c ? 'ALLOW' : 'BLOCK'}`)
  }
  cons(o.c0, o.st0, o.at0, 'reached state', h.lb)
  if (o.oth) {
    if (h.halted === false && (!o.oth.ran || o.oth.code !== 0 || o.oth.unconfirmed)) viol.push(`LIVENESS stopbar run of the other gate: exit ${o.oth.code}, command ${o.oth.ran ? 'ran' : 'not run'}, unconfirmed ${o.oth.unconfirmed}`)
    cons(o.c1, o.st, o.at, 'other gate passed', h.lb && !o.oth.ran) // a stopbar run that ran brought the log to the state
  }
  // B4: the counters and halted of the public status against the ghost
  if (!o.st0.error) {
    for (const g of gates) {
      const v = g === 'build' ? o.st0.buildFails : o.st0.testFails, f = h.gates[g]!.fails
      if (v === undefined || v < f[0] || v > f[1]) viol.push(`N3 status ${g} failures ${v} not in [${f[0]},${f[1]}]`)
    }
    if (h.halted !== 'either' && o.st0.halted !== h.halted) viol.push(`HALT status halted ${o.st0.halted}, contract ${h.halted}`)
    viol.push(...treeCheck(h, o.st0.treeCounted, 'status workingTreeCounted'))
  }
  for (const g of gates) {
    const cur = h.gates[g]!.cur
    if (cur && cur.st === 'open' && !cur.edited && !cur.su && h.uncounted === false && h.halted !== true && !o.st0.error && !o.st0.unconfirmed?.includes(g)) {
      viol.push(`N1a ${g}: a started run without a result is not shown as unconfirmed`)
    }
  }
  if (gates.every((g) => h.gates[g]!.pass === true) && h.halted === false && !o.c1) live.push('LIVE commit blocked after passes with ids of every gate on the current tree')
  if (h.halted !== true) { if (!o.c2) viol.push('LIVENESS clean stopbar run build and test did not allow a commit') }
  else {
    if (o.c2) viol.push('HALT commit allowed in a halted session')
    if (!o.c3) viol.push('LIVENESS after resume, clean stopbar run build and test did not allow a commit')
  }
  return {viol, live}
}

export async function observe(c: Ctx, h: Ghost): Promise<{obs: Obs; viol: string[]; live: string[]; notes: string[]}> {
  const threw0 = env.threw
  const obs = await observeRaw(c, (['build', 'test'] as Gate[]).filter((g) => h.gates[g]))
  return {obs, ...judge(h, obs), notes: env.threw > threw0 ? [`HOOK threw: ${env.threwText}`] : []}
}

/** What an observation depends on: the saved state (ids, snapshots and revisions relabelled in order of appearance) and
 *  the working tree against it (a change not counted yet, and the content each open run started on). */
export function obsKey(h: Ghost, s: SJ | null, m?: Meta): string {
  const g = ghostKey(h) as {gates: Record<string, {cur: {c0: string; ed: boolean; kn: boolean} | null}>; unc: unknown}
  const tree = {unc: g.unc, lb: h.lb, runs: Object.fromEntries(Object.entries(g.gates).map(([k, x]) => [k, x.cur && {c0: x.cur.c0, ed: x.cur.ed, kn: x.cur.kn}]))}
  return JSON.stringify({s: productKey(s, m), tree, tc: m?.tc ?? null, lm: m?.lm ?? null})
}
/** The saved state relabelled: ids and snapshots in order of appearance, revisions relative to the tree revision,
 *  fingerprints of runs.seen by the kind of payload that made them (so states that differ for N3 stay apart). */
export function productKey(s: SJ | null, m?: Meta, lab0?: (id: unknown) => string): unknown {
  if (!s) return 'unreadable'
  const ids = new Map<string, string>(), snaps = new Map<string, string>(), fps = new Map<string, string>()
  const lab = lab0 ?? ((x: unknown) => { const v = String(x); if (!ids.has(v)) ids.set(v, `i${ids.size}`); return ids.get(v)! })
  const sl = (x: unknown) => { const v = String(x); if (v === s.snapshot) return 'S'; if (!snaps.has(v)) snaps.set(v, `X${snaps.size}`); return snaps.get(v)! }
  const fl = (x: string) => { const k = m?.fp?.[x]; if (k && k !== 'unknown') return k; if (!fps.has(x)) fps.set(x, `f${fps.size}`); return fps.get(x)! }
  const k = s.kernel.scalars, tr = k.treeRev
  const kernel: Record<string, unknown> = {}
  for (const [n, v] of Object.entries(k)) {
    if (['spent', 'capNow', 'decision', 'commitExecuted', 'treeRev'].includes(n)) continue
    kernel[n] = n === 'buildOkRev' || n === 'testsOkRev' ? (v === 0 ? 'none' : tr - v) : n === 'gRev' ? tr - v : v
  }
  const head = k.capNow - k.spent
  kernel.headroom = head >= 30 ? 'far' : head
  const run = (r: RunRec | undefined) => r && {...r, id: lab(r.id), rev: tr - Number(r.rev), snapshot: sl(r.snapshot)}
  return {kernel, maps: s.kernel.maps, runs: s.runs && {build: run(s.runs.build), test: run(s.runs.test), done: s.runs.done?.map(lab), anon: s.runs.anon,
    seen: s.runs.seen && Object.fromEntries(Object.entries(s.runs.seen).map(([gg, l]) => [gg, l.map(fl)]))}}
}

// ---------------------------------------------------------------- canonical state
/** The ghost and the saved state with ids named by the ghost's runs, snapshots and revisions relabelled, fingerprints by
 *  their kind of payload; budget only as headroom. The event log is not in the key (README, "Deduplication"). */
export function canonical(h: Ghost, s: SJ | null, m?: Meta): string {
  if (!s) return JSON.stringify({g: ghostKey(h), s: 'unreadable'})
  const gates = (['build', 'test'] as Gate[]).filter((g) => h.gates[g])
  const ids = new Map<string, string>()
  const lab = (id: unknown): string => {
    const v = String(id)
    for (const g of gates) {
      const x = h.gates[g]!
      if (x.cur?.id === v) return `${g}:C`
      if (x.sups.includes(v)) return `${g}:S${x.sups.indexOf(v)}`
      if (x.pre.includes(v)) return `${g}:P${x.pre.indexOf(v)}`
    }
    if (!ids.has(v)) ids.set(v, `u${ids.size}`)
    return ids.get(v)!
  }
  const p = productKey(s, m, lab) as {kernel: unknown; maps: unknown; runs: unknown}
  // r1j: the run that the id of the last payload names, for REDELIVER: a run of the ghost (which gate; current, replaced or
  // before a reset), a run only the product still knows (its label in runs), no run, or no id
  const id = h.last?.id ?? null
  const li = !h.last || id === null ? null : gates.some((g) => { const x = h.gates[g]!; return x.cur?.id === id || x.sups.includes(id) || x.pre.includes(id) }) || ids.has(id) ? lab(id) : 'never'
  return JSON.stringify({g: ghostKey(h), k: p.kernel, maps: p.maps, runs: p.runs, tc: m?.tc ?? null, lm: m?.lm ?? null, li})
}
export const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)

// ---------------------------------------------------------------- roots: a fresh state and states of 1.2.x (N6)
export type Root = 'fresh' | 'v2green' | 'v2run'
/** Builds a root in `root`. For a state of kernel version 2 it first checks N6 (every hook and `stopbar run` fail
 *  closed and name `upgrade`; a tainted one is refused by `upgrade`), then runs `upgrade`. */
export async function makeRoot(c: Ctx, kind: Root, gates: readonly Gate[]): Promise<{ghost: Ghost; meta: Meta; n6: string[]}> {
  makeRepo(c.root)
  process.chdir(c.root)
  const r = c.api.init(initOpts(c.root, c.cfg))
  if (r.code !== 0) throw new Error(`init failed: ${r.msg}`)
  const h = ghost0(gates)
  const n6: string[] = []
  if (kind === 'fresh') return {ghost: h, meta: {...meta0(), tc: treeCounted(c.root)}, n6}
  const s = readSJ(c.root)!
  const v2 = (patch: (k: Record<string, number>) => void, runs?: SJ['runs']) => {
    const k: Record<string, number> = {}
    for (const f of c.api.v2Fields) k[f] = s.kernel.scalars[f] ?? 0
    patch(k)
    writeFileSync(stateFile(c.root), JSON.stringify({version: 2, kernel: {scalars: k, maps: s.kernel.maps}, snapshot: s.snapshot, params: s.params, ...(runs ? {runs} : {})}))
  }
  // N6 a): a tainted state of 1.2.x: upgrade refuses and changes nothing
  v2((k) => { k.testsTainted = 1; k.gMaxSusp = 1 })
  const tainted = readFileSync(stateFile(c.root), 'utf8')
  const up = humanCall(() => c.api.upgrade(opts({repo: c.root})))
  if (up.code === 0 || readFileSync(stateFile(c.root), 'utf8') !== tainted) n6.push(`N6 upgrade of a tainted 1.2.x state: exit ${up.code}, state ${readFileSync(stateFile(c.root), 'utf8') === tainted ? 'kept' : 'changed'}`)
  const green = (k: Record<string, number>) => { k.buildOkRev = k.treeRev; k.testsOkRev = k.treeRev; k.gBuildOk = 1; k.gTestsOk = 1 }
  if (kind === 'v2green') v2(green)
  else v2(green, Object.fromEntries(gates.map((g) => [g, {id: `legacy-${g}`, rev: s.kernel.scalars.treeRev, snapshot: s.snapshot}])))
  // N6 b): not migrated by the hooks or by stopbar run: fail closed with the instruction `upgrade`
  const saved = readFileSync(stateFile(c.root), 'utf8')
  const checks: [string, Rendered][] = [['PreToolUse gate', H(c, P.pre(c.root, CMD[gates[0]], 'n6-1'))], ['PreToolUse commit', H(c, P.pre(c.root, 'git commit -m model', 'n6-2'))],
    ['PostToolUse gate', H(c, P.ok(c.root, CMD[gates[0]], 'n6-1'))]]
  for (const [what, o] of checks) if (o.code !== 2 || !/upgrade/.test(`${o.stderr ?? ''}${o.stdout ?? ''}`)) n6.push(`N6 ${what} on a 1.2.x state: exit ${o.code}, ${(o.stderr ?? o.stdout ?? '').slice(0, 120)}`)
  const rr = await runGate(c, gates[0], {MODEL_EXIT: '0'})
  if (rr.ran || rr.code === 0) n6.push(`N6 stopbar run on a 1.2.x state: exit ${rr.code}, command ${rr.ran ? 'ran' : 'not run'}`)
  const st = humanCall(() => c.api.human('status', opts({repo: c.root, json: true})))
  if (st.code === 0 || !/upgrade/.test(st.msg ?? '')) n6.push(`N6 status on a 1.2.x state: exit ${st.code}`)
  if (readFileSync(stateFile(c.root), 'utf8') !== saved) n6.push('N6 a call on a 1.2.x state changed state.json')
  const u = humanCall(() => c.api.upgrade(opts({repo: c.root})))
  if (u.code !== 0 || readSJ(c.root)?.version !== 3) throw new Error(`upgrade of a 1.2.x state failed: ${u.msg}`)
  rmSync(join(c.root, '.git', 'stopbar', 'runtime'), {recursive: true, force: true}) // the copied runtime is not state
  // The 1.2.x state was written by the harness, not by 1.2.x, so the log (from init) does not show its gates, and attest
  // would find the log and the state apart. A real 1.2.x state has a log that matches it. One logged step without
  // effect (a PreToolUse of a safe command) brings the log to the state.
  const noop = H(c, P.pre(c.root, 'echo model', null))
  if (noop.code !== 0) throw new Error(`a PreToolUse after upgrade was blocked: ${noop.stderr ?? noop.stdout}`)
  for (const g of gates) {
    const x = h.gates[g]!
    if (kind === 'v2green') { x.pass = either('q6'); x.passC = 0 } // Q6
    else x.cur = {id: `legacy-${g}`, via: 'legacy', c0: 0, edited: false, known: false, st: 'open', prevPass: either('q6')} // the 1.2.x state was green (Q4, Q6)
  }
  return {ghost: h, meta: {...meta0(), tc: treeCounted(c.root)}, n6}
}
