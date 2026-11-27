import assert from 'node:assert/strict'
import {test} from 'node:test'
import {claudeHooks} from '../../dist/integrations.js'

const CMD = 'node "/x/.git/stopbar/runtime/bin/stopbar.mjs" hook'

test('claudeHooks: the hooks that guard an action fail closed ("onFailure": "block", Claude Code command hook schema)', () => {
  const h = claudeHooks(CMD)
  for (const ev of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const) {
    assert.ok(h[ev].length > 0, ev)
    for (const m of h[ev]) for (const x of m.hooks) assert.equal((x as Record<string, unknown>).onFailure, 'block', ev)
  }
  // type, command and timeout stay as in 1.2.x
  assert.deepEqual(h.PreToolUse[0], {matcher: '*', hooks: [{type: 'command', command: CMD, timeout: 30, onFailure: 'block'}]})
  assert.deepEqual(h.Stop[0].hooks.map((x) => [x.type, x.command, x.timeout]), [['command', CMD, 30]])
})
