import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkRound} from '../../bench/lock-round.ts'

const writers = Array.from({length: 6}, (_, i) => ({
  actor: i, pid: i + 10, enter: 10 * i, leave: 10 * i + 9,
  owner: (i + 10) + '-00000000-0000-0000-0000-000000000000',
}))
const writes = writers.map(w => w.actor)
test('lock stress compares actual entry order, not child completion order', () => {
  checkRound([...writers].reverse(), writes)
  const overlap = writers.map(w => w.actor === 1 ? {...w, enter: 8} : w)
  assert.throws(() => checkRound(overlap, writes), /overlap/)
  assert.throws(() => checkRound(writers, writes.slice(1)), /journal/)
  assert.throws(() => checkRound(writers, [0, 0, 2, 3, 4, 5]), /journal/)
  assert.throws(() => checkRound([...writers, writers[0]], writes), /callback/)
  assert.throws(() => checkRound([{...writers[0], pid: 99}, ...writers.slice(1)], writes), /owner/)
})
