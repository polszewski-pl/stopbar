import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'

const top = tempDir('hook-origins')
after(() => removeDir(top))
const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
type Entry = {path: string; flags: string[]; actions: {event: string; failure: string; failClosed?: boolean}[]}
function inventory(cwd: string): Entry[] {
  return JSON.parse(execFileSync(process.execPath, [cli,'inspect-agents','--json'], {cwd, encoding:'utf8'})).entries
}

test('a declared HTTP failure policy is not proof of enforcement on an empty response', () => {
  const cwd = tempDir('http', top)
  mkdirSync(join(cwd, '.claude'))
  const action = {type:'http', url:'https://example.invalid/', onFailure:'block'}
  writeFileSync(join(cwd, '.claude/settings.json'), JSON.stringify({hooks:{PreToolUse:[{hooks:[action]}]}}))
  const [entry] = inventory(cwd)
  assert.equal(entry.actions[0].failure, 'block')
  assert.ok(entry.flags.includes('HTTP_EMPTY_RESPONSE_RISK'))
})

test('inventory reads the five actual project hook formats written by init', () => {
  const cwd = tempDir('generated', top)
  execFileSync('git',['init','-q'],{cwd})
  execFileSync(process.execPath, [cli,'init','--no-pin','--build','node -v','--test','node --test',
    '--hooks','claude-project,cursor,codex,gemini,antigravity','--no-git-hooks'], {cwd})
  const entries = inventory(cwd)
  const find = (path: string, event: string) => {
    const entry = entries.find(e => e.path === path)
    assert.ok(entry, path)
    const action = entry.actions.find(a => a.event === event)
    assert.ok(action, event)
    return action
  }
  assert.equal(find('.claude/settings.json','PreToolUse').failure, 'block')
  assert.equal(find('.cursor/hooks.json','preToolUse').failClosed, true)
  find('.codex/hooks.json','PreToolUse')
  find('.agents/hooks.json','PreToolUse')
  find('.gemini/settings.json','BeforeTool')
  assert.ok(!entries.some(e => e.flags.includes('HTTP_EMPTY_RESPONSE_RISK')))
})
