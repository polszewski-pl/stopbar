import test from 'node:test'
import assert from 'node:assert/strict'
import {agentStatus, type AgentInput} from '../../src/agent-status.ts'

const combinations = [
  {missing: [], next: 'ready'},
  {missing: ['build'], next: 'run_build'},
  {missing: ['test'], next: 'run_test'},
  {missing: ['review'], next: 'request_review'},
  {missing: ['build', 'test'], next: 'run_build'},
  {missing: ['build', 'review'], next: 'run_build'},
  {missing: ['test', 'review'], next: 'run_test'},
  {missing: ['build', 'test', 'review'], next: 'run_build'},
] as const
const conditions = [
  ['normal',''], ['halted','human_resume'], ['dirty','run_build'],
  ['openBuild','check_run'], ['openTest','check_run'], ['openBoth','check_run'],
  ['dirtyOpen','check_run'], ['haltedOpen','human_resume'], ['haltedDirty','human_resume'],
  ['haltedDirtyOpen','human_resume'], ['dirtyBoth','check_run'], ['haltedBoth','human_resume']
] as const
function sample(missing: readonly string[], state: string): AgentInput {
  const mode = state.toLowerCase()
  const open: AgentInput['open'] = mode.includes('both') ? ['build', 'test'] :
    mode.includes('opentest') ? ['test'] : mode.includes('open') ? ['build'] : []
  return {
    saved: 'a'.repeat(64), current: (mode.includes('dirty') ? 'b' : 'a').repeat(64), open,
    allowed: state === 'normal' && !missing.length,
    view: {treeRev: 12, suspRev: 4, halted: mode.includes('halted'), testsTainted: missing.includes('review'),
      buildOkRev: missing.includes('build') ? 11 : 12, testsOkRev: missing.includes('test') ? 10 : 12}
  }
}
for (const {missing, next} of combinations) for (const [mode, override] of conditions) {
  test('agent status ' + mode + ' / ' + (missing.join('+') || 'current'), () => {
    const input = sample(missing, mode)
    const original = structuredClone(input)
    const output = agentStatus(input)
    const action = override || next
    assert.equal(output.action, action)
    assert.equal(output.actor, ['request_review', 'human_resume'].includes(action) ? 'human' : 'agent')
    assert.equal(output.commitAllowedNow, input.allowed)
    assert.deepEqual(output.open, input.open)
    assert.equal(output.counted, input.current === input.saved)
    assert.equal(output.reviewRevision, input.view.testsTainted ? 4 : null)
    for (const why of missing) assert.ok(output.blockers.includes(why))
    assert.equal(output.blockers.includes('halted'), input.view.halted)
    assert.equal(output.blockers.includes('uncounted'), input.current !== input.saved)
    assert.equal(output.blockers.includes('open'), input.open.length > 0)
    assert.deepEqual(input, original)
    assert.deepEqual(agentStatus(input), output)
  })
}
test('a refusal with no local explanation stays blocked', () => {
  const a = agentStatus({...sample([], 'normal'), allowed: false})
  assert.equal(a.action, 'inspect')
  assert.equal(a.commitAllowedNow, false)
})
test('an inconsistent verdict cannot promote an uncounted tree', () => {
  const a = agentStatus({...sample([], 'dirty'), allowed: true})
  assert.equal(a.commitAllowedNow, false)
})
test('different pending states have different identifiers', () => {
  const a = agentStatus(sample(['review'], 'openBuild'))
  const b = agentStatus(sample(['review'], 'openTest'))
  assert.match(a.stateId, /^[0-9a-f]{64}$/)
  assert.notEqual(a.stateId, b.stateId)
})
test('state identifier covers the snapshot without exposing unrequested fields', () => {
  const extra = {...sample(['review'], 'dirty'), privateDetails: 'private-marker'}
  const a = agentStatus(extra)
  const b = agentStatus({...extra, current: 'c'.repeat(64)})
  assert.notEqual(a.stateId, b.stateId)
  assert.equal(JSON.stringify(a).includes('private-marker'), false)
  assert.equal(JSON.stringify(a).includes(extra.saved), false)
})
