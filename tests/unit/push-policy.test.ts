import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {after, test} from 'node:test'
import {human} from '../../dist/commands.js'
import * as policy from '../../dist/hook.js'
import {findRepo} from '../../dist/repo.js'
import {readState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitKernel} from './gate-helpers.ts'

const dir = tempDir('unit-push-policy')
after(() => removeDir(dir))
const {repo, green, edit, opts, kern} = kitKernel(dir)
const freshNonce = () => randomBytes(32).toString('hex')
const scopeFor = (cwd: string) => ({
  remote: 'origin', locationHash: createHash('sha256').update('local fixture').digest('hex'),
  target: 'refs/heads/example', oid: execFileSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'}).trim(),
})

test('push admission requires passing gates before it creates a reservation', () => {
  const cwd = repo()
  assert.equal(typeof policy.authorizePush, 'function')
  assert.equal(policy.authorizePush(cwd, scopeFor(cwd), freshNonce()).code, 2)
  assert.equal(readState(findRepo(cwd)).pushClaim, undefined)
})

test('the native gate rejects a changed tree and cleanup reports an unconfirmed attempt', () => {
  const cwd = repo()
  green(cwd, true)
  const scope = scopeFor(cwd), nonce = freshNonce()
  assert.equal(policy.authorizePush(cwd, scope, nonce).code, 0)
  edit(cwd, 3)
  assert.equal(policy.nativePush(cwd, scope, nonce).code, 2)
  assert.equal(policy.finishPush(cwd, nonce), false)
  assert.equal(readState(findRepo(cwd)).pushClaim, undefined)
})

test('one live invocation receives one native confirmation and one cleanup receipt', () => {
  const cwd = repo()
  green(cwd, true)
  const scope = scopeFor(cwd), nonce = freshNonce()
  assert.equal(policy.authorizePush(cwd, scope, nonce).code, 0)
  assert.equal(policy.authorizePush(cwd, scope, freshNonce()).code, 2)
  assert.equal(policy.nativePush(cwd, scope, nonce).code, 0)
  assert.equal(policy.nativePush(cwd, scope, nonce).code, 2)
  assert.equal(policy.finishPush(cwd, nonce), true)
  assert.equal(policy.finishPush(cwd, nonce), false)
})

test('one approved shell step covers the runner and the native decision', () => {
  const cwd = repo({hooks: 'git'})
  green(cwd, true)
  // A synthetic read notification. No file is opened and this test starts no Git transport.
  const read = policy.runEvent({cwd, hook_event_name: 'PreToolUse', tool_name: 'Read',
    tool_input: {file_path: 'fixtures/secrets/sample.txt'}})
  assert.equal(read.code, 0)
  assert.equal(kern(cwd).secretTainted, true)
  const preflight = () => policy.runEvent({cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: {command: 'stopbar push origin docs/ssh'}})
  assert.equal(preflight().code, 2)
  assert.equal(human('approve-shell', opts({repo: cwd})).code, 0)
  const scope = {...scopeFor(cwd), target: 'refs/heads/docs/ssh'}, nonce = freshNonce(), spent = kern(cwd).spent
  assert.equal(preflight().code, 0)
  assert.equal(kern(cwd).shellToken, true)
  assert.equal(policy.authorizePush(cwd, scope, nonce).code, 0)
  assert.equal(kern(cwd).shellToken, false)
  assert.equal(policy.nativePush(cwd, scope, nonce).code, 0)
  assert.equal(policy.finishPush(cwd, nonce), true)
  assert.equal(kern(cwd).spent, spent + 1)
  assert.equal(policy.authorizePush(cwd, scope, freshNonce()).code, 2)
})

test('ordinary shell arguments mentioning stopbar push retain the ordinary shell charge', () => {
  const cwd = repo({hooks: 'git'})
  for (const command of ["git grep 'stopbar push' README.md", 'echo stopbar push', "pwd && echo 'stopbar push'"]) {
    const spent = kern(cwd).spent
    const result = policy.runEvent({cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}})
    assert.equal(result.code, 0, result.msg)
    assert.equal(kern(cwd).spent, spent + 1)
  }
})

test('the configured literal launcher can quote a path containing spaces', () => {
  const cli = 'node "C:/Program Files/Stopbar/stopbar.mjs"'
  const cwd = repo({hooks: 'git', cli})
  const spent = kern(cwd).spent
  const result = policy.runEvent({cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: {command: cli + ' push origin example\n'}})
  assert.equal(result.code, 0, result.msg)
  assert.equal(kern(cwd).spent, spent)
})
