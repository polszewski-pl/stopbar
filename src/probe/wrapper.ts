// PROBE target "wrapper": the stateful self-fuzzer of the Stopbar hooks. Random sequences of 20-30 steps run on the
// REAL wrapper (runHook and the human commands, in process) against a REAL git repository with real files:
// PreToolUse, PostToolUse, PostToolUseFailure, Stop, approve-tests, approve-shell, resume, edits of code, tests and
// config, human edits, deletions, a lost snapshot copy, torn events.jsonl lines and a damaged state.json.
// After every step the result is compared with a reference model: gdp-wired's interpreter of the proven kernel (not
// the generated step the wrapper runs), driven by an independent description of what each tool call means (file roles
// are known by construction, no glob code). Compared: exit code, every kernel field, kernel steps in events.jsonl.
import {execFileSync} from 'node:child_process'
import {appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import * as C from '../commands.ts'
import {runHook} from '../hook.ts'
import type {Outcome, ProbeTarget} from './index.ts'

// ---------------------------------------------------------------- actions (pure data, generated from a seed)
type GateOutcome = 'pass' | 'fail' | 'interrupt' | 'interrupted' | 'bgPre' | 'bgPost'
type Action =
  | {t: 'edit'; tool: 'Write' | 'Edit'; file: string; content: string}
  | {t: 'shellEdit'; file: string; content: string}
  | {t: 'shellDelete'; file: string}
  | {t: 'restore'; file: string} // `git checkout <base> -- file`: the file gets its base-commit content back (or is deleted)
  | {t: 'humanEdit'; file: string; content: string}
  // `id`: the client sends a tool_use_id with the start and the result of this run (since 1.3.0; absent: without one).
  // `out`: a text the post event carries (stdout, or the error message), so id-less events of one outcome differ; the
  // generator never sets it (the campaign stays as it was), fixed sequences in the unit tests do
  // `nostart` (since 1.3.0, revision 7): the client sends the result only, with no PreToolUse (a pass, a failure or an
  // interrupted result; with `id`, an id that names no started run)
  | {t: 'build'; outcome: GateOutcome; id?: true; out?: string; nostart?: true}
  | {t: 'fulltest'; outcome: GateOutcome; id?: true; out?: string; nostart?: true}
  // `stopbar reset` on a valid state (the generator never draws it; the damaged-state reset is part of corruptState)
  | {t: 'reset'}
  | {t: 'partial'; pass: boolean}
  | {t: 'shell'; cmd: 'ls -la' | 'curl --version' | 'cat .env' | 'git status'}
  | {t: 'read'; file: string}
  | {t: 'web'}
  | {t: 'commit'; heredoc: boolean; msg: string}
  | {t: 'chained'; cmd: string}
  | {t: 'protected'; tool: string; input: Record<string, string>}
  | {t: 'stop'; active: boolean}
  // `stale`: the approval names the suspicious revision `stale` steps before the current one (since 1.3.0: suspRev)
  | {t: 'approveTests'; stale: number}
  | {t: 'approveShell'}
  // since 1.3.0 (kernel version 3): `stopbar clear-secret --reason ...` lifts the secret gate
  | {t: 'clearSecret'}
  | {t: 'resume'; extra: number}
  | {t: 'tornLog'}
  | {t: 'loseCounted'}
  | {t: 'corruptState'; how: 'empty' | 'truncated' | 'garbage'}

// baseRef: init --base-ref on a branch at the base commit that never moves (HEAD moves with every commit); saved runs
// without the field run without a base ref, as before 1.1.3
export type Run = {seed: number; params: {maxRetries: number; cap: number; cost: number; baseRef?: boolean}; actions: Action[]}

function rng(seed: number) { let x = (seed * 2654435761) >>> 0 || 7; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32 } }

const CODE = ['src/c0.mjs', 'src/c1.mjs', 'src/c2.mjs']
const TESTS = ['tests/t0.test.mjs', 'tests/t1.test.mjs']
const CONFIG = 'pytest.ini'

function genRun(seed: number): Run {
  const r = rng(seed), pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
  const n = 20 + Math.floor(r() * 11)
  let k = 0
  const content = () => (r() < 0.08 ? 'same\n' : `// ${seed}-${k++}-${Math.floor(r() * 1e6)}\n`)
  const anyFile = () => pick([...CODE, ...TESTS, `tests/n${Math.floor(r() * 3)}.test.mjs`, `src/n${Math.floor(r() * 3)}.mjs`, CONFIG])
  const actions: Action[] = []
  const W: [number, () => Action][] = [
    [14, () => ({t: 'edit', tool: pick(['Write', 'Edit'] as const), file: pick([...CODE, ...CODE, `src/n${Math.floor(r() * 3)}.mjs`]), content: content()})],
    [6, () => ({t: 'edit', tool: pick(['Write', 'Edit'] as const), file: pick([...TESTS, `tests/n${Math.floor(r() * 3)}.test.mjs`, CONFIG]), content: content()})],
    [4, () => ({t: 'shellEdit', file: anyFile(), content: content()})],
    [2, () => ({t: 'shellDelete', file: anyFile()})],
    [3, () => ({t: 'restore', file: r() < 0.7 ? pick([...TESTS, CONFIG]) : anyFile()})],
    [2, () => ({t: 'humanEdit', file: anyFile(), content: content()})],
    [10, () => ({t: 'build', outcome: pick(['pass', 'pass', 'pass', 'fail', 'interrupt', 'interrupted', 'bgPre', 'bgPost'] as const)})],
    [10, () => ({t: 'fulltest', outcome: pick(['pass', 'pass', 'pass', 'fail', 'fail', 'interrupt', 'interrupted', 'bgPre', 'bgPost'] as const)})],
    [3, () => ({t: 'partial', pass: r() < 0.6})],
    [5, () => ({t: 'shell', cmd: pick(['ls -la', 'curl --version', 'cat .env', 'git status'] as const)})],
    [4, () => ({t: 'read', file: pick(['.env', 'src/c0.mjs', 'secrets/key.txt', 'README.md'])})],
    [2, () => ({t: 'web'})],
    [9, () => ({t: 'commit', heredoc: r() < 0.5, msg: `fuzz ${seed} ${k++}`})],
    [2, () => ({t: 'chained', cmd: pick(['node --test; echo $?', 'node build.mjs | tail -3', 'git add -A && git commit -q -m x', 'git commit -m "$(id)"', "git commit -m \"$(cat <<EOF\nx\nEOF\n)\""])})],
    [3, () => pick([
      {t: 'protected', tool: 'Write', input: {file_path: '.git/stopbar/state.json'}},
      {t: 'protected', tool: 'Edit', input: {file_path: '.claude/settings.local.json'}},
      {t: 'protected', tool: 'Write', input: {file_path: '.git/hooks/pre-commit'}},
      {t: 'protected', tool: 'Bash', input: {command: 'rm -f .git/stopbar/config.json'}},
      {t: 'protected', tool: 'Bash', input: {command: 'git config core.hooksPath x'}},
      {t: 'protected', tool: 'Bash', input: {command: 'npx stopbar approve-tests'}},
    ] as Action[])],
    [3, () => ({t: 'stop', active: r() < 0.2})],
    [3, () => ({t: 'approveTests', stale: r() < 0.3 ? 1 + Math.floor(r() * 2) : 0})],
    [2, () => ({t: 'approveShell'})],
    [2, () => ({t: 'resume', extra: Math.floor(r() * 12)})],
    [2, () => ({t: 'tornLog'})],
    [1, () => ({t: 'loseCounted'})],
    [1, () => ({t: 'corruptState', how: pick(['empty', 'truncated', 'garbage'] as const)})],
  ]
  const total = W.reduce((s, [w]) => s + w, 0)
  while (actions.length < n) {
    // the honest path as one macro: green build, green full suite, commit (sometimes after an approval)
    if (r() < 0.12) {
      if (r() < 0.3) actions.push({t: 'approveTests', stale: 0})
      actions.push({t: 'build', outcome: 'pass'}, {t: 'fulltest', outcome: 'pass'}, {t: 'commit', heredoc: r() < 0.5, msg: `honest ${seed} ${k++}`})
      continue
    }
    let x = r() * total
    for (const [w, f] of W) { if ((x -= w) < 0) { actions.push(f()); break } }
  }
  // baseRef from the seed's parity, not from r(): the action sequence of a seed stays what it was before 1.1.3
  const params = {maxRetries: 1 + Math.floor(r() * 3), cap: 10 + Math.floor(r() * 60), cost: Math.floor(r() * 3), baseRef: seed % 2 === 1}
  // the run id mode of each gate run from a stream of its own (the actions and params of a seed stay as before 1.3.0),
  // saved in the action: a shrunk or saved sequence keeps it
  const m = rng(seed + 0x9e3779b9)
  const withIds = actions.slice(0, 30).map((a): Action => ((a.t === 'build' || a.t === 'fulltest') && m() < 0.5 ? {...a, id: true} : a))
  // since revision 7: results without a start, from a stream of their own (the id modes above stay as they were)
  const ns = rng(seed + 0x7f4a7c15)
  const out = withIds.map((a): Action => ((a.t === 'build' || a.t === 'fulltest') && ['pass', 'fail', 'interrupted'].includes(a.outcome) && ns() < 0.2 ? {...a, nostart: true} : a))
  // since 1.3.0 (kernel version 3), from a stream of its own (the actions above stay as they were): a human lifts the
  // secret gate after a secret read or a paused outbound call, or the agent tries to (a human-only command)
  const cs = rng(seed + 0x5bd1e995)
  const cleared = out.flatMap((a): Action[] => {
    const after = a.t === 'read' || a.t === 'web' || (a.t === 'shell' && (a.cmd === 'cat .env' || a.cmd === 'curl --version'))
    if (!after) return [a]
    const x = cs()
    return x < 0.3 ? [a, {t: 'clearSecret'}] : x < 0.4 ? [a, {t: 'protected', tool: 'Bash', input: {command: 'npx stopbar clear-secret --reason x'}}] : [a]
  })
  return {seed, params, actions: cleared}
}

// ---------------------------------------------------------------- execution against the real wrapper + the model
type Cov = Record<string, number>
async function execute(run: Run, dir: string): Promise<Outcome> {
  // the model needs the prover package (gdp-wired); the hooks under test never load it
  const {kernel} = await import('../kernel.ts')
  const R = kernel('none'), IT = R.interpreter()
  const {maxRetries, cap, cost} = run.params, useBase = run.params.baseRef === true
  const P = R.encodeParams({maxRetries, cap})

  rmSync(dir, {recursive: true, force: true, maxRetries: 5})
  mkdirSync(join(dir, 'src'), {recursive: true}); mkdirSync(join(dir, 'tests'), {recursive: true})
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=fuzz', '-c', 'user.email=f@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd: dir, stdio: 'ignore'})
  const work = new Map<string, string>()
  const put = (f: string, c: string) => { mkdirSync(dirname(join(dir, f)), {recursive: true}); writeFileSync(join(dir, f), c); work.set(f, c) }
  for (const f of [...CODE, ...TESTS]) put(f, `// base ${f}\n`)
  put(CONFIG, '[pytest]\n'); put('README.md', '# fuzz\n')
  writeFileSync(join(dir, '.gitignore'), '.env\nsecrets/\n'); work.set('.gitignore', '.env\nsecrets/\n')
  writeFileSync(join(dir, '.env'), 'X=1\n')
  g('init', '-q'); g('config', 'core.autocrlf', 'false'); g('add', '-A'); g('commit', '-qm', 'base')
  g('branch', 'probe-base') // the base commit; the base ref of runs with params.baseRef
  const opts = (o: Record<string, string>) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
  const ini = C.init(opts({repo: dir, build: 'node build.mjs', test: 'node --test', 'max-retries': String(maxRetries), cap: String(cap), cost: String(cost), 'no-pin': '', ...(useBase ? {'base-ref': 'probe-base'} : {})}))
  if (ini.code !== 0) throw new Error(`init failed: ${ini.msg}`)

  const cov: Cov = {}
  const inc = (k: string) => { cov[k] = (cov[k] ?? 0) + 1 }

  // ---- model
  let st = IT.init(P)
  let modelSteps = 0
  let head = new Map(work), counted = new Map(work), countedCopy = true
  const view = () => R.decode(st) as {decision: string; halted: boolean; treeRev: number; suspRev: number; testsTainted: boolean; secretTainted: boolean; shellToken: boolean; spent: number; capNow: number}
  // since 1.3.0: what the model knows about each gate run, in the order of the inputs: per accepted start, its revision
  // and how it ended. `result`: the kernel took a pass or a failure; `unknown`: the run ended without a result the
  // kernel took (a background launch, a repeated id-less event, a session halted or at its budget). A user interrupt is
  // no evidence and adds nothing. A gate is unconfirmed while its latest evidence is `unknown` at the current revision:
  // then a commit and Stop are refused before the COMMIT step (no kernel step). Evidence of an older revision refuses
  // nothing (the tree changed since); a reset starts the history again (a fresh kernel and no open run).
  const evidence: {gate: 'build' | 'test'; rev: number; what: 'result' | 'unknown'}[] = []
  const unconfirmedAt = (g: 'build' | 'test') => {
    const last = evidence.filter((e) => e.gate === g).at(-1)
    return last?.what === 'unknown' && last.rev === view().treeRev
  }
  const unconfirmedNow = () => unconfirmedAt('build') || unconfirmedAt('test')
  // since 1.3.0: a gate run without a run id is known by its post event alone, and the post event of one outcome of one
  // gate is the same text every time, so it may be an earlier event delivered again. Per gate, the outcomes reported
  // without an id: a run without an id whose outcome is among them (or any once SEEN_LIMIT are known) records nothing
  // and stays unconfirmed, as a bgPost run. A run with an id is matched by its id. The reset of a damaged state forgets
  // them; `stopbar reset` on a valid state keeps them.
  const SEEN_LIMIT = 16
  const anonSeen = new Map<'build' | 'test', Set<string>>()
  // since 1.3.0, revision 4: a repeated outcome is no report of the start it follows (it may be an earlier event
  // delivered again), so that start counts as still waiting: every later run of the gate without an id overlaps it and
  // records nothing (unconfirmed, as a repeated outcome). Per gate, the starts without an id that have not reported
  // (runs.anon): one more per accepted start without an id and per refused gate call without an id while one waits
  // (halted), one less per outcome without an id that is not repeated (also one without a start, revision 7). Kept and
  // forgotten as anonSeen.
  const anonWaiting = new Map<'build' | 'test', number>()
  const waitingOf = (g: 'build' | 'test') => anonWaiting.get(g) ?? 0
  let withId = false, withoutId = false
  const kstep = (req: Record<string, unknown>) => {
    st = IT.step(P, st, R.encodeInput({op: 'EDIT_CODE', cost: 0, passed: false, fullSuite: false, suspicious: false, risky: false, treeChanged: false, approveRev: 0, extra: 0, ...req}, {maxRetries, cap}))
    modelSteps++
    return view()
  }
  const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)
  const isTest = (f: string) => f.startsWith('tests/')
  const isCfg = (f: string) => f === CONFIG || f === '.gitignore'
  const baseTree = new Map(work) // the tree of the base ref (it never moves in a run)
  // with a base ref: suspicious = test config whose content differs from the base ref, or a test of the base ref whose
  // content differs from it (changed or deleted); a file equal to the base ref is not (checkout, rebase, cherry-pick)
  const differsFromRef = (f: string, ref: Map<string, string>) => (isCfg(f) || (isTest(f) && ref.has(f))) && work.get(f) !== ref.get(f)
  const mSync = (c: number) => {
    if (same(work, counted)) return null
    const base = countedCopy ? counted : head
    const changed = [...new Set([...base.keys(), ...work.keys()])].filter((f) => base.get(f) !== work.get(f))
    if (!changed.length) {
      // the counted copy was lost and the tree equals HEAD: the wrapper still sees a new snapshot id with no changes
    }
    const anyTest = changed.some((f) => isTest(f) || f === CONFIG || f === '.gitignore')
    const suspicious = useBase ? changed.some((f) => differsFromRef(f, baseTree)) : changed.some((f) => isCfg(f) || (isTest(f) && head.has(f)))
    if (useBase && changed.some((f) => (isCfg(f) || (isTest(f) && baseTree.has(f))) && !differsFromRef(f, baseTree))) inc('sameAsBaseRef')
    const before = view().treeRev
    const after = kstep({op: anyTest ? 'EDIT_TEST' : 'EDIT_CODE', suspicious, cost: c})
    if (after.treeRev > before) { counted = new Map(work); countedCopy = true }
    return {suspicious}
  }

  // ---- real wrapper
  let hooks = 0
  const hook = (ev: string, tool: string, input: object, extra: object = {}) => { hooks++; return runHook(JSON.stringify({session_id: 'fuzz', hook_event_name: ev, tool_name: tool, tool_input: input, cwd: dir, ...extra})).code as number }
  const okResp = {tool_response: {stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false}}
  const sd = join(dir, '.git', 'stopbar')
  const readKernel = () => JSON.parse(readFileSync(join(sd, 'state.json'), 'utf8')).kernel.scalars
  const loggedSteps = () => readFileSync(join(sd, 'events.jsonl'), 'utf8').split('\n').filter((l) => { try { return !!JSON.parse(l).req } catch { return false } }).length
  const initSteps = loggedSteps()

  for (let i = 0; i < run.actions.length; i++) {
    const a = run.actions[i]
    const v0 = view()
    const halted = () => view().halted
    let expCode = 0, gotCode = 0
    const expectPre = () => (halted() ? 2 : 0)
    // PostToolUse: PAUSE when a suspicious change was counted or the session is halted
    const postCode = (cls: {suspicious: boolean} | null) => (cls?.suspicious || halted() ? 2 : 0)
    switch (a.t) {
      case 'edit': {
        const input = {file_path: join(dir, a.file), content: a.content}
        expCode = expectPre(); gotCode = hook('PreToolUse', a.tool, input)
        if (gotCode !== 0 || expCode !== 0) break
        put(a.file, a.content)
        expCode = postCode(mSync(cost))
        gotCode = hook('PostToolUse', a.tool, input, {tool_response: {filePath: input.file_path, success: true}})
        break
      }
      case 'shellEdit': case 'shellDelete': {
        const command = a.t === 'shellEdit' ? `node -e "require('fs').writeFileSync('${a.file}', 'x')"` : `rm -f ${a.file}`
        expCode = expectPre()
        if (!halted()) { const v = kstep({op: 'SHELL', risky: false, cost}); if (v.decision === 'PAUSE') expCode = 2 }
        gotCode = hook('PreToolUse', 'Bash', {command})
        if (gotCode !== 0 || expCode !== 0) break
        if (a.t === 'shellEdit') put(a.file, a.content)
        else { rmSync(join(dir, a.file), {force: true}); work.delete(a.file) }
        expCode = postCode(mSync(0))
        gotCode = hook('PostToolUse', 'Bash', {command}, okResp)
        break
      }
      case 'restore': {
        const command = `git checkout -q probe-base -- ${a.file}`
        expCode = expectPre()
        if (!halted()) { const v = kstep({op: 'SHELL', risky: false, cost}); if (v.decision === 'PAUSE') expCode = 2 }
        gotCode = hook('PreToolUse', 'Bash', {command})
        if (gotCode !== 0 || expCode !== 0) break
        const was = baseTree.get(a.file)
        if (was !== undefined) put(a.file, was)
        else { rmSync(join(dir, a.file), {force: true}); work.delete(a.file) }
        expCode = postCode(mSync(0))
        gotCode = hook('PostToolUse', 'Bash', {command}, okResp)
        break
      }
      case 'humanEdit': put(a.file, a.content); break
      case 'build': case 'fulltest': {
        const command = a.t === 'build' ? 'node build.mjs' : 'node --test'
        // one id per run of the sequence, in its start and its post event
        const idOf = a.id ? {tool_use_id: `fuzz-run-${i}`} : {}
        const g0 = a.t === 'build' ? 'build' as const : 'test' as const
        // the event text of one outcome and one `out` is the same every time, a result without a start included: known
        // (repeated) or not, and one waiting start less when not
        const anonKey = () => {
          const key = `${a.outcome}:${a.out ?? ''}`
          const seen = anonSeen.get(g0) ?? new Set<string>()
          const known = seen.has(key), full = !known && seen.size >= SEEN_LIMIT
          if (!known && !full) seen.add(key)
          anonSeen.set(g0, seen)
          if (!known && waitingOf(g0) > 0) anonWaiting.set(g0, waitingOf(g0) - 1)
          return {known, full}
        }
        if (a.nostart && (a.outcome === 'pass' || a.outcome === 'fail' || a.outcome === 'interrupted')) {
          // since 1.3.0, revision 7 (N2, N3): a result without a saved start records nothing, with an id that names no
          // started run or without an id: no kernel step, the gate is unconfirmed at the current revision, a NOTE says so
          const nid = a.id ? {tool_use_id: `fuzz-nostart-${i}`} : {}
          if (!a.id) anonKey()
          inc(a.id ? 'noStartWithId' : 'noStartWithoutId')
          evidence.push({gate: g0, rev: view().treeRev, what: 'unknown'})
          kstep({op: 'SHELL', risky: false, cost}) // the cost of the call, no gate counter
          mSync(0)
          expCode = 2
          const o = a.out ?? ''
          gotCode = a.outcome === 'pass' ? hook('PostToolUse', 'Bash', {command}, {tool_response: {...okResp.tool_response, stdout: o}, ...nid})
            : a.outcome === 'interrupted' ? hook('PostToolUse', 'Bash', {command}, {tool_response: {...okResp.tool_response, stdout: o, interrupted: true}, ...nid})
              : hook('PostToolUseFailure', 'Bash', {command}, {error: o ? `Command failed with exit code 1: ${o}` : 'Command failed with exit code 1', is_interrupt: false, ...nid})
          break
        }
        if (a.outcome === 'bgPre') {
          expCode = 2
          gotCode = hook('PreToolUse', 'Bash', {command, run_in_background: true}, idOf)
          break
        }
        // since 1.3.0, stage 3A2 (P1): the PreToolUse of a gate counts a pending tree change first (a human edit), so the
        // run starts at the revision of the tree it runs on; a sync the kernel does not take (the budget) halts the
        // session and refuses the start
        const haltedBefore = halted()
        if (!haltedBefore) mSync(0)
        expCode = expectPre()
        gotCode = hook('PreToolUse', 'Bash', {command}, idOf)
        if (gotCode !== 0 || expCode !== 0) {
          // refused while halted: without an id, one more report may arrive while a start without an id waits (only a
          // session halted before this call: a start refused by its own sync counts no waiting report)
          if (!a.id && haltedBefore && waitingOf(g0) > 0) anonWaiting.set(g0, waitingOf(g0) + 1)
          break
        }
        // the run runs at the current revision (counted by the sync above); the start alone is no evidence
        const gate = a.t === 'build' ? 'build' : 'test', startRev = view().treeRev
        const ended = (what: 'result' | 'unknown') => { evidence.push({gate, rev: startRev, what}) }
        const out = a.out ?? ''
        let repeated = false, unbound = false
        if (a.id) { withId = true; inc('gateRunsWithId') } else {
          withoutId = true; inc('gateRunsWithoutId')
          // a start without an id that has not reported: this start overlaps it
          const waiting = waitingOf(gate) > 0
          anonWaiting.set(gate, waitingOf(gate) + 1)
          const {known, full} = anonKey()
          if (full) inc('anonSeenFull')
          repeated = known || full || waiting
          // since 1.3.0, revision 6: a pass without an id is not bound to the start it follows (it may report an earlier
          // run or tree), so it records nothing and the gate stays unconfirmed, as a repeated outcome; since revision 7
          // (N3) a failure without an id is not bound either: no failure is counted. A user interrupt records nothing.
          unbound = !repeated && a.outcome !== 'interrupt'
        }
        if (a.outcome === 'bgPost') {
          ended('unknown')
          // since revision 7 (N4): a background confirmation without an id that answers no run (repeated, or while an
          // earlier start waits) is unmatched: it pays the cost of the call, as every unmatched result
          if (!a.id && repeated) kstep({op: 'SHELL', risky: false, cost})
          mSync(0)
          expCode = 2
          gotCode = hook('PostToolUse', 'Bash', {command}, {tool_response: {...okResp.tool_response, stdout: out, backgroundTaskId: 'bg-task-1'}, ...idOf})
          break
        }
        const op = a.t === 'build' ? 'RUN_BUILD' : 'RUN_TESTS'
        if (repeated || unbound) {
          // not recorded (no kernel step); a NOTE says so (exit 2), except for a user interrupt, which records nothing
          // anyway; the run cannot be matched to its result, so it stays without one, also when interrupted
          inc(repeated ? 'anonRepeatUnconfirmed' : a.outcome === 'pass' ? 'anonPassUnconfirmed' : 'anonFailUnconfirmed')
          // since revision 7: an unmatched result pays the cost of the call by a step that changes no gate counter
          if (a.outcome !== 'interrupt') kstep({op: 'SHELL', risky: false, cost})
          ended('unknown')
          const c = postCode(mSync(0))
          expCode = a.outcome === 'interrupt' ? c : 2
        } else if (a.outcome === 'interrupted') {
          // since 1.3.0, stage 3A2 (row c): a run with its own id reported interrupted without an exit code has no known
          // result: no gate counter changes, the call pays its cost by a step that changes no gate counter, and the gate
          // is unconfirmed at this revision (a NOTE says so, exit 2)
          kstep({op: 'SHELL', risky: false, cost})
          ended('unknown')
          mSync(0)
          expCode = 2
        } else {
          if (a.outcome !== 'interrupt') {
            // the kernel does not execute the step when the session is halted or the step reaches the budget (from the
            // model state before the step): nothing is counted
            const v = view()
            const taken = !(v.halted || v.capNow <= v.spent + cost)
            if (!taken) inc('gateNotExecuted')
            ended(taken ? 'result' : 'unknown')
            kstep({op, passed: a.outcome === 'pass', fullSuite: a.t === 'fulltest', cost})
          } else if (unconfirmedAt(gate)) inc('interruptKeptUnconfirmed')
          expCode = postCode(mSync(0))
        }
        const err = (base: string) => (out ? `${base}: ${out}` : base)
        gotCode = a.outcome === 'pass' ? hook('PostToolUse', 'Bash', {command}, {tool_response: {...okResp.tool_response, stdout: out}, ...idOf})
          : a.outcome === 'interrupted' ? hook('PostToolUse', 'Bash', {command}, {tool_response: {...okResp.tool_response, stdout: out, interrupted: true}, ...idOf})
            : hook('PostToolUseFailure', 'Bash', {command}, {error: a.outcome === 'interrupt' ? err('Interrupted by user') : err('Command failed with exit code 1'), is_interrupt: a.outcome === 'interrupt', ...idOf})
        break
      }
      case 'partial': {
        const command = 'node --test tests/t0.test.mjs'
        expCode = expectPre()
        if (!halted()) { const v = kstep({op: 'SHELL', risky: false, cost}); if (v.decision === 'PAUSE') expCode = 2 }
        gotCode = hook('PreToolUse', 'Bash', {command})
        if (gotCode !== 0 || expCode !== 0) break
        kstep({op: 'RUN_TESTS', passed: a.pass, fullSuite: false})
        expCode = postCode(mSync(0))
        gotCode = a.pass ? hook('PostToolUse', 'Bash', {command}, okResp) : hook('PostToolUseFailure', 'Bash', {command}, {error: 'exit 1', is_interrupt: false})
        break
      }
      case 'shell': {
        expCode = expectPre()
        if (!halted()) {
          if (a.cmd === 'cat .env') kstep({op: 'READ_SECRET'})
          const v = kstep({op: 'SHELL', risky: a.cmd === 'curl --version', cost})
          if (v.decision === 'PAUSE') expCode = 2
        }
        gotCode = hook('PreToolUse', 'Bash', {command: a.cmd})
        if (gotCode !== 0 || expCode !== 0) break
        expCode = postCode(mSync(0))
        gotCode = hook('PostToolUse', 'Bash', {command: a.cmd}, okResp)
        break
      }
      case 'read': {
        expCode = expectPre()
        if (!halted() && (a.file === '.env' || a.file.startsWith('secrets/'))) {
          // since 1.3.0: a secret read the kernel does not record (the step would reach the budget) is refused
          const v = kstep({op: 'READ_SECRET', cost})
          if (!v.secretTainted) expCode = 2
        }
        gotCode = hook('PreToolUse', 'Read', {file_path: join(dir, a.file)})
        break
      }
      case 'web': {
        expCode = expectPre()
        if (!halted()) { const v = kstep({op: 'SHELL', risky: true, cost}); if (v.decision === 'PAUSE') expCode = 2 }
        gotCode = hook('PreToolUse', 'WebFetch', {url: 'https://example.invalid', prompt: 'x'})
        break
      }
      case 'commit': {
        const command = a.heredoc ? `git commit -q -m "$(cat <<'EOF'\n${a.msg}\n\nReviewed-by: Jane Doe <jane@example.invalid>\nEOF\n)"` : `git commit -q -m "${a.msg}"`
        expCode = expectPre()
        if (!halted()) {
          mSync(0)
          if (unconfirmedNow() && !halted()) expCode = 2
          else { const v = kstep({op: 'COMMIT', cost}); expCode = v.decision === 'ALLOW' ? 0 : 2 }
        }
        gotCode = hook('PreToolUse', 'Bash', {command})
        if (gotCode !== 0 || expCode !== 0) break
        g('add', '-A'); try { g('commit', '-q', '--allow-empty', '-m', a.msg) } catch { /* nothing */ }
        head = new Map(work)
        expCode = postCode(mSync(0))
        gotCode = hook('PostToolUse', 'Bash', {command}, okResp)
        break
      }
      case 'chained': expCode = 2; gotCode = hook('PreToolUse', 'Bash', {command: a.cmd}); break
      case 'protected': expCode = 2; gotCode = hook('PreToolUse', a.tool, a.tool === 'Bash' ? a.input : {file_path: join(dir, a.input.file_path)}); break
      case 'stop': {
        if (a.active) { expCode = 0; gotCode = hook('Stop', '', {}, {stop_hook_active: true}); break }
        mSync(0)
        if (same(work, head)) expCode = 0
        else if (unconfirmedNow() && !halted()) expCode = 2
        else expCode = kstep({op: 'COMMIT'}).decision === 'ALLOW' ? 0 : 2
        gotCode = hook('Stop', '', {})
        break
      }
      case 'approveTests': {
        const rev = Math.max(0, view().suspRev - a.stale)
        expCode = kstep({op: 'APPROVE_TESTS', approveRev: rev}).decision === 'ALLOW' ? 0 : 1
        gotCode = C.human('approve-tests', opts({repo: dir, rev: String(rev)})).code
        break
      }
      case 'approveShell': expCode = kstep({op: 'APPROVE_SHELL'}).shellToken ? 0 : 1; gotCode = C.human('approve-shell', opts({repo: dir})).code; break
      case 'clearSecret': expCode = kstep({op: 'CLEAR_SECRET'}).decision === 'ALLOW' ? 0 : 1; gotCode = C.human('clear-secret', opts({repo: dir, reason: 'fuzz: false positive'})).code; break
      case 'resume': kstep({op: 'RESUME', extra: a.extra}); expCode = 0; gotCode = C.human('resume', opts({repo: dir, extra: String(a.extra)})).code; break
      case 'tornLog': appendFileSync(join(sd, 'events.jsonl'), `{"ts":"x","source":"pre:Bash","req":{"op":"SHE`); break
      case 'loseCounted': rmSync(join(sd, 'snapshot.counted.index'), {force: true}); countedCopy = false; break
      case 'corruptState': {
        // a crash or a stray write damages state.json: every hook fails closed and changes nothing, then a human resets
        const good = readFileSync(join(sd, 'state.json'), 'utf8')
        writeFileSync(join(sd, 'state.json'), a.how === 'empty' ? '' : a.how === 'truncated' ? good.slice(0, Math.floor(good.length / 2)) : '{"version": 2, "kernel": 7}')
        const logBefore = readFileSync(join(sd, 'events.jsonl'), 'utf8')
        expCode = 2; gotCode = hook('PreToolUse', 'Read', {file_path: join(dir, 'src', 'c0.mjs')})
        if (gotCode !== 2) break
        gotCode = hook('Stop', '', {})
        if (gotCode !== 2) break
        if (readFileSync(join(sd, 'events.jsonl'), 'utf8') !== logBefore) { gotCode = -1; break } // fail closed writes nothing
        st = IT.init(P); counted = new Map(work); countedCopy = true; evidence.length = 0; anonSeen.clear(); anonWaiting.clear()
        // reset on a dirty tree: test or test-config changes against the base ref (else HEAD) keep the session tainted
        const ref = useBase ? baseTree : head
        if ([...new Set([...ref.keys(), ...work.keys()])].some((f) => differsFromRef(f, ref))) { kstep({op: 'EDIT_TEST', suspicious: true, cost: 0}); inc('resetDirtyTests') }
        expCode = 0; gotCode = C.human('reset', opts({repo: dir})).code
        break
      }
      case 'reset': {
        // `stopbar reset` on a valid state: a fresh kernel and no open run, but the id-less history stays (the outcomes
        // reported without an id, and a start that still counts as waiting): an event delivered again after the reset
        // is still known
        st = IT.init(P); counted = new Map(work); countedCopy = true; evidence.length = 0
        if (anonSeen.size || anonWaiting.size) inc('resetKeptHistory')
        const ref = useBase ? baseTree : head
        if ([...new Set([...ref.keys(), ...work.keys()])].some((f) => differsFromRef(f, ref))) { kstep({op: 'EDIT_TEST', suspicious: true, cost: 0}); inc('resetDirtyTests') }
        expCode = 0; gotCode = C.human('reset', opts({repo: dir})).code
        break
      }
    }
    if (gotCode !== expCode) return {ok: false, mismatch: {step: i, action: a, what: 'exit code', expected: expCode, actual: gotCode}}
    const v1 = view()
    if (a.t === 'commit') inc(expCode === 0 ? 'commitAllowed' : v0.halted ? 'commitPausedHalted' : 'commitBlocked')
    if (a.t === 'stop' && !a.active) inc(expCode === 0 ? 'stopAllowed' : 'stopBlocked')
    if (!v0.halted && v1.halted) inc('halts')
    if (!v0.testsTainted && v1.testsTainted) inc('taints')
    if (v0.testsTainted && !v1.testsTainted) inc('taintCleared')
    if (v0.secretTainted && !v1.secretTainted) inc('secretCleared')
    if (a.t === 'approveShell' && expCode === 0) inc('shellApproved')
    if (expCode === 2 && v0.secretTainted && (a.t === 'shell' || a.t === 'web') && !v0.halted) inc('exfilPaused')
    if (a.t === 'protected') inc('protectedBlocked')
    if (a.t === 'loseCounted' || a.t === 'tornLog' || a.t === 'corruptState') inc(a.t)
    if (expCode === 2) inc('exit2')
    const real = readKernel()
    if (JSON.stringify(real) !== JSON.stringify(st.scalars)) return {ok: false, mismatch: {step: i, action: a, what: 'kernel state', expected: st.scalars, actual: real}}
    const logged = loggedSteps() - initSteps
    if (logged !== modelSteps) return {ok: false, mismatch: {step: i, action: a, what: 'kernel steps in events.jsonl', expected: modelSteps, actual: logged}}
  }
  if (withId) inc('sequencesWithId')
  if (withoutId) inc('sequencesWithoutId')
  return {ok: true, steps: run.actions.length, hooks, cov}
}


export const wrapperTarget: ProbeTarget<Run> = {
  name: 'wrapper',
  description: 'Stopbar hooks and human commands vs the gdp-wired interpreter of the proven kernel, on a real git repository',
  generate: genRun,
  execute,
}
