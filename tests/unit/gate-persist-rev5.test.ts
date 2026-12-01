// Interrupted retries and the run a result belongs to, the cases gate-persist-rev4.test.ts leaves open:
// K. a gate left unconfirmed (a result the kernel did not take, a background start, no exit status, a result of unknown
//    origin) stays unconfirmed when a retry of it is interrupted: an interrupt is no result, so it neither brings back the
//    earlier pass nor counts a failure, also after a restart and further interrupts. A result of the retry itself
//    decides: a pass confirms the gate, a failure keeps it refused and is counted once. An interrupt after a valid pass
//    with nothing pending leaves the pass as it was.
// L. which run an id-less result belongs to when an id-less post event without a start of its own arrives between runs.
// M. recovery after repeated id-less interrupts: `stopbar run` or a run with its own id confirms the gate again without
//    `init --force`; an id-less event delivered again counts no failure.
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
import {initKernel} from '../../dist/engine.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'
import {validateState} from '../../dist/store.js'
import {runGate} from '../../dist/run.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = join(ROOT, '.e2e-tmp', 'unit-gate-persist-rev5')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'
after(() => { rmSync(TMP, {recursive: true, force: true, maxRetries: 5}) })

type Gate = 'build' | 'test'
const GATES: [Gate, string][] = [['build', BUILD], ['test', TEST]]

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
const passEvent = (d: string, cmd: string, out = '', extra: object = {}) => event(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: out, stderr: '', interrupted: false}, ...extra})
const failEvent = (d: string, cmd: string, err = 'Command failed with exit code 1', extra: object = {}) => event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: err, is_interrupt: false, ...extra})
// `text`: another payload, so an id-less interrupt has a fingerprint the history does not hold
const interruptEvent = (d: string, cmd: string, extra: object = {}, text = '') => event(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: text ? `Interrupted by user (${text})` : 'Interrupted by user', is_interrupt: true, ...extra})
const pass = (d: string, cmd: string, out = '', extra: object = {}) => runEvent(passEvent(d, cmd, out, extra))
const fail = (d: string, cmd: string, err?: string, extra: object = {}) => runEvent(failEvent(d, cmd, err, extra))
const interrupt = (d: string, cmd: string, extra: object = {}, text = '') => runEvent(interruptEvent(d, cmd, extra, text))
let ids = 0
const withId = () => ({tool_use_id: `rev5-run-${ids++}`})
const client = (d: string, cmd: string, passed: boolean, text?: string, extra: object = {}) => {
  assert.equal(pre(d, cmd, extra).code, 0)
  return passed ? pass(d, cmd, text, extra) : fail(d, cmd, text, extra)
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
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
/** state.json read again from disk. */
const disk = (d: string) => JSON.parse(readFileSync(statePath(d), 'utf8'))
const kernelOf = (d: string) => disk(d).kernel.scalars as Record<string, number>
const failsOf = (d: string, gate: Gate) => kernelOf(d)[gate === 'build' ? 'buildFails' : 'testFails']
const okRevOf = (d: string, gate: Gate) => kernelOf(d)[gate === 'build' ? 'buildOkRev' : 'testsOkRev']
/** The open runs of state.json at the current revision and snapshot (what status, attest and the hooks read as unconfirmed). */
const openOnDisk = (d: string): Gate[] => { const s = disk(d), rev = s.kernel.scalars.treeRev; return (['build', 'test'] as const).filter((x) => s.runs?.[x] && s.runs[x].rev === rev && s.runs[x].snapshot === s.snapshot) }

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
  const msg = (out?.msg ?? '').split('\n').map((l) => l.slice(0, 140)).join(' / ')
  const k = v.kernel
  T?.diagnostic(`${label} | stopbar ${out?.code ?? '-'} | ${msg || '-'} | treeRev ${k.treeRev} buildOkRev ${k.buildOkRev} testsOkRev ${k.testsOkRev} unconfirmed [${v.unconfirmed}] testFails ${k.testFails} buildFails ${k.buildFails} spent ${k.spent}/${k.capNow} halted ${k.halted} | hook ${v.commit} git-hook ${v.gitHook} status ${v.statusJson}/${v.statusText} attest ${v.attest} Stop ${v.stop}${v.stopMsg ? ` (${v.stopMsg.slice(0, 60)})` : ''}`)
}
/** Refused by every decision; with stopGate=warn the Stop hook warns (exit 0 and a WARN) instead of blocking. */
function refused(v: Verdict, why: string, warn = false) {
  assert.equal(v.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(v.commit, 2, `${why}: PreToolUse git commit`)
  assert.equal(v.attest, false, `${why}: attest commitAllowedNow`)
  assert.equal(v.statusJson, false, `${why}: status --json commitAllowedNow`)
  assert.equal(v.statusText, false, `${why}: status text`)
  if (warn) { assert.equal(v.stop, 0, `${why}: Stop (warn)`); assert.match(v.stopMsg, /^WARN \(stopbar\)/, `${why}: Stop warns`) } else assert.equal(v.stop, 2, `${why}: Stop`)
}
function allowed(v: Verdict, why: string) {
  assert.equal(v.gitHook, 0, `${why}: git-hook pre-commit`)
  assert.equal(v.commit, 0, `${why}: PreToolUse git commit`)
  assert.equal(v.attest, true, `${why}: attest commitAllowedNow`)
  assert.equal(v.statusJson, true, `${why}: status --json commitAllowedNow`)
  assert.equal(v.statusText, true, `${why}: status text`)
  assert.equal(v.stop, 0, `${why}: Stop`); assert.equal(v.stopMsg, '', `${why}: Stop without a warning`)
  assert.deepEqual(v.unconfirmed, [], `${why}: unconfirmed`)
}
const green = (d: string, id = true) => {
  client(d, BUILD, true, undefined, id ? withId() : {}); client(d, TEST, true, undefined, id ? withId() : {})
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  if (!id) { assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0) }
  const k = kernelOf(d)
  assert.equal(k.buildOkRev, k.treeRev); assert.equal(k.testsOkRev, k.treeRev); assert.deepEqual(openOnDisk(d), [])
}
/** Spends the budget up to one call below the cap with cheap local shell calls (the session stays running). */
function toEdge(d: string) {
  const k = kernelOf(d)
  for (let i = k.spent; i < k.capNow - 1; i++) assert.equal(pre(d, 'ls').code, 0)
  const k2 = kernelOf(d)
  assert.equal(k2.spent, k2.capNow - 1); assert.equal(k2.halted, 0)
}

// ---------------------------------------------------------------- K: an interrupted retry of an unconfirmed gate
/** The ways a gate is left unconfirmed at the current revision while the kernel still holds its earlier pass. */
type Cause = 'halted' | 'budget' | 'background' | 'no-exit-status' | 'uncertain'
const CAUSES: Cause[] = ['halted', 'budget', 'background', 'no-exit-status', 'uncertain']
function unconfirm(d: string, gate: Gate, cmd: string, cause: Cause) {
  if (cause === 'halted' || cause === 'budget') {
    toEdge(d)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    if (cause === 'halted') assert.equal(pre(d, 'ls').code, 2) // another call reaches the cap: halted
    const out = fail(d, cmd, undefined, id) // not taken by the kernel
    assert.equal(out.code, 2)
    const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg)
  } else if (cause === 'background') {
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const out = ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-1'}, ...id})
    assert.equal(out.code, 2)
  } else if (cause === 'no-exit-status') {
    // a client whose post event says nothing about the exit status (an adapter that requires one)
    const id = withId()
    assert.equal(pre(d, cmd, id).code, 0)
    const out = ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: ''}, stopbar: {adapter: 'codex', rawKeys: [], requireExitCode: true}, ...id})
    assert.equal(out.code, 2)
  } else {
    // the pass of the green id-less run delivered again, without a start: a result of unknown origin
    const out = pass(d, cmd)
    assert.equal(out.code, 2)
  }
  assert.deepEqual(openOnDisk(d), [gate], `${cause}: unconfirmed on disk before the retry`)
  assert.equal(okRevOf(d, gate), kernelOf(d).treeRev, `${cause}: the kernel still holds the earlier pass`)
}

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
          T?.diagnostic(`K ${gate} ${cause}: second interrupted ${retry} retry | stopbar ${i2.code} | unconfirmed on disk [${openOnDisk(d)}]`)
          assert.deepEqual(openOnDisk(d), [gate], 'unconfirmed after a second interrupt')
          assert.equal(pre(d, 'git commit -m x').code, 2, 'PreToolUse commit after a second interrupt')
          assert.equal(failsOf(d, gate), fails0, 'two interrupts are no failure')
          // a failure of a retry with its own id is counted once and keeps the gate refused
          const f = client(d, cmd, false, undefined, withId())
          T?.diagnostic(`K ${gate} ${cause}: a failed retry with an id | stopbar ${f.code} | fails ${failsOf(d, gate)}`)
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

// ---------------------------------------------------------------- L: the run an id-less result belongs to (#3)
/** Logs the open run, the id-less starts that have not reported and the commit decision; returns that decision. */
function tracer(d: string, gate: Gate, name: string) {
  return (label: string, out: {code: number; msg?: string} | null) => {
    const s = disk(d), o = s.runs?.[gate]
    const commit = pre(d, 'git commit -m x').code
    T?.diagnostic(`L ${gate} ${name}: ${label} | stopbar ${out?.code ?? '-'} | open ${o ? `rev ${o.rev} via ${o.via}${o.ambiguous ? ' ambiguous' : ''}${o.unconfirmed ? ' unconfirmed' : ''}` : '-'} | anon ${s.runs?.anon?.[gate]} | treeRev ${s.kernel.scalars.treeRev} okRev ${okRevOf(d, gate)} | PreToolUse commit ${commit}`)
    return commit
  }
}
type Foreign = 'background refusal' | 'halted refusal' | 'unmarked'
for (const [gate, cmd] of GATES) {
  for (const kind of ['background refusal', 'halted refusal', 'unmarked'] as Foreign[]) {
    const boundary = kind === 'unmarked'
    tcase(`L ${gate}, ${kind} (#3): ${boundary ? 'boundary: an id-less post event without a start and without a mark shifts the pairing, so no id-less pass confirms the gate'
      : 'the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one'}`, () => {
      const d = repo(kind === 'halted refusal' ? {cap: '15'} : {})
      green(d, false)
      const trace = tracer(d, gate, kind)
      assert.equal(pre(d, cmd).code, 0) // run A at revision 2, no id
      trace('run A started', null)
      let foreign: {code: number; msg?: string}
      if (kind === 'unmarked') {
        // a post event without a start of its own and without a mark (no id, a new text): taken as the report of run A
        foreign = pass(d, cmd, `${gate} ok, a post event without a start`)
        trace('a post event without a start of its own', foreign)
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('the tree changed to revision 3', null)
      } else if (kind === 'halted refusal') {
        toEdge(d)
        assert.equal(pre(d, 'ls').code, 2) // the budget is reached: halted
        assert.equal(pre(d, cmd).code, 2) // the gate command is refused while halted
        foreign = fail(d, cmd, `${gate}: refused while halted`) // ... and reported all the same
        trace('the refused call reported while halted', foreign)
        const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg)
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('resumed, the tree changed to revision 3', null)
      } else {
        edit(d, 3)
        const og: Gate = gate === 'build' ? 'test' : 'build'
        assert.equal(run(d, og).code, 0)
        trace('the tree changed to revision 3', null)
        assert.equal(ev(d, 'PreToolUse', 'Bash', {command: cmd, run_in_background: true}).code, 2)
        foreign = ev(d, 'PostToolUseFailure', 'Bash', {command: cmd, run_in_background: true}, {error: 'blocked by a hook', is_interrupt: false})
        trace('the refused background call reported', foreign)
      }
      assert.equal(pre(d, cmd).code, 0) // run B, no id
      trace('run B started', null)
      const lateA = pass(d, cmd, `${gate} ok, run A late`)
      const commit = trace('the late pass of run A', lateA)
      if (boundary) {
        // boundary (decided by the PO in revision 6): without an id the late pass of run A cannot be told from the report
        // of run B, so it confirms nothing (gate-persist-rev6.test.ts)
        T?.diagnostic(`L ${gate} boundary: PreToolUse commit ${commit} after the late pass of run A`)
        assert.equal(commit, 2, 'boundary: the late pass of run A confirms nothing')
        assert.notEqual(okRevOf(d, gate), kernelOf(d).treeRev, 'boundary: revision 3 is not passed by the result of run A')
        assert.deepEqual(openOnDisk(d), [gate], 'boundary: run B stays unconfirmed')
      }
      else {
        assert.equal(commit, 2, 'the late pass of run A confirms nothing')
        refused(decide(d), 'the late pass of run A')
        const ownB = pass(d, cmd, `${gate} ok, run B`)
        assert.equal(trace('the pass of run B', ownB), 2, 'two id-less results for one waiting start')
      }
      const r = run(d, gate)
      trace('stopbar run', r)
      allowed(decide(d), 'recovery by stopbar run')
    })
  }
}

// ---------------------------------------------------------------- M: recovery after repeated id-less interrupts (#7)
for (const [gate, cmd] of GATES) {
  for (const by of ['stopbar run', 'run id'] as const) {
    tcase(`M ${gate} (#7): after repeated id-less interrupts ${by} confirms the gate without init --force; a repeated event counts no failure`, () => {
      const d = repo()
      green(d, false)
      // since 1.3.0, revision 7 (N3): an id-less failure is not counted, nor the same event delivered again by a new process
      const f = client(d, cmd, false, 'M failure')
      assert.equal(failsOf(d, gate), 0)
      const again = cli(d, ['hook'], JSON.stringify(failEvent(d, cmd, 'M failure')))
      T?.diagnostic(`M ${gate}: id-less failure ${f.code}, the same event again ${again.code}, fails ${failsOf(d, gate)}`)
      assert.equal(failsOf(d, gate), 0, 'a repeated event is no new failure')
      assert.equal(run(d, gate).code, 0)
      unconfirm(d, gate, cmd, 'uncertain')
      for (const text of ['', 'second', '']) { assert.equal(pre(d, cmd).code, 0); interrupt(d, cmd, {}, text) }
      let v = decide(d)
      note(`M ${gate}: three id-less interrupts`, null, v)
      assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'repeated id-less interrupts')
      assert.equal(failsOf(d, gate), 0, 'interrupts are no failures')
      const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, true, undefined, withId())
      v = decideCli(d)
      note(`M ${gate}: recovery by ${by} (new processes)`, r, v)
      allowed(v, `recovery by ${by}`)
      assert.ok(disk(d).runs?.seen?.[gate]?.length > 0, 'the id-less history is kept')
    })
  }
}

// ---------------------------------------------------------------- N: why the kernel did not take a result (beside rev4 G)
/** The event log entries of the gate's results, newest last. */
const resultEntries = (d: string, gate: Gate) => readFileSync(join(d, '.git', 'stopbar', 'events.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l) } catch { return {} } })
  .filter((e) => typeof e.source === 'string' && e.source.startsWith(gate === 'build' ? 'post:build' : 'post:fulltest'))
for (const [gate, cmd] of GATES) {
  for (const why of ['halted', 'budget'] as const) {
    tcase(`N ${gate}, ${why}: the state and the event log name the cause the kernel did not take the result`, () => {
      const d = repo({cap: '15'})
      green(d)
      toEdge(d)
      const id = withId()
      assert.equal(pre(d, cmd, id).code, 0)
      if (why === 'halted') assert.equal(pre(d, 'ls').code, 2)
      const k0 = kernelOf(d)
      // halted: the session stopped before the result (spent = cap); budget: the result itself would reach the cap
      assert.equal(k0.halted, why === 'halted' ? 1 : 0, 'halted before the result')
      const out = fail(d, cmd, undefined, id)
      const k1 = kernelOf(d), last = resultEntries(d, gate).at(-1)
      T?.diagnostic(`N ${gate} ${why}: stopbar ${out.code} | before: halted ${k0.halted} spent ${k0.spent}/${k0.capNow} | after: halted ${k1.halted} spent ${k1.spent}/${k1.capNow} | log notExecuted ${last?.notExecuted} unconfirmed ${last?.unconfirmed}`)
      assert.equal(last?.notExecuted, why, 'the event log names the cause')
      assert.equal(last?.unconfirmed, gate)
      assert.match(out.msg ?? '', why === 'halted' ? /the session is halted, so this result/ : /the session reached its budget, so this result/)
      assert.equal(k1.halted, 1); assert.equal(failsOf(d, gate), 0, 'not counted')
      assert.equal(k1.spent, why === 'halted' ? k0.spent : k0.spent + 1, 'a halted session pays nothing; the step at the budget pays up to the cap')
      assert.deepEqual(openOnDisk(d), [gate])
    })
  }

  tcase(`N ${gate}: a pass the kernel does not take at the revision of an earlier pass confirms nothing after resume`, () => {
    const d = repo({cap: '15'})
    green(d)
    const rev = kernelOf(d).treeRev
    assert.equal(okRevOf(d, gate), rev, 'the earlier pass at this revision')
    toEdge(d)
    const r = run(d, gate)
    T?.diagnostic(`N ${gate}: stopbar run at the budget edge: ${r.code} | ${String(r.msg).split('\n')[0]}`)
    assert.equal(r.code, 2, r.msg); assert.doesNotMatch(r.msg ?? '', /recorded as/)
    assert.equal(resultEntries(d, gate).at(-1)?.notExecuted, 'budget')
    const rs = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(rs.code, 0, rs.msg)
    const v = decideCli(d)
    note(`N ${gate}: after resume (new processes)`, r, v)
    assert.equal(v.kernel.treeRev, rev, 'the same revision')
    assert.equal(gate === 'build' ? v.kernel.buildOkRev : v.kernel.testsOkRev, rev, 'the kernel still holds the earlier pass')
    assert.deepEqual(v.unconfirmed, [gate]); refused(v, 'a pass not taken at the revision of an earlier pass')
  })
}

// ---------------------------------------------------------------- O: fixed sequences of the fuzzer model
type Step = Record<string, unknown>
async function sequence(name: string, actions: Step[], params = {maxRetries: 3, cap: 500, cost: 1}) {
  const dir = join(TMP, `seq-${name}`)
  const out = await wrapperTarget.execute({seed: 0, params, actions} as never, dir)
  T?.diagnostic(`O ${name}: ${JSON.stringify(out.ok ? {ok: true, steps: out.steps, cov: out.cov} : out)}`)
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  return out.ok ? out.cov : {}
}
test('O (#1): the model derives an interrupted retry of an unconfirmed gate from its inputs', async (t) => {
  T = t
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
  T = t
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

// ---------------------------------------------------------------- P: state.json without runs and runs of revisions 1-4 still read
// (kernel version 3; a state.json of 1.2.x is converted by `stopbar upgrade` with its runs: tests/unit/kernel-v3.test.ts)
test('P: a state without runs (1.2.x) and runs of revisions 1-4 read as before; `unconfirmed` is optional and only true', () => {
  const base = {version: 3, snapshot: 'a'.repeat(40), params: {maxRetries: 3, cap: 500}, kernel: initKernel({maxRetries: 3, cap: 500})}
  const run = {id: 'r1', rev: 1, snapshot: 'b'.repeat(40)}
  assert.ok(validateState(base), 'no runs (as 1.2.x wrote it)')
  assert.ok(validateState({...base, runs: {build: run, done: ['r0']}}), 'revision 1: {id, rev, snapshot}')
  assert.ok(validateState({...base, runs: {test: {...run, via: 'anon', ambiguous: true}, anon: {test: 1}, seen: {test: ['c'.repeat(32)]}}}), 'revisions 3-4')
  assert.ok(validateState({...base, runs: {build: {...run, via: 'uncertain'}, test: {...run, via: 'client', unconfirmed: true}}}), 'revision 5')
  assert.throws(() => validateState({...base, runs: {build: {...run, unconfirmed: false}}}), /unconfirmed/)
  assert.throws(() => validateState({...base, runs: {build: {...run, pending: true}}}), /runs\.build/)
})

// ---------------------------------------------------------------- Q, R: review findings of revision 5
for (const [gate, cmd] of GATES) {
  tcase(`Q ${gate} (#1): an id-less result during a run with an id marks that run, so its interrupt keeps the gate unconfirmed`, () => {
    const d = repo()
    green(d, false) // the history holds the pass event of the green id-less run
    const a = withId()
    assert.equal(pre(d, cmd, a).code, 0) // run A with an id, nothing pending
    const dup = pass(d, cmd) // the pass event of the green run delivered again, without an id
    T?.diagnostic(`Q ${gate}: id-less event during run A: stopbar ${dup.code} | open ${JSON.stringify(disk(d).runs?.[gate])}`)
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
    T?.diagnostic(`R ${gate}: anon before ${anon0}, after the refused background call ${anon1}, after its post (${post.code}) ${anon2}`)
    assert.equal(anon1, anon0, 'the refused background call adds no expected report')
    assert.equal(anon2, anon0, 'its post is matched to no run')
    // the foreground refusal while halted does count one (its post would be matched to no run either)
    assert.equal(pre(d, cmd).code, 2)
    assert.equal(disk(d).runs.anon[gate], anon0 + 1)
  })
}
