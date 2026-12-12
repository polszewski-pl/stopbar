import assert from 'node:assert/strict'

export type Observation = {actor: number; pid: number; enter: number; leave: number; owner: string}

export function checkRound(records: Observation[], writes: unknown[]) {
  assert.deepEqual(records.map(w => w.actor).sort(), [0, 1, 2, 3, 4, 5], 'one callback per writer')
  const ordered = [...records].sort((a, b) => a.enter - b.enter)
  let end = -1
  for (const w of ordered) {
    assert.ok(w.owner.startsWith(w.pid + '-'), 'owner mismatch')
    assert.ok(w.leave > w.enter && w.enter >= end, 'invalid or overlapping write intervals')
    end = w.leave
  }
  assert.deepEqual(writes, ordered.map(w => w.actor), 'journal writes must match callback order')
}
