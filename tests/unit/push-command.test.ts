import assert from 'node:assert/strict'
import childProcess, {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'

const cli = fileURLToPath(new URL('../../bin/stopbar.mjs', import.meta.url))
function fixture(t: TestContext) {
  const dir = tempDir('unit-push-command')
  t.after(() => removeDir(dir))
  const localEnv = {...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: join(dir, '.git', 'empty-global-config'), GIT_CONFIG_NOSYSTEM: '1'}
  const git = (...args: string[]) => execFileSync('git', args, {cwd: dir, env: localEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
  git('init', '-b', 'trunk')
  git('-c', 'user.name=Stopbar Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'fixture')
  git('remote', 'add', 'origin', '../receiver')
  return {dir, git, localEnv}
}

test('the push CLI accepts only a remote and a destination branch', () => {
  const run = spawnSync(process.execPath, [cli, 'push', '--force'], {encoding: 'utf8'})
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /usage: stopbar push/i)
})

test('process diagnostics that print child environments prevent creation of a private invocation', t => {
  const dir = tempDir('unit-push-debug')
  t.after(() => removeDir(dir))
  const result = spawnSync(process.execPath, [cli, 'push'], {
    cwd: dir, env: {...process.env, NODE_DEBUG: 'child_process'}, encoding: 'utf8',
  })
  assert.notEqual(result.status, 0)
  assert.equal(result.stderr.includes('child process debugging'), true)
})

test('the planned push names one commit and branch and hashes the effective location', async t => {
  const {preparePush} = await import('../../dist/push.js')
  const {dir, git} = fixture(t)
  const oid = git('rev-parse', 'HEAD')
  git('remote', 'set-url', '--push', 'origin', '../publish')
  const target = 'refs/heads/trunk'
  const plan = preparePush(dir, 'origin')
  assert.deepEqual(plan.scope, {remote: 'origin', locationHash: createHash('sha256').update('../publish').digest('hex'), target, oid})
  assert.deepEqual(plan.args.slice(-3), ['--', 'origin', oid + ':' + target])
  assert.ok(plan.args.includes('--verify'))
  assert.ok(plan.args.includes('--no-follow-tags'))
  assert.ok(plan.args.includes('--recurse-submodules=no'))
  assert.equal(preparePush(dir, 'origin', 'release/next').scope.target, 'refs/heads/release/next')
})

test('ambiguous destinations, configured refspecs and mirror remotes are refused before Git starts a push', async t => {
  const {preparePush} = await import('../../dist/push.js')
  const {dir, git} = fixture(t)
  git('config', 'remote.origin.mirror', 'true')
  assert.throws(() => preparePush(dir, 'origin'), /mirror/i)
  git('config', 'remote.origin.mirror', 'false')
  git('config', 'remote.origin.push', 'refs/heads/trunk:refs/heads/another')
  assert.throws(() => preparePush(dir, 'origin'), /unsupported/i)
  git('config', '--unset', 'remote.origin.push')
  git('config', '--add', 'remote.origin.pushurl', '../one')
  git('config', '--add', 'remote.origin.pushurl', '../two')
  assert.throws(() => preparePush(dir, 'origin'), /one push location/i)
})

test('a default destination stays bound to the named branch even when two branches share a commit', async t => {
  const {preparePush, verifyPushHead} = await import('../../dist/push.js')
  const {dir, git} = fixture(t)
  const reads = t.mock.method(childProcess, 'spawnSync')
  syncBuiltinESMExports()
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports() })
  const {scope} = preparePush(dir, 'origin')
  assert.ok(reads.mock.calls.some(({arguments: [cmd, args]}) =>
    cmd === 'git' && Array.isArray(args) && args.includes(scope.target + '^{commit}')))
  git('switch', '-c', 'second')
  assert.equal(git('rev-parse', 'HEAD'), scope.oid)
  assert.throws(() => verifyPushHead(dir, scope.oid, scope.target), /branch changed/)
  assert.doesNotThrow(() => verifyPushHead(dir, scope.oid))
  git('-c', 'user.name=Stopbar Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'second')
  assert.throws(() => verifyPushHead(dir, scope.oid), /HEAD changed/)
})

test('the installed hook confirms a single empty commit and an up-to-date attempt in a local bare repository', t => {
  const {dir, git, localEnv} = fixture(t)
  const receiver = tempDir('unit-push-receiver')
  t.after(() => removeDir(receiver))
  git('init', '--bare', receiver)
  git('remote', 'set-url', 'origin', receiver.replace(/\\/g, '/'))
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, ...args], {cwd: dir, env: localEnv, encoding: 'utf8'})
    assert.equal(r.status, 0, r.stderr)
  }
  run('init', '--build', 'node --version', '--test', 'node -e "process.exit(0)"', '--hooks', 'git')
  run('run', 'build')
  run('run', 'test')
  run('push')
  assert.equal(git('--git-dir', receiver, 'rev-parse', 'refs/heads/trunk'), git('rev-parse', 'HEAD'))
  run('push')
  const events = readFileSync(join(dir, '.git', 'stopbar', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(events.filter(e => e.source === 'push:native').map(e => e.upToDate), [false, true])
})
