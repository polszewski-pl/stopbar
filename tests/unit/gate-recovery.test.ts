// Recovery: after a result the kernel did not take or repeated interrupts, `resume`, `stopbar run` or a run with its own id confirms the gate again.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {after} from 'node:test'
import {init} from '../../dist/commands.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitKernel, kitRetry, type Gate} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-recovery')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist-rev4.test.ts (helpers: kitKernel)
{
const {CLI, GATES, other, repo, edit, event, pre, failEvent, pass, fail, client, withId, green, run, again, resume, fresh, unconfirmed, fails, tcase, note, refused, allowed, withFault, toEdge, lsEvent} = kitKernel(join(DIR, 'kernel'))

// ---------------------------------------------------------------- G: the kernel does not take the result
for (const [gate, cmd] of GATES) {
  for (const why of ['halted', 'budget'] as const) {
    tcase(`G ${gate} client, ${why}: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart`, () => {
      const d = repo({cap: '40'})
      green(d, true)
      toEdge(d)
      const id = withId()
      assert.equal(pre(d, cmd, id).code, 0) // the run starts while the session runs
      if (why === 'halted') assert.equal(pre(d, 'ls').code, 2) // another call spends the budget: halted
      const out = fail(d, cmd, undefined, id)
      let f = fresh(d)
      note(`G ${gate} hook, ${why}: failure not taken by the kernel`, 1, out, f)
      assert.equal(out.code, 2)
      assert.equal(f.k.halted, true); assert.equal(fails(f, gate), 0, 'not counted')
      assert.deepEqual(unconfirmed(f), [gate])
      refused(f, 'halted')
      resume(d)
      f = fresh(d)
      note(`G ${gate} hook, ${why}: after stopbar resume (new process)`, 1, out, f)
      assert.equal(f.k.halted, false)
      assert.deepEqual(unconfirmed(f), [gate], 'unconfirmed after resume')
      refused(f, 'after resume')
      assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, new RegExp(`run ${gate}`)); assert.match(f.commitMsg, /halted/)
      // a delivered-again copy of the same result (its id is closed) changes nothing
      const dup = again(d, failEvent(d, cmd, undefined, id))
      f = fresh(d)
      note(`G ${gate} hook, ${why}: the same result again (new process)`, 1, dup, f)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'repeated result after resume')
      // recovery: a fresh run of the gate
      const rec = run(d, gate)
      f = fresh(d)
      note(`G ${gate} run ${gate}: recovery`, 0, rec, f)
      assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery')
    })

    tcase(`G ${gate} stopbar run, ${why}: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run`, () => {
      const d = repo({cap: '40'})
      green(d, true)
      toEdge(d)
      const r = run(d, gate, {GATE_EXIT: '1', ...(why === 'halted' ? {GATE_NESTED: lsEvent(d), GATE_CLI: CLI} : {})})
      let f = fresh(d)
      note(`G ${gate} run ${gate}, ${why}: exit 1 not taken by the kernel`, 1, r, f)
      assert.equal(r.code, 2, r.msg)
      assert.doesNotMatch(r.msg ?? '', /recorded as/)
      assert.match(r.msg ?? '', /unconfirmed/); assert.match(r.msg ?? '', /saved in state\.json/); assert.match(r.msg ?? '', /resume/)
      assert.equal(f.k.halted, true); assert.equal(fails(f, gate), 0)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'halted')
      resume(d)
      f = fresh(d)
      note(`G ${gate} run ${gate}, ${why}: after stopbar resume (new process)`, 1, r, f)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'after resume')
      const rec = run(d, gate)
      f = fresh(d)
      note(`G ${gate} run ${gate}: recovery`, 0, rec, f)
      assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery')
    })
  }

  tcase(`G ${gate}: a pass the kernel does not take confirms nothing; an event log fault after it keeps the gate unconfirmed`, () => {
    const d = repo({cap: '40'})
    green(d, true)
    edit(d, 3) // the gates are not passed at this revision
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    toEdge(d)
    const r = withFault(`log:post:${gate === 'build' ? 'build' : 'fulltest'}`, () => run(d, gate))
    let f = fresh(d)
    note(`G ${gate} run ${gate}, budget: a pass not taken, its log entry fails`, 0, r, f)
    assert.equal(r.code, 2, r.msg); assert.doesNotMatch(r.msg ?? '', /recorded as/)
    assert.deepEqual(unconfirmed(f), [gate])
    resume(d)
    f = fresh(d)
    note(`G ${gate}: after stopbar resume`, 0, r, f)
    assert.equal(gate === 'build' ? f.build : f.tests, false); refused(f, 'a pass not taken')
  })
}
}

// ================================================================ cases of gate-persist-rev5.test.ts (helpers: kitRetry)
{
const {CLI, GATES, repo, event, pre, failEvent, pass, fail, interrupt, withId, client, run, cli, disk, kernelOf, failsOf, okRevOf, openOnDisk, decide, decideCli, tcase, note, refused, allowed, green, toEdge, unconfirm, diag} = kitRetry(join(DIR, 'retry'))

// ---------------------------------------------------------------- M: recovery after repeated id-less interrupts (#7)
for (const [gate, cmd] of GATES) {
  for (const by of ['stopbar run', 'run id'] as const) {
    tcase(`M ${gate} (#7): after repeated id-less interrupts ${by} confirms the gate without init --force; a repeated event counts no failure`, () => {
      const d = repo()
      green(d, false)
      // since 1.3.0, revision 7 (N3): an id-less failure is not counted, nor the same event delivered again through the CLI in this process
      const f = client(d, cmd, false, 'M failure')
      assert.equal(failsOf(d, gate), 0)
      const again = cli(d, ['hook'], JSON.stringify(failEvent(d, cmd, 'M failure')))
      diag(`M ${gate}: id-less failure ${f.code}, the same event again ${again.code}, fails ${failsOf(d, gate)}`)
      assert.equal(failsOf(d, gate), 0, 'a repeated event is no new failure')
      assert.equal(run(d, gate).code, 0)
      unconfirm(d, gate, cmd, 'uncertain')
      for (const text of ['', 'second', '']) { assert.equal(pre(d, cmd).code, 0); interrupt(d, cmd, {}, text) }
      let v = decide(d)
      note(`M ${gate}: three id-less interrupts`, null, v)
      assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'repeated id-less interrupts')
      assert.equal(failsOf(d, gate), 0, 'interrupts are no failures')
      const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, true, undefined, withId())
      v = decideCli(d)
      note(`M ${gate}: recovery by ${by} (new processes)`, r, v)
      allowed(v, `recovery by ${by}`)
      assert.ok(disk(d).runs?.seen?.[gate]?.length > 0, 'the id-less history is kept')
    })
  }
}

// ---------------------------------------------------------------- N: why the kernel did not take a result (beside rev4 G)
/** The event log entries of the gate's results, newest last. */
const resultEntries = (d: string, gate: Gate) => readFileSync(join(d, '.git', 'stopbar', 'events.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l) } catch { return {} } })
  .filter((e) => typeof e.source === 'string' && e.source.startsWith(gate === 'build' ? 'post:build' : 'post:fulltest'))
for (const [gate, cmd] of GATES) {
  for (const why of ['halted', 'budget'] as const) {
    tcase(`N ${gate}, ${why}: the state and the event log name the cause the kernel did not take the result`, () => {
      const d = repo({cap: '15'})
      green(d)
      toEdge(d)
      const id = withId()
      assert.equal(pre(d, cmd, id).code, 0)
      if (why === 'halted') assert.equal(pre(d, 'ls').code, 2)
      const k0 = kernelOf(d)
      // halted: the session stopped before the result (spent = cap); budget: the result itself would reach the cap
      assert.equal(k0.halted, why === 'halted' ? 1 : 0, 'halted before the result')
      const out = fail(d, cmd, undefined, id)
      const k1 = kernelOf(d), last = resultEntries(d, gate).at(-1)
      diag(`N ${gate} ${why}: stopbar ${out.code} | before: halted ${k0.halted} spent ${k0.spent}/${k0.capNow} | after: halted ${k1.halted} spent ${k1.spent}/${k1.capNow} | log notExecuted ${last?.notExecuted} unconfirmed ${last?.unconfirmed}`)
      assert.equal(last?.notExecuted, why, 'the event log names the cause')
      assert.equal(last?.unconfirmed, gate)
      assert.match(out.msg ?? '', why === 'halted' ? /the session is halted, so this result/ : /the session reached its budget, so this result/)
      assert.equal(k1.halted, 1); assert.equal(failsOf(d, gate), 0, 'not counted')
      assert.equal(k1.spent, why === 'halted' ? k0.spent : k0.spent + 1, 'a halted session pays nothing; the step at the budget pays up to the cap')
      assert.deepEqual(openOnDisk(d), [gate])
    })
  }

  tcase(`N ${gate}: a pass the kernel does not take at the revision of an earlier pass confirms nothing after resume`, () => {
    const d = repo({cap: '15'})
    green(d)
    const rev = kernelOf(d).treeRev
    assert.equal(okRevOf(d, gate), rev, 'the earlier pass at this revision')
    toEdge(d)
    const r = run(d, gate)
    diag(`N ${gate}: stopbar run at the budget edge: ${r.code} | ${String(r.msg).split('\n')[0]}`)
    assert.equal(r.code, 2, r.msg); assert.doesNotMatch(r.msg ?? '', /recorded as/)
    assert.equal(resultEntries(d, gate).at(-1)?.notExecuted, 'budget')
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const v = decideCli(d)
    note(`N ${gate}: after resume (new processes)`, r, v)
    assert.equal(v.kernel.treeRev, rev, 'the same revision')
    assert.equal(gate === 'build' ? v.kernel.buildOkRev : v.kernel.testsOkRev, rev, 'the kernel still holds the earlier pass')
    assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'a pass not taken at the revision of an earlier pass')
  })
}
}
