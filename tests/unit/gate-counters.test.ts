// Counters and budget: a result is counted and paid once, an id-less or repeated one never; maxRetries recognised failures halt the session.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {runEvent} from '../../dist/hook.js'
import {MAX_DONE_RUNS} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitBind, kitIdless, kitKernel, kitMatch, kitRunId} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-counters')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist-rev2.test.ts (helpers: kitMatch)
{
const {CLI, BUILD, TEST, repo, ev, pre, pass, fail, gate, run, cli, fresh, unconfirmed, tcase, note, refused} = kitMatch(join(DIR, 'match'))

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
  const again2 = cli(d, ['hook'], JSON.stringify(failureEvent(d))) // the CLI reads the state again in this process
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
}

// ================================================================ cases of gate-persist-rev3.test.ts (helpers: kitIdless)
{
const {GATES, other, fails, ok, repo, edit, event, ev, pre, passEvent, failEvent, pass, fail, client, green, run, again, statePath, seenOf, fresh, unconfirmed, tcase, note, refused, allowed, gate_} = kitIdless(join(DIR, 'idless'))

// ---------------------------------------------------------------- F: the bounded history of fingerprints
for (const [gate, cmd] of GATES) {
  tcase(`F ${gate}: the 16th distinct id-less result is not recorded either (revision 7, N3), the 17th stays unconfirmed; repeats take no place`, () => {
    assert.equal(MAX_DONE_RUNS, 16)
    const d = repo()
    green(d) // one fingerprint per gate
    for (let i = 2; i <= 15; i++) client(d, cmd, true, `${gate} ok, run ${i}`)
    assert.equal(seenOf(d, gate).length, 15)
    // repeats of known events take no place
    pass(d, cmd, `${gate} ok, run 7`); again(d, passEvent(d, cmd, `${gate} ok, run 9`))
    assert.equal(seenOf(d, gate).length, 15)
    // the 16th distinct event: since revision 7 (N3) not recorded either (a failure of an id-less run)
    const r16 = client(d, cmd, false, `exit 1, run 16`)
    let f = fresh(d)
    note(`F ${gate} hook: 16th distinct event (a failure)`, 1, r16, f)
    assert.equal(seenOf(d, gate).length, MAX_DONE_RUNS)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate])
    refused(f, '16th: an id-less failure, unconfirmed')
    // the 17th: not recorded, the gate stays unconfirmed
    const r17 = client(d, cmd, true, `${gate} ok, run 17`)
    f = fresh(d)
    note(`F ${gate} hook: 17th distinct event (a pass)`, 0, r17, f)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate])
    refused(f, '17th id-less pass')
    assert.match(r17.msg ?? '', /history/); assert.match(r17.msg ?? '', new RegExp(`run ${gate}`))
    assert.match(f.commitMsg, new RegExp(`run ${gate}`))
    // the other gate keeps its own history
    const [og, ocmd] = other(gate)
    const o = client(d, ocmd, false, `${og} exit 1, other gate`)
    f = fresh(d)
    note(`F ${gate} hook: an id-less failure of the ${og} gate`, 1, o, f)
    assert.equal(fails(f, og), 0, 'not counted (N3), in its own history'); assert.equal(seenOf(d, og).length, 2)
    // recovery: `stopbar run` for both gates
    const rb = run(d, og), rg = run(d, gate)
    f = fresh(d)
    note(`F ${gate} run ${og} + run ${gate}: recovery`, 0, rg, f)
    assert.equal(rb.code, 0, rb.msg); assert.equal(rg.code, 0, rg.msg); allowed(f, 'recovery by stopbar run')
    // neither the recovery, a restart nor a new revision makes id-less results count again
    const after1 = client(d, cmd, false, `exit 1, after the recovery`)
    f = fresh(d)
    note(`F ${gate} hook: id-less failure after the recovery`, 1, after1, f)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'after the recovery')
    edit(d, 3)
    assert.equal(run(d, og).code, 0)
    const after2 = client(d, cmd, true, `${gate} ok, new revision`)
    f = fresh(d)
    note(`F ${gate} hook: id-less pass at a new revision`, 0, after2, f)
    assert.equal(ok(f, gate), false); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'new revision')
    // a client run with an id still records
    const rec = gate_(d, cmd)
    f = fresh(d)
    note(`F ${gate} hook: a run with a tool_use_id passes`, 0, rec, f)
    allowed(f, 'recovery by a run with an id')
  })

  tcase(`F ${gate}: a failure delivered again after it left the full history, by a new process: not counted, no halt`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
    const first = failEvent(d, cmd, undefined, {tool_use_id: `f-first-${gate}`})
    assert.equal(pre(d, cmd, {tool_use_id: `f-first-${gate}`}).code, 0)
    assert.equal(runEvent(first).code, 0)
    let f = fresh(d)
    assert.equal(fails(f, gate), 1)
    // user interrupts of id-less runs fill the history (they count nothing) and push the failure out of it
    for (let i = 1; i <= MAX_DONE_RUNS; i++) { pre(d, cmd); ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: `Interrupted by user ${i}`, is_interrupt: true}) }
    assert.equal(seenOf(d, gate).length, MAX_DONE_RUNS)
    f = fresh(d)
    assert.equal(fails(f, gate), 1)
    const dup = again(d, first)
    f = fresh(d)
    note(`F ${gate} hook: the failure again after it left the history (new process)`, 1, dup, f)
    assert.equal(fails(f, gate), 1, 'not counted again'); assert.equal(f.k.halted, false, 'no halt by maxRetries')
    refused(f, 'failure delivered again')
    const rec = run(d, gate)
    f = fresh(d)
    note(`F ${gate} run ${gate}: recovery`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
  })

  tcase(`F ${gate}: a full history saved by the previous revision reads; the next id-less result stays unconfirmed`, () => {
    const d = repo()
    green(d)
    // since 1.3.0, revision 7 (N3): only the failure of a run with its own id makes the gate red
    assert.equal(pre(d, cmd, {tool_use_id: `f-red-${gate}`}).code, 0); fail(d, cmd, 'exit 1, before the saved history', {tool_use_id: `f-red-${gate}`}) // red
    const s = JSON.parse(readFileSync(statePath(d), 'utf8'))
    // runs.seen as revision 2 writes it: the last MAX_DONE_RUNS fingerprints (32 hex digits each)
    const full = Array.from({length: MAX_DONE_RUNS}, (_, i) => i.toString(16).padStart(32, 'a'))
    writeFileSync(statePath(d), JSON.stringify({...s, runs: {...s.runs, seen: {...s.runs?.seen, [gate]: full}}}))
    const r = client(d, cmd, true, `${gate} ok, after the saved history`)
    const f = fresh(d)
    note(`F ${gate} hook: id-less pass on a full history of revision 2`, 0, r, f)
    assert.equal(ok(f, gate), false); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'full history of revision 2')
    assert.equal(run(d, gate).code, 0)
    allowed(fresh(d), 'recovery by stopbar run')
  })
}
}

// ================================================================ cases of gate-persist-rev4.test.ts (helpers: kitKernel)
{
const {CLI, GATES, other, repo, event, pre, failEvent, pass, fail, client, withId, green, run, again, kern, fresh, unconfirmed, fails, tcase, note, refused, allowed, diag} = kitKernel(join(DIR, 'kernel'))

// ---------------------------------------------------------------- J: budget and failure counters
for (const [gate, cmd] of GATES) {
  // since stage 3A2 (O-26): a repeated event and a superseded run are still not counted, but each such call pays the
  // cost of a call, as an unmatched result does (a client that repeats one id reaches the budget)
  tcase(`J ${gate} (#2): a result is counted and paid once; a repeated event and a superseded run are not counted, each call pays its cost`, () => {
    const d = repo({'max-retries': '3'})
    green(d, true)
    const k0 = kern(d)
    const a = withId()
    const f1 = client(d, cmd, false, undefined, a)
    let k = kern(d)
    diag(`J ${gate}: failure with id ${a.tool_use_id}: stopbar ${f1.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.equal(fails(k, gate), 1); assert.equal(k.spent, k0.spent + 1)
    // the same result again, in process and through the CLI in this process
    const d1 = fail(d, cmd, undefined, a), d2 = again(d, failEvent(d, cmd, undefined, a))
    k = kern(d)
    diag(`J ${gate}: the same failure again: stopbar ${d1.code}/${d2.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.equal(fails(k, gate), 1); assert.equal(k.spent, k0.spent + 3, 'O-26: each of the two repeated events pays one call')
    let f = fresh(d)
    refused(f, 'a counted failure')
    // two runs with their own ids, one after the other: each counted and paid once
    const k1 = kern(d)
    client(d, cmd, false, undefined, withId())
    k = kern(d)
    assert.equal(fails(k, gate), 2); assert.equal(k.spent, k1.spent + 1)
    // two overlapping runs with their own ids: the newer one decides, the replaced one is not counted (O-26: it pays one call)
    const x = withId(), y = withId()
    assert.equal(pre(d, cmd, x).code, 0); assert.equal(pre(d, cmd, y).code, 0)
    const k2 = kern(d)
    const lx = fail(d, cmd, undefined, x)
    k = kern(d)
    diag(`J ${gate}: the replaced run fails: stopbar ${lx.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.match(lx.msg ?? '', /newer run/)
    assert.equal(fails(k, gate), 2); assert.equal(k.spent, k2.spent + 1, 'O-26: the superseded result pays one call')
    pass(d, cmd, undefined, y)
    f = fresh(d)
    note(`J ${gate}: the newer run passes`, 0, {code: 0}, f)
    assert.equal(fails(f, gate), 0); allowed(f, 'the newer run passed')
  })

  tcase(`J ${gate} (#2): id-less failures, repeated or not, are not counted (revision 7, N3), the gate unconfirmed`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    client(d, cmd, false)
    const k0 = kern(d)
    assert.equal(fails(k0, gate), 0)
    const out = client(d, cmd, false) // a new start, the same failure text
    const k = kern(d)
    const f = fresh(d)
    note(`J ${gate}: an id-less repeated failure`, 1, out, f)
    assert.equal(fails(k, gate), 0); assert.equal(k.spent, k0.spent + 1, 'revision 7, point 3: the call pays its cost'); assert.equal(k.halted, false)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'repeated id-less failure')
  })
}
}

// ================================================================ cases of gate-persist-rev6.test.ts (helpers: kitBind)
{
const {CLI, GATES, repo, event, ev, pre, pass, failEvent, interrupt, client, run, cli, failsOf, openOnDisk, toEdge, decide, decideCli, tcase, note, refused, green, recover, diag} = kitBind(join(DIR, 'bind'))

// ---------------------------------------------------------------- W: id-less failures and interrupts as before
for (const [gate, cmd] of GATES) {
  tcase(`W ${gate} (control): an id-less failure after its own start counts nothing (F2); an interrupt after an id-less pass keeps the gate unconfirmed`, () => {
    const d = repo()
    green(d)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate} exit 1, with its own start`)
    assert.equal(pre(d, cmd).code, 0)
    runEvent(fe)
    assert.equal(failsOf(d, gate), f0, 'F2: not counted')
    cli(d, ['hook'], JSON.stringify(fe)) // delivered again through the CLI in this process
    assert.equal(failsOf(d, gate), f0, 'never counted (F2)')
    refused(decide(d), gate, 'a counted id-less failure, then the same event again')
    assert.equal(run(d, gate).code, 0) // green again
    assert.equal(pre(d, cmd).code, 0); pass(d, cmd, `${gate} ok, W`) // an id-less pass: unconfirmed
    assert.equal(pre(d, cmd).code, 0)
    const i = interrupt(d, cmd) // an interrupted id-less retry
    const v = decideCli(d)
    note(`W ${gate}: an interrupted id-less retry after an id-less pass, read by new processes`, i, v)
    refused(v, gate, 'an interrupt after an id-less pass')
    assert.equal(failsOf(d, gate), 0, 'an interrupt is no failure')
    recover(d, gate, cmd, 'run id', `W ${gate}`)
  })
}

// ---------------------------------------------------------------- Z: review of freeze 2
for (const [gate, cmd] of GATES) {
  for (const how of ['background', 'no exit status'] as const) {
    tcase(`Z ${gate}, ${how} (review r6): after an id-less start reported ${how === 'background' ? 'in the background' : 'without an exit status'}, an id-less failure without a start counts nothing (F2)`, () => {
      const d = repo()
      green(d)
      const f0 = failsOf(d, gate)
      assert.equal(pre(d, cmd).code, 0) // run A, no id
      const p = how === 'background'
        ? ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-z'}})
        : ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: ''}, stopbar: {adapter: 'codex', rawKeys: [], requireExitCode: true}})
      diag(`Z ${gate} ${how}: the report of run A | stopbar ${p.code} | ${(p.msg ?? '').slice(0, 200)}`)
      assert.equal(p.code, 2)
      assert.match(p.msg ?? '', /Until a run with a known exit status reports, the (build|test) gate stays unconfirmed/)
      assert.deepEqual(openOnDisk(d), [gate])
      const fe = failEvent(d, cmd, `${gate} exit 1, ${how}, a failure without a start`)
      const f = runEvent(fe)
      assert.equal(failsOf(d, gate), f0, 'F2: not counted')
      refused(decide(d), gate, 'F2: unconfirmed')
      const again = cli(d, ['hook'], JSON.stringify(fe)) // the same event again, through the CLI in this process
      const v = decideCli(d)
      note(`Z ${gate} ${how}: the failure (${f.code}) and the same event again (${again.code}), read by new processes`, f, v)
      assert.equal(failsOf(d, gate), f0, 'never counted (F2)')
      refused(v, gate, 'after a restart')
      recover(d, gate, cmd, 'stopbar run', `Z ${gate} ${how}`)
    })
  }

  tcase(`Z ${gate}, halted refusal (review r6): the report of a gate call refused while halted counts nothing (F2, revision 7), also after an id-less pass`, () => {
    const d = repo({cap: '15'})
    green(d)
    assert.equal(pre(d, cmd).code, 0)
    pass(d, cmd, `${gate} ok, run A`) // an id-less pass: no id-less start waits now
    toEdge(d)
    assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
    assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate}: refused while halted`)
    const rep = runEvent(fe) // the report of the refused call, after resume
    let v = decide(d)
    note(`Z ${gate} halted: the report of the refused call`, rep, v)
    assert.equal(failsOf(d, gate), f0, 'F2: the report of a refused call is not counted')
    refused(v, gate, 'the report of a refused call')
    cli(d, ['hook'], JSON.stringify(fe)) // the same event again, through the CLI in this process
    v = decideCli(d)
    note(`Z ${gate} halted: the same report again, read by new processes`, null, v)
    assert.equal(failsOf(d, gate), f0, 'never counted (F2)')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `Z ${gate} halted`)
  })

  tcase(`Z ${gate}, halted refusal without a post event (review r6, regression): a later id-less failure without a start counts nothing (F2)`, () => {
    const d = repo({cap: '15'})
    green(d)
    toEdge(d)
    assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
    assert.equal(pre(d, cmd).code, 2) // refused while halted; the client sends no post event for it
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate} exit 1, a failure without a start`)
    const f = runEvent(fe)
    let v = decide(d)
    note(`Z ${gate} regression: a failure without a start after the refused call`, f, v)
    assert.equal(failsOf(d, gate), f0, 'F2: not counted')
    refused(v, gate, 'a failure without a start after a refused call')
    cli(d, ['hook'], JSON.stringify(fe)) // the same event again, through the CLI in this process
    v = decideCli(d)
    note(`Z ${gate} regression: the same failure again, read by new processes`, null, v)
    assert.equal(failsOf(d, gate), f0, 'never counted (F2)')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `Z ${gate} regression`)
  })
}
}

// ================================================================ cases of gate-persist-rev7.test.ts (helpers: kitRunId)
{
const {CLI, GATES, repo, event, pre, pass, failEvent, fail, withId, client, run, runExit, cli, disk, kernelOf, okRevOf, failsOf, decide, restart, tcase, note, refused, allowed, green, recover, diag} = kitRunId(join(DIR, 'runid'))

// ---------------------------------------------------------------- N3: failures
for (const [gate, cmd] of GATES) {
  for (const start of [false, true]) {
    tcase(`N3 ${gate}: an id-less failure ${start ? 'after an id-less start' : 'without a start'} after a green gate leaves it unconfirmed and counts nothing`, () => {
      const d = repo()
      green(d)
      if (start) assert.equal(pre(d, cmd).code, 0)
      const r = fail(d, cmd, 'Command failed with exit code 1')
      const v = decide(d)
      note(`N3 ${gate}: id-less failure${start ? ' after a start' : ''}`, r, v)
      refused(v, `N3 ${gate}: id-less failure`, [gate])
      assert.equal(failsOf(d, gate), 0, 'no failure counted')
      assert.match(r.msg ?? '', /stopbar run (build|test)/, 'the NOTE names `stopbar run`')
      assert.match(r.msg ?? '', /maxRetries/, 'the NOTE says `stopbar run` counts toward maxRetries')
      const st = restart(d, `N3 ${gate}: id-less failure`, {allowed: false, unconfirmed: [gate]})
      assert.equal(st.kernel[gate === 'build' ? 'buildFails' : 'testFails'], 0)
      recover(d, gate, cmd, start ? 'run id' : 'stopbar run', `N3 ${gate}: id-less failure`)
    })
  }
  tcase(`N3 ${gate}: an id-less failure does not close the open run of a client with an id`, () => {
    const d = repo()
    green(d)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const r = fail(d, cmd, 'Command failed with exit code 1')
    note(`N3 ${gate}: id-less failure while a run with an id is open`, r, decide(d))
    assert.equal(disk(d).runs[gate].id, id.tool_use_id, 'the run with an id is still open')
    assert.equal(failsOf(d, gate), 0)
    const own = pass(d, cmd, '', id)
    const v = decide(d)
    note(`N3 ${gate}: the pass of the run with an id`, own, v)
    assert.equal(own.code, 0, own.msg)
    allowed(v, `N3 ${gate}: the run with an id`)
    restart(d, `N3 ${gate}: the run with an id`, {allowed: true, unconfirmed: []})
  })
  tcase(`N3 ${gate}: a failure of the current run with an id is counted once, also when delivered again after a restart`, () => {
    const d = repo()
    green(d)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const r = fail(d, cmd, 'Command failed with exit code 1', id)
    const v = decide(d)
    note(`N3 ${gate}: failure with an id`, r, v)
    refused(v, `N3 ${gate}: failure with an id`, [])
    assert.equal(failsOf(d, gate), 1)
    // the same event again, through the CLI in this process (a restart)
    const again = cli(d, ['hook'], JSON.stringify(failEvent(d, cmd, 'Command failed with exit code 1', id)))
    diag(`N3 ${gate}: delivered again after a restart | stopbar ${again.code} | ${again.msg.split('\n')[0].slice(0, 200)}`)
    assert.equal(failsOf(d, gate), 1, 'counted once')
    assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev)
    // a failure of `stopbar run` is counted once too
    assert.equal(runExit(d, gate, 1).code, 1)
    assert.equal(failsOf(d, gate), 2)
    recover(d, gate, cmd, 'stopbar run', `N3 ${gate}: failure with an id`)
  })
  tcase(`N3 ${gate}: id-less failures never halt the session; maxRetries recognized failures halt it`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    for (let i = 0; i < 4; i++) fail(d, cmd, `Command failed with exit code 1 (${i})`)
    assert.equal(failsOf(d, gate), 0); assert.equal(kernelOf(d).halted, 0, 'id-less failures do not halt')
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    fail(d, cmd, 'Command failed with exit code 1', id)
    assert.equal(failsOf(d, gate), 1); assert.equal(kernelOf(d).halted, 0)
    const r = runExit(d, gate, 1)
    const v = decide(d)
    note(`N3 ${gate}: second recognized failure`, r, v)
    assert.equal(failsOf(d, gate), 2); assert.equal(kernelOf(d).halted, 1, 'halted after maxRetries recognized failures')
    const st = restart(d, `N3 ${gate}: halted`, {allowed: false, unconfirmed: []})
    assert.equal(st.kernel.halted, true)
  })
}
}
