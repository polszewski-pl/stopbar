// The run an id-less result belongs to (revision 6, after gate-persist-rev5.test.ts L "unmarked"):
// S. an id-less result of the build or the full test suite cannot be bound to one tree: a post event without a start of
//    its own and without a mark shifts the pairing of every later id-less result, and the honest history (result of run
//    A, edit, start of run B, result of run B) gives the same events. Neither one waiting start nor a new response text
//    says which run reports, so an id-less pass leaves the gate unconfirmed, also after a restart, in both histories.
//    Recovery: `stopbar run build|test`, or a run with its own tool_use_id at the current tree.
// T. controls: runs with a tool_use_id and `stopbar run` record as before.
// U-Y (review of revision 6): an id-less failure without a start after an id-less pass is counted once; the late
//    failure of an earlier run is not counted for a newer one after a refused call (background, halted); id-less
//    failures and interrupts as before; the fuzzer model covers the id-less pass; the reset of a damaged state starts a
//    fresh id-less history.
// Z (review of freeze 2): an id-less failure without a start is counted once also after an id-less start reported in
//    the background or without an exit status. Boundary (orchestrator decision): the report of a gate call refused while
//    halted, when no id-less start waits, is counted once as a failure (counting a failure is safer than losing one).
// Decisions are read in this process (status text and JSON, attest, git hook, PreToolUse commit, Stop) and once per case
// by new processes (the CLI), as after a restart.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {attestation} from '../../dist/attest.js'
import {human, init} from '../../dist/commands.js'
import {gitHook} from '../../dist/githook.js'
import {runEvent} from '../../dist/hook.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import {runGate} from '../../dist/run.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev6')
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
const failEvent = (d: string, cmd: string, err: string) => event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: err, is_interrupt: false})
const fail = (d: string, cmd: string, err: string) => runEvent(failEvent(d, cmd, err))
const interrupt = (d: string, cmd: string) => ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Interrupted by user', is_interrupt: true})
let ids = 0
const withId = () => ({tool_use_id: `rev6-run-${ids++}`})
const client = (d: string, cmd: string, extra: object = {}, out = '') => { assert.equal(pre(d, cmd, extra).code, 0); return pass(d, cmd, out, extra) }
const run = (d: string, which: Gate) => runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)})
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
/** The open runs of state.json at the current revision and snapshot (what status, attest and the hooks read as unconfirmed). */
const openOnDisk = (d: string): Gate[] => { const s = disk(d), rev = s.kernel.scalars.treeRev; return (['build', 'test'] as const).filter((x) => s.runs?.[x] && s.runs[x].rev === rev && s.runs[x].snapshot === s.snapshot) }
/** Spends the budget up to one call below the cap with cheap local shell calls (the session stays running). */
function toEdge(d: string) {
  const k = kernelOf(d)
  for (let i = k.spent; i < k.capNow - 1; i++) assert.equal(pre(d, 'ls').code, 0)
  const k2 = kernelOf(d)
  assert.equal(k2.spent, k2.capNow - 1); assert.equal(k2.halted, 0)
}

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
/** The same decisions by new processes (the CLI), as after a restart. */
function decideCli(d: string): Verdict {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).msg)
  const text = cli(d, ['status', '--repo', d]).msg
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).msg).gates
  const gh = cli(d, ['git-hook', 'pre-commit', '--repo', d]).code
  const commit = cli(d, ['hook'], JSON.stringify(event(d, 'PreToolUse', 'Bash', {command: 'git commit -m x'}))).code
  const stop = cli(d, ['hook'], JSON.stringify(event(d, 'Stop', '', {})))
  return {statusJson: st.commitAllowedNow, statusText: /commit +allowed/.test(text), attest: at.commitAllowedNow, gitHook: gh, commit, stop: stop.code, stopMsg: stop.msg,
    unconfirmed: st.unconfirmed.map((u: {gate: string}) => u.gate), kernel: st.kernel}
}
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
function note(label: string, out: {code: number; msg?: string} | null, v: Verdict) {
  const msg = (out?.msg ?? '').split('\n').map((l) => l.slice(0, 160)).join(' / ')
  const k = v.kernel
  T?.diagnostic(`${label} | stopbar ${out?.code ?? '-'} | ${msg || '-'} | treeRev ${k.treeRev} buildOkRev ${k.buildOkRev} testsOkRev ${k.testsOkRev} unconfirmed [${v.unconfirmed}] buildFails ${k.buildFails} testFails ${k.testFails} spent ${k.spent}/${k.capNow} | hook ${v.commit} git-hook ${v.gitHook} status ${v.statusJson}/${v.statusText} attest ${v.attest} Stop ${v.stop}${v.stopMsg ? ` (${v.stopMsg.slice(0, 60)})` : ''}`)
}
/** Refused by every decision; with stopGate=warn the Stop hook warns (exit 0 and a WARN) instead of blocking. `un`: the
 *  gates expected unconfirmed ([] for a gate made red by a counted failure). */
function refused(v: Verdict, gate: Gate, why: string, warn = false, un: Gate[] = [gate]) {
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
  assert.equal(k.buildOkRev, k.treeRev); assert.equal(k.testsOkRev, k.treeRev); assert.deepEqual(openOnDisk(d), [])
}
type Recovery = 'stopbar run' | 'run id'
function recover(d: string, gate: Gate, cmd: string, by: Recovery, label: string) {
  const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, withId(), `${gate} ok, with an id`)
  const v = decide(d)
  note(`${label}: recovery by ${by}`, r, v)
  assert.equal(r.code, 0, r.msg)
  allowed(v, `recovery by ${by}`)
  assert.equal(okRevOf(d, gate), kernelOf(d).treeRev)
}

// ---------------------------------------------------------------- S: id-less results cannot be bound to a tree
for (const [gate, cmd] of GATES) {
  for (const [by, warn] of [['stopbar run', false], ['run id', false], ['stopbar run', true]] as [Recovery, boolean][]) {
    tcase(`S ${gate}, L unmarked${warn ? ', stopGate=warn' : ''}, recovery by ${by}: the late id-less pass of run A does not confirm run B at a newer tree`, () => {
      const d = repo(warn ? {'stop-gate': 'warn'} : {})
      green(d)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      // a post event without a start of its own and without a mark (no id, a new text): it cannot be told from the report
      // of run A
      const foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
      T?.diagnostic(`S ${gate}: the post event without a start | stopbar ${foreign.code} | open on disk [${openOnDisk(d)}]`)
      edit(d, 3)
      assert.equal(run(d, other(gate)).code, 0) // the other gate passes revision 3
      assert.equal(pre(d, cmd).code, 0) // run B at revision 3, no id
      const lateA = pass(d, cmd, `${gate} ok, run A late`)
      let v = decide(d)
      note(`S ${gate}: the late pass of run A`, lateA, v)
      assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'revision 3 is not passed by an id-less result')
      refused(v, gate, 'the late id-less pass of run A', warn)
      v = decideCli(d)
      note(`S ${gate}: read by new processes (restart)`, null, v)
      refused(v, gate, 'after a restart', warn)
      recover(d, gate, cmd, by, `S ${gate}`)
    })
  }

  tcase(`S ${gate}, honest history with the same events: the id-less pass of run B leaves the gate unconfirmed`, () => {
    const d = repo()
    green(d)
    client(d, cmd, {}, `${gate} ok, run A`) // run A at revision 2 and its report, no id
    edit(d, 3)
    assert.equal(run(d, other(gate)).code, 0)
    const b = client(d, cmd, {}, `${gate} ok, run B`) // run B at revision 3 and its report, no id
    let v = decide(d)
    note(`S ${gate} honest: the pass of run B`, b, v)
    refused(v, gate, 'an id-less pass, honest history')
    v = decideCli(d)
    note(`S ${gate} honest: read by new processes (restart)`, null, v)
    refused(v, gate, 'honest history after a restart')
    recover(d, gate, cmd, 'run id', `S ${gate} honest`)
  })

  tcase(`S ${gate}, one tree: a post event without a start while id-less run A waits does not confirm the gate`, () => {
    const d = repo()
    green(d)
    assert.equal(pre(d, cmd).code, 0) // run A, no id, at the revision of the green runs
    const foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
    let v = decide(d)
    note(`S ${gate} one tree: the post event without a start`, foreign, v)
    refused(v, gate, 'an id-less pass while run A waits')
    // the NOTE names the reason and the recovery
    assert.equal(foreign.code, 2)
    assert.match(foreign.msg ?? '', /no run id, so a passing result cannot be bound to the run and the tree it reports/)
    assert.match(foreign.msg ?? '', new RegExp(`run ${gate}\``))
    const ownA = pass(d, cmd, `${gate} ok, run A`)
    v = decideCli(d)
    note(`S ${gate} one tree: the pass of run A, read by new processes`, ownA, v)
    refused(v, gate, 'a second id-less pass, after a restart')
    recover(d, gate, cmd, 'stopbar run', `S ${gate} one tree`)
  })
}

// ---------------------------------------------------------------- T: runs with an id and `stopbar run` record as before
for (const [gate, cmd] of GATES) {
  tcase(`T ${gate} (control): runs with their own ids at a newer tree confirm the gate; a late result of an older id does not`, () => {
    const d = repo()
    green(d)
    const a = withId()
    assert.equal(pre(d, cmd, a).code, 0) // run A at revision 2
    edit(d, 3)
    assert.equal(run(d, other(gate)).code, 0)
    const b = withId()
    assert.equal(pre(d, cmd, b).code, 0) // run B at revision 3
    const lateA = pass(d, cmd, `${gate} ok, run A late`, a)
    let v = decide(d)
    note(`T ${gate}: the late pass of run A (id)`, lateA, v)
    assert.equal(v.commit, 2, 'the late pass of run A confirms nothing'); assert.deepEqual(openOnDisk(d), [gate])
    const ownB = pass(d, cmd, `${gate} ok, run B`, b)
    v = decideCli(d)
    note(`T ${gate}: the pass of run B (id), read by new processes`, ownB, v)
    allowed(v, 'the pass of run B with its own id')
  })
}

// ---------------------------------------------------------------- U: an id-less failure after an id-less pass
for (const [gate, cmd] of GATES) {
  tcase(`U ${gate} (review r6): an id-less failure without a start after an id-less pass is counted once and allows no commit`, () => {
    const d = repo()
    green(d)
    const f0 = failsOf(d, gate)
    assert.equal(pre(d, cmd).code, 0) // run A, no id
    const p = pass(d, cmd, `${gate} ok, run A`) // its id-less pass confirms nothing
    assert.equal(p.code, 2)
    const fe = failEvent(d, cmd, `${gate} exit 1, a failure without a start`)
    const f = runEvent(fe)
    let v = decide(d)
    note(`U ${gate}: an id-less failure without a start`, f, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'the failure is counted')
    assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'the gate is red')
    refused(v, gate, 'a counted id-less failure', false, [])
    // the same event delivered again by a new process: counted once
    const again = cli(d, ['hook'], JSON.stringify(fe))
    v = decideCli(d)
    note(`U ${gate}: the same failure again, read by new processes`, again, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'counted once')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `U ${gate}`)
    assert.equal(failsOf(d, gate), 0)
  })
}

// ---------------------------------------------------------------- V: L with a refused call and a late failure (#3)
for (const [gate, cmd] of GATES) {
  for (const kind of ['background refusal', 'halted refusal'] as const) {
    tcase(`V ${gate}, ${kind} (review r6): the late id-less failure of run A is not counted for run B`, () => {
      const d = repo(kind === 'halted refusal' ? {cap: '15'} : {})
      green(d)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      if (kind === 'halted refusal') {
        toEdge(d)
        assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
        assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted: one more id-less report may come
        fail(d, cmd, `${gate}: refused while halted`) // ... and its report
        const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg)
        edit(d, 3)
        assert.equal(run(d, other(gate)).code, 0)
      } else {
        edit(d, 3)
        assert.equal(run(d, other(gate)).code, 0)
        assert.equal(ev(d, 'PreToolUse', 'Bash', {command: cmd, run_in_background: true}).code, 2)
        // the report of the refused background call: matched to no run, so run A still waits
        ev(d, 'PostToolUseFailure', 'Bash', {command: cmd, run_in_background: true}, {error: 'blocked by a hook', is_interrupt: false})
      }
      assert.equal(pre(d, cmd).code, 0) // run B at revision 3, no id
      const f0 = failsOf(d, gate)
      const lateA = fail(d, cmd, `${gate} exit 1, run A late`)
      let v = decide(d)
      note(`V ${gate} ${kind}: the late failure of run A`, lateA, v)
      assert.equal(failsOf(d, gate), f0, 'the late failure of run A is not counted for run B')
      refused(v, gate, 'the late failure of run A')
      v = decideCli(d)
      note(`V ${gate} ${kind}: read by new processes`, null, v)
      refused(v, gate, 'after a restart')
      recover(d, gate, cmd, 'stopbar run', `V ${gate} ${kind}`)
    })
  }
}

// ---------------------------------------------------------------- W: id-less failures and interrupts as before
for (const [gate, cmd] of GATES) {
  tcase(`W ${gate} (control): an id-less failure after its own start is counted once; an interrupt after an id-less pass keeps the gate unconfirmed`, () => {
    const d = repo()
    green(d)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate} exit 1, with its own start`)
    assert.equal(pre(d, cmd).code, 0)
    runEvent(fe)
    assert.equal(failsOf(d, gate), f0 + 1, 'counted')
    cli(d, ['hook'], JSON.stringify(fe)) // delivered again by a new process
    assert.equal(failsOf(d, gate), f0 + 1, 'counted once')
    refused(decide(d), gate, 'a counted id-less failure, then the same event again')
    assert.equal(run(d, gate).code, 0) // green again
    assert.equal(pre(d, cmd).code, 0); pass(d, cmd, `${gate} ok, W`) // an id-less pass: unconfirmed
    assert.equal(pre(d, cmd).code, 0)
    const i = interrupt(d, cmd) // an interrupted id-less retry
    const v = decideCli(d)
    note(`W ${gate}: an interrupted id-less retry after an id-less pass, read by new processes`, i, v)
    refused(v, gate, 'an interrupt after an id-less pass')
    assert.equal(failsOf(d, gate), 0, 'an interrupt is no failure')
    recover(d, gate, cmd, 'run id', `W ${gate}`)
  })
}

// ---------------------------------------------------------------- X: the fuzzer model covers the id-less pass
test('X (#3): the model derives an id-less pass that confirms nothing (anonPassUnconfirmed)', async (t) => {
  T = t
  const actions = [
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', out: 'x1'}, {t: 'commit', heredoc: false, msg: 'x1'}, {t: 'stop', active: false},
    {t: 'build', outcome: 'pass', out: 'x2'}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'x2'},
    {t: 'build', outcome: 'pass', id: true}, {t: 'commit', heredoc: true, msg: 'x3'},
  ]
  const out = await wrapperTarget.execute({seed: 0, params: {maxRetries: 3, cap: 500, cost: 1}, actions} as never, join(TMP, 'seq-x'))
  T.diagnostic(`X: ${JSON.stringify(out.ok ? {ok: true, steps: out.steps, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  const cov: Record<string, number> = out.ok ? out.cov : {}
  assert.ok((cov.anonPassUnconfirmed ?? 0) >= 2, 'id-less passes that confirm nothing are covered')
  assert.ok((cov.commitBlocked ?? 0) >= 2 && (cov.commitAllowed ?? 0) >= 1)
})

// ---------------------------------------------------------------- Y: stopbar reset and the id-less history (#7)
for (const [gate, cmd] of GATES) {
  tcase(`Y ${gate} (#7): the reset of a damaged state starts a fresh id-less history; the reset of a valid state keeps it`, () => {
    for (const damaged of [false, true]) {
      const d = repo()
      green(d)
      const fe = failEvent(d, cmd, `${gate} exit 1, before the reset`)
      assert.equal(pre(d, cmd).code, 0)
      runEvent(fe)
      assert.equal(failsOf(d, gate), 1)
      if (damaged) writeFileSync(statePath(d), '{"version": 2')
      const r = cli(d, ['reset', '--repo', d])
      assert.equal(r.code, 0, r.msg)
      assert.equal(failsOf(d, gate), 0, 'a fresh kernel')
      assert.equal(pre(d, cmd).code, 0)
      const out = runEvent(fe) // the same failure event after the reset, after a new start
      T?.diagnostic(`Y ${gate} ${damaged ? 'damaged' : 'valid'} state: the same failure after the reset | stopbar ${out.code} | fails ${failsOf(d, gate)} | seen ${disk(d).runs?.seen?.[gate]?.length ?? 0}`)
      assert.equal(failsOf(d, gate), damaged ? 1 : 0, damaged ? 'a fresh history: the failure is counted' : 'the kept history: an event delivered again is not counted')
      assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
      allowed(decide(d), `after the reset of a ${damaged ? 'damaged' : 'valid'} state`)
    }
  })
}

// ---------------------------------------------------------------- Z: review of freeze 2
for (const [gate, cmd] of GATES) {
  for (const how of ['background', 'no exit status'] as const) {
    tcase(`Z ${gate}, ${how} (review r6): after an id-less start reported ${how === 'background' ? 'in the background' : 'without an exit status'}, an id-less failure without a start is counted once`, () => {
      const d = repo()
      green(d)
      const f0 = failsOf(d, gate)
      assert.equal(pre(d, cmd).code, 0) // run A, no id
      const p = how === 'background'
        ? ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-z'}})
        : ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: ''}, stopbar: {adapter: 'codex', rawKeys: [], requireExitCode: true}})
      T?.diagnostic(`Z ${gate} ${how}: the report of run A | stopbar ${p.code} | ${(p.msg ?? '').slice(0, 200)}`)
      assert.equal(p.code, 2)
      assert.match(p.msg ?? '', /Until a run with a known exit status reports, the (build|test) gate stays unconfirmed/)
      assert.deepEqual(openOnDisk(d), [gate])
      const fe = failEvent(d, cmd, `${gate} exit 1, ${how}, a failure without a start`)
      const f = runEvent(fe)
      assert.equal(failsOf(d, gate), f0 + 1, 'the failure is counted')
      refused(decide(d), gate, 'a counted failure', false, [])
      const again = cli(d, ['hook'], JSON.stringify(fe)) // the same event again, a new process
      const v = decideCli(d)
      note(`Z ${gate} ${how}: the failure (${f.code}) and the same event again (${again.code}), read by new processes`, f, v)
      assert.equal(failsOf(d, gate), f0 + 1, 'counted once')
      refused(v, gate, 'after a restart')
      recover(d, gate, cmd, 'stopbar run', `Z ${gate} ${how}`)
    })
  }

  tcase(`Z ${gate}, halted refusal (review r6): the report of a gate call refused while halted is counted once (boundary), also after an id-less pass`, () => {
    const d = repo({cap: '15'})
    green(d)
    assert.equal(pre(d, cmd).code, 0)
    pass(d, cmd, `${gate} ok, run A`) // an id-less pass: no id-less start waits now
    toEdge(d)
    assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
    assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate}: refused while halted`)
    const rep = runEvent(fe) // the report of the refused call, after resume
    let v = decide(d)
    note(`Z ${gate} halted: the report of the refused call`, rep, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'boundary: the report of a refused call is counted as a failure')
    assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'the gate is red')
    refused(v, gate, 'the report of a refused call', false, [])
    cli(d, ['hook'], JSON.stringify(fe)) // the same event again, a new process
    v = decideCli(d)
    note(`Z ${gate} halted: the same report again, read by new processes`, null, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'counted once')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `Z ${gate} halted`)
  })

  tcase(`Z ${gate}, halted refusal without a post event (review r6, regression): a later id-less failure without a start is counted once`, () => {
    const d = repo({cap: '15'})
    green(d)
    toEdge(d)
    assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
    assert.equal(pre(d, cmd).code, 2) // refused while halted; the client sends no post event for it
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const f0 = failsOf(d, gate)
    const fe = failEvent(d, cmd, `${gate} exit 1, a failure without a start`)
    const f = runEvent(fe)
    let v = decide(d)
    note(`Z ${gate} regression: a failure without a start after the refused call`, f, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'the failure is counted')
    assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'the gate is not passed')
    refused(v, gate, 'a failure without a start after a refused call', false, [])
    cli(d, ['hook'], JSON.stringify(fe)) // the same event again, a new process
    v = decideCli(d)
    note(`Z ${gate} regression: the same failure again, read by new processes`, null, v)
    assert.equal(failsOf(d, gate), f0 + 1, 'counted once')
    refused(v, gate, 'after a restart')
    recover(d, gate, cmd, 'stopbar run', `Z ${gate} regression`)
  })
}
