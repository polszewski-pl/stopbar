// Result attribution, results without a run id: an id-less result, a post event without a start or without an exit status, and a result of an earlier tree confirm no run.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {runEvent} from '../../dist/hook.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import {MAX_DONE_RUNS} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitBind, kitIdless, kitMatch, kitRetry, type Gate, type Recovery} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-attribution-idless')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist-rev2.test.ts (helpers: kitMatch)
{
const {CLI, BUILD, TEST, repo, pre, pass, fail, gate, green, run, cli, fresh, unconfirmed, tcase, note, refused, withSyncFaultFrom} = kitMatch(join(DIR, 'match'))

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
}

// ================================================================ cases of gate-persist-rev3.test.ts (helpers: kitIdless)
{
const {CLI, GATES, fails, ok, repo, event, pre, passEvent, failEvent, pass, fail, client, green, run, again, fresh, unconfirmed, tcase, note, refused, allowed, gate_} = kitIdless(join(DIR, 'idless'))

// ---------------------------------------------------------------- E: a new id-less start does not say which run reports
for (const [gate, cmd] of GATES) {
  tcase(`E ${gate}: a late id-less pass equal to an earlier one, after a new id-less start, passes nothing; a run with an id recovers`, () => {
    const d = repo()
    green(d)
    // since 1.3.0, revision 7 (N3): only the failure of a run with its own id makes the gate red
    assert.equal(pre(d, cmd, {tool_use_id: `e-red-${gate}`}).code, 0); fail(d, cmd, undefined, {tool_use_id: `e-red-${gate}`})
    let f = fresh(d)
    assert.equal(ok(f, gate), false); assert.equal(fails(f, gate), 1)
    assert.equal(pre(d, cmd).code, 0) // a new id-less run starts
    const late = pass(d, cmd) // the pass of the green run is delivered again
    f = fresh(d)
    note(`E ${gate} hook: new id-less start, then the earlier pass again`, 0, late, f)
    refused(f, 'late id-less pass')
    assert.equal(ok(f, gate), false); assert.equal(fails(f, gate), 1)
    assert.deepEqual(unconfirmed(f), [gate])
    assert.match(late.msg ?? '', new RegExp(`run ${gate}`))
    assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, new RegExp(`run ${gate}`))
    // the same event once more, through the CLI in this process
    const late2 = again(d, passEvent(d, cmd))
    f = fresh(d)
    note(`E ${gate} hook: the same pass again (new process)`, 0, late2, f)
    refused(f, 'late id-less pass, new process'); assert.equal(fails(f, gate), 1)
    // the repeated event took the report of the one id-less start: a later report of the open run is not matched either
    const own = pass(d, cmd, `${gate} ok, run 2`)
    f = fresh(d)
    note(`E ${gate} hook: then a new pass event of the open run`, 0, own, f)
    refused(f, 'the start was reported by the repeated event'); assert.deepEqual(unconfirmed(f), [gate])
    // recovery: `stopbar run build`, or a client run of the test gate with a tool_use_id
    const rec = gate === 'build' ? run(d, 'build') : gate_(d, cmd)
    f = fresh(d)
    note(`E ${gate} recovery by a run with an id`, 0, rec, f)
    allowed(f, 'recovery')
    assert.equal(fails(f, gate), 0)
  })

  tcase(`E ${gate}: two identical id-less failures with max-retries 2 count nothing (revision 7, N3); no halt`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    const f1 = client(d, cmd, false)
    let f = fresh(d)
    note(`E ${gate} hook: first id-less failure`, 1, f1, f)
    assert.equal(fails(f, gate), 0, 'N3: not counted'); assert.equal(f.k.halted, false)
    const f2 = client(d, cmd, false) // a new start, then a failure equal to the first one
    f = fresh(d)
    note(`E ${gate} hook: new start, the same failure event`, 1, f2, f)
    assert.equal(fails(f, gate), 0, 'not counted (N3)'); assert.equal(f.k.halted, false, 'no halt by maxRetries')
    assert.deepEqual(unconfirmed(f), [gate])
    refused(f, 'identical failure')
    const f3 = again(d, failEvent(d, cmd))
    f = fresh(d)
    note(`E ${gate} hook: the same failure again (new process)`, 1, f3, f)
    assert.equal(fails(f, gate), 0); assert.equal(f.k.halted, false)
    refused(f, 'identical failure, new process')
    const rec = run(d, gate)
    f = fresh(d)
    note(`E ${gate} run ${gate}: recovery`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
  })
}
}

// ================================================================ cases of gate-persist-rev5.test.ts (helpers: kitRetry)
{
const {GATES, repo, edit, event, ev, pre, pass, fail, run, cli, disk, kernelOf, okRevOf, openOnDisk, decide, tcase, refused, allowed, green, toEdge, diag} = kitRetry(join(DIR, 'retry'))

// ---------------------------------------------------------------- L: the run an id-less result belongs to (#3)
/** Logs the open run, the id-less starts that have not reported and the commit decision; returns that decision. */
function tracer(d: string, gate: Gate, name: string) {
  return (label: string, out: {code: number; msg?: string} | null) => {
    const s = disk(d), o = s.runs?.[gate]
    const commit = pre(d, 'git commit -m x').code
    diag(`L ${gate} ${name}: ${label} | stopbar ${out?.code ?? '-'} | open ${o ? `rev ${o.rev} via ${o.via}${o.ambiguous ? ' ambiguous' : ''}${o.unconfirmed ? ' unconfirmed' : ''}` : '-'} | anon ${s.runs?.anon?.[gate]} | treeRev ${s.kernel.scalars.treeRev} okRev ${okRevOf(d, gate)} | PreToolUse commit ${commit}`)
    return commit
  }
}
type Foreign = 'background refusal' | 'halted refusal' | 'unmarked'
for (const [gate, cmd] of GATES) {
  for (const kind of ['background refusal', 'halted refusal', 'unmarked'] as Foreign[]) {
    const boundary = kind === 'unmarked'
    tcase(`L ${gate}, ${kind} (#3): ${boundary ? 'boundary: an id-less post event without a start and without a mark shifts the pairing, so no id-less pass confirms the gate'
      : 'the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one'}`, () => {
      const d = repo(kind === 'halted refusal' ? {cap: '15'} : {})
      green(d, false)
      const trace = tracer(d, gate, kind)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      trace('run A started', null)
      let foreign: {code: number; msg?: string}
      if (kind === 'unmarked') {
        // a post event without a start of its own and without a mark (no id, a new text): taken as the report of run A
        foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
        trace('a post event without a start of its own', foreign)
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('the tree changed to revision 3', null)
      } else if (kind === 'halted refusal') {
        toEdge(d)
        assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
        assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted
        foreign = fail(d, cmd, `${gate}: refused while halted`) // ... and reported all the same
        trace('the refused call reported while halted', foreign)
        const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg)
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('resumed, the tree changed to revision 3', null)
      } else {
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('the tree changed to revision 3', null)
        assert.equal(ev(d, 'PreToolUse', 'Bash', {command: cmd, run_in_background: true}).code, 2)
        foreign = ev(d, 'PostToolUseFailure', 'Bash', {command: cmd, run_in_background: true}, {error: 'blocked by a hook', is_interrupt: false})
        trace('the refused background call reported', foreign)
      }
      assert.equal(pre(d, cmd).code, 0) // run B, no id
      trace('run B started', null)
      const lateA = pass(d, cmd, `${gate} ok, run A late`)
      const commit = trace('the late pass of run A', lateA)
      if (boundary) {
        // boundary (decided by the PO in revision 6): without an id the late pass of run A cannot be told from the report
        // of run B, so it confirms nothing (gate-persist-rev6.test.ts)
        diag(`L ${gate} boundary: PreToolUse commit ${commit} after the late pass of run A`)
        assert.equal(commit, 2, 'boundary: the late pass of run A confirms nothing')
        assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'boundary: revision 3 is not passed by the result of run A')
        assert.deepEqual(openOnDisk(d), [gate], 'boundary: run B stays unconfirmed')
      }
      else {
        assert.equal(commit, 2, 'the late pass of run A confirms nothing')
        refused(decide(d), 'the late pass of run A')
        const ownB = pass(d, cmd, `${gate} ok, run B`)
        assert.equal(trace('the pass of run B', ownB), 2, 'two id-less results for one waiting start')
      }
      const r = run(d, gate)
      trace('stopbar run', r)
      allowed(decide(d), 'recovery by stopbar run')
    })
  }
}
}

// ================================================================ cases of gate-persist-rev6.test.ts (helpers: kitBind)
{
const {TMP, CLI, GATES, other, repo, edit, event, ev, pre, pass, failEvent, fail, client, run, cli, disk, kernelOf, okRevOf, failsOf, openOnDisk, toEdge, decide, decideCli, tcase, note, refused, green, recover, diag, setT} = kitBind(join(DIR, 'bind'))

// ---------------------------------------------------------------- S: id-less results cannot be bound to a tree
for (const [gate, cmd] of GATES) {
  for (const [by, warn] of [['stopbar run', false], ['run id', false], ['stopbar run', true]] as [Recovery, boolean][]) {
    tcase(`S ${gate}, L unmarked${warn ? ', stopGate=warn' : ''}, recovery by ${by}: the late id-less pass of run A does not confirm run B at a newer tree`, () => {
      const d = repo(warn ? {'stop-gate': 'warn'} : {})
      green(d)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      // a post event without a start of its own and without a mark (no id, a new text): it cannot be told from the report
      // of run A
      const foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
      diag(`S ${gate}: the post event without a start | stopbar ${foreign.code} | open on disk [${openOnDisk(d)}]`)
      edit(d, 3)
      assert.equal(run(d, other(gate)).code, 0) // the other gate passes revision 3
      assert.equal(pre(d, cmd).code, 0) // run B at revision 3, no id
      const lateA = pass(d, cmd, `${gate} ok, run A late`)
      let v = decide(d)
      note(`S ${gate}: the late pass of run A`, lateA, v)
      assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'revision 3 is not passed by an id-less result')
      refused(v, gate, 'the late id-less pass of run A', warn)
      v = decideCli(d)
      note(`S ${gate}: read by new processes (restart)`, null, v)
      refused(v, gate, 'after a restart', warn)
      recover(d, gate, cmd, by, `S ${gate}`)
    })
  }

  tcase(`S ${gate}, honest history with the same events: the id-less pass of run B leaves the gate unconfirmed`, () => {
    const d = repo()
    green(d)
    client(d, cmd, {}, `${gate} ok, run A`) // run A at revision 2 and its report, no id
    edit(d, 3)
    assert.equal(run(d, other(gate)).code, 0)
    const b = client(d, cmd, {}, `${gate} ok, run B`) // run B at revision 3 and its report, no id
    let v = decide(d)
    note(`S ${gate} honest: the pass of run B`, b, v)
    refused(v, gate, 'an id-less pass, honest history')
    v = decideCli(d)
    note(`S ${gate} honest: read by new processes (restart)`, null, v)
    refused(v, gate, 'honest history after a restart')
    recover(d, gate, cmd, 'run id', `S ${gate} honest`)
  })

  tcase(`S ${gate}, one tree: a post event without a start while id-less run A waits does not confirm the gate`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A, no id, at the revision of the green runs
    const foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
    let v = decide(d)
    note(`S ${gate} one tree: the post event without a start`, foreign, v)
    refused(v, gate, 'an id-less pass while run A waits')
    // the NOTE names the reason and the recovery
    assert.equal(foreign.code, 2)
    assert.match(foreign.msg ?? '', /no run id, so neither a pass nor a failure can be bound to the run and the tree it reports/)
    assert.match(foreign.msg ?? '', new RegExp(`run ${gate}\``))
    const ownA = pass(d, cmd, `${gate} ok, run A`)
    v = decideCli(d)
    note(`S ${gate} one tree: the pass of run A, read by new processes`, ownA, v)
    refused(v, gate, 'a second id-less pass, after a restart')
    recover(d, gate, cmd, 'stopbar run', `S ${gate} one tree`)
  })
}

// ---------------------------------------------------------------- U: an id-less failure after an id-less pass
for (const [gate, cmd] of GATES) {
  tcase(`U ${gate} (review r6): an id-less failure without a start after an id-less pass counts nothing (F2) and allows no commit`, () => {
    const d = repo()
    green(d)
    const f0 = failsOf(d, gate)
    assert.equal(pre(d, cmd).code, 0) // run A, no id
    const p = pass(d, cmd, `${gate} ok, run A`) // its id-less pass confirms nothing
    assert.equal(p.code, 2)
    const fe = failEvent(d, cmd, `${gate} exit 1, a failure without a start`)
    const f = runEvent(fe)
    let v = decide(d)
    note(`U ${gate}: an id-less failure without a start`, f, v)
    assert.equal(failsOf(d, gate), f0, 'F2: not counted')
    refused(v, gate, 'F2: an id-less failure leaves the gate unconfirmed')
    // the same event delivered again through the CLI in this process: not counted either (F2)
    const again = cli(d, ['hook'], JSON.stringify(fe))
    v = decideCli(d)
    note(`U ${gate}: the same failure again, read by new processes`, again, v)
    assert.equal(failsOf(d, gate), f0, 'never counted (F2)')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `U ${gate}`)
    assert.equal(failsOf(d, gate), 0)
  })
}

// ---------------------------------------------------------------- V: L with a refused call and a late failure (#3)
for (const [gate, cmd] of GATES) {
  for (const kind of ['background refusal', 'halted refusal'] as const) {
    tcase(`V ${gate}, ${kind} (review r6): the late id-less failure of run A is not counted for run B`, () => {
      const d = repo(kind === 'halted refusal' ? {cap: '15'} : {})
      green(d)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      if (kind === 'halted refusal') {
        toEdge(d)
        assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
        assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted: one more id-less report may come
        fail(d, cmd, `${gate}: refused while halted`) // ... and its report
        const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg)
        edit(d, 3)
        assert.equal(run(d, other(gate)).code, 0)
      } else {
        edit(d, 3)
        assert.equal(run(d, other(gate)).code, 0)
        assert.equal(ev(d, 'PreToolUse', 'Bash', {command: cmd, run_in_background: true}).code, 2)
        // the report of the refused background call: matched to no run, so run A still waits
        ev(d, 'PostToolUseFailure', 'Bash', {command: cmd, run_in_background: true}, {error: 'blocked by a hook', is_interrupt: false})
      }
      assert.equal(pre(d, cmd).code, 0) // run B at revision 3, no id
      const f0 = failsOf(d, gate)
      const lateA = fail(d, cmd, `${gate} exit 1, run A late`)
      let v = decide(d)
      note(`V ${gate} ${kind}: the late failure of run A`, lateA, v)
      assert.equal(failsOf(d, gate), f0, 'the late failure of run A is not counted for run B')
      refused(v, gate, 'the late failure of run A')
      v = decideCli(d)
      note(`V ${gate} ${kind}: read by new processes`, null, v)
      refused(v, gate, 'after a restart')
      recover(d, gate, cmd, 'stopbar run', `V ${gate} ${kind}`)
    })
  }
}

// ---------------------------------------------------------------- X: the fuzzer model covers the id-less pass
test('X (#3): the model derives an id-less pass that confirms nothing (anonPassUnconfirmed)', async (t) => {
  setT(t)
  const actions = [
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', out: 'x1'}, {t: 'commit', heredoc: false, msg: 'x1'}, {t: 'stop', active: false},
    {t: 'build', outcome: 'pass', out: 'x2'}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'x2'},
    {t: 'build', outcome: 'pass', id: true}, {t: 'commit', heredoc: true, msg: 'x3'},
  ]
  const out = await wrapperTarget.execute({seed: 0, params: {maxRetries: 3, cap: 500, cost: 1}, actions} as never, join(TMP, 'seq-x'))
  diag(`X: ${JSON.stringify(out.ok ? {ok: true, steps: out.steps, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  const cov: Record<string, number> = out.ok ? out.cov : {}
  assert.ok((cov.anonPassUnconfirmed ?? 0) >= 2, 'id-less passes that confirm nothing are covered')
  assert.ok((cov.commitBlocked ?? 0) >= 2 && (cov.commitAllowed ?? 0) >= 1)
})
}
