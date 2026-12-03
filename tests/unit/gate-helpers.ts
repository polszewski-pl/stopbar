// Helpers of the gate tests (tests/unit/gate-*.test.ts). Each kit holds the helpers of one family of cases, as they were
// written for it: the cases keep their own setup, events and verdict checks. A kit works in the directory it is given.
// The CLI calls of a kit (`stopbar status`, `attest`, `git-hook`, `hook`, `resume`, `reset`) run in this process
// (cliInProcess): each reads state.json and events.jsonl again from disk, as a new process does. cli-contract.test.ts
// compares cliInProcess with the real process on every surface it emulates.
import assert from 'node:assert/strict'
import cp, {execFileSync, spawnSync} from 'node:child_process'
import fs, {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {fileURLToPath} from 'node:url'
import {handle} from '../../dist/adapters/index.js'
import {attest, attestation} from '../../dist/attest.js'
import {human, init} from '../../dist/commands.js'
import {gitHook} from '../../dist/githook.js'
import {failMsg, runEvent} from '../../dist/hook.js'
import * as RUN from '../../dist/run.js'
import {runGate} from '../../dist/run.js'
import {MAX_DONE_RUNS, validateState} from '../../dist/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export type Gate = 'build' | 'test'
export type Recovery = 'stopbar run' | 'run id'
/** The ways a gate is left unconfirmed at the current revision while the kernel still holds its earlier pass. */
export type Cause = 'halted' | 'budget' | 'background' | 'no-exit-status' | 'uncertain'

const VALUE_FLAGS = new Set(['repo', 'extra', 'adapter', 'format', 'rev', 'reason'])
/** `stopbar <args>` with `input` on stdin, in this process, as src/cli.ts runs it: the same function per command, its
 *  message on stdout (exit 0) or stderr (else), an exception as exit 2 with its FAIL-CLOSED message. Only the commands the
 *  gate tests call: hook [--adapter <name>], status [--json], attest [--format], git-hook <name>, resume, reset. */
export function cliInProcess(args: string[], input?: string): {code: number; stdout: string; stderr: string} {
  const [cmd, ...rest] = args
  const o: Record<string, string> = {}, pos: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('--')) { pos.push(a); continue }
    const name = a.slice(2)
    o[name] = VALUE_FLAGS.has(name) && i + 1 < rest.length ? rest[++i] : ''
  }
  const opts = {get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)}
  const known = ['hook', 'attest', 'git-hook', 'status', 'resume', 'reset']
  if (!known.includes(cmd)) throw new Error(`cliInProcess: no emulation of \`stopbar ${cmd}\``)
  try {
    if (cmd === 'hook') { const r = handle(input ?? '', o.adapter ?? 'auto'); return {code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? ''} }
    const r = cmd === 'attest' ? attest({repo: o.repo, format: o.format}) : cmd === 'git-hook' ? gitHook(pos[0] ?? '', opts) : human(cmd, opts)
    const text = r.msg ? r.msg + '\n' : ''
    return {code: r.code, stdout: r.code === 0 ? text : '', stderr: r.code === 0 ? '' : text}
  } catch (e) {
    return {code: 2, stdout: '', stderr: failMsg(e) + '\n'}
  }
}

// ---------------------------------------------------------------- kitFaults: a gate result on disk under injected faults (the tree sync, the state write, the event log) (from gate-persist.test.ts)
// A counted build or full test run and its result on disk (1.3.0). The result of a gate run, and the counter of failed
// runs, must survive an error in a later operation of the same hook call (tree sync, event log), and a result whose
// write failed must not leave an older pass able to allow a commit. Faults are injected here only: the builtin fs and
// child_process functions are replaced for one call (module.syncBuiltinESMExports), never through a product switch.
// Every verdict is read again from disk through the CLI in this process (`stopbar status --json`, `attest`, `git-hook pre-commit`,
// `hook`), as after a restart.
export function kitFaults(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_MARK names a file it appends to (did it run?); GATE_NESTED is a hook
// payload it sends to the CLI while it runs (a second run of the gate started by the agent's client meanwhile)
const GATE = `import {appendFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
if (process.env.GATE_MARK) appendFileSync(process.env.GATE_MARK, process.argv[2] + '\\n')
if (process.env.GATE_NESTED) spawnSync(process.execPath, [process.env.GATE_CLI, 'hook'], {input: process.env.GATE_NESTED, encoding: 'utf8'})
process.exit(Number(process.env.GATE_EXIT ?? 0))
`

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
  // an uncommitted change, counted, so that Stop has something to judge
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  return d
}
const ev = (d: string, event: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: event, tool_name: tool, tool_input: input, cwd: d, ...extra})
const pre = (d: string, cmd: string, extra: object = {}) => ev(d, 'PreToolUse', 'Bash', {command: cmd}, extra)
const pass = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false}, ...extra})
const fail = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Command failed with exit code 1', is_interrupt: false, ...extra})
/** The agent runs a gate through its client: PreToolUse, then the post event. */
const gate = (d: string, cmd: string, ok: boolean, extra: object = {}) => { assert.equal(pre(d, cmd, extra).code, 0); return ok ? pass(d, cmd, extra) : fail(d, cmd, extra) }
function green(d: string) {
  gate(d, BUILD, true); gate(d, TEST, true)
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  const f = fresh(d)
  assert.ok(f.allowed, `green setup: ${JSON.stringify(f)}`)
  return f
}
const run = (d: string, which: 'build' | 'test', env: Record<string, string> = {}) => {
  const keep = {...process.env}
  Object.assign(process.env, env)
  try { return runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)}) } finally { for (const k of Object.keys(env)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k] } }
}

// ---------------------------------------------------------------- fresh reads (the CLI in this process: each call reads state.json again; tests/unit/cli-contract.test.ts compares it with the process)
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, out: r.stdout + r.stderr}
}
function fresh(d: string) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).out)
  const text = cli(d, ['status', '--repo', d]).out
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).out)
  const k = st.kernel
  // decisions last: they take a COMMIT step
  const gitHook = cli(d, ['git-hook', 'pre-commit', '--repo', d])
  const commit = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, cwd: d}))
  return {k, st, text, at: at.gates, gitHook: gitHook.code, commitCode: commit.code, commitMsg: commit.out,
    build: k.buildOkRev === k.treeRev, tests: k.testsOkRev === k.treeRev, allowed: gitHook.code === 0 && commit.code === 0 && at.gates.commitAllowedNow === true}
}
// one evidence line per checked outcome (shown by the spec and tap reporters): exit code of the gate process, exit code
// of the Stopbar call, its message, the gates and the commit decisions as the CLI reads them in this process
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
function note(label: string, proc: number, out: {code: number; msg?: string}, f: ReturnType<typeof fresh>) {
  const un = (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate).join(',')
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 120)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${un}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails} | git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status. */
function refused(f: ReturnType<typeof fresh>, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}

// ---------------------------------------------------------------- injected faults (this process only, one call)
type Fault = 'state-write' | 'sync' | 'timing'
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** Runs f with one kind of fault. `armed` decides per call (so a fault can start after the gate command finished). */
// the CommonJS objects behind the builtin modules, as writable records (the ESM bindings follow after a sync)
type Fn = (...a: unknown[]) => unknown
const FS = fs as unknown as Record<'renameSync' | 'writeSync' | 'readFileSync', Fn>
const CP = cp as unknown as Record<'execFileSync' | 'spawnSync', Fn>
function withFault<T>(kind: Fault, f: () => T, armed: () => boolean = () => true): T {
  const orig = {renameSync: FS.renameSync, writeSync: FS.writeSync, readFileSync: FS.readFileSync, execFileSync: CP.execFileSync}
  if (kind === 'state-write') {
    FS.renameSync = (...a) => { if (basename(String(a[1])) === 'state.json' && armed()) throw io('rename state.json'); return orig.renameSync(...a) }
  } else if (kind === 'timing') {
    FS.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes('"source":"hook-timing"') && armed()) throw io('append hook-timing'); return orig.writeSync(...a) }
  } else {
    // since 1.3.0 an unchanged tree is read without git (snapshot.watch.json): without the watch every sync runs
    // `git add -A` as before, so the fault and the call count of `armed` stay as they were
    FS.readFileSync = (...a) => { if (basename(String(a[0])) === 'snapshot.watch.json') throw Object.assign(new Error('injected fault: no snapshot watch'), {code: 'ENOENT'}); return orig.readFileSync(...a) }
    CP.execFileSync = (...a) => {
      const args = Array.isArray(a[1]) ? a[1] as unknown[] : []
      if (a[0] === 'git' && args.includes('add') && args.includes('-A') && armed()) throw io('git add -A on the private index')
      return orig.execFileSync(...a)
    }
  }
  syncBuiltinESMExports()
  try { return f() } finally { FS.renameSync = orig.renameSync; FS.writeSync = orig.writeSync; FS.readFileSync = orig.readFileSync; CP.execFileSync = orig.execFileSync; syncBuiltinESMExports() }
}
/** A fault that starts once the gate command of `stopbar run` has finished (its spawnSync returned). */
function afterGate<T>(kind: Fault, f: () => T): T {
  let done = false
  const orig = CP.spawnSync
  CP.spawnSync = (...a) => { const r = orig(...a); done = true; return r }
  syncBuiltinESMExports()
  try { return withFault(kind, f, () => done) } finally { CP.spawnSync = orig; syncBuiltinESMExports() }
}
/** A fault from the n-th matching call on (n = 1: the first). */
const nth = (k: number) => { let i = 0; return () => ++i >= k }
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, opts, repo, ev, pre, pass, fail, gate, green, run, cli, fresh, tcase, note, refused, io, FS, CP, withFault, afterGate, nth, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitMatch: results bound to their run, the exit status, the saved result and the tree (from gate-persist-rev2.test.ts)
// A counted build or full test run and its result on disk (1.3.0), the cases gate-persist.test.ts leaves open:
// A. a result is bound to its run also when runs overlap, an event is delivered again or comes late (no tool_use_id, an
//    id that left the bounded history of closed runs, a client result during or after `stopbar run`);
// B. a post event of an open run without the required exit status, or the confirmation of a background launch only,
//    keeps the gate unconfirmed;
// C. `stopbar run` tells a saved result apart from an error of the event entry written after it;
// D. status and attest allow a commit only for the working tree the saved pass belongs to.
// Faults are injected here only (builtin fs and child_process functions replaced for one call). Every verdict is read
// again through the CLI in this process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a restart.
export function kitMatch(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_MARK names a file it appends to; GATE_NESTED is a hook payload it sends
// to the CLI while it runs (an event of the agent's client that arrives during `stopbar run`)
const GATE = `import {appendFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
if (process.env.GATE_MARK) appendFileSync(process.env.GATE_MARK, process.argv[2] + '\\n')
if (process.env.GATE_NESTED) spawnSync(process.execPath, [process.env.GATE_CLI, 'hook'], {input: process.env.GATE_NESTED, encoding: 'utf8'})
process.exit(Number(process.env.GATE_EXIT ?? 0))
`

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
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
  return d
}
const ev = (d: string, event: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: event, tool_name: tool, tool_input: input, cwd: d, ...extra})
const pre = (d: string, cmd: string, extra: object = {}) => ev(d, 'PreToolUse', 'Bash', {command: cmd}, extra)
const pass = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_response: {stdout: '', stderr: '', interrupted: false}, ...extra})
const fail = (d: string, cmd: string, extra: object = {}) => ev(d, 'PostToolUseFailure', 'Bash', {command: cmd}, {error: 'Command failed with exit code 1', is_interrupt: false, ...extra})
const gate = (d: string, cmd: string, ok: boolean, extra: object = {}) => { assert.equal(pre(d, cmd, extra).code, 0); return ok ? pass(d, cmd, extra) : fail(d, cmd, extra) }
function green(d: string) {
  gate(d, BUILD, true); gate(d, TEST, true)
  // since revision 6 an id-less pass confirms nothing: `stopbar run` confirms the gates; the id-less events stay in the history
  assert.equal(run(d, 'build').code, 0); assert.equal(run(d, 'test').code, 0)
  const f = fresh(d)
  assert.ok(f.allowed, `green setup: ${JSON.stringify(f.at)}`)
  return f
}
const run = (d: string, which: 'build' | 'test', env: Record<string, string> = {}) => {
  const keep = {...process.env}
  Object.assign(process.env, env)
  try { return runGate(which, {get: (k: string) => (k === 'repo' ? d : undefined)}) } finally { for (const k of Object.keys(env)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k] } }
}
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, out: r.stdout + r.stderr}
}
/** The state as the CLI reads it in this process; the commit decisions last (they take a COMMIT step). */
function fresh(d: string) {
  const st = JSON.parse(cli(d, ['status', '--json', '--repo', d]).out)
  const text = cli(d, ['status', '--repo', d]).out
  const at = JSON.parse(cli(d, ['attest', '--repo', d]).out)
  const k = st.kernel
  const gitHook = cli(d, ['git-hook', 'pre-commit', '--repo', d])
  const commit = cli(d, ['hook'], JSON.stringify({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, cwd: d}))
  return {k, st, text, at: at.gates, gitHook: gitHook.code, commitCode: commit.code, commitMsg: commit.out,
    build: k.buildOkRev === k.treeRev, tests: k.testsOkRev === k.treeRev, allowed: gitHook.code === 0 && commit.code === 0 && at.gates.commitAllowedNow === true}
}
const unconfirmed = (f: ReturnType<typeof fresh>) => (f.st.unconfirmed ?? []).map((u: {gate: string}) => u.gate)
let T: TestContext | undefined
const tcase = (name: string, fn: () => void) => test(name, (t) => { T = t; fn() })
/** One evidence line: exit code of the gate process, exit code of the Stopbar call, its message, the gates and the commit
 *  decisions as the CLI reads them in this process. */
function note(label: string, proc: number, out: {code: number; msg?: string}, f: ReturnType<typeof fresh>) {
  const msg = (out.msg ?? '').split('\n').map((l) => l.slice(0, 140)).join(' / ')
  T?.diagnostic(`${label} | process ${proc} | stopbar ${out.code} | ${msg || '-'} | build ${f.at.build ? 'ok' : 'no'}, tests ${f.at.fullTests ? 'ok' : 'no'}, unconfirmed [${unconfirmed(f)}], testFails ${f.k.testFails}, buildFails ${f.k.buildFails} | status ${f.st.commitAllowedNow}, attest ${f.at.commitAllowedNow}, git-hook ${f.gitHook}, PreToolUse commit ${f.commitCode}`)
}
/** Refused everywhere: native git hook, PreToolUse, attest and status (text and JSON). */
function refused(f: ReturnType<typeof fresh>, why: string) {
  assert.equal(f.gitHook, 1, `${why}: git-hook pre-commit`)
  assert.equal(f.commitCode, 2, `${why}: PreToolUse git commit`)
  assert.equal(f.at.commitAllowedNow, false, `${why}: attest commitAllowedNow`)
  assert.equal(f.st.commitAllowedNow, false, `${why}: status --json commitAllowedNow`)
  assert.match(f.text, /commit +blocked/, `${why}: status text`)
}

// ---------------------------------------------------------------- injected faults (this process only)
type Fn = (...a: unknown[]) => unknown
const FS = fs as unknown as Record<'writeSync' | 'readFileSync', Fn>
const CP = cp as unknown as Record<'execFileSync', Fn>
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** The event entry of a gate result (written right after the state that holds the result) cannot be appended. */
function withResultEntryFault<T>(f: () => T): T {
  const orig = FS.writeSync
  FS.writeSync = (...a) => { if (typeof a[1] === 'string' && /"source":"post:(?:fulltest|build)/.test(a[1])) throw io('append the gate result entry'); return orig(...a) }
  syncBuiltinESMExports()
  try { return f() } finally { FS.writeSync = orig; syncBuiltinESMExports() }
}
/** `git add -A` on the private index (the tree sync) fails from its k-th call on. */
function withSyncFaultFrom<T>(k: number, f: () => T): T {
  const orig = CP.execFileSync, origRead = FS.readFileSync
  let i = 0
  // without the snapshot watch every sync runs `git add -A` as before 1.3.0, so the k-th call is the same one
  FS.readFileSync = (...a) => { if (basename(String(a[0])) === 'snapshot.watch.json') throw Object.assign(new Error('injected fault: no snapshot watch'), {code: 'ENOENT'}); return origRead(...a) }
  CP.execFileSync = (...a) => {
    const args = Array.isArray(a[1]) ? a[1] as unknown[] : []
    if (a[0] === 'git' && args.includes('add') && args.includes('-A') && ++i >= k) throw io('git add -A on the private index')
    return orig(...a)
  }
  syncBuiltinESMExports()
  try { return f() } finally { CP.execFileSync = orig; FS.readFileSync = origRead; syncBuiltinESMExports() }
}
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, opts, repo, ev, pre, pass, fail, gate, green, run, cli, fresh, unconfirmed, tcase, note, refused, FS, CP, io, withResultEntryFault, withSyncFaultFrom, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitIdless: id-less results and the bounded history of fingerprints (from gate-persist-rev3.test.ts)
// Gate results of post events without a run id (a client without tool_use_id), the cases gate-persist-rev2.test.ts
// leaves open:
// E. a new id-less start alone does not say which run an id-less result reports: a result equal to an event handled
//    before (same fingerprint) may be that event delivered again, so it passes nothing and counts nothing;
// F. the history of fingerprints keeps MAX_DONE_RUNS per gate: once it is full, an event that is not in it may be one
//    that left it, so no id-less result is recorded any more (also after a restart, a new revision or a recovery).
// A run with its own id (`stopbar run`, or a client run with a tool_use_id) records as before. Every verdict is read
// again through the CLI in this process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a restart.
export function kitIdless(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'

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
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, msg: r.stdout + r.stderr}
}
/** The same event delivered again through the CLI in this process (after a restart). */
const again = (d: string, e: object) => cli(d, ['hook'], JSON.stringify(e))
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
const seenOf = (d: string, gate: Gate): string[] => JSON.parse(readFileSync(statePath(d), 'utf8')).runs?.seen?.[gate] ?? []

/** The state as the CLI reads it in this process; the commit decisions last (they take a COMMIT step). */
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
 *  and the commit decisions as the CLI reads them in this process. */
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


// a client run with a tool_use_id that passes
function gate_(d: string, cmd: string) { return client(d, cmd, true, 'ok with id', {tool_use_id: `rec-${n}-${cmd}`}) }
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, GATES, other, fails, ok, opts, repo, edit, event, ev, pre, passEvent, failEvent, pass, fail, client, green, run, cli, again, statePath, seenOf, fresh, unconfirmed, tcase, note, refused, allowed, gate_, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitKernel: results the kernel does not take, the order of writes, budget and counters (from gate-persist-rev4.test.ts)
// Gate results the kernel does not take and results that cannot be told apart, the cases gate-persist-rev3.test.ts
// leaves open:
// G. a halted session or a spent budget: the kernel does not execute RUN_BUILD / RUN_TESTS, so the result is not
//    counted and the gate stays unconfirmed on disk, also after `stopbar resume` and a restart;
// H. the order of writes: the result or the unconfirmed gate is on disk before the event log entries and the tree sync;
// I. which run a result belongs to: an id-less result never confirms a newer run or another tree (a repeated event,
//    a start without a result, a recovery, a reset during a run, a superseded run);
// J. budget and failure counters: a result is counted once, a repeated event never.
// Every verdict is read again through the CLI in this process (`stopbar status`, `attest`, `git-hook pre-commit`, `hook`), as after a
// restart. Faults are injected here only (module.syncBuiltinESMExports), never through a product switch.
export function kitKernel(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
// the gate script: exit code from GATE_EXIT; GATE_NESTED is a hook payload it sends to the CLI while it runs
const GATE = `import {spawnSync} from 'node:child_process'
if (process.env.GATE_NESTED) spawnSync(process.execPath, [process.env.GATE_CLI, 'hook'], {input: process.env.GATE_NESTED, encoding: 'utf8'})
process.exit(Number(process.env.GATE_EXIT ?? 0))
`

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
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, msg: r.stdout + r.stderr}
}
/** The same event delivered again through the CLI in this process (after a restart). */
const again = (d: string, e: object) => cli(d, ['hook'], JSON.stringify(e))
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
const runsOf = (d: string) => JSON.parse(readFileSync(statePath(d), 'utf8')).runs ?? {}
/** The kernel as the CLI reads it in this process, without a decision (no COMMIT step, no cost). */
const kern = (d: string) => JSON.parse(cli(d, ['status', '--json', '--repo', d]).msg).kernel
const resume = (d: string) => { const r = cli(d, ['resume', '--extra', '60', '--repo', d]); assert.equal(r.code, 0, r.msg) }

/** The state as the CLI reads it in this process; the commit decisions last (they take a COMMIT step). */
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
 *  the budget and the commit decisions as the CLI reads them in this process. */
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
const FS = fs as unknown as Record<'renameSync' | 'writeSync' | 'readFileSync', Fn>
const CP = cp as unknown as Record<'execFileSync', Fn>
const io = (what: string) => Object.assign(new Error(`injected fault: ${what}`), {code: 'EIO'})
/** `state-write`: the rename of state.json; `sync`: `git add -A` of the tree sync; `log:<source>`: the event log entry
 *  whose source starts with <source>. */
type Fault = 'state-write' | 'sync' | `log:${string}`
function withFault<R>(kind: Fault, f: () => R): R {
  const orig = {renameSync: FS.renameSync, writeSync: FS.writeSync, readFileSync: FS.readFileSync, execFileSync: CP.execFileSync}
  if (kind === 'state-write') {
    FS.renameSync = (...a) => { if (basename(String(a[1])) === 'state.json') throw io('rename state.json'); return orig.renameSync(...a) }
  } else if (kind === 'sync') {
    // without the snapshot watch every sync runs `git add -A` as before 1.3.0
    FS.readFileSync = (...a) => { if (basename(String(a[0])) === 'snapshot.watch.json') throw Object.assign(new Error('injected fault: no snapshot watch'), {code: 'ENOENT'}); return orig.readFileSync(...a) }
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
  try { return f() } finally { FS.renameSync = orig.renameSync; FS.writeSync = orig.writeSync; FS.readFileSync = orig.readFileSync; CP.execFileSync = orig.execFileSync; syncBuiltinESMExports() }
}

/** Spends the budget up to one call below the cap with cheap local shell calls (the session stays running). */
function toEdge(d: string) {
  const k = kern(d)
  for (let i = k.spent; i < k.capNow - 1; i++) assert.equal(pre(d, 'ls').code, 0)
  const k2 = kern(d)
  assert.equal(k2.spent, k2.capNow - 1); assert.equal(k2.halted, false)
}
const lsEvent = (d: string) => JSON.stringify(event(d, 'PreToolUse', 'Bash', {command: 'ls'}))
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, GATES, other, opts, repo, edit, event, ev, pre, passEvent, failEvent, pass, fail, client, withId, green, run, cli, again, statePath, runsOf, kern, resume, fresh, unconfirmed, fails, tcase, note, refused, allowed, FS, CP, io, withFault, toEdge, lsEvent, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitRetry: interrupted retries, the run an id-less result belongs to, recovery (from gate-persist-rev5.test.ts)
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
// through the CLI in this process, as after a restart.
export function kitRetry(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'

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
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, msg: r.stdout + r.stderr}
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
/** The same decisions through the CLI in this process, as after a restart. */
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


/** The ways a gate is left unconfirmed at the current revision while the kernel still holds its earlier pass. */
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
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, GATES, opts, repo, edit, event, ev, pre, passEvent, failEvent, interruptEvent, pass, fail, interrupt, withId, client, run, cli, statePath, disk, kernelOf, failsOf, okRevOf, openOnDisk, decide, decideCli, tcase, note, refused, allowed, green, toEdge, CAUSES, unconfirm, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitBind: id-less results bound to no tree, controls with run ids (from gate-persist-rev6.test.ts)
// The run an id-less result belongs to (revision 6, after gate-persist-rev5.test.ts L "unmarked"):
// S. an id-less result of the build or the full test suite cannot be bound to one tree: a post event without a start of
//    its own and without a mark shifts the pairing of every later id-less result, and the honest history (result of run
//    A, edit, start of run B, result of run B) gives the same events. Neither one waiting start nor a new response text
//    says which run reports, so an id-less pass leaves the gate unconfirmed, also after a restart, in both histories.
//    Recovery: `stopbar run build|test`, or a run with its own tool_use_id at the current tree.
// T. controls: runs with a tool_use_id and `stopbar run` record as before.
// U-Y (review of revision 6; since revision 7, F2: an id-less failure is never counted): an id-less failure without a
//    start after an id-less pass counts nothing; the late
//    failure of an earlier run is not counted for a newer one after a refused call (background, halted); id-less
//    failures and interrupts as before; the fuzzer model covers the id-less pass; the reset of a damaged state starts a
//    fresh id-less history.
// Z (review of freeze 2): an id-less failure without a start counts nothing (F2) also after an id-less start reported in
//    the background or without an exit status. Boundary (orchestrator decision): the report of a gate call refused while
//    halted, when no id-less start waits, was counted once as a failure; since revision 7 (F2) it counts nothing.
// Decisions are read in this process (status text and JSON, attest, git hook, PreToolUse commit, Stop) and once per case
// through the CLI in this process, as after a restart.
export function kitBind(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'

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
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, msg: r.stdout + r.stderr}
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
/** The same decisions through the CLI in this process, as after a restart. */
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
function recover(d: string, gate: Gate, cmd: string, by: Recovery, label: string) {
  const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, withId(), `${gate} ok, with an id`)
  const v = decide(d)
  note(`${label}: recovery by ${by}`, r, v)
  assert.equal(r.code, 0, r.msg)
  allowed(v, `recovery by ${by}`)
  assert.equal(okRevOf(d, gate), kernelOf(d).treeRev)
}
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, GATES, other, opts, repo, edit, event, ev, pre, pass, failEvent, fail, interrupt, withId, client, run, cli, statePath, disk, kernelOf, okRevOf, failsOf, openOnDisk, toEdge, decide, decideCli, tcase, note, refused, allowed, green, recover, repoCount, diag, setT}
}

// ---------------------------------------------------------------- kitRunId: a gate passes only from a saved start and result of the same run (from gate-persist-rev7.test.ts)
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
// state.json again from disk), and once per case and gate through the CLI in this process (`stopbar status --json`), as after a restart.
export function kitRunId(TMP: string) {

const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const GATE = 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n'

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
const cli = (_d: string, args: string[], input?: string) => {
  const r = cliInProcess(args, input)
  return {code: r.code, msg: r.stdout + r.stderr}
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
/** Once per case and gate, through the CLI in this process: `stopbar status --json`, as after a restart. */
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
function recover(d: string, gate: Gate, cmd: string, by: Recovery, label: string) {
  const r = by === 'stopbar run' ? run(d, gate) : client(d, cmd, withId(), `${gate} ok, with an id`)
  const v = decide(d)
  note(`${label}: recovery by ${by}`, r, v)
  assert.equal(r.code, 0, r.msg)
  allowed(v, `${label}: recovery by ${by}`)
  assert.equal(okRevOf(d, gate), kernelOf(d).treeRev)
}
const repoCount = () => n
/** A diagnostic line of the running case (the spec and tap reporters show it). */
const diag = (s: string) => T?.diagnostic(s)
const setT = (t: TestContext) => { T = t }
return {TMP, CLI, g, BUILD, TEST, GATE, GATES, other, opts, repo, edit, event, ev, pre, pass, failEvent, fail, withId, client, run, runExit, cli, statePath, disk, kernelOf, okRevOf, failsOf, decide, restart, tcase, note, refused, allowed, green, recover, repoCount, diag, setT}
}
