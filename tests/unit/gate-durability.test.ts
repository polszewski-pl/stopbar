// Write and durability: a gate result, or a gate left unconfirmed, is on disk before the event log entries and the tree sync, and stays there when a later step of the same call fails.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
// A case marked (3T, Wnn) is new: it kills the wrapper mutant Wnn of tests/wrapper-mutants.ts.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {runEvent} from '../../dist/hook.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitFaults, kitKernel, kitMatch} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-durability')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist.test.ts (helpers: kitFaults)
{
const {TMP, CLI, BUILD, TEST, repo, pre, pass, fail, gate, green, run, cli, fresh, tcase, note, refused, withFault, afterGate, nth, repoCount, diag} = kitFaults(join(DIR, 'faults'))

// ---------------------------------------------------------------- case 1: a registered failure after a pass on the same tree
tcase('case 1: a failed full test run after a pass, then the tree sync fails: red, testFails + 1, commit refused', () => {
  const d = repo()
  const g0 = green(d)
  // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
  // the 1st git add is the sync in PreToolUse of the gate (since stage 3A2, P1); the 2nd is the sync after the result
  const out = withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'case1-test'}), nth(2))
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
  // the 1st git add is the sync in PreToolUse of the gate (since stage 3A2, P1); the 2nd is the sync after the result
  const out = withFault('sync', () => gate(d, BUILD, false, {tool_use_id: 'case1-build'}), nth(2))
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
  // the 1st git add is the sync in PreToolUse of the gate (since stage 3A2, P1); the 2nd is the sync after the result
  withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'retry-1'}), nth(2))
  assert.equal(fresh(d).k.testFails, 1)
  const out = withFault('sync', () => gate(d, TEST, false, {tool_use_id: 'retry-2'}), nth(2))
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

for (const [g, cmd] of [['build', BUILD], ['test', TEST]] as const) {
  tcase(`case 1 (3A2, P1) ${g}: the tree sync in PreToolUse of the gate fails: FAIL-CLOSED, no start saved, counters unchanged`, () => {
    const d = repo()
    const g0 = green(d)
    const out = withFault('sync', () => pre(d, cmd, {tool_use_id: `p1-sync-${g}`}))
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    let f = fresh(d)
    note(`1 hook: the sync in PreToolUse of ${g} fails`, -1, out, f)
    assert.deepEqual((f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate), [], 'no run start saved')
    assert.equal(f.k.buildFails, g0.k.buildFails); assert.equal(f.k.testFails, g0.k.testFails)
    assert.equal(f.k.treeRev, g0.k.treeRev)
    assert.ok(f.allowed, 'the refused call changed nothing: the earlier pass of the same tree stands')
    // a post event of the refused call names no saved start: it counts nothing
    fail(d, cmd, {tool_use_id: `p1-sync-${g}`})
    f = fresh(d)
    assert.equal(f.k.buildFails, g0.k.buildFails); assert.equal(f.k.testFails, g0.k.testFails)
  })
}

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
  const mark = join(TMP, `mark-${repoCount()}`)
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
}

// ================================================================ cases of gate-persist-rev2.test.ts (helpers: kitMatch)
{
const {CLI, TEST, repo, pre, pass, fail, green, run, fresh, unconfirmed, tcase, note, refused, withResultEntryFault} = kitMatch(join(DIR, 'match'))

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
}

// ================================================================ cases of gate-persist-rev4.test.ts (helpers: kitKernel)
{
const {BUILD, TEST, GATES, repo, event, pre, failEvent, pass, fail, client, withId, green, run, again, fresh, unconfirmed, fails, tcase, note, refused, withFault} = kitKernel(join(DIR, 'kernel'))

// ---------------------------------------------------------------- H: the gate on disk before the log and the tree sync
for (const [gate, cmd] of GATES) {
  for (const fault of ['log:payload:', 'log:post:unmatched-gate-run', 'sync'] as const) {
    tcase(`H ${gate}, fault ${fault}: a repeated id-less result leaves the gate unconfirmed on disk`, () => {
      const d = repo()
      green(d)
      const out = withFault(fault, () => pass(d, cmd)) // the pass of the green run again, without a start
      const f = fresh(d)
      note(`H ${gate} hook: repeated pass, fault ${fault}`, 0, out, f)
      assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
      assert.deepEqual(unconfirmed(f), [gate], 'unconfirmed on disk')
      refused(f, `fault ${fault}`)
    })
  }

  tcase(`H ${gate} post only, fault in the payload entry: a failure without a start counts nothing and leaves the gates unconfirmed (revision 7, N2, N3)`, () => {
    const d = repo()
    pass(d, BUILD); pass(d, TEST) // a client that sends only post events (as in 1.2): since revision 7 (N2) no gate passes
    refused(fresh(d), 'post only: unconfirmed')
    const out = withFault('log:payload:', () => fail(d, cmd))
    let f = fresh(d)
    note(`H ${gate} post only: failure, payload entry fails`, 1, out, f)
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), ['build', 'test'])
    refused(f, 'failure without a start')
    const dup = again(d, failEvent(d, cmd))
    f = fresh(d)
    note(`H ${gate} post only: the same failure again (new process)`, 1, dup, f)
    assert.equal(fails(f, gate), 0, 'never counted (N3)')
  })

  tcase(`H ${gate}: the state write itself fails: a counted start stays unconfirmed; a result without a start is lost (boundary)`, () => {
    const d = repo()
    green(d, true)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const out = withFault('state-write', () => fail(d, cmd, undefined, id))
    let f = fresh(d)
    note(`H ${gate} hook: failure with a start, state write fails`, 1, out, f)
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'open run')
    // post only (no start was ever saved): nothing reaches the disk, the gate stays as it was
    const p = repo()
    pass(p, BUILD); pass(p, TEST)
    const lost = withFault('state-write', () => fail(p, cmd))
    f = fresh(p)
    note(`H ${gate} post only: failure, state write fails (boundary)`, 1, lost, f)
    assert.equal(lost.code, 2); assert.match(lost.msg ?? '', /FAIL-CLOSED/)
    assert.equal(fails(f, gate), 0, 'not on disk')
  })

  // (3T, W02) a call without a kernel step saves its state only at the end: the state goes to disk before the log entries
  tcase(`H ${gate}, fault in the interrupt entry: an interrupted retry of an unconfirmed gate closes its run on disk before the log, so a late pass of that run confirms nothing`, () => {
    const d = repo()
    green(d, true)
    assert.equal(pass(d, cmd).code, 2) // a result of unknown origin: the gate is unconfirmed
    assert.deepEqual(unconfirmed(fresh(d)), [gate], 'unconfirmed before the retry')
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const out = withFault('log:post:user-interrupt', () => runEvent(event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Interrupted by user', is_interrupt: true, ...id})))
    let f = fresh(d)
    note(`H ${gate} hook: interrupted retry, the interrupt entry fails`, 130, out, f)
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    assert.deepEqual(unconfirmed(f), [gate], 'unconfirmed on disk'); refused(f, 'interrupted retry')
    const late = pass(d, cmd, 'the late pass of the interrupted run', id)
    f = fresh(d)
    note(`H ${gate} hook: the late pass of the interrupted run`, 0, late, f)
    assert.deepEqual(unconfirmed(f), [gate], 'still unconfirmed: the run was closed on disk'); refused(f, 'late pass of a closed run')
  })
}
}
