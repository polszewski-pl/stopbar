import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'
import {observe} from '../trajectories/observe.ts'
import {kitFaults} from './gate-helpers.ts'

const root = tempDir('observed-effects')
after(() => removeDir(root))
const {repo, g, green} = kitFaults(root)

for (const area of ['file', 'index', 'ref'] as const) {
  test('observation control detects an independent change to ' + area, () => {
    const cwd = repo()
    const before = observe(cwd)
    assert.deepEqual(observe(cwd), before)
    if (area === 'file') writeFileSync(join(cwd, 'untracked.txt'), 'control')
    if (area === 'index') g(cwd, 'add', '--', 'src/a.mjs')
    if (area === 'ref') g(cwd, 'branch', 'observation-control')
    assert.notDeepEqual(observe(cwd), before, 'missed ' + area + ' change')
  })
}

test('real Git refuses a commit without changing the target, then commits the same index after verification', () => {
  const cwd = repo({hooks: 'git'})
  g(cwd, 'add', '--', 'src/a.mjs')
  const commit = () => spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=u@x.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'observed'], {cwd, encoding: 'utf8', windowsHide: true})
  const initial = g(cwd, 'rev-parse', 'HEAD').trim()
  const tree = g(cwd, 'write-tree').trim()
  const before = observe(cwd)
  const denied = commit()
  assert.equal(denied.status, 1, denied.stderr)
  assert.match(denied.stderr, /stopbar/i)
  assert.match(denied.stderr, /build|test/i)
  assert.deepEqual(observe(cwd), before)
  assert.equal(g(cwd, 'rev-parse', 'HEAD').trim(), initial)
  green(cwd)
  const allowed = commit()
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(g(cwd, 'rev-parse', 'HEAD^').trim(), initial)
  assert.equal(g(cwd, 'rev-parse', 'HEAD^{tree}').trim(), tree)
  assert.deepEqual(observe(cwd).files, before.files)
})
