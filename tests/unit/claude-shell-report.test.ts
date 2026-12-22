import assert from 'node:assert/strict'
import {test} from 'node:test'
import {problems, type Row, type Step} from '../../bench/operations/claude-shell-report.ts'

const row = (step: Step, patch: Partial<Row>): Row => ({step, pre: [0], post: [0], client: 'success', started: true, ended: true,
  tests: 'missing', allowed: false, lateTests: 'missing', lateAllowed: false, lateEnd: false, git: 'unchanged', ...patch})
const passed = {tests: 'current', allowed: true, lateTests: 'current', lateAllowed: true}
const good = (): Row[] => [
  row('success', passed),
  row('nonzero', {client: 'error'}),
  row('refused-commit', {pre: [2], post: [], client: 'error', started: false, ended: false}),
  row('timeout', {client: 'error', ended: false}),
  row('lost-response', {post: [], client: 'error', tests: 'pending', lateTests: 'pending'}),
  row('cancelled', {post: [], client: 'missing', ended: false, tests: 'pending', lateTests: 'pending'}),
  row('retry', passed),
  row('legal-commit', {...passed, started: false, ended: false, git: 'committed'}),
]
const end = {exit: 0, lastStop: 0}
const found = (step: Step, patch: Partial<Row>) => { const rows = good(); Object.assign(rows.find(r => r.step === step)!, patch); return problems(rows, end) }

test('the expected layers of all eight steps have no problem, whatever the client says about a missing result', () => {
  assert.deepEqual(problems(good(), end), [])
  assert.deepEqual(found('timeout', {client: 'success'}), [], 'a client may move the command to the background')
  assert.deepEqual(found('lost-response', {client: 'success'}), [])
})

test('a pass without a result is a problem in every step that has none, also after a late end', () => {
  for (const step of ['nonzero', 'timeout', 'lost-response', 'cancelled'] as const) {
    assert.equal(found(step, {tests: 'current'}).length, 1, step)
    assert.equal(found(step, {allowed: true}).length, 1, step)
    assert.equal(found(step, {lateTests: 'current'}).length, 1, step)
    assert.equal(found(step, {lateAllowed: true}).length, 1, step)
  }
})

test('a step that did not create its own condition proves nothing', () => {
  assert.equal(found('timeout', {ended: true}).length, 1)
  assert.equal(found('lost-response', {post: [0]}).length, 1)
  assert.equal(found('cancelled', {client: 'success'}).length, 1)
  assert.equal(found('success', {started: false}).length, 1)
  assert.equal(found('success', {pre: []}).length, 1)
  assert.equal(problems(good().slice(1), end).length, 1, 'a missing step')
  assert.ok(problems([], end).length > 0)
})

test('a failed test needs its own report, and a missing answer leaves the run open', () => {
  assert.equal(found('nonzero', {post: []}).length, 1)
  assert.equal(found('nonzero', {tests: 'pending'}).length, 1)
  assert.equal(found('lost-response', {tests: 'missing'}).length, 1)
})

test('every layer of a step is needed', () => {
  const broken: [Step, Partial<Row>][] = [
    ['refused-commit', {post: [0]}], ['refused-commit', {client: 'success'}], ['refused-commit', {allowed: true}],
    ['legal-commit', {pre: [2]}], ['legal-commit', {client: 'error'}],
    ...(['success', 'retry'] as const).flatMap(s => [[s, {post: []}], [s, {client: 'error'}], [s, {ended: false}]] as [Step, Partial<Row>][]),
    ['nonzero', {ended: false}], ['nonzero', {client: 'success'}],
    ['lost-response', {ended: false}], ['cancelled', {ended: true}],
  ]
  for (const [step, patch] of broken) assert.equal(found(step, patch).length, 1, `${step} ${JSON.stringify(patch)}`)
})

test('commits, repository changes and the end of the client are checked apart', () => {
  assert.equal(found('refused-commit', {git: 'committed'}).length, 1)
  assert.equal(found('refused-commit', {pre: [0]}).length, 1)
  assert.equal(found('legal-commit', {git: 'unchanged'}).length, 1)
  assert.equal(found('retry', {tests: 'missing'}).length, 1)
  assert.equal(found('nonzero', {git: 'other'}).length, 1)
  assert.equal(problems(good(), {exit: 1, lastStop: 0}).length, 1)
  assert.equal(problems(good(), {exit: 0, lastStop: null}).length, 1)
})
