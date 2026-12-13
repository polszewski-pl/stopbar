import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {handle} from '../../dist/adapters/index.js'
import {attestation, attestMarkdown} from '../../dist/attest.js'
import {readGateOutcomes} from '../../dist/outcomes.js'
import {findRepo} from '../../dist/repo.js'
import {recordGate, startGate} from '../../dist/run.js'
import {readConfig, readEvents, readState, withLock} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitFaults} from './gate-helpers.ts'

const dir = tempDir('unit-gate-provenance')
after(() => removeDir(dir))
const {repo, opts, pre, pass, fail, ev, gate, BUILD, TEST} = kitFaults(dir)
const result = (outcome: string, source: string, via: string | null = 'client') => ({outcome, source, via})

test('a confirmed client result distinguishes the observed code, adapter success and failure event', () => {
  const d = repo()
  gate(d, BUILD, true, {tool_use_id: 'a', tool_response: {exitCode: 0}})
  gate(d, TEST, true, {tool_use_id: 'b'})
  const a = attestation(d)
  assert.deepEqual(a.gateOutcomes?.build, result('PASS', 'exit-code'))
  assert.deepEqual(a.gateOutcomes.fullTests, result('PASS', 'adapter-success'))
  assert.match(attestMarkdown(a), /adapter-success/)
  gate(d, BUILD, false, {tool_use_id: 'c'})
  gate(d, TEST, false, {tool_use_id: 'd', tool_response: {exit_code: 124}})
  const b = attestation(d)
  assert.deepEqual(b.gateOutcomes.build, result('FAIL', 'failure-event'))
  assert.deepEqual(b.gateOutcomes.fullTests, result('FAIL', 'exit-code'))
  assert.deepEqual(b.gates.failures, {builds: 1, tests: 1})
})

test('timeout signals override success and failure without spending a retry or restoring an earlier pass', () => {
  const d = repo()
  gate(d, BUILD, true, {tool_use_id: 'before'})
  gate(d, BUILD, true, {tool_use_id: 'a', tool_response: {timedOut: true, exitCode: 0}})
  gate(d, TEST, false, {tool_use_id: 'b', timed_out: true, tool_response: {exit_code: 124}})
  const a = attestation(d)
  assert.deepEqual(a.gates.failures, {builds: 0, tests: 0})
  assert.equal(a.gates.build, false)
  assert.equal(a.evidence.outcome, 'UNKNOWN')
  assert.deepEqual(a.gateOutcomes.build, result('UNKNOWN', 'timeout'))
  assert.deepEqual(a.gateOutcomes.fullTests, result('UNKNOWN', 'timeout'))
})

test('adapter normalization keeps structured timeout and background signals alongside exit codes', () => {
  const d = repo()
  for (const [command, metadata] of [[TEST, {timed_out: true}], [BUILD, {background: true}]] as const) {
    const event = {cwd: d, tool_use_id: command, tool_name: 'exec_command', tool_input: {cmd: command}}
    handle(JSON.stringify({...event, hook_event_name: 'PreToolUse'}), 'codex')
    handle(JSON.stringify({...event, hook_event_name: 'PostToolUse', tool_response: {exit_code: 0, metadata}}), 'codex')
  }
  const a = attestation(d)
  assert.equal(a.gates.commitAllowedNow, false)
  assert.deepEqual(a.gateOutcomes.build, result('UNKNOWN', 'background'))
  assert.deepEqual(a.gateOutcomes.fullTests, result('UNKNOWN', 'timeout'))
})

test('missing, pending, background, stale and conflicting evidence remain distinct', () => {
  const d = repo()
  pre(d, BUILD, {tool_use_id: 'a'})
  assert.deepEqual(attestation(d).gateOutcomes?.build, result('UNKNOWN', 'pending'))
  pass(d, BUILD, {tool_use_id: 'a', stopbar: {adapter: 'codex', requireExitCode: true}, tool_response: {stdout: 'exit 0'}})
  assert.deepEqual(attestation(d).gateOutcomes.build, result('UNKNOWN', 'missing'))
  gate(d, TEST, true, {tool_use_id: 'b', tool_response: {backgroundTaskId: 'private-path'}})
  assert.deepEqual(attestation(d).gateOutcomes.fullTests, result('UNKNOWN', 'background'))
  pre(d, TEST, {tool_use_id: 'c'})
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 3\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')})
  fail(d, TEST, {tool_use_id: 'c'})
  assert.deepEqual(attestation(d).gateOutcomes.fullTests, result('UNKNOWN', 'stale'))
  gate(d, BUILD, false, {tool_use_id: 'd', tool_response: {exitCode: 0}})
  const a = attestation(d)
  assert.deepEqual(a.gateOutcomes.build, result('UNKNOWN', 'conflicting'))
  assert.deepEqual(a.gates.failures, {builds: 0, tests: 0})
})

for (const strict of [false, true]) test(`requireRun=${strict}: only the run adapter can report its matching start`, () => {
  const d = repo(strict ? {'require-run': ''} : {}), o = opts({repo: d})
  if (strict) {
    gate(d, BUILD, true, {tool_use_id: 'agent', tool_response: {exitCode: 0}})
    assert.deepEqual(attestation(d).gateOutcomes?.build, result('UNKNOWN', 'require-run'))
  }
  const {started} = startGate('build', o)
  assert.ok(started)
  pass(d, BUILD, {tool_use_id: started.id, tool_response: {exitCode: 0}})
  assert.equal(attestation(d).gates.build, false)
  assert.equal(recordGate('build', o, started, {exit: 0}).code, 0)
  assert.deepEqual(attestation(d).gateOutcomes.build, result('PASS', 'exit-code', 'run'))
})

test('a client cannot label its event as an internal run in strict mode', () => {
  const d = repo({'require-run': ''}), {started} = startGate('build', opts({repo: d}))
  assert.ok(started)
  handle(JSON.stringify({cwd: d, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {command: BUILD},
    tool_response: {exitCode: 0}, stopbar: {adapter: 'run', attempt: started.id, expectedRev: started.rev, expectedSnapshot: started.snapshot}}), 'claude')
  assert.equal(attestation(d).gates.build, false)
})

test('partial tests are independent and an unknown partial result adds no failure', () => {
  const d = repo()
  pass(d, 'node --test one.js', {tool_response: {exitCode: 0}})
  const a = attestation(d)
  assert.equal(a.gates.fullTests, false)
  assert.deepEqual(a.gateOutcomes?.partialTests, result('PASS', 'exit-code'))
  assert.deepEqual(a.gateOutcomes.fullTests, result('UNKNOWN', 'missing', null))
  fail(d, 'node --test one.js', {tool_response: {exitCode: 9, timedOut: true}})
  const b = attestation(d)
  assert.equal(b.gates.failures.tests, 0)
  assert.deepEqual(b.gateOutcomes.partialTests, result('UNKNOWN', 'timeout'))
})

test('conflicting partial results count no failure, even after a confirmed full test pass', () => {
  const d = repo()
  gate(d, TEST, true, {tool_use_id: 'a', tool_response: {exitCode: 0}})
  fail(d, 'node --test one.js', {tool_response: {exitCode: 0}})
  const a = attestation(d)
  assert.equal(a.gates.failures.tests, 0)
  assert.deepEqual(a.gateOutcomes.partialTests, result('UNKNOWN', 'conflicting'))
  assert.deepEqual(a.gateOutcomes.fullTests, result('PASS', 'exit-code'))
})

test('status projection agrees with attest, preserves journal order and invalidates a pass after an edit', () => {
  const d = repo(), r = findRepo(d)
  const read = () => {
    const a = attestation(d)
    const out = withLock(r, () => readGateOutcomes(r, readState(r), a.repository.workingTreeSnapshot, readConfig(r)))
    assert.deepEqual(out, a.gateOutcomes)
    return out.build
  }
  pre(d, BUILD, {tool_use_id: 'a'})
  const n = readEvents(r).events.length
  pass(d, BUILD, {tool_use_id: 'a', tool_response: {exitCode: 0}})
  assert.deepEqual(read(), result('PASS', 'exit-code'))
  assert.deepEqual(readEvents(r).events.slice(n).map(e => e.source), ['post:build (exit 0)', 'payload:PostToolUse', 'hook-timing'])
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 4\n')
  assert.deepEqual(read(), result('UNKNOWN', 'stale'))
})

test('a late result cannot replace the provenance of the current run or charge a second retry', () => {
  const d = repo()
  pre(d, TEST, {tool_use_id: 'a'})
  gate(d, TEST, false, {tool_use_id: 'b', tool_response: {exitCode: 9}})
  fail(d, TEST, {tool_use_id: 'a'})
  const a = attestation(d)
  assert.equal(a.gates.failures.tests, 1)
  assert.deepEqual(a.gateOutcomes.fullTests, result('FAIL', 'exit-code'))
})
