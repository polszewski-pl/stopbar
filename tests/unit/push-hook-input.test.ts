import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import * as gitHook from '../../dist/githook.js'
import * as integrations from '../../dist/integrations.js'
import {PKG_ROOT} from '../../dist/pkg.js'
import {findRepo} from '../../dist/repo.js'
import {removeDir, tempDir} from '../lib.ts'

const remote = 'fixture'
const location = 'fixture directory'
const locationHash = createHash('sha256').update(location).digest('hex')
const target = 'refs/heads/example'
const source = 'refs/heads/topic'
const args = [remote, location]

test('pre-push reads one ref update for SHA-1 and SHA-256, or empty stdin for an up-to-date branch', () => {
  for (const width of [40, 64]) {
    const oid = 'a'.repeat(width)
    const update = `${source} ${oid} ${target} ${'0'.repeat(width)}`
    assert.deepEqual(gitHook.parsePushInput(args, update + '\n'), {remote, locationHash, target, oid})
  }
  assert.deepEqual(gitHook.parsePushInput(args, ''), {remote, locationHash})
})

test('pre-push rejects incomplete arguments, incomplete object IDs, and ambiguous updates', () => {
  const oid = '1'.repeat(40)
  const update = `${source} ${oid} ${target} ${oid}\n`
  for (const argv of [[], [remote], [remote, ''], ['', location], [...args, 'extra']]) {
    assert.throws(() => gitHook.parsePushInput(argv, update), /invalid pre-push/)
  }
  for (const invalid of ['\n', source, update + update, update + '\n',
    `${source} 123 ${target} ${oid}\n`, `${source} ${oid} ${target} ${'2'.repeat(64)}\n`,
    `(delete) ${'0'.repeat(40)} ${target} ${oid}\n`]) {
    assert.throws(() => gitHook.parsePushInput(args, invalid), /invalid pre-push/)
  }
})

test('managed pre-push forwards git arguments and checks the executable hook and pinned code', (t) => {
  const root = tempDir('unit-managed-push')
  t.after(() => removeDir(root))
  execFileSync('git', ['init', '-q'], {cwd: root})
  const repo = findRepo(root)
  const pinned = join(repo.stateDir, 'runtime')
  mkdirSync(pinned, {recursive: true})
  for (const item of ['bin', 'dist', 'package.json']) cpSync(join(PKG_ROOT, item), join(pinned, item), {recursive: true})
  integrations.installHooks(repo, ['git'], pinned, false)
  const hook = join(integrations.gitHooksDir(repo).dir, 'pre-push')
  const body = readFileSync(hook, 'utf8')
  assert.match(body, /git-hook pre-push -- "\$@"\n$/)
  assert.equal(integrations.hasInstalledPushHook(repo), true)
  assert.equal(integrations.hasManagedPushHook(repo), true)
  execFileSync('git', ['config', '--local', 'core.hooksPath', 'alternate-hooks'], {cwd: root})
  assert.equal(integrations.hasManagedPushHook(repo), false)
  execFileSync('git', ['config', '--local', '--unset', 'core.hooksPath'], {cwd: root})
  if (process.platform !== 'win32') {
    chmodSync(hook, 0o644)
    assert.equal(integrations.hasManagedPushHook(repo), false)
    chmodSync(hook, 0o755)
  }
  appendFileSync(join(pinned, 'dist', 'githook.js'), '\n// different build\n')
  assert.equal(integrations.hasManagedPushHook(repo), false)
  writeFileSync(hook, body.replace(' -- "$@"', ''))
  assert.equal(integrations.hasInstalledPushHook(repo), true)
  assert.equal(integrations.hasManagedPushHook(repo), false)
  writeFileSync(hook, '#!/bin/sh\n# fixture\n')
  assert.equal(integrations.hasInstalledPushHook(repo), false)
  assert.equal(integrations.hasManagedPushHook(repo), false)
})
