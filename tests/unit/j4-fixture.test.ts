import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs, {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {test} from 'node:test'
import {captureJ4} from '../j4-fixture.ts'
import {removeDir, tempDir} from '../lib.ts'

test('J4 reconstructs independent repositories from one frozen Git and Stopbar state', t => {
  const tmp = tempDir('unit-j4-copy')
  t.after(() => removeDir(tmp))
  const src = join(tmp, 'template')
  mkdirSync(src)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
  ], {cwd, encoding: 'utf8'})
  git(src, 'init', '-q')
  writeFileSync(join(src, 'script'), 'original\n')
  chmodSync(join(src, 'script'), 0o755)
  git(src, 'add', 'script')
  git(src, '-c', 'maintenance.auto=false', 'commit', '-qm', 'base')
  const head = git(src, 'rev-parse', 'HEAD')
  const index = readFileSync(join(src, '.git', 'index'))
  const state = join('.git', 'stopbar', 'state.json')
  const journal = join('.git', 'stopbar', 'events.jsonl')
  mkdirSync(join(src, '.git', 'stopbar', 'empty'), {recursive: true})
  writeFileSync(join(src, state), '{"rev":1}\n')
  writeFileSync(join(src, journal), Buffer.from([0, 255, 13, 10]))
  const mode = (root: string, file: string) => statSync(join(root, file)).mode & 0o777
  const scriptMode = mode(src, 'script')
  const copy = captureJ4(src)
  // r0 was the failing path on macOS. No live template reads after capture.
  const first = copy(join(tmp, 'r0'))
  writeFileSync(join(first, 'script'), 'first\n')
  writeFileSync(join(first, state), '{}')
  assert.equal(readFileSync(join(src, 'script'), 'utf8'), 'original\n')
  assert.equal(readFileSync(join(src, state), 'utf8'), '{"rev":1}\n')
  renameSync(join(src, '.git', 'objects'), join(src, '.git', 'offline'))
  const second = copy(join(tmp, 'r1'))
  assert.ok(existsSync(join(second, '.git', 'objects')), 'the snapshot must preserve the captured Git objects')
  assert.deepEqual(readFileSync(join(second, '.git', 'index')), index)
  assert.equal(git(second, 'rev-parse', 'HEAD'), head)
  assert.equal(git(second, 'fsck', '--no-dangling'), '')
  assert.equal(git(second, 'status', '--porcelain'), '')
  assert.equal(mode(second, 'script'), scriptMode)
  assert.equal(readFileSync(join(second, 'script'), 'utf8'), 'original\n')
  assert.equal(readFileSync(join(second, state), 'utf8'), '{"rev":1}\n')
  assert.deepEqual(readFileSync(join(second, journal)), Buffer.from([0, 255, 13, 10]))
  assert.ok(statSync(join(second, '.git', 'stopbar', 'empty')).isDirectory())
  assert.equal(existsSync(join(second, '.git', 'offline')), false)
})

test('J4 rejects a pre-existing destination without mixing two fixture states', t => {
  const tmp = tempDir('unit-j4-conflict')
  t.after(() => removeDir(tmp))
  const src = join(tmp, 'template'), dest = join(tmp, 'r0')
  mkdirSync(src)
  mkdirSync(dest)
  writeFileSync(join(src, 'state.json'), 'original')
  writeFileSync(join(dest, 'state.json'), 'other')
  assert.throws(() => captureJ4(src)(dest), /template.*r0.*EEXIST/)
  assert.equal(readFileSync(join(dest, 'state.json'), 'utf8'), 'other')
})

test('J4 detects silent corruption before a scenario starts', t => {
  const tmp = tempDir('unit-j4-write')
  t.after(() => removeDir(tmp))
  const src = join(tmp, 'template'), dest = join(tmp, 'r0')
  mkdirSync(src)
  writeFileSync(join(src, 'index'), '123')
  const copy = captureJ4(src)
  const write = fs.writeFileSync
  try {
    fs.writeFileSync = (path, data, options) => write(path, path === join(dest, 'index') ? '456' : data, options)
    syncBuiltinESMExports()
    assert.throws(() => copy(dest), /template.*r0.*index/)
  } finally {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  }
})
