import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {attestation} from '../../dist/attest.js'
import {handle} from '../../dist/adapters/index.js'
import {tempDir, removeDir} from '../lib.ts'
import {kitFaults} from './gate-helpers.ts'

const dir = tempDir('unit-hook-policy')
after(() => removeDir(dir))
const {repo, gate, pass, TEST} = kitFaults(dir)
const cli = join(import.meta.dirname, '../../bin/stopbar.mjs')

test('a timeout asks for investigation before retrying and never erases a confirmed failure', () => {
  const d = repo()
  gate(d, TEST, false, {tool_use_id: 'confirmed', tool_response: {exitCode: 1}})
  assert.equal(attestation(d).gates.failures.tests, 1)
  const signals = [{timedOut: true}, {timed_out: true}, {timeout: true}, {metadata: {failure_type: 'timeout'}}]
  for (const [i, signal] of signals.entries()) {
    const extra = {tool_use_id: 'timeout-' + i, tool_response: {...signal, exitCode: 1}}
    const result = gate(d, TEST, i % 2 === 0, extra)
    assert.match(result.msg ?? '', /inspect/i)
    const a = attestation(d)
    assert.equal(a.gates.failures.tests, 1)
    assert.equal(a.gates.fullTests, false)
    assert.equal(a.gateOutcomes.fullTests.source, 'timeout')
    assert.equal(a.gateOutcomes.fullTests.outcome, 'UNKNOWN')
    pass(d, TEST, extra)
    assert.equal(attestation(d).gates.failures.tests, 1)
  }
  gate(d, TEST, false, {tool_use_id: 'second', tool_response: {exitCode: 1}})
  assert.equal(attestation(d).gates.failures.tests, 2)
})

test('the CLI decodes a split UTF-8 character and refuses corrupt UTF-8 before parsing', () => {
  const head = '{"hook_event_name":"Notification","note":"'
  const prefix = Buffer.from(head + 'a'.repeat(65535 - head.length))
  for (const [bytes, status] of [[Buffer.from('ż'), 0], [Buffer.from([0xff]), 2]] as const) {
    const p = spawnSync(process.execPath, [cli,'hook'], {input: Buffer.concat([prefix, bytes, Buffer.from('"}')]), encoding: 'utf8'})
    assert.equal(p.status, status, p.stderr)
    if (status === 2) assert.match(p.stderr, /UTF-8/)
  }
})

test('normalized shell input stays separate from a file edit and an informational event', () => {
  const cwd = repo()
  const exec = (tool_name: string, tool_input: object) => handle(JSON.stringify({
    hook_event_name:'PreToolUse', turn_id:'t', cwd, tool_name, tool_input,
  }), 'codex')
  assert.equal(exec('exec_command', {cmd:'git status'}).stdout, undefined)
  assert.equal(exec('apply_patch', {input:'*** Begin Patch\n*** Add File: note.txt\n+' + 'x'.repeat(20000) + '\n*** End Patch'}).stdout, undefined)
  assert.equal(handle(JSON.stringify({cwd,hook_event_name:'Notification'})).code, 0)
})
