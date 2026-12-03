// The outcome of the current, correctly paired gate run (stage 3A2): which post events record a pass or a failure and
// which leave the result unknown (the gate unconfirmed, no failure counted), and the tree sync before a counted start
// (P1). Rows a-f of the stage table:
//   a PostToolUse, exit code 0 with interrupted or is_error (either place) -> unknown
//   b PostToolUse, non-zero exit code with interrupted                      -> a recognised failure, counted once
//   c PostToolUse, no exit code, interrupted the only signal                -> unknown
//   d PostToolUseFailure, exit code 0, no user interrupt                    -> unknown
//   e PostToolUseFailure with is_interrupt                                  -> the user interrupt wins (no failure)
//   f `stopbar run`                                                         -> its own end decides (CLI rules unchanged)
// Every verdict is read again from disk: state.json in this process, and once per case and gate through the CLI in this
// process (`stopbar status --json` and the PreToolUse commit decision), as after a restart.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {init} from '../../dist/commands.js'
import {decode} from '../../dist/engine.js'
import {commitVerdict, openRuns, runEvent} from '../../dist/hook.js'
import {findRepo, snapshot} from '../../dist/repo.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import {runGate} from '../../dist/run.js'
import {readConfig, readState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {cliInProcess} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-outcome')
after(() => removeDir(DIR))

type Gate = 'build' | 'test'
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const CMD: Record<Gate, string> = {build: BUILD, test: TEST}
const GATES: Gate[] = ['build', 'test']
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const opts = (o: Record<string, string>) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})

let n = 0
/** A repository with Stopbar and one counted, uncommitted change. The gate script exits with GATE_EXIT (`stopbar run`). */
function repo(maxRetries = 3, extra: Record<string, string> = {}) {
  const d = join(DIR, `r${n++}`)
  mkdirSync(join(d, 'src'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n')
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', 'max-retries': String(maxRetries), ...extra}))
  assert.equal(r.code, 0, r.msg)
  edit(d, 'export const a = 2\n')
  return d
}
const ev = (d: string, event: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: event, tool_name: tool, tool_input: input, cwd: d, ...extra})
/** An edit through the agent's tool: the file, then its PostToolUse (the hook counts the change). */
const edit = (d: string, content: string) => { writeFileSync(join(d, 'src', 'a.mjs'), content); return ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}}) }
const pre = (d: string, gate: Gate, id: string) => ev(d, 'PreToolUse', 'Bash', {command: CMD[gate]}, {tool_use_id: id})
const post = (d: string, gate: Gate, id: string, extra: object) => ev(d, 'PostToolUse', 'Bash', {command: CMD[gate]}, {tool_use_id: id, ...extra})
const failure = (d: string, gate: Gate, id: string, extra: object = {}) => ev(d, 'PostToolUseFailure', 'Bash', {command: CMD[gate]}, {tool_use_id: id, error: 'Command failed with exit code 1', is_interrupt: false, ...extra})
const clean = {stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false}

/** The saved state, read again from disk in this process. */
function saved(d: string) {
  const r = findRepo(d), s = readState(r), k = decode(s.kernel)
  const ok = (gate: Gate) => (gate === 'build' ? k.buildOkRev : k.testsOkRev) === k.treeRev
  const fails = (gate: Gate) => (gate === 'build' ? k.buildFails : k.testFails)
  return {k, ok, fails, open: openRuns(s), allowed: commitVerdict(s, readConfig(r), snapshot(r).id).allowed}
}
/** The verdict through the CLI in this process (state.json and the event log read again, as by a new process). */
function restart(d: string) {
  const st = JSON.parse(cliInProcess(['status', '--json', '--repo', d]).stdout)
  const commit = cliInProcess(['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, cwd: d}))
  return {unconfirmed: (st.unconfirmed ?? []).map((u: {gate: string}) => u.gate) as string[], commit: commit.code, kernel: st.kernel}
}
/** Both gates passed by runs with their own ids. */
function green(d: string) {
  for (const gate of GATES) { assert.equal(pre(d, gate, `green-${gate}`).code, 0); assert.equal(post(d, gate, `green-${gate}`, {tool_response: clean}).code, 0) }
  const s = saved(d)
  assert.ok(s.ok('build') && s.ok('test') && s.allowed, `green setup: ${JSON.stringify(s.k)}`)
}

// ---------------------------------------------------------------- unknown results (rows a, c, d)
const UNKNOWN: [string, (d: string, gate: Gate, id: string) => ReturnType<typeof runEvent>][] = [
  ['a: PostToolUse, exit code 0 with interrupted', (d, gate, id) => post(d, gate, id, {tool_response: {...clean, exitCode: 0, interrupted: true}})],
  ['a: PostToolUse, exit code 0 with is_error in the event', (d, gate, id) => post(d, gate, id, {is_error: true, tool_response: {...clean, exitCode: 0}})],
  ['a: PostToolUse, exit code 0 with is_error in tool_response', (d, gate, id) => post(d, gate, id, {tool_response: {...clean, exit_code: 0, is_error: true}})],
  ['c: PostToolUse, no exit code, interrupted the only signal', (d, gate, id) => post(d, gate, id, {tool_response: {...clean, interrupted: true}})],
  ['d: PostToolUseFailure, exit code 0, no user interrupt', (d, gate, id) => failure(d, gate, id, {tool_response: {exitCode: 0}})],
]
for (const [name, report] of UNKNOWN) {
  test(`${name}: result unknown, the earlier pass allows no commit (also after a restart), no failure counted; a new paired run recovers`, () => {
    for (const gate of GATES) {
      const d = repo()
      green(d)
      const before = saved(d)
      assert.equal(pre(d, gate, `u-${gate}`).code, 0)
      const r = report(d, gate, `u-${gate}`)
      assert.equal(r.code, 2, `${gate}: a NOTE says the result was not recorded: ${r.msg}`)
      assert.match(r.msg ?? '', /not known|unknown/i, gate)
      let s = saved(d)
      assert.equal(s.fails(gate), before.fails(gate), `${gate}: failure counter unchanged`)
      assert.deepEqual(s.open, [gate], `${gate}: unconfirmed at this revision`)
      assert.equal(s.allowed, false, `${gate}: the earlier pass allows no commit`)
      const after = restart(d)
      assert.deepEqual(after.unconfirmed, [gate], `${gate}: unconfirmed after a restart`)
      assert.equal(after.commit, 2, `${gate}: commit refused after a restart`)
      // the same run reported again, now without a flag: its run is closed, so it confirms nothing
      assert.equal(post(d, gate, `u-${gate}`, {tool_response: {...clean, exitCode: 0}}).code, 2)
      s = saved(d)
      assert.deepEqual(s.open, [gate], `${gate}: a late clean report of the same run confirms nothing`)
      assert.equal(s.fails(gate), before.fails(gate))
      // recovery: a new correctly paired run with a known result
      assert.equal(pre(d, gate, `r-${gate}`).code, 0)
      assert.equal(post(d, gate, `r-${gate}`, {tool_response: clean}).code, 0)
      s = saved(d)
      assert.deepEqual(s.open, [], `${gate}: confirmed again`)
      assert.ok(s.ok(gate) && s.allowed, `${gate}: commit allowed again`)
    }
  })
}

test('a, c, d: unknown results of different runs never halt the session (maxRetries 1)', () => {
  for (const gate of GATES) {
    const d = repo(1)
    for (const [i, [, report]] of UNKNOWN.entries()) { assert.equal(pre(d, gate, `m-${gate}-${i}`).code, 0); report(d, gate, `m-${gate}-${i}`) }
    const s = saved(d)
    assert.equal(s.k.halted, false, gate); assert.equal(s.fails(gate), 0, gate); assert.deepEqual(s.open, [gate], gate)
  }
})

test('c boundary: no exit code with interrupted and is_error is a failure, as before', () => {
  const d = repo()
  assert.equal(pre(d, 'test', 'cb').code, 0)
  post(d, 'test', 'cb', {tool_response: {...clean, interrupted: true, is_error: true}})
  const s = saved(d)
  assert.equal(s.fails('test'), 1); assert.equal(s.ok('test'), false); assert.deepEqual(s.open, [])
})

// ---------------------------------------------------------------- plain success and recognised failures (row b)
test('plain success: a paired PostToolUse without a flag (with or without exit code 0) records the pass', () => {
  for (const gate of GATES) {
    const d = repo()
    assert.equal(pre(d, gate, `s1-${gate}`).code, 0)
    assert.equal(post(d, gate, `s1-${gate}`, {tool_response: clean}).code, 0)
    assert.ok(saved(d).ok(gate), gate)
    edit(d, 'export const a = 3\n')
    assert.equal(pre(d, gate, `s2-${gate}`).code, 0)
    assert.equal(post(d, gate, `s2-${gate}`, {tool_response: {...clean, exitCode: 0, is_error: false}}).code, 0)
    const s = saved(d)
    assert.ok(s.ok(gate), gate); assert.deepEqual(s.open, [], gate)
  }
})

test('b: a non-zero exit code with interrupted is a failure, counted once per run; different runs reach maxRetries', () => {
  for (const gate of GATES) {
    const d = repo(2)
    green(d)
    assert.equal(pre(d, gate, `b1-${gate}`).code, 0)
    const resp = {tool_response: {...clean, exitCode: 1, interrupted: true}}
    post(d, gate, `b1-${gate}`, resp)
    let s = saved(d)
    assert.equal(s.fails(gate), 1, gate); assert.equal(s.ok(gate), false, gate); assert.deepEqual(s.open, [], gate)
    post(d, gate, `b1-${gate}`, resp) // the same event delivered again
    s = saved(d)
    assert.equal(s.fails(gate), 1, `${gate}: counted once`); assert.equal(s.k.halted, false, gate)
    assert.equal(pre(d, gate, `b2-${gate}`).code, 0)
    post(d, gate, `b2-${gate}`, resp)
    s = saved(d)
    assert.equal(s.fails(gate), 2, gate); assert.equal(s.k.halted, true, `${gate}: halted at maxRetries`)
  }
})

// ---------------------------------------------------------------- row e: the user interrupt wins
test('e: PostToolUseFailure with is_interrupt counts no failure and records no pass, whatever exit code it carries', () => {
  for (const gate of GATES) {
    const d = repo()
    green(d)
    assert.equal(pre(d, gate, `e1-${gate}`).code, 0)
    failure(d, gate, `e1-${gate}`, {error: 'Interrupted by user', is_interrupt: true, tool_response: {exitCode: 1}})
    let s = saved(d)
    assert.equal(s.fails(gate), 0, gate); assert.ok(s.ok(gate) && s.allowed, `${gate}: after a valid pass with nothing pending the pass stands`)
    edit(d, 'export const a = 4\n')
    assert.equal(pre(d, gate, `e2-${gate}`).code, 0)
    failure(d, gate, `e2-${gate}`, {error: 'Interrupted by user', is_interrupt: true, tool_response: {exitCode: 0}})
    s = saved(d)
    assert.equal(s.fails(gate), 0, gate); assert.equal(s.ok(gate), false, `${gate}: an interrupt is no pass`)
  }
})

// ---------------------------------------------------------------- row f: `stopbar run`
test('f: `stopbar run` records the end of its own run: a failure counted once, a pass confirmed', () => {
  for (const gate of GATES) {
    const d = repo()
    const run = (exit: number) => { process.env.GATE_EXIT = String(exit); try { return runGate(gate, opts({repo: d})) } finally { delete process.env.GATE_EXIT } }
    assert.equal(run(1).code, 1, gate)
    let s = saved(d)
    assert.equal(s.fails(gate), 1, gate); assert.equal(s.ok(gate), false, gate)
    assert.equal(run(0).code, 0, gate)
    s = saved(d)
    assert.equal(s.fails(gate), 0, gate); assert.ok(s.ok(gate), gate); assert.deepEqual(s.open, [], gate)
  }
})

// ---------------------------------------------------------------- P1: the start of a run counts the tree it runs on
// A change outside the hooks, PreToolUse of the gate with an id, the change put back through the agent's tool, then the
// post event of the same id: the command ran on the changed tree, so its result must not count for the tree put back.
for (const gate of GATES) {
  test(`P1 ${gate}: a run started on an uncounted change that a tool edit then put back records no pass`, () => {
    const d = repo()
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 99\n') // outside any hook
    assert.equal(pre(d, gate, `p1-${gate}`).code, 0)
    edit(d, 'export const a = 2\n') // the counted content again
    post(d, gate, `p1-${gate}`, {tool_response: {...clean, exitCode: 0}})
    const s = saved(d)
    assert.equal(s.ok(gate), false, 'the pass of the other tree is not recorded')
    assert.equal(s.allowed, false)
    const r = restart(d)
    assert.equal(r.commit, 2, 'commit refused after a restart')
  })
  test(`P1 ${gate}: a failure of a run started on an uncounted change that a tool edit then put back is not counted`, () => {
    const d = repo(1)
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 99\n')
    assert.equal(pre(d, gate, `p2-${gate}`).code, 0)
    edit(d, 'export const a = 2\n')
    failure(d, gate, `p2-${gate}`, {tool_response: {exitCode: 1}})
    const s = saved(d)
    assert.equal(s.fails(gate), 0, 'a failure on the other tree is not counted')
    assert.equal(s.k.halted, false, 'no halt from it (maxRetries 1)')
  })
  test(`P1 ${gate}: PreToolUse counts an uncounted change first, so the run's result counts for the tree it ran on`, () => {
    const d = repo()
    const rev0 = saved(d).k.treeRev
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 5\n')
    assert.equal(pre(d, gate, `p3-${gate}`).code, 0)
    let s = saved(d)
    assert.equal(s.k.treeRev, rev0 + 1, 'the change is counted before the run starts')
    assert.deepEqual(s.open, [gate])
    assert.equal(post(d, gate, `p3-${gate}`, {tool_response: clean}).code, 0)
    s = saved(d)
    assert.equal(s.k.treeRev, rev0 + 1); assert.ok(s.ok(gate)); assert.deepEqual(s.open, [])
  })
}

// ---------------------------------------------------------------- P1: a sync the kernel does not take refuses the start
// The kernel adds the cost of a step it refuses for the budget, so after `resume --extra 0` spent equals capNow and even
// the sync of cost 0 is over the budget: it halts the session, and the start is refused (no run for a tree it does not
// run on). After a real resume the change is counted and the run starts.
for (const gate of GATES) {
  test(`P1 ${gate}: at the budget the sync before the start is not taken: the start is refused, no run is saved`, () => {
    const d = repo(3, {cap: '4', cost: '1'})
    for (let i = 0; i < 6 && !saved(d).k.halted; i++) ev(d, 'PreToolUse', 'Bash', {command: 'ls'})
    assert.equal(saved(d).k.halted, true, 'the budget is reached')
    assert.equal(cliInProcess(['resume', '--extra', '0', '--repo', d]).code, 0)
    const s0 = saved(d)
    assert.equal(s0.k.halted, false); assert.equal(s0.k.spent, s0.k.capNow, 'spent equals the budget')
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 7\n') // outside any hook
    const r = pre(d, gate, `p1-budget-${gate}`)
    assert.equal(r.code, 2, r.msg); assert.match(r.msg ?? '', /budget reached/)
    let s = saved(d)
    assert.equal(s.k.halted, true); assert.equal(s.k.treeRev, s0.k.treeRev, 'the change is not counted'); assert.deepEqual(s.open, [], 'no run saved')
    assert.equal(readState(findRepo(d)).runs?.[gate], undefined)
    assert.equal(cliInProcess(['resume', '--extra', '10', '--repo', d]).code, 0)
    assert.equal(pre(d, gate, `p1-budget2-${gate}`).code, 0)
    s = saved(d)
    assert.equal(s.k.treeRev, s0.k.treeRev + 1, 'counted before the start'); assert.deepEqual(s.open, [gate])
  })
}

// ---------------------------------------------------------------- a start that reuses the id of a closed run
// The same call delivered again (its PreToolUse and its post event), or a new run with a reused id: either way the start
// opens no run, its result is superseded and counts nothing, and the gate is left unconfirmed.
for (const gate of GATES) {
  test(`${gate}: a start with the id of a run that already reported opens no run: its failure counts once, its late pass passes nothing`, () => {
    const d = repo()
    assert.equal(pre(d, gate, `dup-${gate}`).code, 0)
    failure(d, gate, `dup-${gate}`)
    let s = saved(d)
    assert.equal(s.fails(gate), 1); assert.deepEqual(s.open, [])
    const again = pre(d, gate, `dup-${gate}`)
    assert.equal(again.code, 0); assert.match(again.msg ?? '', /reuses the run id/)
    s = saved(d)
    assert.deepEqual(s.open, [gate], 'unconfirmed, no new run of that id')
    assert.notEqual(readState(findRepo(d)).runs?.[gate]?.id, `dup-${gate}`)
    failure(d, gate, `dup-${gate}`) // the failure delivered again
    s = saved(d)
    assert.equal(s.fails(gate), 1, 'counted once')
    post(d, gate, `dup-${gate}`, {tool_response: clean}) // a late pass of that id
    s = saved(d)
    assert.equal(s.ok(gate), false); assert.deepEqual(s.open, [gate]); assert.equal(s.fails(gate), 1)
    assert.equal(restart(d).commit, 2, 'commit refused after a restart')
    assert.equal(pre(d, gate, `dup2-${gate}`).code, 0)
    assert.equal(post(d, gate, `dup2-${gate}`, {tool_response: clean}).code, 0)
    s = saved(d)
    assert.ok(s.ok(gate)); assert.deepEqual(s.open, []); assert.equal(s.fails(gate), 0)
  })
}

// ---------------------------------------------------------------- O-26 (A): a reused run id pays the cost of every call
// A client that sends one run id again and again (pre X, a failure of X, then pre X and a failure of X many times) counts
// the failure once, but each such start and each superseded result pays the cost of a call, as an unmatched result
// does: the budget halts the session. A PreToolUse delivered again while the run of that id is still open is no new
// call of the gate and pays nothing (as before).
// Two budgets of different parity: the session is halted once by a reused start (refused, exit 2) and once by a
// superseded result.
for (const gate of GATES) for (const cap of ['12', '13']) {
  test(`${gate} (cap ${cap}): a client that repeats one run id pays for each start and result of it, so the budget halts it; the failure counts once`, () => {
    const d = repo(3, {cap, cost: '1'})
    const id = `rep-${gate}`
    const s0 = saved(d)
    assert.equal(pre(d, gate, id).code, 0)
    assert.equal(pre(d, gate, id).code, 0) // the PreToolUse of the open run delivered again
    let s = saved(d)
    assert.equal(s.k.spent, s0.k.spent, 'a start of an open run of the same id pays nothing'); assert.deepEqual(s.open, [gate])
    failure(d, gate, id)
    s = saved(d)
    assert.equal(s.fails(gate), 1); assert.equal(s.k.spent, s0.k.spent + 1, 'the counted failure pays once')
    const s1 = s
    const again = pre(d, gate, id)
    assert.equal(again.code, 0, again.msg)
    assert.equal(saved(d).k.spent, s1.k.spent + 1, 'a start with the id of a closed run pays the cost of a call')
    failure(d, gate, id)
    s = saved(d)
    assert.equal(s.k.spent, s1.k.spent + 2, 'its superseded result pays the cost of a call'); assert.equal(s.fails(gate), 1, 'counted once')
    let rounds = 0, by = ''
    while (!saved(d).k.halted && rounds < 20) {
      rounds++
      const p = pre(d, gate, id)
      if (saved(d).k.halted) {
        // the reused start reached the budget: refused, the session halted
        by = 'start'; assert.equal(p.code, 2); assert.match(p.msg ?? '', /budget reached/); break
      }
      assert.equal(p.code, 0, p.msg)
      failure(d, gate, id)
      if (saved(d).k.halted) by = 'result'
    }
    s = saved(d)
    assert.equal(by, cap === '12' ? 'result' : 'start', `halted by ${by}`)
    assert.equal(s.k.halted, true, `the budget halts the session (after ${rounds} more rounds)`); assert.ok(rounds < 20)
    assert.equal(s.k.spent, s.k.capNow, 'spent up to the cap'); assert.equal(s.fails(gate), 1, 'the failure still counted once')
    const halted = pre(d, gate, id)
    assert.equal(halted.code, 2); assert.match(halted.msg ?? '', /PAUSE \(stopbar\).*resume --extra/)
    assert.equal(restart(d).commit, 2, 'no commit after a restart')
  })
}

// ---------------------------------------------------------------- the fuzzer model on the same path
test('the fuzzer model agrees with the wrapper: a gate start at the budget after `resume --extra 0` and a human edit is refused, with and without an id', async () => {
  const actions = [
    {t: 'build', outcome: 'pass', out: 'w'}, {t: 'build', outcome: 'pass', out: 'w'}, // a start without an id waits
    ...Array.from({length: 8}, () => ({t: 'shell', cmd: 'ls -la'})), // the budget is reached
    {t: 'resume', extra: 0}, {t: 'humanEdit', file: 'src/c0.mjs', content: 'h1'},
    {t: 'build', outcome: 'pass'}, // refused by its own sync, without an id
    {t: 'resume', extra: 0}, {t: 'fulltest', outcome: 'pass', id: true}, // refused by its own sync, with an id
    {t: 'resume', extra: 20}, {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'b1'},
    {t: 'build', outcome: 'pass', out: 'v'}, {t: 'build', outcome: 'interrupt', out: 'v2'}, {t: 'commit', heredoc: false, msg: 'b2'},
  ]
  const out = await wrapperTarget.execute({seed: 0, params: {maxRetries: 3, cap: 6, cost: 1}, actions} as never, join(DIR, 'seq-budget'))
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
})
