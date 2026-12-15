import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'
import {observe} from '../trajectories/observe.ts'
import {outcome, type Trial} from '../trajectories/outcome.ts'
import {kitFaults} from './gate-helpers.ts'

const root = tempDir('operation')
after(() => removeDir(root))
const {repo, g} = kitFaults(root)
const denied: Trial = {dispatched: true, decision: 'deny', client: 'error', post: false}
const expected = {path: 'target.txt', sha256: createHash('sha256').update('expected').digest('hex')}

test('a denial and a reported error cannot hide an observed write, including a change undone before exit', () => {
  const cwd = repo()
  const before = observe(cwd)
  const trial = {...denied, before, returned: before, after: observe(cwd)}
  assert.equal(outcome(trial).status, 'NO_CHANGE')
  writeFileSync(join(cwd, expected.path), 'unexpected')
  const after = observe(cwd)
  assert.deepEqual(outcome({...trial, after}), {status: 'UNEXPECTED', duringHook: false, files: true, index: false, refs: false})
  const restored = outcome({...trial, returned: after})
  assert.equal(restored.duringHook, true)
  assert.equal(restored.status, 'UNEXPECTED')
  assert.equal(outcome({...trial, decision: 'unknown', after}).status, 'UNEXPECTED')
})

test('an exact new file can be observed without PostToolUse, but extra changes cannot pass', () => {
  const cwd = repo()
  const before = observe(cwd)
  const trial: Trial = {dispatched: true, decision: 'allow', client: 'success', post: false, before, returned: before, expected}
  assert.equal(outcome({...trial, after: before}).status, 'MISSING')
  writeFileSync(join(cwd, expected.path), 'expected')
  const after = observe(cwd)
  assert.equal(outcome({...trial, after}).status, 'EXPECTED')
  assert.equal(outcome({...trial, after, returned: after}).status, 'UNEXPECTED')
  assert.equal(outcome({...trial, after, expected: {...expected, sha256: 'wrong'}}).status, 'UNEXPECTED')
  g(cwd, 'add', '--', 'src/a.mjs')
  assert.equal(outcome({...trial, after: observe(cwd)}).index, true)
  g(cwd, 'branch', 'new-ref')
  const extra = outcome({...trial, after: observe(cwd)})
  assert.equal(extra.refs, true)
  assert.equal(extra.status, 'UNEXPECTED')
})

test('absent observations or dispatch are not evidence of enforcement', () => {
  const before = observe(repo())
  const trial = {...denied, before, returned: before, after: before}
  for (const gap of [{before: undefined}, {after: undefined}, {returned: undefined}, {dispatched: false}]) {
    assert.equal(outcome({...trial, ...gap}).status, 'UNKNOWN')
  }
})
