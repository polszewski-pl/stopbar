// Reset and migration: state.json of earlier revisions reads (or fails closed), and `stopbar reset` keeps or starts the id-less history.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {initKernel} from '../../dist/engine.js'
import {runEvent} from '../../dist/hook.js'
import {validateState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitBind, kitMatch, kitRetry} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-reset-migration')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist-rev2.test.ts (helpers: kitMatch)
{
const {TEST, repo, pass, fail, green, run, fresh, unconfirmed, tcase, note, refused} = kitMatch(join(DIR, 'match'))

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
}

// ================================================================ cases of gate-persist-rev5.test.ts (helpers: kitRetry)
{
const {client, run} = kitRetry(join(DIR, 'retry'))

// ---------------------------------------------------------------- P: state.json without runs and runs of revisions 1-4 still read
// (kernel version 3; a state.json of 1.2.x is converted by `stopbar upgrade` with its runs: tests/unit/kernel-v3.test.ts)
test('P: a state without runs (1.2.x) and runs of revisions 1-4 read as before; `unconfirmed` is optional and only true', () => {
  const base = {version: 3, snapshot: 'a'.repeat(40), params: {maxRetries: 3, cap: 500}, kernel: initKernel({maxRetries: 3, cap: 500})}
  const run = {id: 'r1', rev: 1, snapshot: 'b'.repeat(40)}
  assert.ok(validateState(base), 'no runs (as 1.2.x wrote it)')
  assert.ok(validateState({...base, runs: {build: run, done: ['r0']}}), 'revision 1: {id, rev, snapshot}')
  assert.ok(validateState({...base, runs: {test: {...run, via: 'anon', ambiguous: true}, anon: {test: 1}, seen: {test: ['c'.repeat(32)]}}}), 'revisions 3-4')
  assert.ok(validateState({...base, runs: {build: {...run, via: 'uncertain'}, test: {...run, via: 'client', unconfirmed: true}}}), 'revision 5')
  assert.throws(() => validateState({...base, runs: {build: {...run, unconfirmed: false}}}), /unconfirmed/)
  assert.throws(() => validateState({...base, runs: {build: {...run, pending: true}}}), /runs\.build/)
})
}

// ================================================================ cases of gate-persist-rev6.test.ts (helpers: kitBind)
{
const {GATES, repo, event, pre, failEvent, run, cli, statePath, disk, failsOf, decide, tcase, allowed, green, diag} = kitBind(join(DIR, 'bind'))

// ---------------------------------------------------------------- Y: stopbar reset and the id-less history (#7)
for (const [gate, cmd] of GATES) {
  tcase(`Y ${gate} (#7): the reset of a damaged state starts a fresh id-less history; the reset of a valid state keeps it`, () => {
    for (const damaged of [false, true]) {
      const d = repo()
      green(d)
      const fe = failEvent(d, cmd, `${gate} exit 1, before the reset`)
      assert.equal(pre(d, cmd).code, 0)
      runEvent(fe)
      assert.equal(failsOf(d, gate), 0, 'F2: not counted')
      if (damaged) writeFileSync(statePath(d), '{"version": 2')
      const r = cli(d, ['reset', '--repo', d])
      assert.equal(r.code, 0, r.msg)
      assert.equal(failsOf(d, gate), 0, 'a fresh kernel')
      assert.equal(pre(d, cmd).code, 0)
      const out = runEvent(fe) // the same failure event after the reset, after a new start
      diag(`Y ${gate} ${damaged ? 'damaged' : 'valid'} state: the same failure after the reset | stopbar ${out.code} | fails ${failsOf(d, gate)} | seen ${disk(d).runs?.seen?.[gate]?.length ?? 0}`)
      assert.equal(failsOf(d, gate), 0, 'since revision 7 (F2) an id-less failure is not counted after either reset')
      assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
      allowed(decide(d), `after the reset of a ${damaged ? 'damaged' : 'valid'} state`)
    }
  })
}
}
