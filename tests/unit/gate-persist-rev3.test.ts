// Gate results of post events without a run id (a client without tool_use_id), the cases gate-persist-rev2.test.ts
// leaves open:
// E. a new id-less start alone does not say which run an id-less result reports: a result equal to an event handled
//    before (same fingerprint) may be that event delivered again, so it passes nothing and counts nothing;
// F. the history of fingerprints keeps MAX_DONE_RUNS per gate: once it is full, an event that is not in it may be one
//    that left it, so no id-less result is recorded any more (also after a restart, a new revision or a recovery).
// A run with its own id (`stopbar run`, or a client run with a tool_use_id) records as before. Every verdict is read
// again by a new process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a restart.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {init} from '../../dist/commands.js'
import {runEvent} from '../../dist/hook.js'
import {runGate} from '../../dist/run.js'
import {MAX_DONE_RUNS} from '../../dist/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev3')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'
after(() => { rmSync(TMP, {recursive: true, force: true, maxRetries: 5}) })

type Gate = 'build' | 'test'
const GATES: [Gate, string][] = [['build', BUILD], ['test', TEST]]
const other = (gate: Gate): [Gate, string] => (gate === 'build' ? ['test', TEST] : ['build', BUILD])
const fails = (f: ReturnType<typeof fresh>, gate: Gate) => (gate === 'build' ? f.k.buildFails : f.k.testFails)
const ok = (f: ReturnType<typeof fresh>, gate: Gate) => (gate === 'build' ? f.build : f.tests)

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
// the post events of the client; `out` and `err` only make the event text differ (a fingerprint the history does not
// hold yet): they do not say which run reported
const passEvent = (d: string, cmd: string, out = '', extra: object = {}) => event(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: out, stderr: '', interrupted: false}, ...extra})
const failEvent = (d: string, cmd: string, err = 'Command failed with exit code 1', extra: object = {}) => event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: err, is_interrupt: false, ...extra})
const pass = (d: string, cmd: string, out = '', extra: object = {}) => runEvent(passEvent(d, cmd, out, extra))
const fail = (d: string, cmd: string, err?: string, extra: object = {}) => runEvent(failEvent(d, cmd, err, extra))
const client = (d: string, cmd: string, passed: boolean, text?: string, extra: object = {}) => {
  assert.equal(pre(d, cmd, extra).code, 0)
  return passed ? pass(d, cmd, text, extra) : fail(d, cmd, text, extra)
}
// since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
const green = (d: string) => { client(d, BUILD, true); client(d, TEST, true); assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0); const f = fresh(d); assert.ok(f.allowed, JSON.stringify(f.at)); return f }
const run = (d: string, which: Gate, env: Record<string, string> = {}) => {
  const keep = {...process.env}
  Object.assign(process.env, env)
  try { return runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)}) } finally { for (const k of Object.keys(env)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k] } }
}
const cli = (d: string, args: string[], input?: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {cwd: d, input, encoding: 'utf8'})
  return {code: r.status ?? -1, msg: (r.stdout ?? '') + (r.stderr ?? '')}
}
/** The same event delivered again by a new process (after a restart). */
const again = (d: string, e: object) => cli(d, ['hook'], JSON.stringify(e))
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
const seenOf = (d: string, gate: Gate): string[] => JSON.parse(readFileSync(statePath(d), 'utf8')).runs?.seen?.[gate] ?? []

/** The state as a new process reads it; the commit decisions last (they take a COMMIT step). */
function fresh(d: string) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).msg)
  const text = cli(d, ['status', '--repo', d]).msg
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).msg)
  const k = st.kernel
  const gitHook = cli(d, ['git-hook', 'pre-commit', '--repo', d])
  const commit = cli(d, ['hook'], JSON.stringify(event(d, 'PreToolUse', 'Bash', {command: 'git commit -m x'})))
  return {k, st, text, at: at.gates, gitHook: gitHook.code, commitCode: commit.code, commitMsg: commit.msg,
    build: k.buildOkRev === k.treeRev, tests: k.testsOkRev === k.treeRev, allowed: gitHook.code === 0 && commit.code === 0 && at.gates.commitAllowedNow === true}
}
const unconfirmed = (f: ReturnType<typeof fresh>) => (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate)
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
/** One evidence line: exit code of the gate process, exit code of the Stopbar call, its message, the gates, the counters
 *  and the commit decisions as a new process reads them. */
function note(label: string, proc: number, out: {code: number; msg?: string}, f: ReturnType<typeof fresh>) {
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 160)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${unconfirmed(f)}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails}, halted ${f.k.halted} | status ${f.st.commitAllowedNow}, attest ${f.at.commitAllowedNow}, git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status (text and JSON). */
function refused(f: ReturnType<typeof fresh>, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.equal(f.st.commitAllowedNow, false, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}
/** Allowed everywhere. */
function allowed(f: ReturnType<typeof fresh>, why: string) {
  assert.ok(f.allowed, `${why}: ${JSON.stringify(f.at)} ${f.commitMsg}`)
  assert.equal(f.st.commitAllowedNow, true, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +allowed/, `${why}: status text`)
  assert.deepEqual(unconfirmed(f), [], `${why}: unconfirmed`)
}

// ---------------------------------------------------------------- E: a new id-less start does not say which run reports
for (const [gate, cmd] of GATES) {
  tcase(`E ${gate}: a late id-less pass equal to an earlier one, after a new id-less start, passes nothing; a run with an id recovers`, () => {
    const d = repo()
    green(d)
    // since 1.3.0, revision 7 (N3): only the failure of a run with its own id makes the gate red
    assert.equal(pre(d, cmd, {tool_use_id: `e-red-${gate}`}).code, 0); fail(d, cmd, undefined, {tool_use_id: `e-red-${gate}`})
    let f = fresh(d)
    assert.equal(ok(f, gate), false); assert.equal(fails(f, gate), 1)
    assert.equal(pre(d, cmd).code, 0) // a new id-less run starts
    const late = pass(d, cmd) // the pass of the green run is delivered again
    f = fresh(d)
    note(`E ${gate} hook: new id-less start, then the earlier pass again`, 0, late, f)
    refused(f, 'late id-less pass')
    assert.equal(ok(f, gate), false); assert.equal(fails(f, gate), 1)
    assert.deepEqual(unconfirmed(f), [gate])
    assert.match(late.msg ?? '', new RegExp(`run ${gate}`))
    assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, new RegExp(`run ${gate}`))
    // the same event once more, by a new process
    const late2 = again(d, passEvent(d, cmd))
    f = fresh(d)
    note(`E ${gate} hook: the same pass again (new process)`, 0, late2, f)
    refused(f, 'late id-less pass, new process'); assert.equal(fails(f, gate), 1)
    // the repeated event took the report of the one id-less start: a later report of the open run is not matched either
    const own = pass(d, cmd, `${gate} ok, run 2`)
    f = fresh(d)
    note(`E ${gate} hook: then a new pass event of the open run`, 0, own, f)
    refused(f, 'the start was reported by the repeated event'); assert.deepEqual(unconfirmed(f), [gate])
    // recovery: `stopbar run build`, or a client run of the test gate with a tool_use_id
    const rec = gate === 'build' ? run(d, 'build') : gate_(d, cmd)
    f = fresh(d)
    note(`E ${gate} recovery by a run with an id`, 0, rec, f)
    allowed(f, 'recovery')
    assert.equal(fails(f, gate), 0)
  })

  tcase(`E ${gate}: two identical id-less failures with max-retries 2 count nothing (revision 7, N3); no halt`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    const f1 = client(d, cmd, false)
    let f = fresh(d)
    note(`E ${gate} hook: first id-less failure`, 1, f1, f)
    assert.equal(fails(f, gate), 0, 'N3: not counted'); assert.equal(f.k.halted, false)
    const f2 = client(d, cmd, false) // a new start, then a failure equal to the first one
    f = fresh(d)
    note(`E ${gate} hook: new start, the same failure event`, 1, f2, f)
    assert.equal(fails(f, gate), 0, 'not counted (N3)'); assert.equal(f.k.halted, false, 'no halt by maxRetries')
    assert.deepEqual(unconfirmed(f), [gate])
    refused(f, 'identical failure')
    const f3 = again(d, failEvent(d, cmd))
    f = fresh(d)
    note(`E ${gate} hook: the same failure again (new process)`, 1, f3, f)
    assert.equal(fails(f, gate), 0); assert.equal(f.k.halted, false)
    refused(f, 'identical failure, new process')
    const rec = run(d, gate)
    f = fresh(d)
    note(`E ${gate} run ${gate}: recovery`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
  })
}
// a client run with a tool_use_id that passes
function gate_(d: string, cmd: string) { return client(d, cmd, true, 'ok with id', {tool_use_id: `rec-${n}-${cmd}`}) }

// ---------------------------------------------------------------- F: the bounded history of fingerprints
for (const [gate, cmd] of GATES) {
  tcase(`F ${gate}: the 16th distinct id-less result is not recorded either (revision 7, N3), the 17th stays unconfirmed; repeats take no place`, () => {
    assert.equal(MAX_DONE_RUNS, 16)
    const d = repo()
    green(d) // one fingerprint per gate
    for (let i = 2; i <= 15; i++) client(d, cmd, true, `${gate} ok, run ${i}`)
    assert.equal(seenOf(d, gate).length, 15)
    // repeats of known events take no place
    pass(d, cmd, `${gate} ok, run 7`); again(d, passEvent(d, cmd, `${gate} ok, run 9`))
    assert.equal(seenOf(d, gate).length, 15)
    // the 16th distinct event: since revision 7 (N3) not recorded either (a failure of an id-less run)
    const r16 = client(d, cmd, false, `exit 1, run 16`)
    let f = fresh(d)
    note(`F ${gate} hook: 16th distinct event (a failure)`, 1, r16, f)
    assert.equal(seenOf(d, gate).length, MAX_DONE_RUNS)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate])
    refused(f, '16th: an id-less failure, unconfirmed')
    // the 17th: not recorded, the gate stays unconfirmed
    const r17 = client(d, cmd, true, `${gate} ok, run 17`)
    f = fresh(d)
    note(`F ${gate} hook: 17th distinct event (a pass)`, 0, r17, f)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate])
    refused(f, '17th id-less pass')
    assert.match(r17.msg ?? '', /history/); assert.match(r17.msg ?? '', new RegExp(`run ${gate}`))
    assert.match(f.commitMsg, new RegExp(`run ${gate}`))
    // the other gate keeps its own history
    const [og, ocmd] = other(gate)
    const o = client(d, ocmd, false, `${og} exit 1, other gate`)
    f = fresh(d)
    note(`F ${gate} hook: an id-less failure of the ${og} gate`, 1, o, f)
    assert.equal(fails(f, og), 0, 'not counted (N3), in its own history'); assert.equal(seenOf(d, og).length, 2)
    // recovery: `stopbar run` for both gates
    const rb = run(d, og), rg = run(d, gate)
    f = fresh(d)
    note(`F ${gate} run ${og} + run ${gate}: recovery`, 0, rg, f)
    assert.equal(rb.code, 0, rb.msg); assert.equal(rg.code, 0, rg.msg); allowed(f, 'recovery by stopbar run')
    // neither the recovery, a restart nor a new revision makes id-less results count again
    const after1 = client(d, cmd, false, `exit 1, after the recovery`)
    f = fresh(d)
    note(`F ${gate} hook: id-less failure after the recovery`, 1, after1, f)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'after the recovery')
    edit(d, 3)
    assert.equal(run(d, og).code, 0)
    const after2 = client(d, cmd, true, `${gate} ok, new revision`)
    f = fresh(d)
    note(`F ${gate} hook: id-less pass at a new revision`, 0, after2, f)
    assert.equal(ok(f, gate), false); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'new revision')
    // a client run with an id still records
    const rec = gate_(d, cmd)
    f = fresh(d)
    note(`F ${gate} hook: a run with a tool_use_id passes`, 0, rec, f)
    allowed(f, 'recovery by a run with an id')
  })

  tcase(`F ${gate}: a failure delivered again after it left the full history, by a new process: not counted, no halt`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    // since 1.3.0, revision 7 (N3): a failure counts only for a run with its own id
    const first = failEvent(d, cmd, undefined, {tool_use_id: `f-first-${gate}`})
    assert.equal(pre(d, cmd, {tool_use_id: `f-first-${gate}`}).code, 0)
    assert.equal(runEvent(first).code, 0)
    let f = fresh(d)
    assert.equal(fails(f, gate), 1)
    // user interrupts of id-less runs fill the history (they count nothing) and push the failure out of it
    for (let i = 1; i <= MAX_DONE_RUNS; i++) { pre(d, cmd); ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: `Interrupted by user ${i}`, is_interrupt: true}) }
    assert.equal(seenOf(d, gate).length, MAX_DONE_RUNS)
    f = fresh(d)
    assert.equal(fails(f, gate), 1)
    const dup = again(d, first)
    f = fresh(d)
    note(`F ${gate} hook: the failure again after it left the history (new process)`, 1, dup, f)
    assert.equal(fails(f, gate), 1, 'not counted again'); assert.equal(f.k.halted, false, 'no halt by maxRetries')
    refused(f, 'failure delivered again')
    const rec = run(d, gate)
    f = fresh(d)
    note(`F ${gate} run ${gate}: recovery`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
  })

  tcase(`F ${gate}: a full history saved by the previous revision reads; the next id-less result stays unconfirmed`, () => {
    const d = repo()
    green(d)
    // since 1.3.0, revision 7 (N3): only the failure of a run with its own id makes the gate red
    assert.equal(pre(d, cmd, {tool_use_id: `f-red-${gate}`}).code, 0); fail(d, cmd, 'exit 1, before the saved history', {tool_use_id: `f-red-${gate}`}) // red
    const s = JSON.parse(readFileSync(statePath(d), 'utf8'))
    // runs.seen as revision 2 writes it: the last MAX_DONE_RUNS fingerprints (32 hex digits each)
    const full = Array.from({length: MAX_DONE_RUNS}, (_, i) => i.toString(16).padStart(32, 'a'))
    writeFileSync(statePath(d), JSON.stringify({...s, runs: {...s.runs, seen: {...s.runs?.seen, [gate]: full}}}))
    const r = client(d, cmd, true, `${gate} ok, after the saved history`)
    const f = fresh(d)
    note(`F ${gate} hook: id-less pass on a full history of revision 2`, 0, r, f)
    assert.equal(ok(f, gate), false); assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'full history of revision 2')
    assert.equal(run(d, gate).code, 0)
    allowed(fresh(d), 'recovery by stopbar run')
  })
}
