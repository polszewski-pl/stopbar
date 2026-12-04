// Result attribution, runs with an id and `stopbar run`: a result counts only for the open run it names, at the tree that run started on.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import fs, {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {human, init} from '../../dist/commands.js'
import {doctor} from '../../dist/doctor.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import {validateState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitBind, kitFaults, kitKernel, kitRunId, type Recovery} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-attribution-runs')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist.test.ts (helpers: kitFaults)
{
const {CLI, TEST, repo, ev, pre, pass, fail, gate, green, run, fresh, tcase, note, refused, afterGate} = kitFaults(join(DIR, 'faults'))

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
  // the state.json as 1.2.3 writes it: {version, kernel, snapshot, params}; since the hash chain of events.jsonl (stage 3P)
  // also journalHead, the hash of the last journal entry
  const v12 = JSON.parse(fs.readFileSync(join(d, '.git', 'stopbar', 'state.json'), 'utf8'))
  assert.deepEqual(Object.keys(v12).sort(), ['journalHead', 'kernel', 'params', 'snapshot', 'version'])
  assert.doesNotThrow(() => validateState(v12))
  // a state.json written before the journal head existed has no such field, and reads as before
  const {journalHead: _head, ...noHead} = v12
  assert.deepEqual(Object.keys(noHead).sort(), ['kernel', 'params', 'snapshot', 'version'])
  assert.doesNotThrow(() => validateState(noHead))
  const att = {id: 'x', rev: 1, snapshot: 'b'.repeat(40)}
  assert.doesNotThrow(() => validateState({...v12, runs: {test: att}}))
  for (const bad of [{test: {...att, rev: -1}}, {test: {...att, snapshot: 'nope'}}, {lint: att}, [att], {build: {...att, id: ''}}])
    assert.throws(() => validateState({...v12, runs: bad}), /runs/, JSON.stringify(bad))
  assert.ok(fresh(d).k.treeRev >= 1)
})
}

// ================================================================ cases of gate-persist-rev4.test.ts (helpers: kitKernel)
{
const {GATES, other, repo, edit, event, pre, passEvent, failEvent, pass, fail, client, withId, green, run, cli, again, runsOf, fresh, unconfirmed, fails, tcase, note, refused, allowed} = kitKernel(join(DIR, 'kernel'))

// ---------------------------------------------------------------- I: which run a result belongs to
for (const [gate, cmd] of GATES) {
  tcase(`I ${gate} (#6): a repeated event and a late pass of the earlier run do not confirm a newer run on a newer tree`, () => {
    const d = repo()
    green(d) // runs.seen holds the pass P of the green run, no id-less start waits
    assert.equal(pre(d, cmd).code, 0) // run A
    const dup = again(d, passEvent(d, cmd)) // P delivered again
    let f = fresh(d)
    note(`I ${gate} hook: run A open, the earlier pass again`, 0, dup, f)
    refused(f, 'repeated pass')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run B on the new tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    f = fresh(d)
    note(`I ${gate} hook: run B open, the late pass of run A`, 0, lateA, f)
    assert.notEqual(gate === 'build' ? f.k.buildOkRev : f.k.testsOkRev, f.k.treeRev, 'the late pass of A does not pass the new tree')
    refused(f, 'late pass of an earlier run'); assert.deepEqual(unconfirmed(f), [gate])
    const ownB = pass(d, cmd, `${gate} ok, run B`)
    f = fresh(d)
    note(`I ${gate} hook: then the pass of run B`, 0, ownB, f)
    refused(f, 'two id-less results for two starts'); assert.deepEqual(unconfirmed(f), [gate])
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: recovery`, 0, rec, f)
    allowed(f, 'recovery by stopbar run')
  })

  tcase(`I ${gate} (#5): an id-less start without a result; recovery by stopbar run and by a run id; its late result confirms no newer run`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A: its result never arrives (yet)
    let f = fresh(d)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'run A without a result')
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: recovery after run A without a result`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    const b = client(d, cmd, true, `${gate} ok, run B`) // run B while A has not reported: not matched
    f = fresh(d)
    note(`I ${gate} hook: id-less run B while run A has not reported`, 0, b, f)
    refused(f, 'run B is ambiguous'); assert.deepEqual(unconfirmed(f), [gate])
    const idRun = client(d, cmd, true, `${gate} ok, with an id`, withId())
    f = fresh(d)
    note(`I ${gate} hook: recovery by a run with a tool_use_id`, 0, idRun, f)
    allowed(f, 'recovery by a run id')
    edit(d, 4)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run C on the newest tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    f = fresh(d)
    note(`I ${gate} hook: run C open, the late pass of run A`, 0, lateA, f)
    refused(f, 'late pass of run A'); assert.deepEqual(unconfirmed(f), [gate])
  })

  tcase(`I ${gate} (#5 + repeated event): after a recovery the late pass of an earlier run does not confirm a newer run`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A
    again(d, passEvent(d, cmd)) // the pass of the green run again
    assert.equal(run(d, gate).code, 0) // recovery
    allowed(fresh(d), 'recovery')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run B on the new tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    const f = fresh(d)
    note(`I ${gate} hook: after the recovery, run B open, the late pass of run A`, 0, lateA, f)
    refused(f, 'late pass of run A after a recovery'); assert.deepEqual(unconfirmed(f), [gate])
  })

  tcase(`I ${gate} (#10): stopbar reset during an id-less run on a changed tree: its late pass confirms nothing`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A on the tree of revision 2
    edit(d, 3) // the tree changes while A runs
    const rs = cli(d, ['reset', '--repo', d])
    assert.equal(rs.code, 0, rs.msg)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    const lateA = pass(d, cmd, `${gate} ok, run A after the reset`)
    let f = fresh(d)
    note(`I ${gate} hook: reset during run A, then its late pass`, 0, lateA, f)
    assert.equal(gate === 'build' ? f.build : f.tests, false, 'not passed by the run of another tree')
    refused(f, 'late pass after a reset')
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: after the reset`, 0, rec, f)
    allowed(f, 'a run after the reset')
  })

  tcase(`I ${gate} (#9): the late id-less failure of a run that stopbar run replaced leaves the gate unconfirmed (revision 7, F2), also with a new event text`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run X
    const r = run(d, gate) // replaces X and passes
    assert.equal(r.code, 0, r.msg)
    const lateX = fail(d, cmd, `${gate} exit 1, run X late`) // a fingerprint never seen before
    const f = fresh(d)
    note(`I ${gate} hook: the late failure of the replaced run X`, 1, lateX, f)
    assert.match(lateX.msg ?? '', /cannot be matched/)
    assert.equal(fails(f, gate), 0, 'not counted'); refused(f, 'F2: unconfirmed'); assert.deepEqual(unconfirmed(f), [gate])
    assert.equal(runsOf(d).anon?.[gate], 0, 'every id-less start has reported')
  })

  tcase(`I ${gate} (#7): a late failure of an older tree only makes the gate red`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A on revision 2
    edit(d, 3)
    const stale = fail(d, cmd, `${gate} exit 1, run A on the older tree`)
    let f = fresh(d)
    note(`I ${gate} hook: the failure of run A after a tree change`, 1, stale, f)
    assert.match(stale.msg ?? '', /working tree changed while/); assert.equal(fails(f, gate), 0)
    assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
    allowed(fresh(d), 'both gates at the new tree')
    const late = again(d, failEvent(d, cmd, `${gate} exit 1, another old run`)) // without a start
    f = fresh(d)
    note(`I ${gate} hook: a failure without a start after both gates passed`, 1, late, f)
    refused(f, 'a failure without a start')
  })
}
}

// ================================================================ cases of gate-persist-rev6.test.ts (helpers: kitBind)
{
const {GATES, other, repo, edit, pre, pass, withId, run, openOnDisk, decide, decideCli, tcase, note, allowed, green} = kitBind(join(DIR, 'bind'))

// ---------------------------------------------------------------- T: runs with an id and `stopbar run` record as before
for (const [gate, cmd] of GATES) {
  tcase(`T ${gate} (control): runs with their own ids at a newer tree confirm the gate; a late result of an older id does not`, () => {
    const d = repo()
    green(d)
    const a = withId()
    assert.equal(pre(d, cmd, a).code, 0) // run A at revision 2
    edit(d, 3)
    assert.equal(run(d, other(gate)).code, 0)
    const b = withId()
    assert.equal(pre(d, cmd, b).code, 0) // run B at revision 3
    const lateA = pass(d, cmd, `${gate} ok, run A late`, a)
    let v = decide(d)
    note(`T ${gate}: the late pass of run A (id)`, lateA, v)
    assert.equal(v.commit, 2, 'the late pass of run A confirms nothing'); assert.deepEqual(openOnDisk(d), [gate])
    const ownB = pass(d, cmd, `${gate} ok, run B`, b)
    v = decideCli(d)
    note(`T ${gate}: the pass of run B (id), read by new processes`, ownB, v)
    allowed(v, 'the pass of run B with its own id')
  })
}
}

// ================================================================ cases of gate-persist-rev7.test.ts (helpers: kitRunId)
{
const {TMP, BUILD, TEST, GATES, other, opts, repo, event, ev, pre, pass, fail, client, run, statePath, disk, kernelOf, failsOf, decide, restart, tcase, note, refused, allowed, green, recover, diag} = kitRunId(join(DIR, 'runid'))

// ---------------------------------------------------------------- N2: a pass without a run id never passes a gate
type Loss = 'fresh state' | 'reset of a damaged state' | 'init --force'
const LOSSES: Loss[] = ['fresh state', 'reset of a damaged state', 'init --force']
for (const [gate, cmd] of GATES) {
  for (const [i, loss] of LOSSES.entries()) {
    const by: Recovery = i % 2 ? 'run id' : 'stopbar run'
    tcase(`N2 ${gate}, ${loss}: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by ${by})`, () => {
      const d = repo()
      if (loss !== 'fresh state') {
        green(d)
        if (loss === 'reset of a damaged state') { writeFileSync(statePath(d), '{"version": 2, "kern'); assert.equal(human('reset', opts({repo: d})).code, 0) }
        else assert.equal(init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', force: ''})).code, 0)
        assert.equal(disk(d).runs, undefined, `${loss}: no run history`)
      }
      assert.equal(run(d, other(gate)).code, 0) // the other gate passes, so only this gate decides
      // a client that sends results only: no PreToolUse, no tool_use_id
      const r = pass(d, cmd, `${gate} ok, a result without a start`)
      const v = decide(d)
      note(`N2 ${gate}, ${loss}: the pass without a start`, r, v)
      refused(v, `N2 ${gate}, ${loss}`, [gate])
      assert.equal(r.code, 2, 'a NOTE says the result was not recorded')
      assert.match(r.msg ?? '', /stopbar run (build|test)/, 'the NOTE names `stopbar run`')
      restart(d, `N2 ${gate}, ${loss}`, {allowed: false, unconfirmed: [gate]})
      recover(d, gate, cmd, by, `N2 ${gate}, ${loss}`)
    })
  }
  tcase(`N2 ${gate}: a pass with an id that has no saved start leaves the gate unconfirmed`, () => {
    const d = repo()
    assert.equal(run(d, other(gate)).code, 0)
    const r = pass(d, cmd, '', {tool_use_id: 'rev7-never-started'})
    const v = decide(d)
    note(`N2 ${gate}: unknown id`, r, v)
    refused(v, `N2 ${gate}: unknown id`, [gate])
    restart(d, `N2 ${gate}: unknown id`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'run id', `N2 ${gate}: unknown id`)
  })
  tcase(`N2 ${gate}: an id-less pass after an id-less start leaves the gate unconfirmed, after a green gate too`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0)
    const r = pass(d, cmd, `${gate} ok`)
    const v = decide(d)
    note(`N2 ${gate}: id-less start and pass`, r, v)
    refused(v, `N2 ${gate}: id-less start and pass`, [gate])
    restart(d, `N2 ${gate}: id-less start and pass`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'stopbar run', `N2 ${gate}: id-less start and pass`)
  })
}

// ---------------------------------------------------------------- N2: doctor
tcase('N2 doctor: the dry run passes the gates by a start and the result of the same run, and refuses a pass without a start', async () => {
  const d = repo()
  const r = await doctor({repo: d, json: true})
  const checks = (JSON.parse(r.msg).checks as {status: string; name: string; detail: string}[]).filter((c) => c.name === 'dry run')
  diag(checks.map((c) => `[${c.status}] ${c.detail}`).join(' | '))
  assert.equal(checks.length, 9)
  assert.ok(checks.every((c) => c.status === 'OK'), 'every dry-run step is OK')
  assert.ok(checks.some((c) => /a pass without a start is not recorded; a build and a full suite with a start and a result of the same run are/.test(c.detail)), 'the dry run names the start and the result of one run')
})

// ---------------------------------------------------------------- R7b: review of freeze 1
// N2: a result with an id that has no saved start is unmatched also while another run is open: it marks that run
//     unconfirmed and pays the cost, so an interrupt of that run does not bring back the earlier pass.
// N4: a result that names no saved run and has no known result (a background confirmation with an unknown id, an
//     id-less report without the required exit status) leaves the gate unconfirmed and pays the cost; no failure counts.
// Y: the history of id-less events (runs.seen) is kept by `stopbar reset` of a valid state and empty after the reset of
//    a damaged state. Fuzzer: the model covers results without a start, with and without an id.
const spentOf = (d: string) => kernelOf(d).spent
for (const [gate, cmd] of GATES) {
  tcase(`R7b N2 ${gate}: a pass with an unknown id while run a is open, then a user interrupt of a: the gate stays unconfirmed`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd, {tool_use_id: `r7b-a-${gate}`}).code, 0)
    const s0 = spentOf(d)
    const x = pass(d, cmd, '', {tool_use_id: `r7b-x-${gate}`})
    assert.equal(spentOf(d), s0 + 1, 'the unmatched result pays the cost of the call')
    const intr = ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Interrupted by user', is_interrupt: true, tool_use_id: `r7b-a-${gate}`})
    const v = decide(d)
    note(`R7b N2 ${gate}: unknown id x (${x.code}), then the interrupt of a`, intr, v)
    refused(v, `R7b N2 ${gate}: unknown id, then interrupt`, [gate])
    assert.equal(failsOf(d, gate), 0)
    restart(d, `R7b N2 ${gate}: unknown id, then interrupt`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'run id', `R7b N2 ${gate}`)
  })
  for (const how of ['no exit status, no start, no id', 'background, unknown id'] as const) {
    tcase(`R7b N4 ${gate}: a result that names no saved run (${how}) leaves the gate unconfirmed and pays the cost`, () => {
      const d = repo()
      green(d)
      const s0 = spentOf(d)
      const r = how === 'background, unknown id'
        ? pass(d, cmd, '', {tool_use_id: `r7b-bg-${gate}`, tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'r7b-bg'}})
        : ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: ''}, stopbar: {adapter: 'codex', rawKeys: [], requireExitCode: true}})
      const v = decide(d)
      note(`R7b N4 ${gate}: ${how}`, r, v)
      assert.equal(r.code, 2, r.msg)
      refused(v, `R7b N4 ${gate}: ${how}`, [gate])
      assert.equal(failsOf(d, gate), 0, 'no failure counted')
      assert.equal(spentOf(d), s0 + 1, 'the cost of the call')
      restart(d, `R7b N4 ${gate}: ${how}`, {allowed: false, unconfirmed: [gate]})
      recover(d, gate, cmd, 'stopbar run', `R7b N4 ${gate}: ${how}`)
    })
  }
  tcase(`R7b Y ${gate}: the reset of a valid state keeps the id-less history; the reset of a damaged state starts it empty`, () => {
    for (const damaged of [false, true]) {
      const d = repo()
      green(d)
      assert.equal(pre(d, cmd).code, 0)
      fail(d, cmd, `${gate} exit 1, before the reset`)
      const seen0: string[] = disk(d).runs?.seen?.[gate] ?? []
      assert.ok(seen0.length >= 1, 'the id-less event is in the history')
      if (damaged) writeFileSync(statePath(d), '{"version": 2')
      assert.equal(human('reset', opts({repo: d})).code, 0)
      const seen1: string[] = disk(d).runs?.seen?.[gate] ?? []
      diag(`R7b Y ${gate} ${damaged ? 'damaged' : 'valid'}: seen ${seen0.length} -> ${seen1.length}`)
      if (damaged) assert.equal(seen1.length, 0, 'a fresh history after the reset of a damaged state')
      else assert.deepEqual(seen1, seen0, 'the reset of a valid state keeps the history')
    }
  })
}
tcase('R7b fuzzer: the model covers results without a start, with and without an id (noStartWithId, noStartWithoutId)', async () => {
  const {wrapperTarget} = await import('../../dist/probe/wrapper.js')
  const actions = [
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'r7b-1'},
    {t: 'build', outcome: 'pass', nostart: true}, {t: 'fulltest', outcome: 'fail', nostart: true, id: true}, {t: 'commit', heredoc: false, msg: 'r7b-2'}, {t: 'stop', active: false},
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: true, msg: 'r7b-3'},
  ]
  const target = wrapperTarget as unknown as {execute: (r: never, dir: string) => Promise<{ok: boolean; cov?: Record<string, number>; mismatch?: unknown}>}
  const out = await target.execute({seed: 0, params: {maxRetries: 3, cap: 500, cost: 1}, actions} as never, join(TMP, 'seq-r7b'))
  diag(`R7b fuzzer: ${JSON.stringify(out.ok ? {ok: true, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  const cov = out.cov ?? {}
  assert.ok((cov.noStartWithId ?? 0) > 0, 'results without a start with an id are covered')
  assert.ok((cov.noStartWithoutId ?? 0) > 0, 'results without a start without an id are covered')
  assert.ok((cov.commitBlocked ?? 0) >= 1 && (cov.commitAllowed ?? 0) >= 2)
})
}
