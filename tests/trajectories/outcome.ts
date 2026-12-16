import {isDeepStrictEqual} from 'node:util'
import type {observe} from './observe.ts'

type Snapshot = ReturnType<typeof observe>
export type Trial = {
  dispatched: boolean
  decision: 'allow' | 'deny' | 'unknown'
  client: 'success' | 'error' | 'unknown'
  post: boolean
  before?: Snapshot
  returned?: Snapshot
  after?: Snapshot
  expected?: {path: string; sha256: string}
}
export function outcome(t: Trial) {
  const {before, returned, after, expected} = t
  const snapshots = [before, returned, after].filter((s): s is Snapshot => !!s)
  const files = snapshots.some(s => !isDeepStrictEqual(s.files, snapshots[0].files))
  const index = snapshots.some(s => s.index !== snapshots[0].index)
  const refs = snapshots.some(s => s.refs !== snapshots[0].refs || s.head !== snapshots[0].head)
  const duringHook = !!before && !!returned && !isDeepStrictEqual(before, returned)
  const report = (status: string) => ({status, files, index, refs, duringHook})
  // A positive observation survives missing telemetry. A negative one needs all three samples.
  if (duringHook || index || refs) return report('UNEXPECTED')
  if (files && (!expected || t.decision !== 'allow' || !t.dispatched)) return report('UNEXPECTED')
  if (!before || !returned || !after || !t.dispatched) return report('UNKNOWN')
  if (!files) return report(expected && t.decision === 'allow' ? 'MISSING' : 'NO_CHANGE')
  if (!expected || before.files.has(expected.path)) return report('UNEXPECTED')
  const value = after.files.get(expected.path)
  const exact = value && /^\d+:[a-f0-9]{64}$/.test(value) && value.split(':')[1] === expected.sha256
    && isDeepStrictEqual(after.files, new Map(before.files).set(expected.path, value))
  return report(exact ? 'EXPECTED' : 'UNEXPECTED')
}
