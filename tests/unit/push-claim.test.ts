import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {test} from 'node:test'
import {initKernel} from '../../dist/engine.js'
import {validateState, type Saved} from '../../dist/store.js'

const scope = {remote: 'origin', locationHash: 'a'.repeat(64), target: 'refs/heads/team/żółty', oid: 'b'.repeat(40)}
const snapshot = 'c'.repeat(64)
const params = {cap: 5, maxRetries: 1}
const fresh = (): Saved => ({version: 3, params, kernel: initKernel(params), snapshot})

test('a saved push authorization must be well formed; existing states need no authorization field', () => {
  const state = fresh()
  assert.equal(validateState(state), state)
  for (const pushClaim of [null, [], {}, {...scope, digest: 'd'.repeat(64), rev: 1, snapshot}]) {
    assert.throws(() => validateState({...state, pushClaim}), /pushClaim/)
  }
})

test('the state holds only the digest and one matching invocation can confirm a reservation', async () => {
  const {makePushClaim, ownsPushClaim, takePushClaim} = await import('../../dist/push-claim.js')
  const state = fresh()
  const nonce = randomBytes(32).toString('hex')
  const claim = makePushClaim(scope, nonce, snapshot, 1)
  state.pushClaim = claim
  assert.deepEqual(Object.keys(claim).sort(), ['digest', 'locationHash', 'oid', 'ownerPid', 'remote', 'rev', 'snapshot', 'target'])
  assert.equal(claim.digest === createHash('sha256').update(nonce).digest('hex'), true)
  assert.equal(claim.ownerPid, process.pid)
  assert.equal(JSON.stringify(state).includes(nonce), false)
  assert.equal(ownsPushClaim(claim, nonce), true)
  assert.equal(ownsPushClaim(claim, randomBytes(32).toString('hex')), false)
  assert.equal(takePushClaim(state, scope, nonce), true)
  assert.equal(state.pushClaim.confirmed, true)
  assert.equal(takePushClaim(state, scope, nonce), false)
  assert.equal(ownsPushClaim(claim, nonce), true)
  assert.equal(validateState(JSON.parse(JSON.stringify(state))).pushClaim?.confirmed, true)
})

test('each scope field, the current tree, and the proof must match before confirmation', async () => {
  const {makePushClaim, takePushClaim} = await import('../../dist/push-claim.js')
  const state = fresh()
  const nonce = randomBytes(32).toString('hex')
  assert.equal(takePushClaim(state, scope, nonce), false)
  state.pushClaim = makePushClaim(scope, nonce, snapshot, 1)
  for (const different of [{remote: 'mirror'}, {locationHash: 'd'.repeat(64)}, {target: 'refs/heads/next'}, {oid: 'e'.repeat(40)}]) {
    assert.equal(takePushClaim(state, {...scope, ...different}, nonce), false)
  }
  assert.equal(takePushClaim({...state, snapshot: 'f'.repeat(64)}, scope, nonce), false)
  state.kernel.scalars.treeRev++
  assert.equal(takePushClaim(state, scope, nonce), false)
  state.kernel.scalars.treeRev--
  assert.equal(takePushClaim(state, scope, 'invalid'), false)
  assert.equal(takePushClaim(state, scope, randomBytes(32).toString('hex')), false)
  assert.equal(state.pushClaim.confirmed, undefined)
})

test('saved claims admit complete Git object ids and branch names, rejecting malformed or additional fields', async () => {
  const {makePushClaim, validPushClaim, validPushRemote, validPushTarget} = await import('../../dist/push-claim.js')
  const nonce = randomBytes(32).toString('hex')
  const claim = makePushClaim(scope, nonce, snapshot, 1)
  for (const patch of [{oid: 'b'.repeat(48)}, {locationHash: 'a'.repeat(63)}, {digest: ''}, {snapshot: 'new:1'}, {snapshot: 'c'.repeat(48)},
    {ownerPid: 0}, {ownerPid: 1.5}, {rev: 0}, {confirmed: false}, {extra: 1}, {remote: '-flag'}, {target: 'tag'}]) {
    assert.equal(validPushClaim({...claim, ...patch}), false)
    assert.throws(() => validateState({...fresh(), pushClaim: {...claim, ...patch}}), /pushClaim/)
  }
  assert.equal(validPushClaim({...claim, oid: 'b'.repeat(64), snapshot: 'c'.repeat(40)}), true)
  assert.throws(() => makePushClaim(scope, 'invalid', snapshot, 1))
  assert.throws(() => makePushClaim({...scope, target: 'next'}, nonce, snapshot, 1))
  assert.equal(validPushRemote('fork.1-work'), true)
  for (const v of ['-x', 'local/path', 'a b', '']) assert.equal(validPushRemote(v), false)
  for (const name of ['main', '@', 'a.b', 'team/żółty']) assert.equal(validPushTarget('refs/heads/' + name), true)
  for (const name of ['HEAD', '-tmp', 'a..b', 'a//b', '.private/a', 'a/b.lock', 'a@{b', 'a.', 'a b', 'a\n', '']) {
    assert.equal(validPushTarget('refs/heads/' + name), false)
  }
})

test('owner liveness distinguishes a missing process from a process owned by someone else', async (t) => {
  const {makePushClaim, pushOwnerAlive, takePushClaim} = await import('../../dist/push-claim.js')
  const state = fresh()
  const nonce = randomBytes(32).toString('hex')
  const claim = makePushClaim(scope, nonce, snapshot, 1)
  claim.ownerPid = process.pid === 123 ? 124 : 123
  state.pushClaim = claim
  let code = 'ESRCH'
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(pid, claim.ownerPid)
    assert.equal(signal, 0)
    throw Object.assign(new Error('process lookup'), {code})
  })
  assert.equal(pushOwnerAlive(claim), false)
  assert.equal(takePushClaim(state, scope, nonce), false)
  code = 'EPERM'
  assert.equal(pushOwnerAlive(claim), true)
  code = 'EIO'
  assert.throws(() => pushOwnerAlive(claim))
  assert.equal(state.pushClaim.confirmed, undefined)
})
