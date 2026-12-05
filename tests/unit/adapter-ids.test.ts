// Run ids in the adapters (stage 3A2). Codex and Cursor pass the client's tool_use_id of a tool call to its pre and post
// events, so a gate result of the agent's shell is bound to its own run; Gemini (no id field known) and Antigravity
// (toolCall.id, not known to be unique across turns) pass none, and their gate results stay unconfirmed: `stopbar run`
// records them. The payloads have the shape the adapters describe and tests/unit/adapters.test.ts uses (not yet
// confirmed from live sessions). Every verdict is read again from state.json on disk.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {join, relative, sep} from 'node:path'
import {after, test} from 'node:test'
import {adapterByName, handle} from '../../dist/adapters/index.js'
import {init} from '../../dist/commands.js'
import {decode} from '../../dist/engine.js'
import {commitVerdict, openRuns, runEvent} from '../../dist/hook.js'
import {findRepo, gitCalls, isRepoRoot, snapshot} from '../../dist/repo.js'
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

// ---------------------------------------------------------------- the directory of a gate command (since 1.3.0)
// A build or full test result counts only when its command ran in the repository root: the directory of the shell from
// the tool's arguments (codex workdir, cursor working_directory, gemini dir_path, antigravity Cwd), else the event's cwd,
// else the directory of the hook process. A gate command from another directory neither passes nor fails a gate, also
// when its post event does not repeat the directory, with or without a run id.
const SUB = join('packages', 'a')
type Payload = Record<string, any>
const IN_DIR: Record<string, (p: Payload, dir: string) => object> = {
  codex: (p, dir) => ({...p, tool_input: {...p.tool_input, workdir: dir}}),
  cursor: (p, dir) => ({...p, tool_input: {...p.tool_input, working_directory: dir}}),
  gemini: (p, dir) => ({...p, tool_input: {...p.tool_input, dir_path: dir}}),
  antigravity: (p, dir) => ({...p, toolCall: {...p.toolCall, args: {...p.toolCall.args, Cwd: dir}}}),
}
function subRepo() { const d = repo(5); mkdirSync(join(d, SUB), {recursive: true}); return d }
/** pre in `dir`, then the post event with this exit code, with the directory (postDir) or without it. */
function runIn(c: Client, d: string, dir: string, id: string, exit: number, postDir: boolean) {
  send(c, IN_DIR[c.name](c.pre(d, TEST, id) as Payload, dir))
  const p = c.post(d, TEST, id, exit) as Payload
  return send(c, postDir ? IN_DIR[c.name](p, dir) : p)
}
for (const c of [CODEX, CURSOR, GEMINI, AGY]) {
  test(`${c.name}: a full test run outside the repository root passes no gate, with or without a run id and a directory in the post event`, () => {
    const d = subRepo()
    const cases: [string, string, boolean, number][] = [[join(d, SUB), 'o1', false, 0], [join(d, SUB), '', false, 0], [SUB, 'o2', false, 0], [join(d, SUB), 'o3', true, 0],
      [join(d, SUB), '', true, 0], [join(d, SUB), 'o4', false, 1], [join(d, SUB), 'o5', true, 1], [join(d, SUB), '', true, 1]]
    for (const [dir, id, postDir, exit] of cases) {
      const r = runIn(c, d, dir, id, exit, postDir)
      const what = `dir ${dir}, id ${JSON.stringify(id)}, post ${postDir ? 'with' : 'without'} the directory, exit ${exit}`
      assert.equal(saved(d).testOk, false, `${what}: no pass`)
      assert.equal(saved(d).k.testFails, 0, `${what}: no failure`)
      if (postDir && c !== AGY) assert.match(r.stdout ?? '', /repository root/, `${what}: the agent is told to run it from the root`)
    }
  })
}
for (const c of [CODEX, CURSOR]) {
  test(`${c.name}: a full test run in the repository root passes the gate; a failure outside the root then counts nothing`, () => {
    const d = subRepo()
    runIn(c, d, d, 'root-1', 0, false)
    assert.equal(saved(d).testOk, true, 'the same run in the root passes')
    runIn(c, d, join(d, SUB), 'sub-1', 1, false)
    runIn(c, d, join(d, SUB), 'sub-2', 1, true)
    const s = saved(d)
    assert.equal(s.testOk, true, 'a failure outside the root does not void the pass'); assert.equal(s.k.testFails, 0, 'and counts no failure')
    // the runs outside the root leave no open run behind: with the build passed in the root, the commit is allowed
    assert.deepEqual(s.open, [], 'no open run')
    send(c, c.pre(d, BUILD, 'root-b')); send(c, c.post(d, BUILD, 'root-b', 0))
    const s2 = saved(d)
    assert.deepEqual(s2.open, []); assert.equal(s2.allowed, true, 'the commit is allowed')
  })
}

// the shell directory field of each adapter, in pre and post: always set, '' when the client sends none
const DIR_FIELD: Record<string, string> = {codex: 'workdir', cursor: 'working_directory', gemini: 'dir_path', antigravity: 'Cwd'}
const STRIP: Record<string, (p: Payload) => object> = {
  codex: (p) => ({...p, tool_input: {...p.tool_input, workdir: undefined}}),
  cursor: (p) => ({...p, tool_input: {...p.tool_input, working_directory: undefined}}),
  gemini: (p) => ({...p, tool_input: {...p.tool_input, dir_path: undefined}}),
  antigravity: (p) => ({...p, toolCall: {...p.toolCall, args: {...p.toolCall.args, Cwd: undefined}}}),
}
test('normalisation: codex, cursor, gemini and antigravity pass the shell directory of the tool (stopbar.shellDir) in pre and post; \'\' without it', () => {
  const dirOf = (c: Client, p: object) => (adapterByName(c.name)!.normalize(JSON.parse(JSON.stringify(p))).event as {stopbar: {shellDir?: string}}).stopbar.shellDir
  for (const c of [CODEX, CURSOR, GEMINI, AGY]) {
    for (const [phase, p] of [['pre', c.pre('/r', TEST, 'x1')], ['post', c.post('/r', TEST, 'x1', 0)], ['post failed', c.post('/r', TEST, 'x1', 1)]] as [string, Payload][]) {
      assert.equal(dirOf(c, IN_DIR[c.name](p, '/r/packages/a')), '/r/packages/a', `${c.name} ${phase}: ${DIR_FIELD[c.name]}`)
      assert.equal(dirOf(c, IN_DIR[c.name](p, 'packages/a')), 'packages/a', `${c.name} ${phase}: a relative ${DIR_FIELD[c.name]}`)
      assert.equal(dirOf(c, STRIP[c.name](p)), '', `${c.name} ${phase}: '' without ${DIR_FIELD[c.name]}`)
    }
  }
  // a stopbar field in the client's payload does not survive: the adapter always sets shellDir
  assert.equal(dirOf(CODEX, {...STRIP.codex(CODEX.pre('/r', TEST, 'x2') as Payload), stopbar: {shellDir: '/elsewhere'}}), '')
})
for (const c of [GEMINI, AGY]) {
  test(`${c.name}: a gate command in a subdirectory is logged as outside the repository root (gate-outside-root), and the same command in the root is not`, () => {
    const d = subRepo()
    const outside = () => readFileSync(join(findRepo(d).stateDir, 'events.jsonl'), 'utf8').split('\n').filter((l) => l.includes('gate-outside-root')).length
    send(c, IN_DIR[c.name](c.pre(d, TEST, '') as Payload, join(d, SUB)))
    assert.equal(outside(), 1, 'the pre event of the subdirectory')
    send(c, IN_DIR[c.name](c.pre(d, TEST, '') as Payload, d))
    assert.equal(outside(), 1, 'the root is no outside run')
    assert.deepEqual(saved(d).open, ['test'], 'the root run opens a run')
  })
}

// isRepoRoot: real paths, no git process
test('isRepoRoot: the root in other spellings is the root (case on Windows, a trailing separator, a relative path, /c/x on Windows, a junction or a link); a missing or other directory is not', () => {
  const d = subRepo(), sub = join(d, SUB), g0 = gitCalls
  assert.equal(isRepoRoot(d, d), true)
  assert.equal(isRepoRoot(d, d + sep), true, 'a trailing separator')
  assert.equal(isRepoRoot(d, relative(process.cwd(), d)), true, 'a relative path (from the process directory)')
  assert.equal(isRepoRoot(d, join(sub, '..', '..')), true, 'with .. segments')
  assert.equal(isRepoRoot(d, sub), false, 'a subdirectory')
  assert.equal(isRepoRoot(d, join(d, 'missing')), false, 'a missing directory')
  assert.equal(isRepoRoot(join(d, 'missing'), d), false, 'a missing root')
  if (process.platform === 'win32') {
    assert.equal(isRepoRoot(d, d.toUpperCase()), true, 'Windows: case')
    assert.equal(isRepoRoot(d.toLowerCase(), d), true, 'Windows: case of the root')
    assert.equal(isRepoRoot(d, `/${d[0].toLowerCase()}${d.slice(2).replace(/\\/g, '/')}`), true, 'Windows: /c/x')
  } else if (process.platform === 'linux') {
    // Linux only: on macOS a case-insensitive file system has the upper-case path, and realpath gives the disk's spelling
    assert.equal(isRepoRoot(d, d.toUpperCase()), false, 'Linux: case counts')
  }
  const link = join(DIR, `link${n++}`), subLink = join(DIR, `link${n++}`)
  symlinkSync(d, link, process.platform === 'win32' ? 'junction' : 'dir'); symlinkSync(sub, subLink, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(isRepoRoot(d, link), true, 'a junction or a link to the root')
  assert.equal(isRepoRoot(d, subLink), false, 'a junction or a link to a subdirectory')
  assert.equal(gitCalls, g0, 'no git process')
})

test('claude: an event without cwd takes the directory of the hook process: the root passes the gate, a subdirectory does not', () => {
  const d = subRepo(), home = process.cwd()
  const ev = (name: string, id: string, extra: object = {}) => runEvent({session_id: 's', hook_event_name: name, tool_name: 'Bash', tool_input: {command: TEST}, tool_use_id: id, ...extra})
  try {
    process.chdir(join(d, SUB))
    assert.equal(ev('PreToolUse', 'n1').code, 0); ev('PostToolUse', 'n1', {tool_response: {stdout: ''}})
    assert.equal(saved(d).testOk, false, 'no pass from the subdirectory')
    process.chdir(d)
    ev('PreToolUse', 'n2'); ev('PostToolUse', 'n2', {tool_response: {stdout: ''}})
    assert.equal(saved(d).testOk, true, 'the root passes')
  } finally { process.chdir(home) }
})

test('halted: an id-less gate command in a subdirectory is not counted as a waiting id-less report; one in the root is', () => {
  const d = join(DIR, `r${n++}`)
  mkdirSync(join(d, SUB), {recursive: true}); writeFileSync(join(d, 'gate.mjs'), 'process.exit(0)\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  assert.equal(init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', cap: '6', cost: '1'})).code, 0)
  const ev = (cwd: string, name: string, extra: object = {}) => runEvent({session_id: 's', hook_event_name: name, tool_name: 'Bash', tool_input: {command: TEST}, cwd, ...extra})
  ev(d, 'PreToolUse')
  const anon = () => readState(findRepo(d)).runs?.anon?.test ?? 0
  assert.equal(anon(), 1, 'an id-less start waits for its report')
  // halt the session at its budget: plain calls until spent reaches capNow
  for (let i = 0; i < 10 && !saved(d).k.halted; i++) runEvent({session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'ls'}, cwd: d})
  assert.equal(saved(d).k.halted, true)
  assert.equal(ev(join(d, SUB), 'PreToolUse').code, 2, 'refused while halted')
  assert.equal(anon(), 1, 'a refused call in a subdirectory is no gate run')
  assert.equal(ev(d, 'PreToolUse').code, 2)
  assert.equal(anon(), 2, 'a refused call in the root may still report')
})

test('claude: a result is read only from exitCode, exit_code, returnCode and code of tool_response; status_code and metadata are not read (no exit code: a pass)', () => {
  const d = repo(5)
  const claude = (name: string, id: string, extra: object = {}) => runEvent({session_id: 's', hook_event_name: name, tool_name: 'Bash', tool_input: {command: TEST}, tool_use_id: id, cwd: d, ...extra})
  claude('PreToolUse', 's1'); claude('PostToolUse', 's1', {tool_response: {status_code: 1}})
  assert.equal(saved(d).testOk, true, 'status_code is not read: no exit code, a pass'); assert.equal(saved(d).k.testFails, 0)
  claude('PreToolUse', 's2'); claude('PostToolUse', 's2', {tool_response: {metadata: {exitCode: 1}}})
  assert.equal(saved(d).testOk, true, 'metadata is not read'); assert.equal(saved(d).k.testFails, 0)
  claude('PreToolUse', 's3'); claude('PostToolUse', 's3', {tool_response: {returnCode: 1}})
  assert.equal(saved(d).testOk, false, 'returnCode is read'); assert.equal(saved(d).k.testFails, 1)
})
test('claude: a full test run whose cwd is a subdirectory passes no gate and counts no failure; the root passes; no git process decides it', () => {
  const d = subRepo(), sub = join(d, SUB)
  const claude = (cwd: string, name: string, id: string, extra: object = {}) =>
    runEvent({session_id: 's', hook_event_name: name, tool_name: 'Bash', tool_input: {command: TEST}, tool_use_id: id, cwd, ...extra})
  const g0 = gitCalls
  const pre = claude(sub, 'PreToolUse', 'c1')
  assert.equal(gitCalls, g0, 'the directory check starts no git process')
  assert.equal(pre.code, 0)
  assert.match(pre.msg ?? '', /repository root/)
  claude(sub, 'PostToolUse', 'c1', {tool_response: {stdout: ''}})
  assert.equal(saved(d).testOk, false, 'no pass from a subdirectory')
  claude(sub, 'PreToolUse', 'c2'); claude(sub, 'PostToolUseFailure', 'c2', {error: 'exit 1'})
  assert.equal(saved(d).k.testFails, 0, 'no failure from a subdirectory')
  claude(d, 'PreToolUse', 'c3'); claude(d, 'PostToolUse', 'c3', {tool_response: {stdout: ''}})
  assert.equal(saved(d).testOk, true, 'the root passes')
})

// since 1.3.0: when a result carries several exit code fields, any non-zero one is a failure, on the path of the Claude
// Code payload (top-level fields of tool_response) and through an adapter (own fields and metadata)
test('claude and codex: a result whose exit code fields disagree (0 and non-zero) is a failure, not a pass', () => {
  const d = repo(5)
  const claude = (name: string, id: string, extra: object = {}) => runEvent({session_id: 's', hook_event_name: name, tool_name: 'Bash', tool_input: {command: TEST}, tool_use_id: id, cwd: d, ...extra})
  claude('PreToolUse', 'f1'); claude('PostToolUse', 'f1', {tool_response: {exitCode: 0, code: 1}})
  assert.equal(saved(d).testOk, false, 'claude: no pass'); assert.equal(saved(d).k.testFails, 1, 'claude: a failure')
  send(CODEX, CODEX.pre(d, TEST, 'f2')); send(CODEX, CODEX.post(d, TEST, 'f2', 0, {tool_response: {exit_code: 0, metadata: {exit_code: 1}}}))
  assert.equal(saved(d).testOk, false, 'codex: no pass'); assert.equal(saved(d).k.testFails, 2, 'codex: a failure')
})
