// Interrupts: a user interrupt or an unknown end of `stopbar run` is no result; it brings back no earlier pass of an unconfirmed gate and counts no failure.
// The cases come, section by section and unchanged, from the files of the revisions that added them (tests/unit/MAPPING.md
// lists every case with its old file); each block uses the helpers written for its cases (tests/unit/gate-helpers.ts).
import assert from 'node:assert/strict'
import cp, {spawnSync} from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import * as RUN from '../../dist/run.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitRetry, kitRunId, type Gate} from './gate-helpers.ts'

const DIR = tempDir('unit-gate-interrupt')
after(() => removeDir(DIR))

// ================================================================ cases of gate-persist-rev5.test.ts (helpers: kitRetry)
{
const {TMP, GATES, repo, event, ev, pre, pass, interrupt, withId, client, run, disk, kernelOf, failsOf, okRevOf, openOnDisk, decide, decideCli, tcase, note, refused, allowed, green, toEdge, CAUSES, unconfirm, diag, setT} = kitRetry(join(DIR, 'retry'))

// ---------------------------------------------------------------- K: an interrupted retry of an unconfirmed gate

for (const [gate, cmd] of GATES) {
  for (const cause of CAUSES) {
    // a retry with a run id for every cause; an id-less retry where the cause leaves an id-less history (uncertain) or
    // none at all; stopGate=warn once with each kind of retry
    const retries = cause === 'uncertain' || cause === 'background' || cause === 'halted' ? ['id', 'id-less'] as const : ['id'] as const
    for (const retry of retries) {
      for (const warn of (cause === 'background' && retry === 'id') || (cause === 'uncertain' && retry === 'id-less') ? [false, true] : [false]) {
        tcase(`K ${gate}, ${cause}, ${retry} retry${warn ? ', stopGate=warn' : ''} (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides`, () => {
          const d = repo({cap: '15', ...(warn ? {'stop-gate': 'warn'} : {})})
          green(d, cause !== 'uncertain')
          unconfirm(d, gate, cmd, cause)
          const fails0 = failsOf(d, gate)
          const extra = () => (retry === 'id' ? withId() : {})
          // a retry that the user interrupts
          const x1 = extra()
          assert.equal(pre(d, cmd, x1).code, 0)
          const i1 = interrupt(d, cmd, x1)
          let v = decide(d)
          note(`K ${gate} ${cause}: first interrupted ${retry} retry`, i1, v)
          assert.deepEqual(v.unconfirmed, [gate], 'unconfirmed after the interrupt')
          refused(v, 'after an interrupted retry', warn)
          assert.equal(failsOf(d, gate), fails0, 'an interrupt is no failure')
          // a new process reads it (restart)
          v = decideCli(d)
          note(`K ${gate} ${cause}: read by new processes`, null, v)
          assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'after a restart', warn)
          // a second interrupted retry
          const x2 = extra()
          assert.equal(pre(d, cmd, x2).code, 0)
          const i2 = interrupt(d, cmd, x2, retry === 'id-less' ? 'second' : '')
          diag(`K ${gate} ${cause}: second interrupted ${retry} retry | stopbar ${i2.code} | unconfirmed on disk [${openOnDisk(d)}]`)
          assert.deepEqual(openOnDisk(d), [gate], 'unconfirmed after a second interrupt')
          assert.equal(pre(d, 'git commit -m x').code, 2, 'PreToolUse commit after a second interrupt')
          assert.equal(failsOf(d, gate), fails0, 'two interrupts are no failure')
          // a failure of a retry with its own id is counted once and keeps the gate refused
          const f = client(d, cmd, false, undefined, withId())
          diag(`K ${gate} ${cause}: a failed retry with an id | stopbar ${f.code} | fails ${failsOf(d, gate)}`)
          assert.equal(failsOf(d, gate), fails0 + 1, 'the failure is counted once'); assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev)
          assert.equal(pre(d, 'git commit -m x').code, 2, 'PreToolUse commit after a failed retry')
          // a pass of a retry with its own id confirms the gate
          const p = client(d, cmd, true, undefined, withId())
          v = decide(d)
          note(`K ${gate} ${cause}: a passed retry with an id`, p, v)
          allowed(v, 'after a passed retry')
          assert.equal(failsOf(d, gate), 0)
        })
      }
    }
  }

  tcase(`K ${gate} (#1 control): an interrupt after a valid pass with nothing pending keeps the pass`, () => {
    const d = repo()
    green(d)
    const x = withId()
    assert.equal(pre(d, cmd, x).code, 0)
    const i = interrupt(d, cmd, x)
    let v = decide(d)
    note(`K ${gate} control: interrupt with an id`, i, v)
    allowed(v, 'interrupt after a valid pass')
    assert.equal(pre(d, cmd).code, 0)
    const j = interrupt(d, cmd)
    v = decideCli(d)
    note(`K ${gate} control: interrupt without an id, read by new processes`, j, v)
    allowed(v, 'id-less interrupt after a valid pass')
  })

  tcase(`K ${gate} (#1): stopbar run after an unconfirmed gate: a run that dies without a result keeps it unconfirmed, a later run decides`, () => {
    const d = repo()
    green(d)
    unconfirm(d, gate, cmd, 'background')
    // the sync event of a `stopbar run` that is then killed before its result: only its start reaches the disk
    const s = ev(d, 'PostToolUse', 'Bash', {command: ':'}, {tool_response: {exitCode: 0}, stopbar: {adapter: 'run', rawKeys: [], event: 'sync', start: gate}})
    assert.equal(s.code, 0)
    const x = withId()
    assert.equal(pre(d, cmd, x).code, 0)
    interrupt(d, cmd, x)
    let v = decide(d)
    note(`K ${gate}: stopbar run killed, then an interrupted retry`, null, v)
    assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'killed stopbar run and an interrupt')
    const r = run(d, gate)
    v = decide(d)
    note(`K ${gate}: stopbar run ${gate}`, r, v)
    assert.equal(r.code, 0, r.msg); allowed(v, 'stopbar run decides')
  })
}

// ---------------------------------------------------------------- O: fixed sequences of the fuzzer model
type Step = Record<string, unknown>
async function sequence(name: string, actions: Step[], params = {maxRetries: 3, cap: 500, cost: 1}) {
  const dir = join(TMP, `seq-${name}`)
  const out = await wrapperTarget.execute({seed: 0, params, actions} as never, dir)
  diag(`O ${name}: ${JSON.stringify(out.ok ? {ok: true, steps: out.steps, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  return out.ok ? out.cov : {}
}
test('O (#1): the model derives an interrupted retry of an unconfirmed gate from its inputs', async (t) => {
  setT(t)
  const cov = await sequence('interrupt', [
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true},
    {t: 'fulltest', outcome: 'bgPost', id: true}, // the gate is unconfirmed
    {t: 'fulltest', outcome: 'interrupt', id: true}, {t: 'commit', heredoc: false, msg: 'o1'}, {t: 'stop', active: false},
    {t: 'fulltest', outcome: 'interrupt'}, {t: 'commit', heredoc: false, msg: 'o2'},
    {t: 'build', outcome: 'bgPost'}, {t: 'build', outcome: 'interrupt', out: 'b1'}, {t: 'commit', heredoc: false, msg: 'o3'},
    {t: 'fulltest', outcome: 'pass', id: true}, {t: 'build', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'o4'},
    {t: 'build', outcome: 'interrupt', id: true}, {t: 'commit', heredoc: true, msg: 'o5'}, // nothing pending: the pass stands
  ])
  assert.ok((cov.interruptKeptUnconfirmed ?? 0) >= 3, 'interrupts of unconfirmed gates covered')
  assert.ok((cov.commitBlocked ?? 0) >= 3 && (cov.commitAllowed ?? 0) >= 1)
})
test('O (#3, #7): a full id-less history (16 events) and stopbar reset on a valid state', async (t) => {
  setT(t)
  const passes = Array.from({length: 17}, (_, i) => ({t: 'fulltest', outcome: 'pass', out: `o${i}`}))
  const cov = await sequence('full-history', [
    {t: 'build', outcome: 'pass', id: true},
    ...passes, // 16 events fill the history; the 17th is not recorded
    {t: 'commit', heredoc: false, msg: 'o1'},
    {t: 'reset'}, // a valid state: the history stays
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', out: 'o17'}, {t: 'commit', heredoc: false, msg: 'o2'},
    {t: 'fulltest', outcome: 'pass', out: 'o3'}, {t: 'stop', active: false},
    {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'o3'}, // a run with an id confirms the gate
    {t: 'corruptState', how: 'garbage'}, // the reset of a damaged state starts a fresh history
    {t: 'build', outcome: 'pass'}, {t: 'fulltest', outcome: 'pass'}, {t: 'commit', heredoc: false, msg: 'o4'},
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'o5'}, // since revision 6
  ])
  assert.ok((cov.anonSeenFull ?? 0) >= 2, 'the full history is covered, also after the reset')
  assert.ok((cov.resetKeptHistory ?? 0) >= 1, 'the reset of a valid state keeps the history')
  assert.ok((cov.commitBlocked ?? 0) >= 2 && (cov.commitAllowed ?? 0) >= 2)
})

// ---------------------------------------------------------------- Q, R: review findings of revision 5
for (const [gate, cmd] of GATES) {
  tcase(`Q ${gate} (#1): an id-less result during a run with an id marks that run, so its interrupt keeps the gate unconfirmed`, () => {
    const d = repo()
    green(d, false) // the history holds the pass event of the green id-less run
    const a = withId()
    assert.equal(pre(d, cmd, a).code, 0) // run A with an id, nothing pending
    const dup = pass(d, cmd) // the pass event of the green run delivered again, without an id
    diag(`Q ${gate}: id-less event during run A: stopbar ${dup.code} | open ${JSON.stringify(disk(d).runs?.[gate])}`)
    assert.equal(dup.code, 2)
    const i = interrupt(d, cmd, a)
    let v = decide(d)
    note(`Q ${gate}: run A interrupted`, i, v)
    assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'an interrupt after an id-less result of unknown origin')
    v = decideCli(d)
    note(`Q ${gate}: read by new processes (restart)`, null, v)
    assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'after a restart')
    const p = client(d, cmd, true, undefined, withId())
    assert.equal(p.code, 0, p.msg)
    assert.deepEqual(openOnDisk(d), []); assert.equal(pre(d, 'git commit -m x').code, 0, 'a pass with an id confirms the gate')
  })

  tcase(`R ${gate} (#3): a background gate command refused while halted is not counted as a report that may still arrive`, () => {
    const d = repo({cap: '15'})
    green(d, false)
    assert.equal(pre(d, cmd).code, 0) // run A, no id
    const anon0 = disk(d).runs.anon[gate]
    toEdge(d)
    assert.equal(pre(d, 'ls').code, 2) // halted
    assert.equal(ev(d, 'PreToolUse', 'Bash', {command: cmd, run_in_background: true}).code, 2)
    const anon1 = disk(d).runs.anon[gate]
    const post = ev(d, 'PostToolUseFailure', 'Bash', {command: cmd, run_in_background: true}, {error: 'blocked by a hook', is_interrupt: false})
    const anon2 = disk(d).runs.anon[gate]
    diag(`R ${gate}: anon before ${anon0}, after the refused background call ${anon1}, after its post (${post.code}) ${anon2}`)
    assert.equal(anon1, anon0, 'the refused background call adds no expected report')
    assert.equal(anon2, anon0, 'its post is matched to no run')
    // the foreground refusal while halted does count one (its post would be matched to no run either)
    assert.equal(pre(d, cmd).code, 2)
    assert.equal(disk(d).runs.anon[gate], anon0 + 1)
  })
}
}

// ================================================================ cases of gate-persist-rev7.test.ts (helpers: kitRunId)
{
const {BUILD, TEST, GATES, other, repo, pass, run, failsOf, decide, restart, tcase, note, refused, allowed, green, recover} = kitRunId(join(DIR, 'runid'))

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
}
