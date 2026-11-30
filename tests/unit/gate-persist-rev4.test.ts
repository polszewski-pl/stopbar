// Gate results the kernel does not take and results that cannot be told apart, the cases gate-persist-rev3.test.ts
// leaves open:
// G. a halted session or a spent budget: the kernel does not execute RUN_BUILD / RUN_TESTS, so the result is not
//    counted and the gate stays unconfirmed on disk, also after `stopbar resume` and a restart;
// H. the order of writes: the result or the unconfirmed gate is on disk before the event log entries and the tree sync;
// I. which run a result belongs to: an id-less result never confirms a newer run or another tree (a repeated event,
//    a start without a result, a recovery, a reset during a run, a superseded run);
// J. budget and failure counters: a result is counted once, a repeated event never.
// Every verdict is read again by a new process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a
// restart. Faults are injected here only (module.syncBuiltinESMExports), never through a product switch.
import assert from 'node:assert/strict'
import cp, {execFileSync, spawnSync} from 'node:child_process'
import fs, {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {init} from '../../dist/commands.js'
import {runEvent} from '../../dist/hook.js'
import {runGate} from '../../dist/run.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev4')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_NESTED is a hook payload it sends to the CLI while it runs
const GATE = `import {spawnSync} from 'node:child_process'
if (process.env.GATE_NESTED) spawnSync(process.execPath, [process.env.GATE_CLI, 'hook'], {input: process.env.GATE_NESTED, encoding: 'utf8'})
process.exit(Number(process.env.GATE_EXIT ?? 0))
`
after(() => { rmSync(TMP, {recursive: true, force: true, maxRetries: 5}) })

type Gate = 'build' | 'test'
const GATES: [Gate, string][] = [['build', BUILD], ['test', TEST]]
const other = (gate: Gate): [Gate, string] => (gate === 'build' ? ['test', TEST] : ['build', BUILD])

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
let ids = 0
const withId = () => ({tool_use_id: `rev4-run-${ids++}`})
const green = (d: string, id = false) => {
  client(d, BUILD, true, undefined, id ? withId() : {}); client(d, TEST, true, undefined, id ? withId() : {})
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  if (!id) { assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0) }
  const f = fresh(d); assert.ok(f.allowed, JSON.stringify(f.at)); return f
}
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
const runsOf = (d: string) => JSON.parse(readFileSync(statePath(d), 'utf8')).runs ?? {}
/** The kernel as a new process reads it, without a decision (no COMMIT step, no cost). */
const kern = (d: string) => JSON.parse(cli(d, ['status', '--json', '--repo', d]).msg).kernel
const resume = (d: string) => { const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg) }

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
type Fresh = ReturnType<typeof fresh>
const unconfirmed = (f: Fresh): string[] => (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate)
const fails = (f: Fresh | {buildFails: number; testFails: number}, gate: Gate) => { const k = 'k' in f ? f.k : f; return gate === 'build' ? k.buildFails : k.testFails }
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
/** One evidence line: exit code of the gate process, exit code of the Stopbar call, its message, the gates, the counters,
 *  the budget and the commit decisions as a new process reads them. */
function note(label: string, proc: number, out: {code: number; msg?: string}, f: Fresh) {
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 160)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${unconfirmed(f)}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails}, spent ${f.k.spent}/${f.k.capNow}, halted ${f.k.halted} | status ${f.st.commitAllowedNow}, attest ${f.at.commitAllowedNow}, git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status (text and JSON). */
function refused(f: Fresh, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.equal(f.st.commitAllowedNow, false, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}
/** Allowed everywhere. */
function allowed(f: Fresh, why: string) {
  assert.ok(f.allowed, `${why}: ${JSON.stringify(f.at)} ${f.commitMsg}`)
  assert.equal(f.st.commitAllowedNow, true, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +allowed/, `${why}: status text`)
  assert.deepEqual(unconfirmed(f), [], `${why}: unconfirmed`)
}

// ---------------------------------------------------------------- injected faults (this process only, one call)
type Fn = (...a: unknown[]) => unknown
const FS = fs as unknown as Record<'renameSync' | 'writeSync', Fn>
const CP = cp as unknown as Record<'execFileSync', Fn>
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** `state-write`: the rename of state.json; `sync`: `git add -A` of the tree sync; `log:<source>`: the event log entry
 *  whose source starts with <source>. */
type Fault = 'state-write' | 'sync' | `log:${string}`
function withFault<R>(kind: Fault, f: () => R): R {
  const orig = {renameSync: FS.renameSync, writeSync: FS.writeSync, execFileSync: CP.execFileSync}
  if (kind === 'state-write') {
    FS.renameSync = (...a) => { if (basename(String(a[1])) === 'state.json') throw io('rename state.json'); return orig.renameSync(...a) }
  } else if (kind === 'sync') {
    CP.execFileSync = (...a) => {
      const args = Array.isArray(a[1]) ? a[1] as unknown[] : []
      if (a[0] === 'git' && args.includes('add') && args.includes('-A')) throw io('git add -A on the private index')
      return orig.execFileSync(...a)
    }
  } else {
    const src = `"source":"${kind.slice(4)}`
    FS.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes(src)) throw io(`append ${kind.slice(4)}`); return orig.writeSync(...a) }
  }
  syncBuiltinESMExports()
  try { return f() } finally { FS.renameSync = orig.renameSync; FS.writeSync = orig.writeSync; CP.execFileSync = orig.execFileSync; syncBuiltinESMExports() }
}

/** Spends the budget up to one call below the cap with cheap local shell calls (the session stays running). */
function toEdge(d: string) {
  const k = kern(d)
  for (let i = k.spent; i < k.capNow - 1; i++) assert.equal(pre(d, 'ls').code, 0)
  const k2 = kern(d)
  assert.equal(k2.spent, k2.capNow - 1); assert.equal(k2.halted, false)
}
const lsEvent = (d: string) => JSON.stringify(event(d, 'PreToolUse', 'Bash', {command: 'ls'}))

// ---------------------------------------------------------------- G: the kernel does not take the result
for (const [gate, cmd] of GATES) {
  for (const why of ['halted', 'budget'] as const) {
    tcase(`G ${gate} client, ${why}: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart`, () => {
      const d = repo({cap: '40'})
      green(d, true)
      toEdge(d)
      const id = withId()
      assert.equal(pre(d, cmd, id).code, 0) // the run starts while the session runs
      if (why === 'halted') assert.equal(pre(d, 'ls').code, 2) // another call spends the budget: halted
      const out = fail(d, cmd, undefined, id)
      let f = fresh(d)
      note(`G ${gate} hook, ${why}: failure not taken by the kernel`, 1, out, f)
      assert.equal(out.code, 2)
      assert.equal(f.k.halted, true); assert.equal(fails(f, gate), 0, 'not counted')
      assert.deepEqual(unconfirmed(f), [gate])
      refused(f, 'halted')
      resume(d)
      f = fresh(d)
      note(`G ${gate} hook, ${why}: after stopbar resume (new process)`, 1, out, f)
      assert.equal(f.k.halted, false)
      assert.deepEqual(unconfirmed(f), [gate], 'unconfirmed after resume')
      refused(f, 'after resume')
      assert.match(f.commitMsg, /no saved result/); assert.match(f.commitMsg, new RegExp(`run ${gate}`)); assert.match(f.commitMsg, /halted/)
      // a delivered-again copy of the same result (its id is closed) changes nothing
      const dup = again(d, failEvent(d, cmd, undefined, id))
      f = fresh(d)
      note(`G ${gate} hook, ${why}: the same result again (new process)`, 1, dup, f)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'repeated result after resume')
      // recovery: a fresh run of the gate
      const rec = run(d, gate)
      f = fresh(d)
      note(`G ${gate} run ${gate}: recovery`, 0, rec, f)
      assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery')
    })

    tcase(`G ${gate} stopbar run, ${why}: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run`, () => {
      const d = repo({cap: '40'})
      green(d, true)
      toEdge(d)
      const r = run(d, gate, {GATE_EXIT: '1', ...(why === 'halted' ? {GATE_NESTED: lsEvent(d), GATE_CLI: CLI} : {})})
      let f = fresh(d)
      note(`G ${gate} run ${gate}, ${why}: exit 1 not taken by the kernel`, 1, r, f)
      assert.equal(r.code, 2, r.msg)
      assert.doesNotMatch(r.msg ?? '', /recorded as/)
      assert.match(r.msg ?? '', /unconfirmed/); assert.match(r.msg ?? '', /saved in state\.json/); assert.match(r.msg ?? '', /resume/)
      assert.equal(f.k.halted, true); assert.equal(fails(f, gate), 0)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'halted')
      resume(d)
      f = fresh(d)
      note(`G ${gate} run ${gate}, ${why}: after stopbar resume (new process)`, 1, r, f)
      assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'after resume')
      const rec = run(d, gate)
      f = fresh(d)
      note(`G ${gate} run ${gate}: recovery`, 0, rec, f)
      assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery')
    })
  }

  tcase(`G ${gate}: a pass the kernel does not take confirms nothing; an event log fault after it keeps the gate unconfirmed`, () => {
    const d = repo({cap: '40'})
    green(d, true)
    edit(d, 3) // the gates are not passed at this revision
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    toEdge(d)
    const r = withFault(`log:post:${gate === 'build' ? 'build' : 'fulltest'}`, () => run(d, gate))
    let f = fresh(d)
    note(`G ${gate} run ${gate}, budget: a pass not taken, its log entry fails`, 0, r, f)
    assert.equal(r.code, 2, r.msg); assert.doesNotMatch(r.msg ?? '', /recorded as/)
    assert.deepEqual(unconfirmed(f), [gate])
    resume(d)
    f = fresh(d)
    note(`G ${gate}: after stopbar resume`, 0, r, f)
    assert.equal(gate === 'build' ? f.build : f.tests, false); refused(f, 'a pass not taken')
  })
}

// ---------------------------------------------------------------- H: the gate on disk before the log and the tree sync
for (const [gate, cmd] of GATES) {
  for (const fault of ['log:payload:', 'log:post:unmatched-gate-run', 'sync'] as const) {
    tcase(`H ${gate}, fault ${fault}: a repeated id-less result leaves the gate unconfirmed on disk`, () => {
      const d = repo()
      green(d)
      const out = withFault(fault, () => pass(d, cmd)) // the pass of the green run again, without a start
      const f = fresh(d)
      note(`H ${gate} hook: repeated pass, fault ${fault}`, 0, out, f)
      assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
      assert.deepEqual(unconfirmed(f), [gate], 'unconfirmed on disk')
      refused(f, `fault ${fault}`)
    })
  }

  tcase(`H ${gate} post only, fault in the payload entry: a failure without a start counts nothing and leaves the gates unconfirmed (revision 7, N2, N3)`, () => {
    const d = repo()
    pass(d, BUILD); pass(d, TEST) // a client that sends only post events (as in 1.2): since revision 7 (N2) no gate passes
    refused(fresh(d), 'post only: unconfirmed')
    const out = withFault('log:payload:', () => fail(d, cmd))
    let f = fresh(d)
    note(`H ${gate} post only: failure, payload entry fails`, 1, out, f)
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    assert.equal(fails(f, gate), 0); assert.deepEqual(unconfirmed(f), ['build', 'test'])
    refused(f, 'failure without a start')
    const dup = again(d, failEvent(d, cmd))
    f = fresh(d)
    note(`H ${gate} post only: the same failure again (new process)`, 1, dup, f)
    assert.equal(fails(f, gate), 0, 'never counted (N3)')
  })

  tcase(`H ${gate}: the state write itself fails: a counted start stays unconfirmed; a result without a start is lost (boundary)`, () => {
    const d = repo()
    green(d, true)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const out = withFault('state-write', () => fail(d, cmd, undefined, id))
    let f = fresh(d)
    note(`H ${gate} hook: failure with a start, state write fails`, 1, out, f)
    assert.equal(out.code, 2); assert.match(out.msg ?? '', /FAIL-CLOSED/)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'open run')
    // post only (no start was ever saved): nothing reaches the disk, the gate stays as it was
    const p = repo()
    pass(p, BUILD); pass(p, TEST)
    const lost = withFault('state-write', () => fail(p, cmd))
    f = fresh(p)
    note(`H ${gate} post only: failure, state write fails (boundary)`, 1, lost, f)
    assert.equal(lost.code, 2); assert.match(lost.msg ?? '', /FAIL-CLOSED/)
    assert.equal(fails(f, gate), 0, 'not on disk')
  })
}

// ---------------------------------------------------------------- I: which run a result belongs to
for (const [gate, cmd] of GATES) {
  tcase(`I ${gate} (#6): a repeated event and a late pass of the earlier run do not confirm a newer run on a newer tree`, () => {
    const d = repo()
    green(d) // runs.seen holds the pass P of the green run, no id-less start waits
    assert.equal(pre(d, cmd).code, 0) // run A
    const dup = again(d, passEvent(d, cmd)) // P delivered again
    let f = fresh(d)
    note(`I ${gate} hook: run A open, the earlier pass again`, 0, dup, f)
    refused(f, 'repeated pass')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run B on the new tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    f = fresh(d)
    note(`I ${gate} hook: run B open, the late pass of run A`, 0, lateA, f)
    assert.notEqual(gate === 'build' ? f.k.buildOkRev : f.k.testsOkRev, f.k.treeRev, 'the late pass of A does not pass the new tree')
    refused(f, 'late pass of an earlier run'); assert.deepEqual(unconfirmed(f), [gate])
    const ownB = pass(d, cmd, `${gate} ok, run B`)
    f = fresh(d)
    note(`I ${gate} hook: then the pass of run B`, 0, ownB, f)
    refused(f, 'two id-less results for two starts'); assert.deepEqual(unconfirmed(f), [gate])
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: recovery`, 0, rec, f)
    allowed(f, 'recovery by stopbar run')
  })

  tcase(`I ${gate} (#5): an id-less start without a result; recovery by stopbar run and by a run id; its late result confirms no newer run`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A: its result never arrives (yet)
    let f = fresh(d)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'run A without a result')
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: recovery after run A without a result`, 0, rec, f)
    assert.equal(rec.code, 0, rec.msg); allowed(f, 'recovery by stopbar run')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    const b = client(d, cmd, true, `${gate} ok, run B`) // run B while A has not reported: not matched
    f = fresh(d)
    note(`I ${gate} hook: id-less run B while run A has not reported`, 0, b, f)
    refused(f, 'run B is ambiguous'); assert.deepEqual(unconfirmed(f), [gate])
    const idRun = client(d, cmd, true, `${gate} ok, with an id`, withId())
    f = fresh(d)
    note(`I ${gate} hook: recovery by a run with a tool_use_id`, 0, idRun, f)
    allowed(f, 'recovery by a run id')
    edit(d, 4)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run C on the newest tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    f = fresh(d)
    note(`I ${gate} hook: run C open, the late pass of run A`, 0, lateA, f)
    refused(f, 'late pass of run A'); assert.deepEqual(unconfirmed(f), [gate])
  })

  tcase(`I ${gate} (#5 + repeated event): after a recovery the late pass of an earlier run does not confirm a newer run`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A
    again(d, passEvent(d, cmd)) // the pass of the green run again
    assert.equal(run(d, gate).code, 0) // recovery
    allowed(fresh(d), 'recovery')
    edit(d, 3)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    assert.equal(pre(d, cmd).code, 0) // run B on the new tree
    const lateA = pass(d, cmd, `${gate} ok, run A late`)
    const f = fresh(d)
    note(`I ${gate} hook: after the recovery, run B open, the late pass of run A`, 0, lateA, f)
    refused(f, 'late pass of run A after a recovery'); assert.deepEqual(unconfirmed(f), [gate])
  })

  tcase(`I ${gate} (#10): stopbar reset during an id-less run on a changed tree: its late pass confirms nothing`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A on the tree of revision 2
    edit(d, 3) // the tree changes while A runs
    const rs = cli(d, ['reset', '--repo', d])
    assert.equal(rs.code, 0, rs.msg)
    const [og] = other(gate)
    assert.equal(run(d, og).code, 0)
    const lateA = pass(d, cmd, `${gate} ok, run A after the reset`)
    let f = fresh(d)
    note(`I ${gate} hook: reset during run A, then its late pass`, 0, lateA, f)
    assert.equal(gate === 'build' ? f.build : f.tests, false, 'not passed by the run of another tree')
    refused(f, 'late pass after a reset')
    const rec = run(d, gate)
    f = fresh(d)
    note(`I ${gate} run ${gate}: after the reset`, 0, rec, f)
    allowed(f, 'a run after the reset')
  })

  tcase(`I ${gate} (#9): the late id-less failure of a run that stopbar run replaced leaves the gate unconfirmed (revision 7, F2), also with a new event text`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run X
    const r = run(d, gate) // replaces X and passes
    assert.equal(r.code, 0, r.msg)
    const lateX = fail(d, cmd, `${gate} exit 1, run X late`) // a fingerprint never seen before
    const f = fresh(d)
    note(`I ${gate} hook: the late failure of the replaced run X`, 1, lateX, f)
    assert.match(lateX.msg ?? '', /cannot be matched/)
    assert.equal(fails(f, gate), 0, 'not counted'); refused(f, 'F2: unconfirmed'); assert.deepEqual(unconfirmed(f), [gate])
    assert.equal(runsOf(d).anon?.[gate], 0, 'every id-less start has reported')
  })

  tcase(`I ${gate} (#7): a late failure of an older tree only makes the gate red`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A on revision 2
    edit(d, 3)
    const stale = fail(d, cmd, `${gate} exit 1, run A on the older tree`)
    let f = fresh(d)
    note(`I ${gate} hook: the failure of run A after a tree change`, 1, stale, f)
    assert.match(stale.msg ?? '', /working tree changed while/); assert.equal(fails(f, gate), 0)
    assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
    allowed(fresh(d), 'both gates at the new tree')
    const late = again(d, failEvent(d, cmd, `${gate} exit 1, another old run`)) // without a start
    f = fresh(d)
    note(`I ${gate} hook: a failure without a start after both gates passed`, 1, late, f)
    refused(f, 'a failure without a start')
  })
}

// ---------------------------------------------------------------- J: budget and failure counters
for (const [gate, cmd] of GATES) {
  tcase(`J ${gate} (#2): a result is counted and paid once; a repeated event and a superseded run are neither`, () => {
    const d = repo({'max-retries': '3'})
    green(d, true)
    const k0 = kern(d)
    const a = withId()
    const f1 = client(d, cmd, false, undefined, a)
    let k = kern(d)
    T?.diagnostic(`J ${gate}: failure with id ${a.tool_use_id}: stopbar ${f1.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.equal(fails(k, gate), 1); assert.equal(k.spent, k0.spent + 1)
    // the same result again, in process and by a new process
    const d1 = fail(d, cmd, undefined, a), d2 = again(d, failEvent(d, cmd, undefined, a))
    k = kern(d)
    T?.diagnostic(`J ${gate}: the same failure again: stopbar ${d1.code}/${d2.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.equal(fails(k, gate), 1); assert.equal(k.spent, k0.spent + 1)
    let f = fresh(d)
    refused(f, 'a counted failure')
    // two runs with their own ids, one after the other: each counted and paid once
    const k1 = kern(d)
    client(d, cmd, false, undefined, withId())
    k = kern(d)
    assert.equal(fails(k, gate), 2); assert.equal(k.spent, k1.spent + 1)
    // two overlapping runs with their own ids: the newer one decides, the replaced one is neither counted nor paid
    const x = withId(), y = withId()
    assert.equal(pre(d, cmd, x).code, 0); assert.equal(pre(d, cmd, y).code, 0)
    const k2 = kern(d)
    const lx = fail(d, cmd, undefined, x)
    k = kern(d)
    T?.diagnostic(`J ${gate}: the replaced run fails: stopbar ${lx.code}, fails ${fails(k, gate)}, spent ${k.spent}`)
    assert.match(lx.msg ?? '', /newer run/)
    assert.equal(fails(k, gate), 2); assert.equal(k.spent, k2.spent)
    pass(d, cmd, undefined, y)
    f = fresh(d)
    note(`J ${gate}: the newer run passes`, 0, {code: 0}, f)
    assert.equal(fails(f, gate), 0); allowed(f, 'the newer run passed')
  })

  tcase(`J ${gate} (#2): id-less failures, repeated or not, are not counted (revision 7, N3), the gate unconfirmed`, () => {
    const d = repo({'max-retries': '2'})
    green(d)
    client(d, cmd, false)
    const k0 = kern(d)
    assert.equal(fails(k0, gate), 0)
    const out = client(d, cmd, false) // a new start, the same failure text
    const k = kern(d)
    const f = fresh(d)
    note(`J ${gate}: an id-less repeated failure`, 1, out, f)
    assert.equal(fails(k, gate), 0); assert.equal(k.spent, k0.spent + 1, 'revision 7, point 3: the call pays its cost'); assert.equal(k.halted, false)
    assert.deepEqual(unconfirmed(f), [gate]); refused(f, 'repeated id-less failure')
  })
}
