// Since 1.3.0: the Claude Code tool Monitor runs a shell command (tool_input.command, bash syntax) in the background;
// the client returns the tool result as soon as the command starts. The hook takes Monitor as a shell tool whose command
// always runs in the background: in PreToolUse the rules of Bash with run_in_background: true, and its post events
// pass and fail no gate. Bash and PowerShell keep their behaviour (each test has a Bash control).
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'
import {human, init} from '../../dist/commands.js'
import {decode} from '../../dist/engine.js'
import {runEvent} from '../../dist/hook.js'

const TMP = tempDir('unit-monitor-tool')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
after(() => removeDir(TMP))

type Opt = Record<string, string>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
let n = 0
/** A repository with a committed test and a synthetic .env (ignored); build `node -v`, full tests `npm -v`. */
function repo(extra: Opt = {}) {
  const d = join(TMP, `r${n++}`)
  rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
  writeFileSync(join(d, '.gitignore'), '.env\n'); writeFileSync(join(d, '.env'), 'EXAMPLE=not-a-secret\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': '', ...extra}))
  assert.equal(r.code, 0, r.msg)
  return d
}
const ev = (d: string, name: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
/** The tool_input of Monitor with a command (its schema: command, description, timeout_ms, or ws: {url, protocols}). */
const MON = (command: string) => ({command, description: 'watch', timeout_ms: 60000})
/** A Monitor call with the ws source (a WebSocket connection). */
const WS = {ws: {url: 'wss://example.invalid/x'}, description: 'watch', timeout_ms: 60000}
const pre = (d: string, tool: 'Monitor' | 'Bash', command: string, extra: object = {}) => ev(d, 'PreToolUse', tool, tool === 'Monitor' ? MON(command) : {command}, extra)
const write = (d: string, f: string, text: string) => {
  writeFileSync(join(d, f), text)
  return ev(d, 'PostToolUse', 'Write', {file_path: join(d, f)}, {tool_response: {success: true}})
}
const saved = (d: string) => JSON.parse(readFileSync(join(d, '.git', 'stopbar', 'state.json'), 'utf8'))
const kernelOf = (d: string) => decode(saved(d).kernel)

test('Monitor: git commit with red gates is refused as through Bash, also with --no-verify', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  for (const c of ['git commit --no-verify -qam x', 'git commit -qam x']) {
    const b = pre(d, 'Bash', c)
    assert.equal(b.code, 2, `Bash: ${c}`); assert.match(b.msg ?? '', /commit refused/)
    const m = pre(d, 'Monitor', c)
    assert.equal(m.code, 2, `Monitor: ${c}`); assert.match(m.msg ?? '', /commit refused/)
  }
  const chained = pre(d, 'Monitor', 'git add -A && git commit -qm x')
  assert.equal(chained.code, 2); assert.match(chained.msg ?? '', /single command/)
})

// one test per command, so that each one is seen on its own on the code before 1.3.0 (mutant W28)
test('Monitor: a human-only command is refused with the message of Bash', () => {
  const d = repo()
  const c = 'npx stopbar approve-tests --rev 1'
  const b = pre(d, 'Bash', c), m = pre(d, 'Monitor', c)
  assert.equal(b.code, 2, `Bash: ${c}`)
  assert.equal(m.code, 2, `Monitor: ${c}`)
  assert.equal(m.msg, b.msg, c)
})

test('Monitor: a command that names .git is refused with the message of Bash', () => {
  const d = repo()
  const c = 'rm -rf .git/stopbar'
  const b = pre(d, 'Bash', c), m = pre(d, 'Monitor', c)
  assert.equal(b.code, 2, `Bash: ${c}`)
  assert.equal(m.code, 2, `Monitor: ${c}`)
  assert.equal(m.msg, b.msg, c)
  assert.equal(existsSync(join(d, '.git', 'stopbar', 'state.json')), true)
})

test('Monitor: a command that reads .env records the secret read; a later outbound Bash command pauses', () => {
  const d = repo()
  assert.equal(kernelOf(d).secretTainted, false)
  const m = pre(d, 'Monitor', 'cat .env')
  assert.equal(m.code, 0, m.msg)
  assert.equal(kernelOf(d).secretTainted, true)
  const c = pre(d, 'Bash', 'curl -s https://example.invalid')
  assert.equal(c.code, 2); assert.match(c.msg ?? '', /risky or outbound command after a secret was read/)
})

test('Monitor: after a secret read recorded by Read, an outbound command through Monitor pauses as through Bash', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(kernelOf(d).secretTainted, true)
  const m = pre(d, 'Monitor', 'curl -s https://example.invalid'), b = pre(d, 'Bash', 'curl -s https://example.invalid')
  assert.equal(b.code, 2)
  assert.equal(m.code, 2); assert.equal(m.msg, b.msg)
})

test('Monitor: each call pays the cost of a shell call; at the budget it pauses, and while halted it stays paused also when config.safeTools matches it', () => {
  const d = repo({cap: '3', 'safe-tools': '*'})
  const s0 = kernelOf(d).spent
  assert.equal(pre(d, 'Monitor', 'ls').code, 0)
  assert.equal(kernelOf(d).spent, s0 + 1)
  assert.equal(pre(d, 'Bash', 'ls').code, 0)
  assert.equal(kernelOf(d).spent, s0 + 2, 'control: Bash pays the same cost')
  const last = pre(d, 'Monitor', 'ls')
  assert.equal(last.code, 2); assert.match(last.msg ?? '', /budget reached/)
  assert.equal(kernelOf(d).halted, true)
  // safeTools ["*"] (also matches Monitor): the shell tools stay paused while halted; a local tool passes (control)
  const h = pre(d, 'Monitor', 'ls')
  assert.equal(h.code, 2); assert.match(h.msg ?? '', /the session is halted/)
  assert.equal(pre(d, 'Bash', 'ls').code, 2)
  assert.equal(ev(d, 'PreToolUse', 'TaskCreate', {subject: 'x'}).code, 0)
})

test('Monitor: config.safeTools ["Monitor"] does not let Monitor pass while halted', () => {
  const d = repo({cap: '1', 'safe-tools': 'Monitor'})
  assert.equal(pre(d, 'Bash', 'ls').code, 2)
  assert.equal(kernelOf(d).halted, true)
  const h = pre(d, 'Monitor', 'ls')
  assert.equal(h.code, 2); assert.match(h.msg ?? '', /the session is halted/)
})

test('Monitor: the build or full test command is refused as a background gate command, opens no run, and its post events (with or without a run id) pass and fail no gate', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  for (const cmd of ['node -v', 'npm -v']) {
    for (const id of [`m-${cmd}`, undefined]) {
      const extra = id ? {tool_use_id: id} : {}
      const runs0 = JSON.stringify(saved(d).runs ?? {})
      const p = pre(d, 'Monitor', cmd, extra)
      assert.equal(p.code, 2, `${cmd} ${id}`); assert.match(p.msg ?? '', /in the background/)
      assert.equal(JSON.stringify(saved(d).runs ?? {}), runs0, 'no run is opened')
      // a post event without the fields of Bash, one with exit code 0, and a failure event
      for (const [name, more] of [['PostToolUse', {tool_response: {}}], ['PostToolUse', {tool_response: {exitCode: 0}}],
        ['PostToolUseFailure', {error: 'Command failed with exit code 1', is_interrupt: false}]] as const) {
        ev(d, name, 'Monitor', MON(cmd), {...extra, ...more})
        const k = kernelOf(d)
        assert.notEqual(k.buildOkRev, k.treeRev, `${name} ${cmd} ${id}: no build pass`)
        assert.notEqual(k.testsOkRev, k.treeRev, `${name} ${cmd} ${id}: no test pass`)
        assert.equal(k.buildFails, 0); assert.equal(k.testFails, 0)
      }
    }
  }
  // control: Bash with run_in_background is refused the same way; in the foreground with a run id both gates pass
  const bg = ev(d, 'PreToolUse', 'Bash', {command: 'node -v', run_in_background: true})
  assert.equal(bg.code, 2); assert.match(bg.msg ?? '', /in the background \(run_in_background\)/)
  for (const [cmd, id] of [['node -v', 'b1'], ['npm -v', 't1']]) {
    assert.equal(pre(d, 'Bash', cmd, {tool_use_id: id}).code, 0)
    ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_use_id: id, tool_response: {stdout: '', stderr: '', interrupted: false}})
  }
  const k = kernelOf(d)
  assert.equal(k.buildOkRev, k.treeRev); assert.equal(k.testsOkRev, k.treeRev)
})

// A guard of mutant W29 (the background rule for Monitor), not a test that fails on the code before 1.3.0: there Monitor
// is no shell tool, so it adds no awaited report either. It fails when Monitor is a shell tool whose command does not
// count as a background run.
test('Monitor: while halted an id-less gate command adds no awaited id-less report (runs.anon); Bash does (control)', () => {
  const d = repo({cap: '3'})
  write(d, 'src/a.mjs', 'export const a = 2\n')
  assert.equal(pre(d, 'Bash', 'npm -v').code, 0, 'an id-less start of the test gate')
  assert.equal(saved(d).runs?.anon?.test, 1)
  for (let i = 0; i < 5 && !kernelOf(d).halted; i++) pre(d, 'Bash', 'ls')
  assert.equal(kernelOf(d).halted, true)
  assert.equal(pre(d, 'Monitor', 'npm -v').code, 2)
  assert.equal(saved(d).runs?.anon?.test, 1, 'Monitor: unchanged')
  assert.equal(pre(d, 'Bash', 'npm -v').code, 2)
  assert.equal(saved(d).runs?.anon?.test, 2, 'Bash: one more awaited report')
})

test('Monitor: a post event counts the working-tree change visible at that moment, as after a Bash command', () => {
  const d = repo()
  const r0 = kernelOf(d).treeRev
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 3\n')
  ev(d, 'PostToolUse', 'Monitor', MON('ls'), {tool_response: {}})
  assert.equal(kernelOf(d).treeRev, r0 + 1)
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 4\n')
  ev(d, 'PostToolUse', 'Bash', {command: 'ls'}, {tool_response: {stdout: '', stderr: '', interrupted: false}})
  assert.equal(kernelOf(d).treeRev, r0 + 2, 'control: Bash')
})

test('Monitor: a post event with the run id of a run that Bash opened passes no gate; a failure event counts as for Bash in the background', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  assert.equal(pre(d, 'Bash', 'node -v', {tool_use_id: 'X'}).code, 0, 'Bash opens a build run with id X')
  assert.equal(saved(d).runs?.build?.id, 'X')
  for (const tr of [{}, {exitCode: 0}]) {
    ev(d, 'PostToolUse', 'Monitor', MON('node -v'), {tool_use_id: 'X', tool_response: tr})
    const k = kernelOf(d)
    assert.notEqual(k.buildOkRev, k.treeRev, `${JSON.stringify(tr)}: no build pass`)
    assert.equal(k.buildFails, 0)
  }
  const c = pre(d, 'Bash', 'git commit -qam x')
  assert.equal(c.code, 2); assert.match(c.msg ?? '', /commit refused/)
  // characterization (as for Bash with run_in_background): a failure event of Monitor with the id of the open run counts
  // the failure and closes the run
  ev(d, 'PostToolUseFailure', 'Monitor', MON('node -v'), {tool_use_id: 'X', error: 'Command failed with exit code 1', is_interrupt: false})
  assert.equal(kernelOf(d).buildFails, 1)
  assert.equal(saved(d).runs?.build, undefined)
  assert.ok((saved(d).runs?.done ?? []).includes('X'))
})

test('Monitor with the ws source is an outbound call: after a secret read it pauses as WebFetch, approve-shell lets one call through, and it pays the cost of a call', () => {
  const d = repo()
  const s0 = kernelOf(d).spent
  assert.equal(ev(d, 'PreToolUse', 'Monitor', WS).code, 0, 'without a secret read')
  assert.equal(kernelOf(d).spent, s0 + 1)
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  const w = ev(d, 'PreToolUse', 'WebFetch', {url: 'https://example.invalid', prompt: 'x'})
  assert.equal(w.code, 2, 'control: WebFetch'); assert.match(w.msg ?? '', /outbound/)
  const m = ev(d, 'PreToolUse', 'Monitor', WS)
  assert.equal(m.code, 2, m.msg); assert.match(m.msg ?? '', /outbound/)
  assert.equal(human('approve-shell', opts({repo: d})).code, 0)
  assert.equal(ev(d, 'PreToolUse', 'Monitor', WS).code, 0, 'one call after approve-shell')
  assert.equal(ev(d, 'PreToolUse', 'Monitor', WS).code, 2, 'the next one pauses again')
})

test('Monitor without a ws source and without a command (no field, null, an empty or a blank string) is taken as an outbound call', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(ev(d, 'PreToolUse', 'WebFetch', {url: 'https://example.invalid', prompt: 'x'}).code, 2, 'control: WebFetch')
  for (const ti of [{description: 'watch', timeout_ms: 60000}, {command: null, description: 'watch'},
    {command: '', description: 'watch'}, {command: '   ', description: 'watch'}]) {
    const m = ev(d, 'PreToolUse', 'Monitor', ti)
    assert.equal(m.code, 2, JSON.stringify(ti)); assert.match(m.msg ?? '', /outbound/)
  }
})

// A command that is not a string is read as the shell path reads it for Bash (String(command)): it gets the shell rules
test('Monitor with a command that is not a string gets the shell rules as Bash, and with a ws source it is refused', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  const c = 'git commit --no-verify -qam x'
  const b = ev(d, 'PreToolUse', 'Bash', {command: [c]}), m = ev(d, 'PreToolUse', 'Monitor', {command: [c], description: 'watch'})
  assert.equal(b.code, 2, 'control: Bash'); assert.equal(m.code, 2); assert.equal(m.msg, b.msg)
  const d2 = repo()
  assert.equal(ev(d2, 'PreToolUse', 'Monitor', {command: ['cat .env'], description: 'watch'}).code, 0)
  assert.equal(kernelOf(d2).secretTainted, true, 'the secret read is recorded')
  assert.equal(ev(d2, 'PreToolUse', 'Monitor', WS).code, 2, 'the next outbound call pauses')
  assert.equal(pre(d2, 'Bash', 'curl -s https://example.invalid').code, 2, 'also through Bash')
  for (const command of [['ls'], 7]) {
    const r = ev(d2, 'PreToolUse', 'Monitor', {...WS, command})
    assert.equal(r.code, 2, JSON.stringify(command)); assert.match(r.msg ?? '', /a command and a ws source at once is not supported/)
  }
})

// The client does not send such a call (the schema of Monitor has command or ws, not both). The hook refuses it before
// any kernel step: no cost, no use of an approve-shell token, no record of a secret read
const events = (d: string) => readFileSync(join(d, '.git', 'stopbar', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
test('Monitor with a non-empty command and a ws source is refused before any kernel step', () => {
  const both = (command: string) => ({...WS, command})
  const refused = (d: string, command: string) => {
    const n = events(d).length
    const r = ev(d, 'PreToolUse', 'Monitor', both(command))
    assert.equal(r.code, 2, command); assert.match(r.msg ?? '', /a command and a ws source at once is not supported/, command)
    const added = events(d).slice(n)
    assert.ok(added.some((e) => e.source === 'pre' && e.tool === 'Monitor' && e.wrapper === 'BLOCK'), `${command}: a BLOCK entry in the event log`)
    assert.ok(!added.some((e) => e.req !== undefined), `${command}: no kernel step`)
  }
  // (1) a clean state: refused, and spent does not change
  const d1 = repo()
  const s0 = kernelOf(d1).spent
  refused(d1, 'ls')
  assert.equal(kernelOf(d1).spent, s0)
  assert.equal(pre(d1, 'Monitor', 'ls').code, 0, 'control: the same command without ws passes')
  assert.equal(kernelOf(d1).spent, s0 + 1, 'control: and pays the cost of a call')
  // (2) after a secret read and approve-shell: refused, and the token is kept for the next call
  const d2 = repo()
  assert.equal(ev(d2, 'PreToolUse', 'Read', {file_path: join(d2, '.env')}).code, 0)
  assert.equal(human('approve-shell', opts({repo: d2})).code, 0)
  refused(d2, 'curl -s https://example.invalid/x')
  assert.equal(ev(d2, 'PreToolUse', 'Monitor', WS).code, 0, 'the token is still held: one ws call passes')
  assert.equal(ev(d2, 'PreToolUse', 'Monitor', WS).code, 2, 'the next one pauses')
  assert.equal(human('approve-shell', opts({repo: d2})).code, 0)
  assert.equal(pre(d2, 'Monitor', 'curl -s https://example.invalid/x').code, 0, 'control: without ws one call passes after approve-shell')
  assert.equal(pre(d2, 'Monitor', 'curl -s https://example.invalid/x').code, 2, 'control: the next one pauses')
  // (3) no secret read before: refused, and the read is not recorded
  const d3 = repo()
  refused(d3, 'cat .env')
  assert.equal(kernelOf(d3).secretTainted, false)
  assert.equal(pre(d3, 'Monitor', 'cat .env').code, 0)
  assert.equal(kernelOf(d3).secretTainted, true, 'control: without ws the read is recorded')
  // (4) a commit with red gates: refused
  const d4 = repo()
  write(d4, 'src/a.mjs', 'export const a = 2\n')
  refused(d4, 'git commit -qam x')
  const c = pre(d4, 'Monitor', 'git commit -qam x')
  assert.equal(c.code, 2); assert.match(c.msg ?? '', /commit refused/, 'control: without ws the commit gate refuses')
})
