// A counted build or full test run and its result on disk (1.3.0). The result of a gate run, and the counter of failed
// runs, must survive an error in a later operation of the same hook call (tree sync, event log), and a result whose
// write failed must not leave an older pass able to allow a commit. Faults are injected here only: the builtin fs and
// child_process functions are replaced for one call (module.syncBuiltinESMExports), never through a product switch.
// Every verdict is read again from disk by a new process (`stopbar status --json`, `attest`, `git-hook pre-commit`,
// `hook`), as after a restart.
import assert from 'node:assert/strict'
import cp, {execFileSync, spawnSync} from 'node:child_process'
import fs, {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {init} from '../../dist/commands.js'
import {runEvent} from '../../dist/hook.js'
import {runGate} from '../../dist/run.js'
import {validateState} from '../../dist/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_MARK names a file it appends to (did it run?); GATE_NESTED is a hook
// payload it sends to the CLI while it runs (a second run of the gate started by the agent's client meanwhile)
const GATE = `import {appendFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
if (process.env.GATE_MARK) appendFileSync(process.env.GATE_MARK, process.argv[2] + '\\n')
if (process.env.GATE_NESTED) spawnSync(process.execPath, [process.env.GATE_CLI, 'hook'], {input: process.env.GATE_NESTED, encoding: 'utf8'})
process.exit(Number(process.env.GATE_EXIT ?? 0))
`
after(() => { rmSync(TMP, {recursive: true, force: true, maxRetries: 5}) })

type Opt = Record<string, string>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
let n = 0
function repo(extra: Opt = {}) {
  const d = join(TMP, `r${n++}`)
  rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), GATE); writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', ...extra}))
  assert.equal(r.code, 0, r.msg)
  // an uncommitted change, counted, so that Stop has something to judge
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  return d
}
const ev = (d: string, event: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: event, tool_name: tool, tool_input: input, cwd: d, ...extra})
const pre = (d: string, cmd: string, extra: object = {}) => ev(d, 'PreToolUse', 'Bash', {command: cmd}, extra)
const pass = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false}, ...extra})
const fail = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Command failed with exit code 1', is_interrupt: false, ...extra})
/** The agent runs a gate through its client: PreToolUse, then the post event. */
const gate = (d: string, cmd: string, ok: boolean, extra: object = {}) => { assert.equal(pre(d, cmd, extra).code, 0); return ok ? pass(d, cmd, extra) : fail(d, cmd, extra) }
function green(d: string) {
  gate(d, BUILD, true); gate(d, TEST, true)
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  const f = fresh(d)
  assert.ok(f.allowed, `green setup: ${JSON.stringify(f)}`)
  return f
}
const run = (d: string, which: 'build' | 'test', env: Record<string, string> = {}) => {
  const keep = {...process.env}
  Object.assign(process.env, env)
  try { return runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)}) } finally { for (const k of Object.keys(env)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k] } }
}

// ---------------------------------------------------------------- fresh reads (a new process each)
const cli = (d: string, args: string[], input?: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {cwd: d, input, encoding: 'utf8'})
  return {code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '')}
}
function fresh(d: string) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).out)
  const text = cli(d, ['status', '--repo', d]).out
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).out)
  const k = st.kernel
  // decisions last: they take a COMMIT step
  const gitHook = cli(d, ['git-hook', 'pre-commit', '--repo', d])
  const commit = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, cwd: d}))
  return {k, st, text, at: at.gates, gitHook: gitHook.code, commitCode: commit.code, commitMsg: commit.out,
    build: k.buildOkRev === k.treeRev, tests: k.testsOkRev === k.treeRev, allowed: gitHook.code === 0 && commit.code === 0 && at.gates.commitAllowedNow === true}
}
// one evidence line per checked outcome (shown by the spec and tap reporters): exit code of the gate process, exit code
// of the Stopbar call, its message, the gates and the commit decisions as a new process reads them
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
function note(label: string, proc: number, out: {code: number; msg?: string}, f: ReturnType<typeof fresh>) {
  const un = (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate).join(',')
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 120)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${un}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails} | git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status. */
function refused(f: ReturnType<typeof fresh>, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}

// ---------------------------------------------------------------- injected faults (this process only, one call)
type Fault = 'state-write' | 'sync' | 'timing'
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** Runs f with one kind of fault. `armed` decides per call (so a fault can start after the gate command finished). */
// the CommonJS objects behind the builtin modules, as writable records (the ESM bindings follow after a sync)
type Fn = (...a: unknown[]) => unknown
const FS = fs as unknown as Record<'renameSync' | 'writeSync', Fn>
const CP = cp as unknown as Record<'execFileSync' | 'spawnSync', Fn>
function withFault<T>(kind: Fault, f: () => T, armed: () => boolean = () => true): T {
  const orig = {renameSync: FS.renameSync, writeSync: FS.writeSync, execFileSync: CP.execFileSync}
  if (kind === 'state-write') {
    FS.renameSync = (...a) => { if (basename(String(a[1])) === 'state.json' && armed()) throw io('rename state.json'); return orig.renameSync(...a) }
  } else if (kind === 'timing') {
    FS.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes('"source":"hook-timing"') && armed()) throw io('append hook-timing'); return orig.writeSync(...a) }
  } else {
    CP.execFileSync = (...a) => {
      const args = Array.isArray(a[1]) ? a[1] as unknown[] : []
      if (a[0] === 'git' && args.includes('add') && args.includes('-A') && armed()) throw io('git add -A on the private index')
      return orig.execFileSync(...a)
    }
  }
  syncBuiltinESMExports()
  try { return f() } finally { FS.renameSync = orig.renameSync; FS.writeSync = orig.writeSync; CP.execFileSync = orig.execFileSync; syncBuiltinESMExports() }
}
/** A fault that starts once the gate command of `stopbar run` has finished (its spawnSync returned). */
function afterGate<T>(kind: Fault, f: () => T): T {
  let done = false
  const orig = CP.spawnSync
  CP.spawnSync = (...a) => { const r = orig(...a); done = true; return r }
  syncBuiltinESMExports()
  try { return withFault(kind, f, () => done) } finally { CP.spawnSync = orig; syncBuiltinESMExports() }
}
/** A fault from the n-th matching call on (n = 1: the first). */
const nth = (k: number) => { let i = 0; return () => ++i >= k }

// ---------------------------------------------------------------- case 1: a registered failure after a pass on the same tree
tcase('case 1: a failed full test run after a pass, then the tree sync fails: red, testFails + 1, commit refused', () => {
  const d = repo()
  const g0 = green(d)
  // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
  const out = withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'case1-test'}))
  assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
  const f = fresh(d)
  note('1 hook: tests fail, then sync fails', 1, out, f)
  assert.equal(f.tests, false, `testsOkRev ${f.k.testsOkRev} treeRev ${f.k.treeRev}`)
  assert.equal(f.k.testFails, g0.k.testFails + 1)
  assert.equal(f.at.fullTests, false)
  refused(f, 'failed tests')
  assert.match(f.commitMsg, /FULL test suite/)
})

tcase('case 1: a failed build after a pass, then the tree sync fails: red, buildFails + 1, commit refused', () => {
  const d = repo()
  const g0 = green(d)
  const out = withFault('sync', () => gate(d, BUILD, false, {tool_use_id: 'case1-build'}))
  assert.equal(out.code, 2)
  const f = fresh(d)
  note('1 hook: build fails, then sync fails', 1, out, f)
  assert.equal(f.build, false)
  assert.equal(f.k.buildFails, g0.k.buildFails + 1)
  assert.equal(f.at.build, false)
  refused(f, 'failed build')
})

tcase('case 1: each failed run with a later fault counts once toward maxRetries and halts at the limit', () => {
  const d = repo({'max-retries': '2'})
  green(d)
  // two runs, each with its own tool_use_id for its start and its result (two identical id-less events could be one
  // event delivered twice: gate-persist-rev3.test.ts)
  withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'retry-1'}))
  assert.equal(fresh(d).k.testFails, 1)
  const out = withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'retry-2'}))
  const f = fresh(d)
  note('1 hook: 2nd failure + sync fault, maxRetries 2', 1, out, f)
  assert.equal(f.k.testFails, 2); assert.equal(f.k.halted, true)
  refused(f, 'halted')
})

tcase('case 1: `stopbar run test` exits 1 and the tree sync after it fails: recorded as a failure, CLI keeps exit 1', () => {
  const d = repo()
  green(d)
  // the 1st git add is the sync before the run; the 2nd is the sync after the result
  const r = withFault('sync', () => run(d, 'test', {GATE_EXIT: '1'}), nth(2))
  assert.equal(r.code, 1, r.msg)
  assert.match(r.msg ?? '', /exited 1; recorded as a failure/)
  assert.match(r.msg ?? '', /FAIL-CLOSED|failed after/)
  const f = fresh(d)
  note('1 run test: exit 1, then sync fails', 1, r, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1)
  refused(f, 'run test failure')
})

// ---------------------------------------------------------------- case 2: the result write fails or the start is not saved
tcase('case 2: the write of a failed result fails: the run stays unconfirmed after a restart, the old pass allows nothing', () => {
  const d = repo()
  green(d)
  assert.equal(pre(d, TEST).code, 0)
  const out = withFault('state-write', () => fail(d, TEST))
  assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
  const f = fresh(d)
  note('2 hook: tests fail, state write fails', 1, out, f)
  refused(f, 'unsaved failure')
  assert.equal(f.at.fullTests, false)
  assert.deepEqual(f.st.unconfirmed?.map((u: {gate: string}) => u.gate), ['test'], JSON.stringify(f.st.unconfirmed))
  assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, /run test/)
  assert.match(f.text, /full tests +not confirmed/)
})

tcase('case 2: the write of a passing result fails: unconfirmed, the older pass of the same tree allows nothing', () => {
  const d = repo()
  green(d)
  const id = {tool_use_id: 'case2-pass'} // a pass the wrapper records (an id-less pass records nothing since revision 6)
  assert.equal(pre(d, BUILD, id).code, 0)
  const out = withFault('state-write', () => pass(d, BUILD, id))
  assert.equal(out.code, 2)
  const f = fresh(d)
  note('2 hook: build passes, state write fails', 0, out, f)
  refused(f, 'unsaved pass')
  assert.equal(f.at.build, false)
  assert.deepEqual(f.st.unconfirmed?.map((u: {gate: string}) => u.gate), ['build'])
  assert.match(f.commitMsg, /run build/)
})

tcase('case 2: Stop sees the unconfirmed run (stopGate block refuses, stopGate warn warns)', () => {
  for (const [extra, code, re] of [[{}, 2, /Not done[\s\S]*no saved result/], [{'stop-gate': 'warn'}, 0, /WARN[\s\S]*no saved result/]] as const) {
    const d = repo(extra)
    green(d)
    pre(d, TEST)
    withFault('state-write', () => fail(d, TEST))
    const s = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'Stop', cwd: d}))
    assert.equal(s.code, code, s.out); assert.match(s.out, re)
  }
})

tcase('case 2: `stopbar run test` whose result cannot be saved: CLI exit 2, "not saved", unconfirmed, commit refused', () => {
  for (const exit of ['0', '1']) {
    const d = repo()
    green(d)
    const r = afterGate('state-write', () => run(d, 'test', {GATE_EXIT: exit}))
    const f = fresh(d)
    note(`2 run test: exit ${exit}, state write fails`, Number(exit), r, f)
    refused(f, `run test exit ${exit} unsaved`)
    assert.equal(r.code, 2, r.msg)
    assert.match(r.msg ?? '', new RegExp(`exited ${exit}, but the result was not saved`))
    assert.doesNotMatch(r.msg ?? '', /recorded as/)
    assert.deepEqual(f.st.unconfirmed?.map((u: {gate: string}) => u.gate), ['test'])
  }
})

tcase('case 2: the start of a run cannot be saved: PreToolUse refuses the gate command, `stopbar run` does not start it', () => {
  const d = repo()
  green(d)
  const p = withFault('state-write', () => pre(d, TEST))
  assert.equal(p.code, 2, p.msg); assert.match(p.msg ?? '', /FAIL-CLOSED/)
  const mark = join(TMP, `mark-${n}`)
  const r = withFault('state-write', () => run(d, 'test', {GATE_MARK: mark}))
  assert.equal(r.code, 2, r.msg)
  assert.equal(existsSync(mark), false, 'the gate command did not run')
  // nothing was started, so the pass of this tree stands
  const f = fresh(d)
  note('2 hook: start not saved (PreToolUse)', -1, p, f)
  note('2 run test: start not saved (not spawned)', -1, r, f)
  assert.ok(f.allowed)
})

// ---------------------------------------------------------------- case 3: only the diagnostics entry fails
tcase('case 3: only the hook-timing entry fails after the result was saved: the result stands, CLI says so apart', () => {
  const d = repo()
  green(d)
  const r = afterGate('timing', () => run(d, 'test', {GATE_EXIT: '1'}))
  assert.equal(r.code, 1, r.msg)
  assert.match(r.msg ?? '', /recorded as a failure/); assert.match(r.msg ?? '', /hook-timing/)
  let f = fresh(d)
  note('3 run test: exit 1, hook-timing fails', 1, r, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1); assert.deepEqual(f.st.unconfirmed, [])
  refused(f, 'diag failure keeps the failure')
  const ok = afterGate('timing', () => run(d, 'test'))
  assert.equal(ok.code, 0, ok.msg)
  assert.match(ok.msg ?? '', /recorded as a pass/); assert.match(ok.msg ?? '', /WARN[\s\S]*hook-timing/)
  f = fresh(d)
  note('3 run test: exit 0, hook-timing fails', 0, ok, f)
  assert.equal(f.tests, true); assert.equal(f.k.testFails, 0)
  assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('case 3: a client post event whose hook-timing entry fails keeps the saved failure', () => {
  const d = repo()
  green(d)
  // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
  pre(d, TEST, {tool_use_id: 'case3-test'})
  const out = withFault('timing', () => fail(d, TEST, {tool_use_id: 'case3-test'}))
  assert.equal(out.code, 2)
  const f = fresh(d)
  note('3 hook: tests fail, hook-timing fails', 1, out, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1); assert.deepEqual(f.st.unconfirmed, [])
  refused(f, 'diag failure on a client post')
})

// ---------------------------------------------------------------- case 4: overlapping runs and late results
tcase('case 4: an older result never closes a newer run; a passing re-run restores the normal path', () => {
  const d = repo()
  green(d)
  const A = {tool_use_id: 'run-a'}, B = {tool_use_id: 'run-b'}, C = {tool_use_id: 'run-c'}
  assert.equal(pre(d, TEST, A).code, 0)
  assert.equal(pre(d, TEST, B).code, 0)
  fail(d, TEST, B)
  const late = pass(d, TEST, A) // the older run reports late: not recorded
  let f = fresh(d)
  note('4 hook: B fails, then older A passes late', 0, late, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1)
  refused(f, 'late older pass')
  // the older run reports while the newer one is still running: the newer one stays open
  pre(d, TEST, A); pre(d, TEST, B)
  const early = pass(d, TEST, A)
  f = fresh(d)
  note('4 hook: older A passes while B is open', 0, early, f)
  assert.deepEqual(f.st.unconfirmed?.map((u: {gate: string}) => u.gate), ['test'])
  refused(f, 'newer run still open')
  const rerun = gate(d, TEST, true, C)
  f = fresh(d)
  note('4 hook: re-run C passes', 0, rerun, f)
  assert.deepEqual(f.st.unconfirmed, []); assert.equal(f.tests, true); assert.equal(f.k.testFails, 0)
  assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('case 4: `stopbar run test` started before a newer run of the agent: its pass is not recorded; a re-run passes', () => {
  const d = repo()
  green(d)
  const nested = JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: TEST}, cwd: d})
  const r = run(d, 'test', {GATE_NESTED: nested, GATE_CLI: CLI})
  assert.notEqual(r.code, 0, r.msg); assert.match(r.msg ?? '', /not recorded/)
  let f = fresh(d)
  note('4 run test: superseded by a newer run', 0, r, f)
  assert.deepEqual(f.st.unconfirmed?.map((u: {gate: string}) => u.gate), ['test'])
  refused(f, 'superseded run')
  const ok = run(d, 'test')
  assert.equal(ok.code, 0, ok.msg)
  f = fresh(d)
  note('4 run test: re-run passes', 0, ok, f)
  assert.deepEqual(f.st.unconfirmed, []); assert.ok(f.allowed)
})

tcase('case 4: after an unsaved result a passing `stopbar run` of the current tree restores the normal path', () => {
  const d = repo()
  green(d)
  const bad = afterGate('state-write', () => run(d, 'build'))
  const f0 = fresh(d)
  note('4 run build: exit 0, state write fails', 0, bad, f0)
  refused(f0, 'unsaved build')
  const ok = run(d, 'build')
  assert.equal(ok.code, 0, ok.msg); assert.match(ok.msg ?? '', /recorded as a pass/)
  const f = fresh(d)
  note('4 run build: re-run passes', 0, ok, f)
  assert.deepEqual(f.st.unconfirmed, []); assert.ok(f.allowed)
})

// ---------------------------------------------------------------- what stays as it was
tcase('kept: a user interrupt closes the run without a result; the pass of the same tree stands', () => {
  const d = repo()
  green(d)
  pre(d, TEST)
  ev(d, 'PostToolUseFailure', 'Bash', {command: TEST}, {error: 'Interrupted by user', is_interrupt: true})
  const f = fresh(d)
  assert.equal(f.k.testFails, 0); assert.deepEqual(f.st.unconfirmed, []); assert.ok(f.allowed)
})

tcase('kept: requireRun: a gate command from the agent shell starts no run and changes nothing', () => {
  const d = repo({'require-run': ''})
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  assert.ok(fresh(d).allowed)
  gate(d, TEST, false)
  const f = fresh(d)
  assert.equal(f.k.testFails, 0); assert.deepEqual(f.st.unconfirmed, []); assert.ok(f.allowed)
})

tcase('kept: a run whose tree changed meanwhile records nothing and leaves no open run at the new revision', () => {
  const d = repo()
  green(d)
  pre(d, TEST)
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 3\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  const p = pass(d, TEST)
  assert.match(p.msg ?? '', /working tree changed while/)
  const f = fresh(d)
  assert.equal(f.tests, false); assert.deepEqual(f.st.unconfirmed, [])
  assert.match(f.commitMsg, /no passing FULL test suite/)
})

tcase('state format: a v2 state.json of 1.2.x (no runs) reads; a damaged runs field fails closed', () => {
  const d = repo()
  // the state.json as 1.2.3 writes it: {version, kernel, snapshot, params}
  const v12 = JSON.parse(fs.readFileSync(join(d, '.git', 'stopbar', 'state.json'), 'utf8'))
  assert.deepEqual(Object.keys(v12).sort(), ['kernel', 'params', 'snapshot', 'version'])
  assert.doesNotThrow(() => validateState(v12))
  const att = {id: 'x', rev: 1, snapshot: 'b'.repeat(40)}
  assert.doesNotThrow(() => validateState({...v12, runs: {test: att}}))
  for (const bad of [{test: {...att, rev: -1}}, {test: {...att, snapshot: 'nope'}}, {lint: att}, [att], {build: {...att, id: ''}}])
    assert.throws(() => validateState({...v12, runs: bad}), /runs/, JSON.stringify(bad))
  assert.ok(fresh(d).k.treeRev >= 1)
})
