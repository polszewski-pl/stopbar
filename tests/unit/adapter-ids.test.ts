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
    tool_response: {exit_code: exit, output: ''}, ...extra}),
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
  // since 1.3.0: text is no exit code, so a result with the code only in text is passed on as it came
  assert.deepEqual(norm('gemini', {...GEMINI.post('/r', TEST, '', 0), tool_response: {llmContent: 'Exit Code: 0', interrupted: true}}).tool_response, {llmContent: 'Exit Code: 0', interrupted: true})
  // the flags are read beside the code: the result object and its metadata object
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: '{"exit_code":0,"interrupted":true}'})).tool_response, '{"exit_code":0,"interrupted":true}')
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {metadata: {exit_code: 0, interrupted: true}}})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {is_error: true, metadata: {exit_code: 0}}})).tool_response, {is_error: true, exitCode: 0})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"result":{"exitCode":0,"interrupted":true}}'})).tool_response, {result: {exitCode: 0, interrupted: true}})
  assert.deepEqual(norm('cursor', CURSOR.post('/r', TEST, 'x', 0, {tool_output: '{"metadata":"{\\"exit_code\\":0,\\"is_error\\":true}"}'})).tool_response, {metadata: '{"exit_code":0,"is_error":true}'})
  // O-26 (D): the metadata object beside the code, also as a JSON text
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {exit_code: 0, metadata: {interrupted: true}}})).tool_response, {interrupted: true, exitCode: 0})
  assert.deepEqual(norm('codex', CODEX.post('/r', TEST, 'x', 0, {tool_response: {output: {exit_code: 0}, metadata: '{"is_error":true}'}})).tool_response, {output: {exit_code: 0}, metadata: '{"is_error":true}'})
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
      ? [{tool_response: {metadata: {exit_code: 0, interrupted: true}}}, {tool_response: {is_error: true, metadata: {exit_code: 0}}}]
      : [{tool_output: '{"metadata":{"exit_code":0,"is_error":true}}'}]
    for (const [i, shape] of shapes.entries()) {
      const d = repo()
      run(c, d, BUILD, `${c.name}-nb${i}`, 0)
      send(c, c.pre(d, TEST, `${c.name}-n${i}`))
      const r = send(c, c.post(d, TEST, `${c.name}-n${i}`, 0, shape))
      assert.match(r.stdout ?? '', /is not known/, JSON.stringify(shape))
      const s = saved(d)
      assert.equal(s.buildOk, true, JSON.stringify(shape)); assert.equal(s.testOk, false, JSON.stringify(shape))
      assert.deepEqual(s.open, ['test'], JSON.stringify(shape)); assert.equal(s.k.testFails, 0); assert.equal(s.allowed, false)
    }
  })

  // O-26 (D): a flag in the metadata object beside the code (an object or a JSON text) is a flag of that result
  test(`${c.name}: exit code 0 with interrupted or is_error in metadata beside the code leaves the result unknown`, () => {
    const shapes = c === CODEX
      ? [{tool_response: {exit_code: 0, metadata: {interrupted: true}}}, {tool_response: {exit_code: 0, metadata: '{"is_error":true}'}}]
      : [{tool_output: '{"exitCode":0,"metadata":{"interrupted":true}}'}, {tool_output: '{"exitCode":0,"metadata":"{\\"interrupted\\":true}"}'}]
    for (const [i, shape] of shapes.entries()) {
      const d = repo()
      run(c, d, BUILD, `${c.name}-mb${i}`, 0)
      send(c, c.pre(d, TEST, `${c.name}-m${i}`))
      const r = send(c, c.post(d, TEST, `${c.name}-m${i}`, 0, shape))
      assert.match(r.stdout ?? '', /is not known/, JSON.stringify(shape))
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

  // since 1.3.0: the gate command writes the text of its result itself, so text never gives an exit code: not a phrase
  // in it, not a JSON text, not a code below `result` or `output`. Such a result takes the path of a missing exit code:
  // it is not recorded, the run stays open, no failure is counted, and the agent is told to use `stopbar run`
  test(`${c.name}: a result with the exit code only in text, in a JSON text or below result or output gives no exit code`, () => {
    const shapes = c === CODEX
      ? [{tool_response: 'worker 3 exited with code 0\nnot ok 1 - add\n# fail 1\n'}, {tool_response: 'Exit code: 0\nWall time: 1s\nOutput:\nnot ok 1 - add\n'},
        {tool_response: 'exit status 0\n'}, {tool_response: '{"exitCode":0}'}, {tool_response: '{"metadata":{"exit_code":0}}'},
        {tool_response: '{"exit_code":0,"interrupted":true}'}, {tool_response: '{"exit_code":0,"metadata":{"is_error":true}}'},
        {tool_response: {output: {exit_code: 0}, metadata: {interrupted: true}}}, {tool_response: {result: {exitCode: 0}}}, {tool_response: {output: 'exited with code 0'}},
        {tool_response: 'Exit code: 1\nWall time: 1s\nOutput:\nnot ok 1 - add\n'}]
      : [{tool_output: '{"result":{"exitCode":0,"interrupted":true}}'}, {tool_output: '{"result":{"exitCode":0},"metadata":{"is_error":true}}'},
        {tool_output: '{"metadata":"{\\"exit_code\\":0}"}'}, {tool_output: '{"output":"worker 3 exited with code 0"}'}, {tool_output: '{"stdout":"{\\"exitCode\\":0}"}'},
        {tool_output: 'worker 3 exited with code 0'}, {tool_output: '{"output":"Exit code: 1"}'}]
    for (const [cmd, other, gate, ok, otherOk, fails] of [[TEST, BUILD, 'test', 'testOk', 'buildOk', 'testFails'], [BUILD, TEST, 'build', 'buildOk', 'testOk', 'buildFails']] as const) {
      for (const [i, shape] of shapes.entries()) {
        const d = repo(), what = `${gate} ${JSON.stringify(shape)}`
        run(c, d, other, `${c.name}-xo-${gate}${i}`, 0)
        send(c, c.pre(d, cmd, `${c.name}-x-${gate}${i}`))
        const r = send(c, c.post(d, cmd, `${c.name}-x-${gate}${i}`, 0, shape))
        assert.match(r.stdout ?? '', /does not report the exit status/, what)
        const s = saved(d)
        assert.equal(s[otherOk], true, what); assert.equal(s[ok], false, what)
        assert.deepEqual(s.open, [gate], what); assert.equal(s.k[fails], 0, what); assert.equal(s.allowed, false, what)
      }
    }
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

// since 1.3.0: a partial test run (a test command other than fullTestCmd) fails the session on a failure event (also
// the one an adapter makes from Gemini's `error` field), on a non-zero number field of the result, or, in a result without
// an exit code from a client that does not need one, on is_error or interrupted (SECURITY.md section 2). An exit code
// that is only in text gives no failure. This test checks the number field, the error field and the text.
test('partial tests: a non-zero exit code in text is no failure (codex, gemini); a number field or the error field is one', () => {
  const PART = 'node --test'
  const d = repo(5)
  send(CODEX, CODEX.pre(d, PART, 'p1')); send(CODEX, CODEX.post(d, PART, 'p1', 1, {tool_response: 'Exit code: 1\nWall time: 1s\nOutput:\nnot ok 1 - add\n'}))
  send(GEMINI, GEMINI.pre(d, PART, '')); send(GEMINI, {...GEMINI.post(d, PART, '', 0), tool_response: {llmContent: `Command: ${PART}\nExit Code: 1`, returnDisplay: ''}})
  assert.equal(saved(d).k.testFails, 0, 'a code in text is no failure')
  send(CODEX, CODEX.pre(d, PART, 'p2')); send(CODEX, CODEX.post(d, PART, 'p2', 1))
  assert.equal(saved(d).k.testFails, 1, 'codex: a number field is a failure')
  run(GEMINI, d, PART, '', 1)
  assert.equal(saved(d).k.testFails, 2, 'gemini: the error field is a failure')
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
