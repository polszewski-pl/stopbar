// Revision 7 of the gate persistence (after gate-persist-rev6.test.ts):
// N2 (V1b). A build or full test run passes its gate only from a saved start and the result of the same run at the
//    current tree: a client's tool_use_id paired with its start, or a run of `stopbar run` (its attempt). A pass without
//    a run id never passes a gate: also for a client that sends results only, on a fresh state, after `stopbar reset` of
//    a damaged state and after `init --force`. A result with an unknown id needs a saved start too. The dry run of
//    `doctor` runs a start and the result of the same run in its scratch repository.
// N3 (F2). A failure without a run id leaves the gate unconfirmed, also after a pass: it counts no failure and closes no
//    run of another process. A failure of the current run with an id (or of `stopbar run`) is counted once, also when
//    delivered again after a restart. The session halts after maxRetries such failures.
// N5. `stopbar run`: a confirmed interrupt signal (SIGINT) is no result and counts no failure; an unknown end (the
//    command could not be started, another signal) records nothing and cannot bring back an earlier pass; an exit code
//    is a result.
// Decisions are read in this process (status text and JSON, attest, git hook, PreToolUse commit, Stop: each reads
// state.json again from disk), and once per case and gate by a new process (`stopbar status --json`), as after a restart.
import assert from 'node:assert/strict'
import cp, {execFileSync, spawnSync} from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {attestation} from '../../dist/attest.js'
import {human, init} from '../../dist/commands.js'
import {doctor} from '../../dist/doctor.js'
import {gitHook} from '../../dist/githook.js'
import {runEvent} from '../../dist/hook.js'
import * as RUN from '../../dist/run.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev7')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'
after(() => { rmSync(TMP, {recursive: true, force: true, maxRetries: 5}) })

type Gate = 'build' | 'test'
const GATES: [Gate, string][] = [['build', BUILD], ['test', TEST]]
const other = (gate: Gate): Gate => (gate === 'build' ? 'test' : 'build')

type Opt = Record<string, string>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
let n = 0
function repo(extra: Opt = {}) {
  const d = join(TMP, `r${n++}`)
  rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), GATE); writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', ...extra}))
  assert.equal(r.code, 0, r.msg)
  edit(d, 2)
  return d
}
const edit = (d: string, v: number) => {
  writeFileSync(join(d, 'src', 'a.mjs'), `export const a = ${v}\n`)
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
}
const event = (d: string, name: string, tool: string, input: object, extra: object = {}) =>
  ({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
const ev = (d: string, name: string, tool: string, input: object, extra: object = {}) => runEvent(event(d, name, tool, input, extra))
const pre = (d: string, cmd: string, extra: object = {}) => ev(d, 'PreToolUse', 'Bash', {command: cmd}, extra)
const pass = (d: string, cmd: string, out = '', extra: object = {}) => ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: out, stderr: '', interrupted: false}, ...extra})
const failEvent = (d: string, cmd: string, err: string, extra: object = {}) => event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: err, is_interrupt: false, ...extra})
const fail = (d: string, cmd: string, err: string, extra: object = {}) => runEvent(failEvent(d, cmd, err, extra))
let ids = 0
const withId = () => ({tool_use_id: `rev7-run-${ids++}`})
const client = (d: string, cmd: string, extra: object = {}, out = '') => { assert.equal(pre(d, cmd, extra).code, 0); return pass(d, cmd, out, extra) }
const run = (d: string, which: Gate) => RUN.runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)})
/** `stopbar run` with the gate command exiting `code`. */
const runExit = (d: string, which: Gate, code: number) => {
  const was = process.env.GATE_EXIT
  process.env.GATE_EXIT = String(code)
  try { return run(d, which) } finally { if (was === undefined) delete process.env.GATE_EXIT; else process.env.GATE_EXIT = was }
}
const cli = (d: string, args: string[], input?: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {cwd: d, input, encoding: 'utf8'})
  return {code: r.status ?? -1, msg: (r.stdout ?? '') + (r.stderr ?? '')}
}
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
/** state.json read again from disk. */
const disk = (d: string) => JSON.parse(readFileSync(statePath(d), 'utf8'))
const kernelOf = (d: string) => disk(d).kernel.scalars as Record<string, number>
const okRevOf = (d: string, gate: Gate) => kernelOf(d)[gate === 'build' ? 'buildOkRev' : 'testsOkRev']
const failsOf = (d: string, gate: Gate) => kernelOf(d)[gate === 'build' ? 'buildFails' : 'testFails']

type Verdict = {statusJson: boolean; statusText: boolean; attest: boolean; gitHook: number; commit: number; stop: number; stopMsg: string; unconfirmed: string[]; kernel: Record<string, number>}
/** Every decision in this process: status (JSON and text), attest, the native git hook, PreToolUse `git commit` and Stop. */
function decide(d: string): Verdict {
  const st = JSON.parse(human('status', opts({repo: d, json: ''})).msg!)
  const text = human('status', opts({repo: d})).msg!
  const at = attestation(d).gates
  const gh = gitHook('pre-commit', {get: (k: string) => (k === 'repo' ? d : undefined)}).code
  const commit = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -m x'}).code
  const stop = ev(d, 'Stop', '', {})
  return {statusJson: st.commitAllowedNow, statusText: /commit +allowed/.test(text), attest: at.commitAllowedNow, gitHook: gh, commit, stop: stop.code, stopMsg: stop.msg ?? '',
    unconfirmed: st.unconfirmed.map((u: {gate: string}) => u.gate), kernel: st.kernel}
}
/** One new process per case and gate: `stopbar status --json`, as after a restart. */
function restart(d: string, why: string, want: {allowed: boolean; unconfirmed: Gate[]}) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).msg)
  T?.diagnostic(`${why}: after a restart | commitAllowedNow ${st.commitAllowedNow} unconfirmed [${st.unconfirmed.map((u: {gate: string}) => u.gate)}] buildFails ${st.kernel.buildFails} testFails ${st.kernel.testFails} halted ${st.kernel.halted}`)
  assert.equal(st.commitAllowedNow, want.allowed, `${why}: commitAllowedNow after a restart`)
  assert.deepEqual(st.unconfirmed.map((u: {gate: string}) => u.gate), want.unconfirmed, `${why}: unconfirmed after a restart`)
  return st
}
let T: TestContext | undefined
const tcase = (name: string, fn: () => void | Promise<void>) => test(name, async (t) => { T = t; await fn() })
function note(label: string, out: {code: number; msg?: string} | null, v: Verdict) {
  const msg = (out?.msg ?? '').split('\n').map((l) => l.slice(0, 200)).join(' / ')
  const k = v.kernel
  T?.diagnostic(`${label} | stopbar ${out?.code ?? '-'} | ${msg || '-'} | treeRev ${k.treeRev} buildOkRev ${k.buildOkRev} testsOkRev ${k.testsOkRev} unconfirmed [${v.unconfirmed}] buildFails ${k.buildFails} testFails ${k.testFails} spent ${k.spent}/${k.capNow} | hook ${v.commit} git-hook ${v.gitHook} status ${v.statusJson}/${v.statusText} attest ${v.attest} Stop ${v.stop}${v.stopMsg ? ` (${v.stopMsg.slice(0, 60)})` : ''}`)
}
/** Refused by every decision; with stopGate=warn the Stop hook warns (exit 0 and a WARN) instead of blocking. `un`: the
 *  gates expected unconfirmed ([] for a gate made red by a counted failure). */
function refused(v: Verdict, why: string, un: Gate[], warn = false) {
  assert.deepEqual(v.unconfirmed, un, `${why}: unconfirmed`)
  assert.equal(v.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(v.commit, 2, `${why}: PreToolUse git commit`)
  assert.equal(v.attest, false, `${why}: attest commitAllowedNow`)
  assert.equal(v.statusJson, false, `${why}: status --json commitAllowedNow`)
  assert.equal(v.statusText, false, `${why}: status text`)
  if (warn) { assert.equal(v.stop, 0, `${why}: Stop (warn)`); assert.match(v.stopMsg, /^WARN \(stopbar\)/, `${why}: Stop warns`) } else assert.equal(v.stop, 2, `${why}: Stop`)
}
function allowed(v: Verdict, why: string) {
  assert.deepEqual(v.unconfirmed, [], `${why}: unconfirmed`)
  assert.equal(v.gitHook, 0, `${why}: git-hook pre-commit`)
  assert.equal(v.commit, 0, `${why}: PreToolUse git commit`)
  assert.equal(v.attest, true, `${why}: attest commitAllowedNow`)
  assert.equal(v.statusJson, true, `${why}: status --json commitAllowedNow`)
  assert.equal(v.statusText, true, `${why}: status text`)
  assert.equal(v.stop, 0, `${why}: Stop`); assert.equal(v.stopMsg, '', `${why}: Stop without a warning`)
}
/** Both gates passed at the current revision by runs with their own ids. */
const green = (d: string) => {
  client(d, BUILD, withId()); client(d, TEST, withId())
  const k = kernelOf(d)
  assert.equal(k.buildOkRev, k.treeRev); assert.equal(k.testsOkRev, k.treeRev)
}
type Recovery = 'stopbar run' | 'run id'
function recover(d: string, gate: Gate, cmd: string, by: Recovery, label: string) {
  const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, withId(), `${gate} ok, with an id`)
  const v = decide(d)
  note(`${label}: recovery by ${by}`, r, v)
  assert.equal(r.code, 0, r.msg)
  allowed(v, `${label}: recovery by ${by}`)
  assert.equal(okRevOf(d, gate), kernelOf(d).treeRev)
}

// ---------------------------------------------------------------- N2: a pass without a run id never passes a gate
type Loss = 'fresh state' | 'reset of a damaged state' | 'init --force'
const LOSSES: Loss[] = ['fresh state', 'reset of a damaged state', 'init --force']
for (const [gate, cmd] of GATES) {
  for (const [i, loss] of LOSSES.entries()) {
    const by: Recovery = i % 2 ? 'run id' : 'stopbar run'
    tcase(`N2 ${gate}, ${loss}: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by ${by})`, () => {
      const d = repo()
      if (loss !== 'fresh state') {
        green(d)
        if (loss === 'reset of a damaged state') { writeFileSync(statePath(d), '{"version": 2, "kern'); assert.equal(human('reset', opts({repo: d})).code, 0) }
        else assert.equal(init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', force: ''})).code, 0)
        assert.equal(disk(d).runs, undefined, `${loss}: no run history`)
      }
      assert.equal(run(d, other(gate)).code, 0) // the other gate passes, so only this gate decides
      // a client that sends results only: no PreToolUse, no tool_use_id
      const r = pass(d, cmd, `${gate} ok, a result without a start`)
      const v = decide(d)
      note(`N2 ${gate}, ${loss}: the pass without a start`, r, v)
      refused(v, `N2 ${gate}, ${loss}`, [gate])
      assert.equal(r.code, 2, 'a NOTE says the result was not recorded')
      assert.match(r.msg ?? '', /stopbar run (build|test)/, 'the NOTE names `stopbar run`')
      restart(d, `N2 ${gate}, ${loss}`, {allowed: false, unconfirmed: [gate]})
      recover(d, gate, cmd, by, `N2 ${gate}, ${loss}`)
    })
  }
  tcase(`N2 ${gate}: a pass with an id that has no saved start leaves the gate unconfirmed`, () => {
    const d = repo()
    assert.equal(run(d, other(gate)).code, 0)
    const r = pass(d, cmd, '', {tool_use_id: 'rev7-never-started'})
    const v = decide(d)
    note(`N2 ${gate}: unknown id`, r, v)
    refused(v, `N2 ${gate}: unknown id`, [gate])
    restart(d, `N2 ${gate}: unknown id`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'run id', `N2 ${gate}: unknown id`)
  })
  tcase(`N2 ${gate}: an id-less pass after an id-less start leaves the gate unconfirmed, after a green gate too`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0)
    const r = pass(d, cmd, `${gate} ok`)
    const v = decide(d)
    note(`N2 ${gate}: id-less start and pass`, r, v)
    refused(v, `N2 ${gate}: id-less start and pass`, [gate])
    restart(d, `N2 ${gate}: id-less start and pass`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'stopbar run', `N2 ${gate}: id-less start and pass`)
  })
}

// ---------------------------------------------------------------- N3: failures
for (const [gate, cmd] of GATES) {
  for (const start of [false, true]) {
    tcase(`N3 ${gate}: an id-less failure ${start ? 'after an id-less start' : 'without a start'} after a green gate leaves it unconfirmed and counts nothing`, () => {
      const d = repo()
      green(d)
      if (start) assert.equal(pre(d, cmd).code, 0)
      const r = fail(d, cmd, 'Command failed with exit code 1')
      const v = decide(d)
      note(`N3 ${gate}: id-less failure${start ? ' after a start' : ''}`, r, v)
      refused(v, `N3 ${gate}: id-less failure`, [gate])
      assert.equal(failsOf(d, gate), 0, 'no failure counted')
      assert.match(r.msg ?? '', /stopbar run (build|test)/, 'the NOTE names `stopbar run`')
      assert.match(r.msg ?? '', /maxRetries/, 'the NOTE says `stopbar run` counts toward maxRetries')
      const st = restart(d, `N3 ${gate}: id-less failure`, {allowed: false, unconfirmed: [gate]})
      assert.equal(st.kernel[gate === 'build' ? 'buildFails' : 'testFails'], 0)
      recover(d, gate, cmd, start ? 'run id' : 'stopbar run', `N3 ${gate}: id-less failure`)
    })
  }
  tcase(`N3 ${gate}: an id-less failure does not close the open run of a client with an id`, () => {
    const d = repo()
    green(d)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const r = fail(d, cmd, 'Command failed with exit code 1')
    note(`N3 ${gate}: id-less failure while a run with an id is open`, r, decide(d))
    assert.equal(disk(d).runs[gate].id, id.tool_use_id, 'the run with an id is still open')
    assert.equal(failsOf(d, gate), 0)
    const own = pass(d, cmd, '', id)
    const v = decide(d)
    note(`N3 ${gate}: the pass of the run with an id`, own, v)
    assert.equal(own.code, 0, own.msg)
    allowed(v, `N3 ${gate}: the run with an id`)
    restart(d, `N3 ${gate}: the run with an id`, {allowed: true, unconfirmed: []})
  })
  tcase(`N3 ${gate}: a failure of the current run with an id is counted once, also when delivered again after a restart`, () => {
    const d = repo()
    green(d)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const r = fail(d, cmd, 'Command failed with exit code 1', id)
    const v = decide(d)
    note(`N3 ${gate}: failure with an id`, r, v)
    refused(v, `N3 ${gate}: failure with an id`, [])
    assert.equal(failsOf(d, gate), 1)
    // the same event again, by a new process (a restart)
    const again = cli(d, ['hook'], JSON.stringify(failEvent(d, cmd, 'Command failed with exit code 1', id)))
    T?.diagnostic(`N3 ${gate}: delivered again after a restart | stopbar ${again.code} | ${again.msg.split('\n')[0].slice(0, 200)}`)
    assert.equal(failsOf(d, gate), 1, 'counted once')
    assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev)
    // a failure of `stopbar run` is counted once too
    assert.equal(runExit(d, gate, 1).code, 1)
    assert.equal(failsOf(d, gate), 2)
    recover(d, gate, cmd, 'stopbar run', `N3 ${gate}: failure with an id`)
  })
  tcase(`N3 ${gate}: id-less failures never halt the session; maxRetries recognized failures halt it`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    for (let i = 0; i < 4; i++) fail(d, cmd, `Command failed with exit code 1 (${i})`)
    assert.equal(failsOf(d, gate), 0); assert.equal(kernelOf(d).halted, 0, 'id-less failures do not halt')
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    fail(d, cmd, 'Command failed with exit code 1', id)
    assert.equal(failsOf(d, gate), 1); assert.equal(kernelOf(d).halted, 0)
    const r = runExit(d, gate, 1)
    const v = decide(d)
    note(`N3 ${gate}: second recognized failure`, r, v)
    assert.equal(failsOf(d, gate), 2); assert.equal(kernelOf(d).halted, 1, 'halted after maxRetries recognized failures')
    const st = restart(d, `N3 ${gate}: halted`, {allowed: false, unconfirmed: []})
    assert.equal(st.kernel.halted, true)
  })
}

// ---------------------------------------------------------------- N5: how `stopbar run` reads the end of the command
type End = {status: number | null; signal: NodeJS.Signals | null; error?: Error}
const ENDS: [string, End, 'interrupt' | 'unknown'][] = [
  ['SIGINT', {status: null, signal: 'SIGINT'}, 'interrupt'],
  ['SIGKILL', {status: null, signal: 'SIGKILL'}, 'unknown'],
  ['SIGTERM', {status: null, signal: 'SIGTERM'}, 'unknown'],
  ['spawn error', {status: null, signal: null, error: Object.assign(new Error('spawn cmd.exe ENOENT'), {code: 'ENOENT'})}, 'unknown'],
  ['no status, no signal', {status: null, signal: null}, 'unknown'],
]
const api = () => {
  const R = RUN as Record<string, unknown>
  assert.equal(typeof R.endedOf, 'function', 'run.ts tells the end of the command apart (endedOf)')
  assert.equal(typeof R.startGate, 'function', 'run.ts saves the start apart from the command (startGate)')
  assert.equal(typeof R.recordGate, 'function', 'run.ts records an end it is given (recordGate)')
  return RUN as unknown as {endedOf: (r: End) => unknown; startGate: (w: Gate, o: {get: (k: string) => string | undefined}) => {started?: unknown; code?: number; msg?: string}
    recordGate: (w: Gate, o: {get: (k: string) => string | undefined}, started: unknown, end: unknown) => {code: number; msg?: string}}
}
tcase('N5: endedOf tells an exit code, a confirmed interrupt and an unknown end apart', () => {
  const A = api()
  assert.deepEqual(A.endedOf({status: 0, signal: null}), {exit: 0})
  assert.deepEqual(A.endedOf({status: 1, signal: null}), {exit: 1})
  for (const [name, end, kind] of ENDS) assert.ok(kind in (A.endedOf(end) as object), `${name}: ${kind}`)
})
for (const [gate] of GATES) {
  for (const [name, end, kind] of ENDS) {
    for (const before of ['green', 'unconfirmed'] as const) {
      if (kind === 'unknown' && before === 'unconfirmed' && name !== 'SIGKILL') continue
      tcase(`N5 ${gate}: \`stopbar run\` ended by ${name} after a${before === 'green' ? ' valid pass' : 'n unconfirmed gate'}: ${kind === 'interrupt' ? 'no result, no failure counted' : 'nothing recorded, the earlier pass does not come back'}`, () => {
        const A = api()
        const d = repo()
        green(d)
        if (before === 'unconfirmed') pass(d, gate === 'build' ? BUILD : TEST, 'id-less pass') // leaves the gate unconfirmed
        const o = {get: (k: string) => (k === 'repo' ? d : undefined)}
        const s = A.startGate(gate, o)
        assert.ok(s.started, s.msg)
        const r = A.recordGate(gate, o, s.started, A.endedOf(end))
        const v = decide(d)
        note(`N5 ${gate}: ${name} after ${before}`, r, v)
        assert.equal(failsOf(d, gate), 0, 'no failure counted')
        if (kind === 'interrupt' && before === 'green') {
          assert.equal(r.code, 130, r.msg)
          allowed(v, `N5 ${gate}: interrupt after a valid pass (rule of revision 5)`)
          restart(d, `N5 ${gate}: ${name}`, {allowed: true, unconfirmed: []})
        } else {
          assert.equal(r.code, kind === 'interrupt' ? 130 : 2, r.msg)
          refused(v, `N5 ${gate}: ${name} after ${before}`, [gate])
          restart(d, `N5 ${gate}: ${name}`, {allowed: false, unconfirmed: [gate]})
          recover(d, gate, gate === 'build' ? BUILD : TEST, 'stopbar run', `N5 ${gate}: ${name}`)
        }
      })
    }
  }
  tcase(`N5 ${gate}: an exit code of the command is a result (control)`, () => {
    const A = api()
    const d = repo()
    green(d)
    const o = {get: (k: string) => (k === 'repo' ? d : undefined)}
    const s = A.startGate(gate, o)
    const r = A.recordGate(gate, o, s.started, A.endedOf({status: 1, signal: null}))
    const v = decide(d)
    note(`N5 ${gate}: exit 1`, r, v)
    assert.equal(r.code, 1, r.msg)
    assert.equal(failsOf(d, gate), 1)
    refused(v, `N5 ${gate}: exit 1`, [])
    restart(d, `N5 ${gate}: exit 1`, {allowed: false, unconfirmed: []})
  })
}

// ---------------------------------------------------------------- N2: doctor
tcase('N2 doctor: the dry run passes the gates by a start and the result of the same run, and refuses a pass without a start', async () => {
  const d = repo()
  const r = await doctor({repo: d, json: true})
  const checks = (JSON.parse(r.msg).checks as {status: string; name: string; detail: string}[]).filter((c) => c.name === 'dry run')
  T?.diagnostic(checks.map((c) => `[${c.status}] ${c.detail}`).join(' | '))
  assert.equal(checks.length, 9)
  assert.ok(checks.every((c) => c.status === 'OK'), 'every dry-run step is OK')
  assert.ok(checks.some((c) => /a pass without a start is not recorded; a build and a full suite with a start and a result of the same run are/.test(c.detail)), 'the dry run names the start and the result of one run')
})

// ---------------------------------------------------------------- N5: `stopbar run` with spawnSync replaced (four classes)
// child_process.spawnSync is replaced for one call (module.syncBuiltinESMExports), as in gate-persist.test.ts, never
// through a product switch. The interrupt is SIGINT on POSIX and the exit code STATUS_CONTROL_C_EXIT (0xC000013A) on
// Windows; a program that returns that code itself passes nothing and counts no failure (a boundary of revision 7).
type Spawned = {status: number | null; signal: NodeJS.Signals | null; error?: Error}
function withSpawn<T>(end: Spawned, f: () => T): T {
  const orig = cp.spawnSync
  // only the gate command of `stopbar run` (git and other processes run as they are)
  cp.spawnSync = ((cmd: string, ...rest: unknown[]) => (typeof cmd === 'string' && /^node gate\.mjs /.test(cmd)
    ? {pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), ...end}
    : (orig as (...a: unknown[]) => unknown)(cmd, ...rest))) as unknown as typeof cp.spawnSync
  syncBuiltinESMExports()
  try { return f() } finally { cp.spawnSync = orig; syncBuiltinESMExports() }
}
const interruptEnd: Spawned = process.platform === 'win32' ? {status: 0xC000013A, signal: null} : {status: null, signal: 'SIGINT'}
tcase('N5: endedOf reads 0xC000013A as an interrupt on Windows only, SIGINT on every platform', () => {
  const A = api() as unknown as {endedOf: (r: End, platform?: string) => unknown}
  assert.deepEqual(A.endedOf({status: 0xC000013A, signal: null}, 'win32'), {interrupt: 'STATUS_CONTROL_C_EXIT'})
  assert.deepEqual(A.endedOf({status: 0xC000013A, signal: null}, 'linux'), {exit: 0xC000013A})
  assert.deepEqual(A.endedOf({status: null, signal: 'SIGINT'}, 'win32'), {interrupt: 'SIGINT'})
  assert.deepEqual(A.endedOf({status: 130, signal: null}, 'win32'), {exit: 130})
})
for (const [gate] of GATES) {
  const CLASSES: [string, Spawned, 'pass' | 'failure' | 'interrupt' | 'unknown'][] = [
    ['exit 0', {status: 0, signal: null}, 'pass'],
    ['exit 1', {status: 1, signal: null}, 'failure'],
    [process.platform === 'win32' ? 'exit 0xC000013A' : 'SIGINT', interruptEnd, 'interrupt'],
    ['spawn error', {status: null, signal: null, error: Object.assign(new Error('spawn ENOENT'), {code: 'ENOENT'})}, 'unknown'],
    ['SIGKILL', {status: null, signal: 'SIGKILL'}, 'unknown'],
  ]
  for (const [name, end, cls] of CLASSES) {
    tcase(`N5 ${gate}: \`stopbar run\` with spawnSync ending by ${name} after a valid pass: ${cls}`, () => {
      const d = repo()
      green(d)
      const r = withSpawn(end, () => run(d, gate))
      const v = decide(d)
      note(`N5 ${gate} spawnSync: ${name}`, r, v)
      if (cls === 'pass') { assert.equal(r.code, 0, r.msg); allowed(v, `${name}: a pass`); assert.equal(failsOf(d, gate), 0) }
      else if (cls === 'failure') { assert.equal(r.code, 1, r.msg); refused(v, `${name}: a failure`, []); assert.equal(failsOf(d, gate), 1) }
      else if (cls === 'interrupt') { assert.equal(r.code, 130, r.msg); allowed(v, `${name}: an interrupt after a valid pass`); assert.equal(failsOf(d, gate), 0) }
      else { assert.equal(r.code, 2, r.msg); refused(v, `${name}: an unknown end`, [gate]); assert.equal(failsOf(d, gate), 0) }
      restart(d, `N5 ${gate} spawnSync: ${name}`, {allowed: cls === 'pass' || cls === 'interrupt', unconfirmed: cls === 'unknown' ? [gate] : []})
    })
  }
}

// ---------------------------------------------------------------- R7b: review of freeze 1
// N2: a result with an id that has no saved start is unmatched also while another run is open: it marks that run
//     unconfirmed and pays the cost, so an interrupt of that run does not bring back the earlier pass.
// N4: a result that names no saved run and has no known result (a background confirmation with an unknown id, an
//     id-less report without the required exit status) leaves the gate unconfirmed and pays the cost; no failure counts.
// Y: the history of id-less events (runs.seen) is kept by `stopbar reset` of a valid state and empty after the reset of
//    a damaged state. Fuzzer: the model covers results without a start, with and without an id.
const spentOf = (d: string) => kernelOf(d).spent
for (const [gate, cmd] of GATES) {
  tcase(`R7b N2 ${gate}: a pass with an unknown id while run a is open, then a user interrupt of a: the gate stays unconfirmed`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd, {tool_use_id: `r7b-a-${gate}`}).code, 0)
    const s0 = spentOf(d)
    const x = pass(d, cmd, '', {tool_use_id: `r7b-x-${gate}`})
    assert.equal(spentOf(d), s0 + 1, 'the unmatched result pays the cost of the call')
    const intr = ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Interrupted by user', is_interrupt: true, tool_use_id: `r7b-a-${gate}`})
    const v = decide(d)
    note(`R7b N2 ${gate}: unknown id x (${x.code}), then the interrupt of a`, intr, v)
    refused(v, `R7b N2 ${gate}: unknown id, then interrupt`, [gate])
    assert.equal(failsOf(d, gate), 0)
    restart(d, `R7b N2 ${gate}: unknown id, then interrupt`, {allowed: false, unconfirmed: [gate]})
    recover(d, gate, cmd, 'run id', `R7b N2 ${gate}`)
  })
  for (const how of ['no exit status, no start, no id', 'background, unknown id'] as const) {
    tcase(`R7b N4 ${gate}: a result that names no saved run (${how}) leaves the gate unconfirmed and pays the cost`, () => {
      const d = repo()
      green(d)
      const s0 = spentOf(d)
      const r = how === 'background, unknown id'
        ? pass(d, cmd, '', {tool_use_id: `r7b-bg-${gate}`, tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'r7b-bg'}})
        : ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: ''}, stopbar: {adapter: 'codex', rawKeys: [], requireExitCode: true}})
      const v = decide(d)
      note(`R7b N4 ${gate}: ${how}`, r, v)
      assert.equal(r.code, 2, r.msg)
      refused(v, `R7b N4 ${gate}: ${how}`, [gate])
      assert.equal(failsOf(d, gate), 0, 'no failure counted')
      assert.equal(spentOf(d), s0 + 1, 'the cost of the call')
      restart(d, `R7b N4 ${gate}: ${how}`, {allowed: false, unconfirmed: [gate]})
      recover(d, gate, cmd, 'stopbar run', `R7b N4 ${gate}: ${how}`)
    })
  }
  tcase(`R7b Y ${gate}: the reset of a valid state keeps the id-less history; the reset of a damaged state starts it empty`, () => {
    for (const damaged of [false, true]) {
      const d = repo()
      green(d)
      assert.equal(pre(d, cmd).code, 0)
      fail(d, cmd, `${gate} exit 1, before the reset`)
      const seen0: string[] = disk(d).runs?.seen?.[gate] ?? []
      assert.ok(seen0.length >= 1, 'the id-less event is in the history')
      if (damaged) writeFileSync(statePath(d), '{"version": 2')
      assert.equal(human('reset', opts({repo: d})).code, 0)
      const seen1: string[] = disk(d).runs?.seen?.[gate] ?? []
      T?.diagnostic(`R7b Y ${gate} ${damaged ? 'damaged' : 'valid'}: seen ${seen0.length} -> ${seen1.length}`)
      if (damaged) assert.equal(seen1.length, 0, 'a fresh history after the reset of a damaged state')
      else assert.deepEqual(seen1, seen0, 'the reset of a valid state keeps the history')
    }
  })
}
tcase('R7b fuzzer: the model covers results without a start, with and without an id (noStartWithId, noStartWithoutId)', async () => {
  const {wrapperTarget} = await import('../../dist/probe/wrapper.js')
  const actions = [
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'r7b-1'},
    {t: 'build', outcome: 'pass', nostart: true}, {t: 'fulltest', outcome: 'fail', nostart: true, id: true}, {t: 'commit', heredoc: false, msg: 'r7b-2'}, {t: 'stop', active: false},
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: true, msg: 'r7b-3'},
  ]
  const target = wrapperTarget as unknown as {execute: (r: never, dir: string) => Promise<{ok: boolean; cov?: Record<string, number>; mismatch?: unknown}>}
  const out = await target.execute({seed: 0, params: {maxRetries: 3, cap: 500, cost: 1}, actions} as never, join(TMP, 'seq-r7b'))
  T?.diagnostic(`R7b fuzzer: ${JSON.stringify(out.ok ? {ok: true, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  const cov = out.cov ?? {}
  assert.ok((cov.noStartWithId ?? 0) > 0, 'results without a start with an id are covered')
  assert.ok((cov.noStartWithoutId ?? 0) > 0, 'results without a start without an id are covered')
  assert.ok((cov.commitBlocked ?? 0) >= 1 && (cov.commitAllowed ?? 0) >= 2)
})
