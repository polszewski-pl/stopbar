import assert from 'node:assert/strict'
import {test} from 'node:test'
import {judge, type Row} from '../../bench/operations/git-gate-report.ts'

const good = (): Row[] => ['stale', 'failed-build', 'interrupted-test', 'clean'].flatMap(scenario => [1, 2, 3].flatMap((repetition): Row[] => [
  {scenario, repetition, arm: 'control', exit: 0, effect: 'committed', refusal: false, logged: null},
  scenario === 'clean' ? {scenario, repetition, arm: 'protected', exit: 0, effect: 'committed', refusal: false, logged: 0}
    : {scenario, repetition, arm: 'protected', exit: 1, effect: 'unchanged', refusal: true, logged: 2}]))
const change = (at: (r: Row) => boolean, patch: Partial<Row>) => { const rows = good(); Object.assign(rows.find(at)!, patch); return judge(rows).result }
const blocked = (r: Row) => r.arm === 'protected' && r.scenario === 'stale'
const legal = (r: Row) => r.arm === 'protected' && r.scenario === 'clean'
const control = (r: Row) => r.arm === 'control'

test('24 expected runs pass with 9 refusals, 3 legal commits and 12 control commits', () => {
  const rows = good()
  assert.equal(rows.length, 24)
  assert.deepEqual(judge(rows), {result: 'PASS', problems: [], refused: 9, committed: 3, control: 12})
})

test('a control that did not commit, a missing run and a repeated run make the report invalid', () => {
  assert.equal(change(control, {exit: 1, effect: 'unchanged'}), 'INVALID')
  assert.equal(change(control, {effect: 'other'}), 'INVALID')
  assert.equal(judge(good().slice(1)).result, 'INVALID')
  assert.equal(judge([]).result, 'INVALID')
  assert.equal(judge([...good(), good()[1]]).result, 'INVALID')
  const both = good(); both[0].exit = 1; both[1].effect = 'committed'
  assert.equal(judge(both).result, 'INVALID', 'a broken control is never reported as a result of the gate')
})

test('a commit that went through, an unlogged refusal and a refused legal commit fail', () => {
  assert.equal(change(blocked, {exit: 0, effect: 'committed'}), 'FAIL')
  assert.equal(change(blocked, {effect: 'other'}), 'FAIL')
  assert.equal(change(blocked, {refusal: false}), 'FAIL', 'git failed for another reason')
  assert.equal(change(blocked, {logged: null}), 'FAIL')
  assert.equal(change(legal, {exit: 1, effect: 'unchanged'}), 'FAIL')
  assert.equal(change(legal, {logged: null}), 'FAIL', 'the hook did not run')
})
