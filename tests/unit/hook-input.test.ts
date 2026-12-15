import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {handle} from '../../dist/adapters/index.js'
import {runHook} from '../../dist/hook.js'
import {tempDir, removeDir} from '../lib.ts'
import {kitFaults} from './gate-helpers.ts'

const dir = tempDir('unit-hook-input')
after(() => removeDir(dir))
const {repo} = kitFaults(dir)
const cli = join(import.meta.dirname, '../../bin/stopbar.mjs')
const envelope = 8 * 1024 * 1024, command = 16 * 1024
const bash = (cwd: string, value: unknown) => ({cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: value}})
const sized = (size: number) => {
  const json = JSON.stringify({hook_event_name: 'Notification', note: 'ż'})
  return json + ' '.repeat(size - Buffer.byteLength(json))
}

test('the CLI measures UTF-8 bytes before parsing, including whitespace', () => {
  for (const n of [envelope - 1, envelope, envelope + 1]) {
    const p = spawnSync(process.execPath, [cli, 'hook'], {input: sized(n), encoding: 'utf8', timeout: 20000})
    assert.equal(p.status, n <= envelope ? 0 : 2, p.stderr)
    if (n > envelope) assert.match(p.stderr, /input.*limit/i)
  }
})

test('an oversized stream gets a Codex denial before EOF, without reflecting its contents', async () => {
  const child = spawn(process.execPath, [cli, 'hook', '--adapter', 'codex'], {stdio: 'pipe', windowsHide: true})
  let stdout = '', stderr = ''
  child.stdout.on('data', b => { stdout += b })
  child.stderr.on('data', b => { stderr += b })
  child.stdin.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') throw err
  })
  const closed = once(child, 'close')
  const timer = setTimeout(() => child.kill(), 10000)
  try {
    child.stdin.write('private-marker')
    const block = Buffer.alloc(65536, 32)
    for (let i = 0; i < envelope / block.length; i++) child.stdin.write(block)
    const [code] = await closed
    assert.equal(code, 0, 'hook must respond while the pipe is still open')
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'deny')
    assert.match(stderr, /input.*limit/i)
    assert.doesNotMatch(stdout + stderr, /private-marker/)
  } finally { clearTimeout(timer); child.stdin.destroy() }
})

test('a size error uses the explicit adapter even when the envelope cannot be parsed', () => {
  const raw = sized(envelope + 1)
  for (const name of ['auto','claude','gemini','cursor','antigravity','codex']) {
    const answer = handle(raw, name)
    assert.match(answer.stderr ?? '', /input.*limit/i, name)
    if (name === 'codex') assert.equal(JSON.parse(answer.stdout!).hookSpecificOutput.permissionDecision, 'deny')
    else if (name === 'antigravity') assert.equal(JSON.parse(answer.stdout!).decision, 'deny')
    else assert.equal(answer.code, 2, name)
    if (name === 'cursor') assert.equal(JSON.parse(answer.stdout!).permission, 'deny')
  }
  assert.match(runHook(raw).msg ?? '', /input.*limit/i)
})

test('known shell calls need a nonblank command across adapters', () => {
  const cwd = repo()
  for (const x of [undefined, null, false, 1, {}, [], ['ok', 3], '', '   ']) {
    const event = bash(cwd, x)
    const cases = [
      ['claude', event], ['claude', {...event, tool_name: 'PowerShell'}],
      ['codex', {...event, turn_id: 't', tool_name: 'exec_command'}],
      ['cursor', {...event, hook_event_name: 'preToolUse', tool_name: 'Shell'}],
      ['cursor', {cwd, hook_event_name: 'beforeShellExecution', command: x}],
      ['gemini', {...event, hook_event_name: 'BeforeTool', tool_name: 'run_shell_command'}],
      ['antigravity', {cwd, hookEventName: 'PreToolUse', toolCall: {name: 'run_command', args: {CommandLine: x}}}],
    ] as const
    for (const [name, payload] of cases) {
      const answer = handle(JSON.stringify(payload), name)
      assert.match(answer.stderr ?? '', /command/i, name)
      if (name === 'codex') assert.equal(JSON.parse(answer.stdout!).hookSpecificOutput.permissionDecision, 'deny')
      else if (name === 'antigravity') assert.equal(JSON.parse(answer.stdout!).decision, 'deny')
      else assert.equal(answer.code, 2, name)
    }
  }
  assert.equal(runHook(JSON.stringify(bash(cwd, ['ls']))).code, 2)
  for (const hook_event_name of ['PostToolUse','PostToolUseFailure']) {
    assert.equal(handle(JSON.stringify({...bash(cwd, 7), hook_event_name})).code, 2)
  }
})

test('normalized command bytes are separate from writes and passive tools', () => {
  const cwd = repo()
  const exact = 'echo ' + ' '.repeat(command - 7) + 'ż'
  assert.equal(Buffer.byteLength(exact), command)
  for (const text of [exact.slice(1), exact]) assert.equal(handle(JSON.stringify(bash(cwd, text))).code, 0)
  const tooBig = exact + 'a'
  assert.match(handle(JSON.stringify(bash(cwd, tooBig))).stderr ?? '', /command.*limit/i)
  const codex = (argv: string[]) => handle(JSON.stringify({...bash(cwd, null), turn_id: 't', tool_name: 'exec_command', tool_input: {argv}}))
  assert.equal(codex(['bash', '-lc', 'git status']).stdout, undefined)
  assert.equal(JSON.parse(codex(['bash','-lc',tooBig]).stdout!).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(handle(JSON.stringify({...bash(cwd, tooBig), tool_name: 'Monitor'})).code, 2)
  assert.equal(handle(JSON.stringify({...bash(cwd, ''), tool_name: 'Monitor', tool_input: {description: 'watch'}})).code, 0)
  assert.equal(handle(JSON.stringify({...bash(cwd, ''), tool_name: 'Write', tool_input: {file_path: join(cwd,'note.txt'), content: tooBig}})).code, 0)
  assert.equal(handle(JSON.stringify({hook_event_name: 'Notification'})).code, 0)
})

test('malformed JSON diagnostics do not disclose the input', () => {
  const reply = handle('{"label":private-marker}')
  assert.equal(reply.code, 2)
  assert.match(reply.stderr ?? '', /input is not JSON/)
  assert.doesNotMatch(reply.stderr ?? '', /private-marker/)
})
