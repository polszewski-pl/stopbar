// A counted build or full test run and its result on disk (1.3.0), the cases gate-persist.test.ts leaves open:
// A. a result is bound to its run also when runs overlap, an event is delivered again or comes late (no tool_use_id, an
//    id that left the bounded history of closed runs, a client result during or after `stopbar run`);
// B. a post event of an open run without the required exit status, or the confirmation of a background launch only,
//    keeps the gate unconfirmed;
// C. `stopbar run` tells a saved result apart from an error of the event entry written after it;
// D. status and attest allow a commit only for the working tree the saved pass belongs to.
// Faults are injected here only (builtin fs and child_process functions replaced for one call). Every verdict is read
// again by a new process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a restart.
import assert from 'node:assert/strict'
import cp, {execFileSync, spawnSync} from 'node:child_process'
import fs, {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {init} from '../../dist/commands.js'
import {runEvent} from '../../dist/hook.js'
import {runGate} from '../../dist/run.js'
import {MAX_DONE_RUNS, validateState} from '../../dist/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev2')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_MARK names a file it appends to; GATE_NESTED is a hook payload it sends
// to the CLI while it runs (an event of the agent's client that arrives during `stopbar run`)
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
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  return d
}
const ev = (d: string, event: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: event, tool_name: tool, tool_input: input, cwd: d, ...extra})
const pre = (d: string, cmd: string, extra: object = {}) => ev(d, 'PreToolUse', 'Bash', {command: cmd}, extra)
const pass = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false}, ...extra})
const fail = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Command failed with exit code 1', is_interrupt: false, ...extra})
const gate = (d: string, cmd: string, ok: boolean, extra: object = {}) => { assert.equal(pre(d, cmd, extra).code, 0); return ok ? pass(d, cmd, extra) : fail(d, cmd, extra) }
function green(d: string) {
  gate(d, BUILD, true); gate(d, TEST, true)
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  const f = fresh(d)
  assert.ok(f.allowed, `green setup: ${JSON.stringify(f.at)}`)
  return f
}
const run = (d: string, which: 'build' | 'test', env: Record<string, string> = {}) => {
  const keep = {...process.env}
  Object.assign(process.env, env)
  try { return runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)}) } finally { for (const k of Object.keys(env)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k] } }
}
const cli = (d: string, args: string[], input?: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {cwd: d, input, encoding: 'utf8'})
  return {code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '')}
}
/** The state as a new process reads it; the commit decisions last (they take a COMMIT step). */
function fresh(d: string) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).out)
  const text = cli(d, ['status', '--repo', d]).out
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).out)
  const k = st.kernel
  const gitHook = cli(d, ['git-hook', 'pre-commit', '--repo', d])
  const commit = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, cwd: d}))
  return {k, st, text, at: at.gates, gitHook: gitHook.code, commitCode: commit.code, commitMsg: commit.out,
    build: k.buildOkRev === k.treeRev, tests: k.testsOkRev === k.treeRev, allowed: gitHook.code === 0 && commit.code === 0 && at.gates.commitAllowedNow === true}
}
const unconfirmed = (f: ReturnType<typeof fresh>) => (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate)
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
/** One evidence line: exit code of the gate process, exit code of the Stopbar call, its message, the gates and the commit
 *  decisions as a new process reads them. */
function note(label: string, proc: number, out: {code: number; msg?: string}, f: ReturnType<typeof fresh>) {
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 140)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${unconfirmed(f)}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails} | status ${f.st.commitAllowedNow}, attest ${f.at.commitAllowedNow}, git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status (text and JSON). */
function refused(f: ReturnType<typeof fresh>, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.equal(f.st.commitAllowedNow, false, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}

// ---------------------------------------------------------------- injected faults (this process only)
type Fn = (...a: unknown[]) => unknown
const FS = fs as unknown as Record<'writeSync', Fn>
const CP = cp as unknown as Record<'execFileSync', Fn>
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** The event entry of a gate result (written right after the state that holds the result) cannot be appended. */
function withResultEntryFault<T>(f: () => T): T {
  const orig = FS.writeSync
  FS.writeSync = (...a) => { if (typeof a[1] === 'string' && /"source":"post:(?:fulltest|build)/.test(a[1])) throw io('append the gate result entry'); return orig(...a) }
  syncBuiltinESMExports()
  try { return f() } finally { FS.writeSync = orig; syncBuiltinESMExports() }
}
/** `git add -A` on the private index (the tree sync) fails from its k-th call on. */
function withSyncFaultFrom<T>(k: number, f: () => T): T {
  const orig = CP.execFileSync
  let i = 0
  CP.execFileSync = (...a) => {
    const args = Array.isArray(a[1]) ? a[1] as unknown[] : []
    if (a[0] === 'git' && args.includes('add') && args.includes('-A') && ++i >= k) throw io('git add -A on the private index')
    return orig(...a)
  }
  syncBuiltinESMExports()
  try { return f() } finally { CP.execFileSync = orig; syncBuiltinESMExports() }
}

// ---------------------------------------------------------------- A: a result belongs to one run
tcase('A: overlapping runs without tool_use_id: neither result is matched to a run, the gate stays unconfirmed, nothing is counted', () => {
  const d = repo()
  const g0 = green(d)
  assert.equal(pre(d, TEST).code, 0) // run X
  assert.equal(pre(d, TEST).code, 0) // run Y replaces X; neither post event says which run it reports
  const first = fail(d, TEST)
  const second = pass(d, TEST)
  let f = fresh(d)
  note('A hook: 2 id-less starts, then a failure and a pass', 1, first, f)
  note('A hook: (the second result)', 0, second, f)
  refused(f, 'ambiguous id-less results')
  assert.deepEqual(unconfirmed(f), ['test'])
  assert.equal(f.k.testFails, g0.k.testFails, 'a result of unknown origin is not counted')
  assert.match(first.msg ?? '', /run test/)
  assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, /run test/)
  // one id-less start and one result equal to the earlier pass: it may be that pass delivered again, so it confirms nothing
  const dup = gate(d, TEST, true)
  f = fresh(d)
  note('A hook: then one id-less run reports the same event as the earlier pass', 0, dup, f)
  assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'an id-less result equal to an earlier one')
  // recovery: a run with its own id records again
  const ok = gate(d, TEST, true, {tool_use_id: 'recovery-run'})
  f = fresh(d)
  note('A hook: then a run with a tool_use_id passes', 0, ok, f)
  assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('A: a post event delivered again after its tool_use_id left the history of closed runs records nothing and counts nothing', () => {
  const d = repo()
  green(d)
  gate(d, TEST, false, {tool_use_id: 'first-fail'})
  for (let i = 0; i <= MAX_DONE_RUNS; i++) gate(d, TEST, true, {tool_use_id: `later-${i}`})
  const f0 = fresh(d)
  assert.ok(f0.allowed, JSON.stringify(f0.at)); assert.equal(f0.k.testFails, 0)
  const dup = fail(d, TEST, {tool_use_id: 'first-fail'})
  let f = fresh(d)
  note('A hook: failure delivered again, id no longer in runs.done', 1, dup, f)
  assert.equal(f.k.testFails, 0, 'the failure counted once only')
  assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'result of unknown origin')
  const dupPass = pass(d, TEST, {tool_use_id: 'later-0'})
  f = fresh(d)
  note('A hook: pass delivered again, id no longer in runs.done', 0, dupPass, f)
  assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'a repeated pass confirms nothing')
  const ok = gate(d, TEST, true, {tool_use_id: 'fresh-run'})
  f = fresh(d)
  note('A hook: a new run passes', 0, ok, f)
  assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('A: an id-less client result that arrives while `stopbar run test` runs does not close its run', () => {
  const d = repo()
  green(d)
  assert.equal(pre(d, TEST).code, 0) // the agent's own run X, then `stopbar run test` replaces it
  const late = JSON.stringify({session_id: 'unit', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: {command: TEST}, error: 'exit 1', is_interrupt: false, cwd: d})
  const r = run(d, 'test', {GATE_NESTED: late, GATE_CLI: CLI})
  const f = fresh(d)
  note('A run test: X fails during the run, the run passes', 0, r, f)
  assert.equal(r.code, 0, r.msg); assert.match(r.msg ?? '', /recorded as a pass/)
  assert.equal(f.k.testFails, 0)
  assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('A: an id-less client pass that arrives after a failed `stopbar run test` does not pass the gate', () => {
  const d = repo()
  green(d)
  assert.equal(pre(d, TEST).code, 0) // run X
  const r = run(d, 'test', {GATE_EXIT: '1'})
  assert.equal(r.code, 1, r.msg)
  const late = pass(d, TEST) // X reports late
  let f = fresh(d)
  note('A hook: X passes after the failed stopbar run', 0, late, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1)
  refused(f, 'late pass after a failed run')
  const ok = run(d, 'test')
  f = fresh(d)
  note('A run test: re-run passes', 0, ok, f)
  assert.equal(ok.code, 0, ok.msg); assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed)
})

// ---------------------------------------------------------------- B: no exit status for an open run
tcase('B: the confirmation of a background launch for an open run keeps the gate unconfirmed (with and without tool_use_id)', () => {
  for (const id of [{}, {tool_use_id: 'bg-run'}]) {
    const d = repo()
    const g0 = green(d)
    assert.equal(pre(d, TEST, id).code, 0)
    const out = pass(d, TEST, {...id, tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'task-1'}})
    const f = fresh(d)
    note(`B hook: background launch ${JSON.stringify(id)}`, -1, out, f)
    refused(f, 'background launch')
    assert.deepEqual(unconfirmed(f), ['test'])
    assert.equal(f.k.testFails, g0.k.testFails)
    assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, /run test/)
    const s = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'Stop', cwd: d}))
    assert.equal(s.code, 2, s.out); assert.match(s.out, /Not done[\s\S]*no saved result/)
  }
})

tcase('B: a client post without the required exit status (codex adapter) keeps an open run unconfirmed; `stopbar run` recovers', () => {
  const d = repo()
  green(d)
  const cx = (event: string, extra: object = {}) => cli(d, ['hook', '--adapter', 'codex'], JSON.stringify({session_id: 's', transcript_path: null, cwd: d, hook_event_name: event,
    model: 'm', permission_mode: 'default', turn_id: 't', tool_name: 'exec_command', tool_input: {command: ['bash', '-lc', TEST]}, ...extra}))
  assert.equal(cx('PreToolUse').code, 0)
  const p = cx('PostToolUse', {tool_response: 'ok\n'})
  let f = fresh(d)
  note('B codex: post without exit status', 0, p, f)
  refused(f, 'no exit status')
  assert.deepEqual(unconfirmed(f), ['test'])
  assert.equal(f.k.testFails, 0)
  const ok = run(d, 'test')
  f = fresh(d)
  note('B run test: re-run passes', 0, ok, f)
  assert.equal(ok.code, 0, ok.msg); assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed)
})

tcase('B kept: stopGate warn only warns at Stop for the unconfirmed run; commits stay refused', () => {
  const d = repo({'stop-gate': 'warn'})
  green(d)
  pre(d, TEST)
  pass(d, TEST, {tool_response: {stdout: '', backgroundTaskId: 'task-2'}})
  const s = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'Stop', cwd: d}))
  assert.equal(s.code, 0, s.out); assert.match(s.out, /WARN[\s\S]*no saved result/)
  refused(fresh(d), 'stopGate warn')
})

tcase('B boundary: a post event without a start (a client without PreToolUse, as in 1.2) and without an exit status changes nothing', () => {
  const d = repo()
  // since 1.3.0, revision 7 (N2): post events alone, as a client without PreToolUse reports them, pass no gate and
  // leave both gates unconfirmed; a background confirmation then changes nothing
  pass(d, BUILD); pass(d, TEST)
  const f0 = fresh(d)
  assert.ok(!f0.allowed, JSON.stringify(f0.at)); assert.deepEqual(unconfirmed(f0), ['build', 'test'])
  pass(d, TEST, {tool_response: {stdout: '', backgroundTaskId: 'task-3'}})
  const f = fresh(d)
  assert.deepEqual(unconfirmed(f), ['build', 'test']); assert.equal(f.tests, f0.tests); assert.ok(!f.allowed)
})

// ---------------------------------------------------------------- C: what `stopbar run` says after the state was saved
tcase('C: `stopbar run test` exits 1 and only the event entry after the saved result fails: exit 1, recorded, counted once', () => {
  const d = repo()
  green(d)
  const r = withResultEntryFault(() => run(d, 'test', {GATE_EXIT: '1'}))
  const f = fresh(d)
  note('C run test: exit 1, event entry fails', 1, r, f)
  assert.equal(r.code, 1, r.msg)
  assert.match(r.msg ?? '', /exited 1; recorded as a failure/)
  assert.match(r.msg ?? '', /event log/)
  assert.doesNotMatch(r.msg ?? '', /not saved/); assert.doesNotMatch(r.msg ?? '', /hook-timing/)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1); assert.deepEqual(unconfirmed(f), [])
  refused(f, 'saved failure')
})

tcase('C: `stopbar run test` exits 0 and only the event entry after the saved result fails: the pass stands, the CLI reports the error apart', () => {
  const d = repo()
  green(d)
  const r = withResultEntryFault(() => run(d, 'test'))
  const f = fresh(d)
  note('C run test: exit 0, event entry fails', 0, r, f)
  assert.equal(r.code, 2, r.msg)
  assert.match(r.msg ?? '', /exited 0; recorded as a pass/)
  assert.match(r.msg ?? '', /state\.json/); assert.match(r.msg ?? '', /event log/)
  assert.doesNotMatch(r.msg ?? '', /not saved/)
  assert.equal(f.tests, true); assert.equal(f.k.testFails, 0); assert.deepEqual(unconfirmed(f), [])
  assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('C: a client failure whose event entry fails after the save: the failure is on disk and counted once', () => {
  const d = repo()
  green(d)
  // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
  pre(d, TEST, {tool_use_id: 'c-client-test'})
  const out = withResultEntryFault(() => fail(d, TEST, {tool_use_id: 'c-client-test'}))
  const f = fresh(d)
  note('C hook: tests fail, event entry fails', 1, out, f)
  assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1); assert.deepEqual(unconfirmed(f), [])
  refused(f, 'saved client failure')
})

// ---------------------------------------------------------------- D: a pass of an earlier snapshot allows no commit
tcase('D: a pass saved for the snapshot before a change that the failed sync did not count: status and attest refuse like the hooks', () => {
  const d = repo()
  green(d)
  // the gate writes into src/ while it runs; the result is saved for the snapshot it started on, then the sync fails
  const r = withSyncFaultFrom(2, () => run(d, 'test', {GATE_MARK: join(d, 'src', 'written-during-run.txt')}))
  const f = fresh(d)
  note('D run test: pass saved, sync after it fails', 0, r, f)
  assert.match(r.msg ?? '', /recorded as a pass/)
  assert.equal(f.k.testsOkRev, f.k.treeRev, 'the saved pass of the earlier snapshot')
  assert.equal(f.st.workingTreeCounted, false)
  refused(f, 'pass of an earlier snapshot')
  assert.match(f.at.why ?? '', /not yet counted/)
})

tcase('D: a change outside any hook after a pass: attest and status refuse the commit before the next hook counts it', () => {
  const d = repo()
  green(d)
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 4\n')
  const f = fresh(d)
  note('D edit outside hooks', -1, {code: 0}, f)
  assert.equal(f.st.workingTreeCounted, false)
  refused(f, 'uncounted change')
})

// ---------------------------------------------------------------- results without a start (no PreToolUse before them)
const failureEvent = (d: string) => ({session_id: 'unit', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: {command: TEST}, cwd: d, error: 'exit 1', is_interrupt: false})

tcase('post only: after an interrupt, the first failure without a start on the next revision counts nothing (revision 7, N3); delivered again neither', () => {
  const d = repo()
  assert.equal(pre(d, TEST).code, 0)
  const intr = ev(d, 'PostToolUseFailure', 'Bash', {command: TEST}, {error: 'Interrupted by user', is_interrupt: true})
  assert.equal(intr.code, 0, intr.msg)
  let f = fresh(d)
  assert.equal(f.k.testFails, 0)
  const rev = f.k.treeRev
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 5\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  const first = runEvent(failureEvent(d))
  f = fresh(d)
  note('post only: first failure after the interrupt', 1, first, f)
  assert.ok(f.k.treeRev > rev)
  // since 1.3.0, revision 7 (N3): a failure without a run id counts nothing and leaves the gate unconfirmed (a NOTE)
  assert.equal(first.code, 2, first.msg)
  assert.equal(f.k.testFails, 0); assert.equal(f.tests, false); assert.deepEqual(unconfirmed(f), ['test'])
  const again = runEvent(failureEvent(d))
  const again2 = cli(d, ['hook'], JSON.stringify(failureEvent(d))) // a new process reads the state again
  f = fresh(d)
  note('post only: the same failure delivered again (in process)', 1, again, f)
  note('post only: the same failure delivered again (new process)', 1, {code: again2.code, msg: again2.out}, f)
  assert.equal(f.k.testFails, 0, 'counted never (N3)')
  refused(f, 'failure delivered again')
  // a pass without a start, where this gate has runs with a start: of uncertain origin, it restores nothing
  const p = pass(d, TEST)
  f = fresh(d)
  note('post only: a pass without a start', 0, p, f)
  assert.equal(f.k.testFails, 0); assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'pass without a start')
  assert.equal(run(d, 'build').code, 0) // the build gate passes (an id-less pass confirms nothing since revision 6)
  // one test run with a start whose result equals the pass without a start: it may be that event again
  const dup = gate(d, TEST, true)
  f = fresh(d)
  note('post only: then the build and one test run with a start report the same event as the pass without a start', 0, dup, f)
  assert.equal(f.k.testFails, 0); assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'an id-less result equal to an earlier one')
  // recovery: `stopbar run test` records the result of its own run
  const ok = run(d, 'test')
  f = fresh(d)
  note('post only: then `stopbar run test` passes', 0, ok, f)
  assert.equal(ok.code, 0, ok.msg); assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed, JSON.stringify(f.at))
})

tcase('post only, fresh state: a failure without a start that arrives during `stopbar run test` is not counted and does not close its run', () => {
  const d = repo()
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  const r = run(d, 'test', {GATE_EXIT: '1', GATE_NESTED: JSON.stringify(failureEvent(d)), GATE_CLI: CLI})
  const f = fresh(d)
  note('fresh state, run test: a failure without a start during the run, the run fails', 1, r, f)
  assert.equal(r.code, 1, r.msg); assert.match(r.msg ?? '', /recorded as a failure/)
  assert.equal(f.k.testFails, 1, 'only the failure of the run')
  assert.deepEqual(unconfirmed(f), [])
  refused(f, 'failed run')
})

tcase('post only, fresh state: after a failed `stopbar run test` a pass without a start restores nothing; a new failure without a start counts nothing (revision 7, N3)', () => {
  const d = repo()
  assert.equal(run(d, 'build').code, 0)
  assert.equal(run(d, 'test', {GATE_EXIT: '1'}).code, 1)
  const p = pass(d, TEST)
  let f = fresh(d)
  note('fresh state: a pass without a start after the failed run', 0, p, f)
  assert.equal(f.tests, false); assert.equal(f.k.testFails, 1)
  refused(f, 'pass without a start after a failed run')
  const fl = runEvent(failureEvent(d))
  const again = cli(d, ['hook'], JSON.stringify(failureEvent(d)))
  f = fresh(d)
  note('fresh state: a failure without a start, then the same event again', 1, fl, f)
  // since 1.3.0, revision 7 (N3): neither the failure without a start nor the repeated event is counted
  assert.equal(fl.code, 2, fl.msg); assert.notEqual(again.code, -1)
  assert.equal(f.k.testFails, 1, 'only the failure of `stopbar run`')
  const ok = run(d, 'test')
  f = fresh(d)
  note('fresh state: run test passes', 0, ok, f)
  assert.equal(ok.code, 0, ok.msg); assert.ok(f.allowed, JSON.stringify(f.at))
})

// since 1.3.0, revision 7 (N2, N3): a client that sends only post events records no pass and no failure; its gates stay
// unconfirmed until `stopbar run` or a run with its own id reports
tcase('post only: a client that sends only post events records no pass and no failure (revision 7, N2, N3); nothing delivered again counts', () => {
  const d = repo()
  pass(d, BUILD); pass(d, TEST)
  let f = fresh(d)
  note('post-only client: build and tests pass', 0, {code: 0}, f)
  assert.ok(!f.allowed, JSON.stringify(f.at)); assert.deepEqual(unconfirmed(f), ['build', 'test'])
  const fl = runEvent(failureEvent(d))
  f = fresh(d)
  note('post-only client: tests fail', 1, fl, f)
  assert.equal(fl.code, 2, fl.msg); assert.equal(f.k.testFails, 0); assert.equal(f.tests, false)
  const again = cli(d, ['hook'], JSON.stringify(failureEvent(d)))
  f = fresh(d)
  note('post-only client: the same failure again (new process)', 1, {code: again.code, msg: again.out}, f)
  assert.equal(f.k.testFails, 0, 'never counted')
  refused(f, 'post-only client, failure delivered again')
  const ok = pass(d, TEST, {tool_response: {stdout: 'tests 3, pass 3', stderr: '', interrupted: false}})
  f = fresh(d)
  note('post-only client: a new pass', 0, ok, f)
  assert.equal(f.k.testFails, 0); assert.ok(!f.allowed, JSON.stringify(f.at)); assert.deepEqual(unconfirmed(f), ['build', 'test'])
})

// ---------------------------------------------------------------- state format
tcase('state format: a state.json of revision 1 (runs without via and anon) reads; its open run stays unconfirmed; damaged new fields fail closed', () => {
  const d = repo()
  const g0 = green(d)
  const file = join(d, '.git', 'stopbar', 'state.json')
  const s = JSON.parse(readFileSync(file, 'utf8'))
  // the runs field as revision 1 writes it: {id, rev, snapshot} per open run and the ids of closed runs
  const rev1 = {...s, runs: {test: {id: 'rev1-open-run', rev: g0.k.treeRev, snapshot: s.snapshot}, done: ['rev1-closed-run']}}
  assert.doesNotThrow(() => validateState(rev1))
  writeFileSync(file, JSON.stringify(rev1))
  let f = fresh(d)
  note('state: open run written by revision 1', -1, {code: 0}, f)
  assert.deepEqual(unconfirmed(f), ['test'])
  refused(f, 'open run of revision 1')
  // who started it is not saved, so an id-less result does not close it
  pass(d, TEST)
  f = fresh(d)
  assert.deepEqual(unconfirmed(f), ['test'])
  const ok = run(d, 'test')
  f = fresh(d)
  note('state: then `stopbar run test` passes', 0, ok, f)
  assert.equal(ok.code, 0, ok.msg); assert.deepEqual(unconfirmed(f), []); assert.ok(f.allowed)
  const run1 = {id: 'x', rev: 1, snapshot: 'b'.repeat(40)}
  assert.doesNotThrow(() => validateState({...s, runs: {test: {...run1, via: 'anon', ambiguous: true}, anon: {test: 2, build: 0}}}))
  for (const bad of [{test: {...run1, via: 'agent'}}, {test: {...run1, ambiguous: false}}, {test: {...run1, extra: 1}}, {anon: {lint: 1}}, {anon: {test: -1}}, {anon: [1]}])
    assert.throws(() => validateState({...s, runs: bad}), /runs/, JSON.stringify(bad))
})
