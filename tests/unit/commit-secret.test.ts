import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {after, test} from 'node:test'
import {human} from '../../dist/commands.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitKernel} from './gate-helpers.ts'

const dir = tempDir('unit-commit-secret')
after(() => removeDir(dir))
const {CLI, repo, green, kern, event, opts, edit, toEdge} = kitKernel(dir)

// Only the hook runs. The sample paths are labels in hook events.
function checkCommand(cwd: string, command: string, tool = 'Bash') {
  const input = JSON.stringify(event(cwd, 'PreToolUse', tool, {command}))
  const result = spawnSync(process.execPath, [CLI, 'hook', '--adapter', 'claude'], {cwd, input, encoding: 'utf8'})
  if (result.error) throw result.error
  assert.notEqual(result.status, null)
  return {code: result.status, message: result.stderr}
}

test('commit gate records a recognized secret path and preserves the ordinary commit rules', () => {
  const cwd = repo()
  green(cwd, true)
  const plain = 'git commit -q -m "document git push, ssh and fixtures/secrets/sample.txt"'
  assert.equal(checkCommand(cwd, plain).code, 0)
  assert.equal(checkCommand(cwd, plain, 'PowerShell').code, 0)
  assert.equal(kern(cwd).secretTainted, false, 'literal commit messages are data')
  assert.equal(checkCommand(cwd, 'git commit -- fixtures/secrets/sample.txt').code, 0)
  assert.equal(kern(cwd).secretTainted, true, 'the recognized path must be recorded')
  const push = checkCommand(cwd, 'git push')
  assert.equal(push.code, 2)
  assert.match(push.message, /PAUSE/)
  assert.equal(checkCommand(cwd, plain).code, 0)
  assert.equal(checkCommand(cwd, plain, 'PowerShell').code, 0)
  edit(cwd, 3)
  assert.equal(checkCommand(cwd, plain).code, 2, 'stale gates still refuse the commit')
})

test('commit gate enforces an independent risk match and spends an approval only on an allowed call', () => {
  const cwd = repo()
  green(cwd, true)
  assert.equal(checkCommand(cwd, 'echo fixtures/secrets/sample.txt').code, 0)
  assert.equal(kern(cwd).secretTainted, true)
  // The text policy recognizes this tool name even in an ordinary local path.
  const command = 'git commit -- docs/ssh.md'
  const denied = checkCommand(cwd, command, 'PowerShell')
  assert.equal(denied.code, 2)
  assert.match(denied.message, /PAUSE.*secret/)
  assert.equal(human('approve-shell', opts({repo: cwd})).code, 0)
  edit(cwd, 3)
  assert.equal(checkCommand(cwd, command).code, 2)
  assert.equal(kern(cwd).shellToken, true, 'a refused commit keeps the approval')
  green(cwd, true)
  assert.equal(checkCommand(cwd, command).code, 0)
  assert.equal(kern(cwd).shellToken, false)
  assert.equal(checkCommand(cwd, command).code, 2)
})

test('one commit-classified call can set the secret flag and pause before a commit is recorded', () => {
  const cwd = repo()
  green(cwd, true)
  const before = kern(cwd)
  // Both arguments are labels. The Monitor adapter receives shell text, and runs no command in this test.
  const command = 'git commit -- docs/ssh.md fixtures/secrets/sample.txt'
  assert.equal(checkCommand(cwd, command, 'Monitor').code, 2)
  const paused = kern(cwd)
  assert.equal(paused.secretTainted, true)
  assert.equal(paused.commitExecuted, false)
  assert.equal(paused.spent, before.spent + 1)
  assert.equal(human('approve-shell', opts({repo: cwd})).code, 0)
  assert.equal(checkCommand(cwd, command, 'Monitor').code, 0)
  const allowed = kern(cwd)
  assert.equal(allowed.commitExecuted, true)
  assert.equal(allowed.shellToken, false)
  assert.equal(allowed.spent, paused.spent + 1)
})

test('at the budget cap a commit-classified call preserves approval and records no read', () => {
  const cwd = repo({cap: '20'})
  green(cwd, true)
  assert.equal(human('approve-shell', opts({repo: cwd})).code, 0)
  toEdge(cwd)
  const result = checkCommand(cwd, 'git commit -- docs/ssh.md fixtures/secrets/sample.txt')
  assert.equal(result.code, 2)
  const state = kern(cwd)
  assert.equal(state.halted, true)
  assert.equal(state.secretTainted, false)
  assert.equal(state.shellToken, true)
  assert.equal(state.spent, state.capNow)
})
