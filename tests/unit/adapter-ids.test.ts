// Run ids in the adapters (stage 3A2). Codex and Cursor pass the client's tool_use_id of a tool call to its pre and post
// events, so a gate result of the agent's shell is bound to its own run; Gemini (no id field known) and Antigravity
// (toolCall.id, not known to be unique across turns) pass none, and their gate results stay unconfirmed: `stopbar run`
// records them. The payloads have the shape the adapters describe and tests/unit/adapters.test.ts uses (not yet
// confirmed from live sessions). Every verdict is read again from state.json on disk.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {adapterByName, handle} from '../../dist/adapters/index.js'
import {init} from '../../dist/commands.js'
import {decode} from '../../dist/engine.js'
import {commitVerdict, openRuns, runEvent} from '../../dist/hook.js'
import {findRepo, snapshot} from '../../dist/repo.js'
import {runGate} from '../../dist/run.js'
import {readConfig, readState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'

const DIR = tempDir('unit-adapter-ids')
after(() => removeDir(DIR))

const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const opts = (o: Record<string, string>) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
let n = 0
function repo(maxRetries = 2) {
  const d = join(DIR, `r${n++}`)
  mkdirSync(join(d, 'src'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n')
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', 'max-retries': String(maxRetries)}))
  assert.equal(r.code, 0, r.msg)
  // an uncommitted change, counted by the agent's edit tool
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  runEvent({session_id: 'unit', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: {file_path: join(d, 'src', 'a.mjs')}, tool_response: {success: true}, cwd: d})
  return d
}
function saved(d: string) {
  const r = findRepo(d), s = readState(r), k = decode(s.kernel)
  return {k, testOk: k.testsOkRev === k.treeRev, buildOk: k.buildOkRev === k.treeRev, open: openRuns(s), allowed: commitVerdict(s, readConfig(r), snapshot(r).id).allowed}
}

// ---------------------------------------------------------------- client payloads
type Client = {name: string; pre: (d: string, cmd: string, id: string) => object; post: (d: string, cmd: string, id: string, exit: number, extra?: object) => object}
let stamp = 0
const CODEX: Client = {
  name: 'codex',
  pre: (d, cmd, id) => ({session_id: 's', transcript_path: null, cwd: d, hook_event_name: 'PreToolUse', model: 'm', permission_mode: 'default', turn_id: 't', tool_use_id: id, tool_name: 'exec_command', tool_input: {command: ['bash', '-lc', cmd]}}),
  post: (d, cmd, id, exit, extra = {}) => ({session_id: 's', transcript_path: null, cwd: d, hook_event_name: 'PostToolUse', model: 'm', permission_mode: 'default', turn_id: 't', tool_use_id: id, tool_name: 'exec_command', tool_input: {command: ['bash', '-lc', cmd]},
    tool_response: `Exit code: ${exit}\nWall time: 1s\nOutput:\n`, ...extra}),
}
const CURSOR: Client = {
  name: 'cursor',
  pre: (d, cmd, id) => ({conversation_id: 'c', generation_id: 'g', model: 'm', cursor_version: '2.1', workspace_roots: [d], hook_event_name: 'preToolUse', tool_use_id: id, cwd: d, tool_name: 'Shell', tool_input: {command: cmd, working_directory: d}}),
  post: (d, cmd, id, exit, extra = {}) => ({conversation_id: 'c', generation_id: 'g', cursor_version: '2.1', workspace_roots: [d], hook_event_name: 'postToolUse', cwd: d, tool_use_id: id, duration: 5, tool_name: 'Shell', tool_input: {command: cmd},
    tool_output: JSON.stringify({exitCode: exit, stdout: ''}), ...extra}),
}
const GEMINI: Client = {
  name: 'gemini',
  pre: (d, cmd) => ({session_id: 's', transcript_path: 't', cwd: d, hook_event_name: 'BeforeTool', timestamp: `2026-12-03T00:00:${String(++stamp % 60).padStart(2, '0')}Z`, tool_name: 'run_shell_command', tool_input: {command: cmd, dir_path: d}}),
  post: (d, cmd, _id, exit) => ({session_id: 's', transcript_path: 't', cwd: d, hook_event_name: 'AfterTool', timestamp: `2026-12-03T00:01:${String(++stamp % 60).padStart(2, '0')}Z`, tool_name: 'run_shell_command', tool_input: {command: cmd},
    tool_response: {llmContent: `Command: ${cmd}\nExit Code: ${exit}`, returnDisplay: '', ...(exit ? {error: `exit ${exit}`} : {})}}),
}
const AGY: Client = {
  name: 'antigravity',
  pre: (d, cmd, id) => ({conversationId: 'c', workspacePaths: [d], transcriptPath: 't', modelName: 'auto', hookEventName: 'PreToolUse', cwd: d, stepIdx: 1, toolCall: {id, name: 'run_command', args: {CommandLine: cmd, Cwd: d}}}),
  post: (d, cmd, id, exit) => ({conversationId: 'c', workspacePaths: [d], hookEventName: 'PostToolUse', cwd: d, stepIdx: 2, toolCall: {id, name: 'run_command', args: {CommandLine: cmd}}, ...(exit ? {error: `exit status ${exit}`} : {})}),
}
const send = (c: Client, payload: object) => handle(JSON.stringify(payload), c.name)
/** One gate run of the agent's shell through the client's hooks: pre, then the post event with this exit code. */
const run = (c: Client, d: string, cmd: string, id: string, exit: number) => { send(c, c.pre(d, cmd, id)); return send(c, c.post(d, cmd, id, exit)) }

// ---------------------------------------------------------------- normalisation: the id and the flags the hook reads
test('normalisation: codex and cursor pass tool_use_id in pre and post events; gemini and antigravity pass none', () => {
  const norm = (c: Client, p: object) => adapterByName(c.name)!.normalize(p as Record<string, unknown>).event as Record<string, unknown>
  for (const c of [CODEX, CURSOR]) {
    assert.equal(norm(c, c.pre('/r', TEST, 'call-1')).tool_use_id, 'call-1', `${c.name} pre`)
    assert.equal(norm(c, c.post('/r', TEST, 'call-1', 1)).tool_use_id, 'call-1', `${c.name} post`)
    assert.equal(norm(c, c.post('/r', TEST, 'call-1', 0)).tool_use_id, 'call-1', `${c.name} post`)
    assert.equal('tool_use_id' in norm(c, c.pre('/r', TEST, '')), false, `${c.name}: an empty id is no id`)
  }
  const cf = norm(CURSOR, {...CURSOR.post('/r', TEST, 'call-2', 1), hook_event_name: 'postToolUseFailure', tool_output: undefined, error_message: 'exit 1', failure_type: 'error', is_interrupt: false})
  assert.equal(cf.tool_use_id, 'call-2'); assert.equal(cf.hook_event_name, 'PostToolUseFailure')
  for (const c of [GEMINI, AGY]) {
    assert.equal('tool_use_id' in norm(c, c.pre('/r', TEST, 'call-3')), false, `${c.name} pre`)
    assert.equal('tool_use_id' in norm(c, c.post('/r', TEST, 'call-3', 1)), false, `${c.name} post`)
  }
})

test('normalisation: a result replaced by its exit code keeps interrupted and is_error (codex, cursor, gemini)', () => {
  const norm = (a: string, p: object) => adapterByName(a)!.normalize(p as Record<string, unknown>).event as Record<string, unknown>
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {exit_code: 0, interrupted: true}})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {exit_code: 0, is_error: true}})).tool_response, {is_error: true, exitCode: 0})
  assert.equal(norm('codex', CODEX.post('/r', TEST, 'x', 0, {is_error: true})).is_error, true)
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"exitCode":0,"interrupted":true}'})).tool_response, {interrupted: true, exitCode: 0})
  assert.equal(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {is_error: true})).is_error, true)
  assert.deepEqual(norm('gemini', {...GEMINI.post('/r', TEST, '', 0), tool_response: {llmContent: 'Exit Code: 0', interrupted: true}}).tool_response, {interrupted: true, exitCode: 0})
  // the flags are read on the way to the code: a JSON text, a nested field, or the object around a nested code
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: '{"exit_code":0,"interrupted":true}'})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {metadata: {exit_code: 0, interrupted: true}}})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {is_error: true, metadata: {exit_code: 0}}})).tool_response, {is_error: true, exitCode: 0})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"result":{"exitCode":0,"interrupted":true}}'})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"metadata":"{\\"exit_code\\":0,\\"is_error\\":true}"}'})).tool_response, {is_error: true, exitCode: 0})
  // O-26 (D): the metadata object beside the code, or beside the field the code was found in, also as a JSON text
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {exit_code: 0, metadata: {interrupted: true}}})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {output: {exit_code: 0}, metadata: '{"is_error":true}'}})).tool_response, {is_error: true, exitCode: 0})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"exitCode":0,"metadata":{"is_error":true}}'})).tool_response, {is_error: true, exitCode: 0})
  // a plain result keeps only its exit code, as before
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 1)).tool_response, {exitCode: 1})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0)).tool_response, {exitCode: 0})
})

// ---------------------------------------------------------------- clients with a run id
for (const c of [CODEX, CURSOR]) {
  test(`${c.name}: different runs with the same non-zero exit code reach maxRetries; one failure delivered again counts once`, () => {
    const d = repo(2)
    run(c, d, TEST, `${c.name}-t1`, 1)
    assert.equal(saved(d).k.testFails, 1)
    send(c, c.post(d, TEST, `${c.name}-t1`, 1)) // the same failure delivered again
    let s = saved(d)
    assert.equal(s.k.testFails, 1, 'counted once'); assert.equal(s.k.halted, false)
    run(c, d, TEST, `${c.name}-t2`, 1)
    s = saved(d)
    assert.equal(s.k.testFails, 2); assert.equal(s.k.halted, true, 'halted at maxRetries')
    // the build gate the same way
    const b = repo(2)
    run(c, b, BUILD, `${c.name}-b1`, 1); send(c, c.post(b, BUILD, `${c.name}-b1`, 1)) // the failure delivered again
    assert.equal(saved(b).k.buildFails, 1)
    run(c, b, BUILD, `${c.name}-b2`, 1)
    assert.equal(saved(b).k.halted, true)
  })

  test(`${c.name}: a late pass of an older run does not confirm the newer run; the newer run's own pass does`, () => {
    for (const [cmd, ok] of [[TEST, 'testOk'], [BUILD, 'buildOk']] as const) {
      const d = repo()
      send(c, c.pre(d, cmd, `${c.name}-old`))
      send(c, c.pre(d, cmd, `${c.name}-new`))
      send(c, c.post(d, cmd, `${c.name}-old`, 0))
      let s = saved(d)
      assert.equal(s[ok], false, `${cmd}: the late pass is not recorded`); assert.equal(s.open.length, 1, `${cmd}: the newer run is still open`)
      send(c, c.post(d, cmd, `${c.name}-new`, 0))
      s = saved(d)
      assert.equal(s[ok], true, `${cmd}: the newer run's pass is recorded`); assert.deepEqual(s.open, [])
    }
  })

  test(`${c.name}: exit code 0 with interrupted through the adapter leaves the result unknown`, () => {
    const d = repo()
    run(c, d, BUILD, `${c.name}-b`, 0)
    send(c, c.pre(d, TEST, `${c.name}-i`))
    send(c, c.post(d, TEST, `${c.name}-i`, 0, c === CODEX ? {tool_response: {exit_code: 0, interrupted: true}} : {tool_output: '{"exitCode":0,"interrupted":true}'}))
    const s = saved(d)
    assert.equal(s.buildOk, true); assert.equal(s.testOk, false); assert.deepEqual(s.open, ['test']); assert.equal(s.k.testFails, 0); assert.equal(s.allowed, false)
  })

  test(`${c.name}: exit code 0 with interrupted or is_error nested beside the code leaves the result unknown`, () => {
    const shapes = c === CODEX
      ? [{tool_response: '{"exit_code":0,"interrupted":true}'}, {tool_response: {metadata: {exit_code: 0, interrupted: true}}}, {tool_response: {is_error: true, metadata: {exit_code: 0}}}]
      : [{tool_output: '{"result":{"exitCode":0,"interrupted":true}}'}, {tool_output: '{"metadata":{"exit_code":0,"is_error":true}}'}]
    for (const [i, shape] of shapes.entries()) {
      const d = repo()
      run(c, d, BUILD, `${c.name}-nb${i}`, 0)
      send(c, c.pre(d, TEST, `${c.name}-n${i}`))
      send(c, c.post(d, TEST, `${c.name}-n${i}`, 0, shape))
      const s = saved(d)
      assert.equal(s.buildOk, true, JSON.stringify(shape)); assert.equal(s.testOk, false, JSON.stringify(shape))
      assert.deepEqual(s.open, ['test'], JSON.stringify(shape)); assert.equal(s.k.testFails, 0); assert.equal(s.allowed, false)
    }
  })

  // O-26 (D): a flag in the metadata object beside the code, or beside the field the code was found in (an object or a
  // JSON text, in a result that is itself an object or a JSON text), is a flag of that result
  test(`${c.name}: exit code 0 with interrupted or is_error in metadata beside the code leaves the result unknown`, () => {
    const shapes = c === CODEX
      ? [{tool_response: {exit_code: 0, metadata: {interrupted: true}}}, {tool_response: '{"exit_code":0,"metadata":{"is_error":true}}'},
        {tool_response: {output: {exit_code: 0}, metadata: {interrupted: true}}}, {tool_response: {exit_code: 0, metadata: '{"is_error":true}'}}]
      : [{tool_output: '{"exitCode":0,"metadata":{"interrupted":true}}'}, {tool_output: '{"result":{"exitCode":0},"metadata":{"is_error":true}}'},
        {tool_output: '{"exitCode":0,"metadata":"{\\"interrupted\\":true}"}'}]
    for (const [i, shape] of shapes.entries()) {
      const d = repo()
      run(c, d, BUILD, `${c.name}-mb${i}`, 0)
      send(c, c.pre(d, TEST, `${c.name}-m${i}`))
      send(c, c.post(d, TEST, `${c.name}-m${i}`, 0, shape))
      const s = saved(d)
      assert.equal(s.buildOk, true, JSON.stringify(shape)); assert.equal(s.testOk, false, JSON.stringify(shape))
      assert.deepEqual(s.open, ['test'], JSON.stringify(shape)); assert.equal(s.k.testFails, 0); assert.equal(s.allowed, false)
    }
    // metadata with the flags false: exit code 0 is a pass
    const d = repo()
    run(c, d, BUILD, `${c.name}-fb`, 0)
    send(c, c.pre(d, TEST, `${c.name}-f`))
    send(c, c.post(d, TEST, `${c.name}-f`, 0, c === CODEX ? {tool_response: {exit_code: 0, metadata: {interrupted: false, is_error: false}}} : {tool_output: '{"exitCode":0,"metadata":{"interrupted":false}}'}))
    const s = saved(d)
    assert.equal(s.testOk, true); assert.deepEqual(s.open, []); assert.equal(s.allowed, true)
  })
}

test('cursor: postToolUse with a run id and no exit code passes no gate (the result is unknown, the gate unconfirmed)', () => {
  const d = repo()
  send(CURSOR, CURSOR.pre(d, TEST, 'cursor-nx'))
  const r = send(CURSOR, CURSOR.post(d, TEST, 'cursor-nx', 0, {tool_output: '{"stdout":"ok"}'}))
  assert.match(r.stdout ?? '', /does not report the exit status/)
  const s = saved(d)
  assert.equal(s.testOk, false); assert.deepEqual(s.open, ['test']); assert.equal(s.k.testFails, 0); assert.equal(s.allowed, false)
  assert.equal(adapterByName('cursor')!.normalize(CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{}'}) as Record<string, unknown>).event?.stopbar.requireExitCode, true)
})

// ---------------------------------------------------------------- clients without a run id
for (const c of [GEMINI, AGY]) {
  test(`${c.name}: without a run id gate results of the agent's shell stay unconfirmed and count nothing; \`stopbar run\` counts and confirms`, () => {
    const d = repo(2)
    for (const i of [1, 2, 3]) run(c, d, TEST, String(i), 1)
    let s = saved(d)
    assert.equal(s.k.testFails, 0, 'no failure counted'); assert.equal(s.k.halted, false); assert.deepEqual(s.open, ['test'])
    run(c, d, TEST, '4', 0); run(c, d, BUILD, '5', 0)
    s = saved(d)
    assert.equal(s.testOk, false, 'a pass is not recorded'); assert.equal(s.buildOk, false); assert.equal(s.allowed, false)
    const gate = (which: string, exit: number) => { process.env.GATE_EXIT = String(exit); try { return runGate(which, opts({repo: d})) } finally { delete process.env.GATE_EXIT } }
    assert.equal(gate('test', 1).code, 1)
    assert.equal(saved(d).k.testFails, 1, '`stopbar run test` counts its failure')
    assert.equal(gate('build', 0).code, 0); assert.equal(gate('test', 0).code, 0)
    s = saved(d)
    assert.ok(s.buildOk && s.testOk && s.allowed, '`stopbar run` confirms both gates'); assert.equal(s.k.testFails, 0)
  })
}
