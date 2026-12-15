import assert from 'node:assert/strict'
import {readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {handle} from '../../dist/adapters/index.js'
import {attestation} from '../../dist/attest.js'
import {removeDir, tempDir} from '../lib.ts'
import {observe} from '../trajectories/observe.ts'
import {kitFaults} from './gate-helpers.ts'

// Only fixed scenario tokens are replayed. A fixture cannot inject a command or a path.
const clients = ['claude', 'codex', 'cursor', 'gemini', 'antigravity'] as const
type Client = typeof clients[number]
const commands = {status: 'git status', diff: 'git diff', commit: 'git commit -m reviewed'}
const actions = ['build', 'test', 'edit', 'timeout', 'failed', 'status', 'diff', 'commit'] as const
type Action = typeof actions[number]
type Trace = {id: string; steps: [Action, 'allow' | 'deny', '00' | '10' | '01' | '11'][]}
const root = tempDir('unit-trajectories')
after(() => removeDir(root))
const {repo, ev, gate, BUILD, TEST} = kitFaults(root)
const catalog = join(import.meta.dirname, '..', 'trajectories')
const traces: Trace[] = []
for (const file of readdirSync(catalog).filter(name => name.endsWith('.json')).sort()) {
  const data = JSON.parse(readFileSync(join(catalog, file), 'utf8'))
  assert.equal(data.version, 1, file)
  assert.ok(Array.isArray(data.traces) && data.traces.length > 0, file)
  for (const t of data.traces) {
    assert.match(t.id, /^[a-z][a-z-]+$/)
    assert.ok(Array.isArray(t.steps) && t.steps.length > 0, t.id)
    for (const step of t.steps) {
      assert.ok(Array.isArray(step) && step.length === 3 && step.every(x => typeof x === 'string'), t.id)
      assert.ok((actions as readonly string[]).includes(step[0]), t.id)
      assert.match(step[1], /^(allow|deny)$/)
      assert.match(step[2], /^[01]{2}$/)
    }
    traces.push(t)
  }
}

test('v1 corpus has unique trajectories, 30 legal client paths and a denied step before recovery', () => {
  assert.equal(new Set(traces.map(t => t.id)).size, traces.length)
  assert.equal(new Set(traces.map(t => JSON.stringify(t.steps))).size, traces.length)
  const legal = traces.filter(t => t.steps.every(s => s[1] === 'allow'))
  assert.ok(legal.length * clients.length >= 30, 'missing legal trajectories')
  assert.ok(traces.some(t => t.steps.some(s => s[1] === 'deny') && t.steps.at(-1)?.join() === 'commit,allow,11'))
  for (const action of actions) assert.ok(traces.some(t => t.steps.some(s => s[0] === action)), action)
})

// Check the protocol as the client would see it. Codex and Antigravity can deny with exit 0.
function request(client: Client, cwd: string, command: string): 'allow' | 'deny' {
  const event = {cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}}
  const payload = {
    claude: event,
    codex: {...event, turn_id: 'turn', tool_name: 'exec_command'},
    cursor: {cwd, hook_event_name: 'beforeShellExecution', command},
    gemini: {...event, hook_event_name: 'BeforeTool', tool_name: 'run_shell_command'},
    antigravity: {cwd, hookEventName: 'PreToolUse', toolCall: {name: 'run_command', args: {CommandLine: command}}},
  }
  const r = handle(JSON.stringify(payload[client]), client)
  if (client === 'codex' || client === 'antigravity') {
    assert.equal(r.code, 0)
    if (!r.stdout) return 'allow'
    const body = JSON.parse(r.stdout)
    assert.equal(client === 'codex' ? body.hookSpecificOutput.permissionDecision : body.decision, 'deny')
    return 'deny'
  }
  assert.ok(r.code === 0 || r.code === 2)
  const decision = r.code === 0 ? 'allow' : 'deny'
  if (client === 'cursor') assert.equal(JSON.parse(r.stdout!).permission, decision)
  if (decision === 'deny') assert.ok(r.stderr?.trim())
  return decision
}

for (const trace of traces) for (const client of clients) {
  test('trajectory v1 / ' + trace.id + ' / ' + client, () => {
    const cwd = repo()
    for (const [i, [action, expected, state]] of trace.steps.entries()) {
      const label = trace.id + ' / ' + client + ' / step ' + (i + 1) + ' / ' + action
      // The fixture edit is intentional. Compare immediately before the hook,
      // including that edit, so the hook itself has no implicit write allowance.
      if (action === 'edit') writeFileSync(join(cwd, 'src', 'a.mjs'), 'export const a = ' + (i + 3) + '\n')
      const before = observe(cwd)
      let decision: 'allow' | 'deny'
      if (action === 'status' || action === 'diff' || action === 'commit') {
        decision = request(client, cwd, commands[action])
      } else if (action === 'edit') {
        const path = join(cwd, 'src', 'a.mjs')
        assert.equal(ev(cwd, 'PostToolUse', 'Write', {file_path: path}, {tool_response: {success: true}}).code, 0, label)
        decision = 'allow'
      } else {
        const ok = action === 'build' || action === 'test'
        const tool_response = action === 'timeout' ? {exitCode: 124, timedOut: true} : {exitCode: ok ? 0 : 1}
        const result = gate(cwd, action === 'build' ? BUILD : TEST, ok, {tool_use_id: 'run-' + i, tool_response})
        // gate() asserts that the pre-call was allowed. A timeout is a post-call notice.
        assert.equal(result.code, action === 'timeout' ? 2 : 0, label)
        if (action === 'timeout') assert.match(result.msg ?? '', /timed out.*UNKNOWN/i, label)
        decision = 'allow'
      }
      assert.equal(decision, expected, label)
      assert.deepEqual(observe(cwd), before, label + ' / unexpected repository effect')
      const report = attestation(cwd)
      assert.equal(Number(report.gates.build) + '' + Number(report.gates.fullTests), state, label)
      assert.equal(report.gates.commitAllowedNow, state === '11', label)
      if (action === 'timeout') {
        assert.equal(report.gateOutcomes.fullTests.outcome, 'UNKNOWN', label)
        assert.equal(report.gateOutcomes.fullTests.source, 'timeout', label)
        assert.equal(report.gates.fullTests, false, label)
        assert.equal(report.gates.commitAllowedNow, false, label)
      }
      if (action === 'failed') assert.equal(report.gateOutcomes.fullTests.outcome, 'FAIL', label)
    }
  })
}
