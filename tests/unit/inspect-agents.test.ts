import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'

const top = tempDir('inspect')
after(() => removeDir(top))
const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const put = (root: string, file: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, file)), {recursive: true})
  writeFileSync(join(root, file), data)
}
function scan(root: string, code = 0, input?: string) {
  const args = [cli, 'inspect-agents', '--repo', root, '--json', ...(input === undefined ? [] : ['--compare'])]
  const r = spawnSync(process.execPath, args, {cwd: top, encoding: 'utf8', input, timeout: 10000})
  assert.equal(r.status, code)
  assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE_MARKER|not-for-output/)
  return JSON.parse(r.stdout)
}

test('inventory works before init, never runs commands, redacts names and distinguishes failure policy', () => {
  const dir = tempDir('project', top)
  const command = 'node -e "require(\'node:fs\').writeFileSync(\'PRIVATE_MARKER\',\'x\')"'
  put(dir, '.claude/settings.json', JSON.stringify({hooks: {
    SessionStart: [{hooks: [{type: 'command', command}]}],
    PreToolUse: [{hooks: [{type: 'command', command, onFailure: 'block'}, {type: 'http', url: 'PRIVATE_MARKER'}]}],
  }}))
  put(dir, '.claude/settings.local.json', '{"disableAllHooks":true}')
  put(dir, '.vscode/tasks.json', JSON.stringify({tasks: [{command, runOptions: {runOn: 'folderOpen'}}]}))
  put(dir, '.mcp.json', JSON.stringify({mcpServers: {PRIVATE_MARKER: {command}}}))
  put(dir, 'AGENTS.md', 'PRIVATE_MARKER')
  put(dir, '.cursor/rules/not-for-output.mdc', 'PRIVATE_MARKER')
  const result = scan(dir)
  assert.equal(result.effectivePolicy, 'UNKNOWN')
  assert.equal(result.scope, 'project')
  assert.equal(result.entries.length, 6)
  const get = (path: string) => result.entries.find((e: {path: string}) => e.path === path)
  assert.ok(get('.claude/settings.local.json').flags.includes('HOOKS_DISABLED'))
  assert.ok(get('.claude/settings.json').flags.includes('SESSION_START'))
  assert.deepEqual(get('.claude/settings.json').actions.map((a: {failure: string}) => a.failure).sort(), ['block','unspecified','unspecified'])
  assert.ok(get('.vscode/tasks.json').flags.includes('FOLDER_OPEN'))
  assert.equal(get('.mcp.json').actions[0].kind, 'command')
  assert.equal(existsSync(join(dir, '.git')), false)
  for (const d of [dir, top]) assert.equal(existsSync(join(d, 'PRIVATE_MARKER')), false)
})

test('compare detects added, changed and removed files without disclosing content or accepting a forged path', () => {
  const a = tempDir('before', top), b = tempDir('after', top)
  put(a, 'CLAUDE.md', 'PRIVATE_MARKER')
  put(a, 'AGENTS.md', 'old')
  put(b, 'AGENTS.md', 'new')
  put(b, '.cursor/hooks.json', '{"hooks":{}}')
  const prior = scan(a)
  const report = scan(b, 0, JSON.stringify(prior))
  assert.deepEqual(report.changes, {added: ['.cursor/hooks.json'], changed: ['AGENTS.md'], removed: ['CLAUDE.md']})
  prior.entries[0].path = 'not-for-output'
  assert.equal(scan(b, 2, JSON.stringify(prior)).error, 'INVALID_BASELINE')
})

test('an incomplete inventory cannot report removals or follow a directory link', () => {
  const a = tempDir('prior', top), dir = tempDir('unknown', top)
  put(a, '.claude/settings.json', '{}')
  symlinkSync(join(a, '.claude'), join(dir, '.claude'), process.platform === 'win32' ? 'junction' : 'dir')
  put(dir, '.vscode/tasks.json', '{')
  put(dir, 'AGENTS.md', Buffer.from([255]))
  put(dir, 'CLAUDE.md', Buffer.alloc(1024 * 1024 + 1))
  put(dir, '.codex/config.toml', 'PRIVATE_MARKER')
  const r = scan(dir, 2, JSON.stringify(scan(a)))
  assert.equal(r.complete, false)
  assert.equal(r.changes, undefined)
  const reasons = new Set(r.issues.map((i: {reason: string}) => i.reason))
  for (const reason of ['LINK', 'INVALID_JSON', 'INVALID_UTF8', 'TOO_LARGE', 'UNSUPPORTED']) assert.ok(reasons.has(reason), reason)
})
