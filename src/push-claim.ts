import {createHash, timingSafeEqual} from 'node:crypto'
import type {Saved} from './store.ts'

export type PushScope = {remote: string; locationHash: string; target: string; oid: string}
export type PushClaim = PushScope & {digest: string; snapshot: string; rev: number; ownerPid: number; confirmed?: true}

const SHA256 = /^[0-9a-f]{64}$/
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const KEYS = ['remote', 'locationHash', 'target', 'oid', 'digest', 'snapshot', 'rev', 'ownerPid']
const sha256 = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value)
const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export function validPushRemote(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
}

export function validPushTarget(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('refs/heads/')) return false
  const branch = value.slice('refs/heads/'.length)
  // git check-ref-format --branch, for a literal branch name (no reflog expansion).
  if (branch === 'HEAD' || branch.startsWith('-') || branch.endsWith('.') || branch.includes('..') || branch.includes('@{')) return false
  if (/[\x00-\x20\x7f~^:?*[\x5c]/.test(branch)) return false
  return branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function validPushClaim(value: unknown): value is PushClaim {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const c = value as Record<string, unknown>
  if (!KEYS.every((key) => Object.hasOwn(c, key)) || Object.keys(c).some((key) => !KEYS.includes(key) && key !== 'confirmed')) return false
  return validPushRemote(c.remote) && sha256(c.locationHash) && validPushTarget(c.target) &&
    typeof c.oid === 'string' && OBJECT_ID.test(c.oid) && sha256(c.digest) &&
    typeof c.snapshot === 'string' && OBJECT_ID.test(c.snapshot) && positiveInteger(c.rev) && positiveInteger(c.ownerPid) &&
    (!Object.hasOwn(c, 'confirmed') || c.confirmed === true)
}

function hashProof(nonce: string): Buffer {
  return createHash('sha256').update(nonce).digest()
}

export function makePushClaim(scope: PushScope, nonce: string, snapshot: string, rev: number): PushClaim {
  if (!sha256(nonce)) throw new Error('invalid push authorization proof')
  const {remote, locationHash, target, oid} = scope
  const claim = {remote, locationHash, target, oid, digest: hashProof(nonce).toString('hex'), snapshot, rev, ownerPid: process.pid}
  if (!validPushClaim(claim)) throw new Error('invalid push authorization scope or revision')
  return claim
}

export function ownsPushClaim(claim: PushClaim, nonce: string): boolean {
  return sha256(nonce) && sha256(claim.digest) && timingSafeEqual(hashProof(nonce), Buffer.from(claim.digest, 'hex'))
}

export function pushOwnerAlive(claim: PushClaim): boolean {
  try { process.kill(claim.ownerPid, 0); return true } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    if (code === 'ESRCH') return false
    throw error
  }
}

/** Call under the state lock. The owner reads the confirmation before removing its reservation. */
export function takePushClaim(s: Saved, scope: PushScope, nonce: string): boolean {
  const claim = s.pushClaim
  if (!validPushClaim(claim) || claim.confirmed || claim.remote !== scope.remote || claim.locationHash !== scope.locationHash ||
      claim.target !== scope.target || claim.oid !== scope.oid || claim.snapshot !== s.snapshot || claim.rev !== s.kernel.scalars.treeRev ||
      !ownsPushClaim(claim, nonce) || !pushOwnerAlive(claim)) return false
  claim.confirmed = true
  return true
}
