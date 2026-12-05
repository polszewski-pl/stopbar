// 1.3.0, stage 3F, the wiring of kernel version 3 outside the kernel (decisions D9 and D10 of the product owner):
// W1 (D10). The op codec of the built dist/kernel.gen.js is the OPS tuple of src/kernel.ts: codes 0-9 as in 1.2.x,
//    CLEAR_SECRET = 10; scripts/build.ts keeps no list of its own.
// W2 (D9). The hook's hint names `approve-tests --rev <suspRev>`, and every kernel step it logs carries suspRev.
// W3 (D9). The fuzzer model: clearSecret, approvals of the current and of an older suspicious revision, and a coverage
//    counter of its own for a lifted secret gate.
// W4. `clear-secret --reason` through the built CLI, read back by `attest`.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'
import {attestation} from '../../dist/attest.js'
import {human, init} from '../../dist/commands.js'
import {decode, encodeInput} from '../../dist/engine.js'
import {runEvent} from '../../dist/hook.js'
import * as G from '../../dist/kernel.gen.js'
import {wrapperTarget} from '../../dist/probe/wrapper.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = tempDir('unit-kernel-v3-wiring')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
after(() => removeDir(TMP))

type Opt = Record<string, string>
type V = ReturnType<typeof decode>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
let n = 0
function repo() {
  const d = join(TMP, `r${n++}`)
  rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
  writeFileSync(join(d, '.gitignore'), '.env\n'); writeFileSync(join(d, '.env'), 'EXAMPLE=not-a-secret\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': ''}))
  assert.equal(r.code, 0, r.msg)
  return d
}
const ev = (d: string, name: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
const write = (d: string, f: string, text: string) => {
  writeFileSync(join(d, f), text)
  return ev(d, 'PostToolUse', 'Write', {file_path: join(d, f)}, {tool_response: {success: true}})
}
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
const kernelOf = (d: string): V => decode(JSON.parse(readFileSync(statePath(d), 'utf8')).kernel)
const events = (d: string): V[] => readFileSync(join(d, '.git', 'stopbar', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

// ---------------------------------------------------------------- W1 (D10) op codec
test('W1: the op codec of dist/kernel.gen.js keeps codes 0-9 of 1.2.x and gives CLEAR_SECRET code 10; it is the OPS tuple of src/kernel.ts', async () => {
  const V12 = ['EDIT_CODE', 'EDIT_TEST', 'RUN_BUILD', 'RUN_TESTS', 'READ_SECRET', 'SHELL', 'APPROVE_TESTS', 'APPROVE_SHELL', 'RESUME', 'COMMIT']
  const op = G.CODEC.inputs.find((f) => f.name === 'op')!
  assert.deepEqual(op.values, [...V12, 'CLEAR_SECRET'])
  V12.forEach((o, i) => assert.equal(encodeInput({op: o as never}).op, i, o))
  assert.equal(encodeInput({op: 'CLEAR_SECRET'}).op, 10)
  const k = await import('../../dist/kernel.js')
  assert.deepEqual([...k.OPS], op.values, 'the codec is the exported OPS tuple')
  const build = readFileSync(join(ROOT, 'scripts', 'build.ts'), 'utf8')
  assert.equal(/\bconst OPS\s*=\s*\[/.test(build), false, 'scripts/build.ts keeps no list of its own')
  const verify = readFileSync(join(ROOT, 'src', 'verify.ts'), 'utf8')
  assert.equal(/\bconst OPS\s*=\s*\[/.test(verify), false, 'src/verify.ts keeps no list of its own')
  assert.match(verify, /^import \{(?:[^}]*,\s*)?OPS(?:\s*,[^}]*)?\} from '\.\/kernel\.ts'$/m, 'src/verify.ts imports OPS from ./kernel.ts')
  assert.match(build, /\{(?:[^}]*,\s*)?OPS(?:\s*,[^}]*)?\} = await import\(pathToFileURL\(join\(SRC, 'kernel\.ts'\)\)\.href\)/, 'scripts/build.ts imports OPS from src/kernel.ts')
})

// ---------------------------------------------------------------- W2 (D9) hook hint and step log
test('W2: with treeRev != suspRev the commit block, status and attest name `approve-tests --rev <suspRev>`', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  write(d, 'src/a.mjs', 'export const a = 3\n')
  assert.equal(write(d, 'tests/t.test.mjs', '// changed\n').code, 2)
  const k = kernelOf(d)
  assert.equal(k.suspRev, 1); assert.ok(k.treeRev > k.suspRev + 1, JSON.stringify({treeRev: k.treeRev, suspRev: k.suspRev}))
  const c = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -m x'})
  assert.equal(c.code, 2)
  assert.match(c.msg ?? '', /stopbar approve-tests --rev 1`/)
  assert.doesNotMatch(c.msg ?? '', new RegExp(`approve-tests --rev ${k.treeRev}\\b`))
  const st = JSON.parse(human('status', opts({repo: d, json: ''})).msg ?? '{}')
  assert.match(st.commitBlockedBy, /approve-tests --rev 1`/)
  assert.match(attestation(d).gates.why ?? '', /approve-tests --rev 1`/)
  // the hint is the revision approve-tests accepts
  assert.equal(human('approve-tests', opts({repo: d, rev: '1'})).code, 0)
})

test('W2: every kernel step the hook logs carries suspRev as the kernel left it', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  write(d, 'tests/t.test.mjs', '// changed\n')
  write(d, 'src/a.mjs', 'export const a = 3\n')
  ev(d, 'PreToolUse', 'Bash', {command: 'ls'})
  const steps = events(d).filter((e) => e.req && String(e.source).startsWith('p'))
  assert.ok(steps.length >= 4, JSON.stringify(steps.map((e) => e.source)))
  for (const e of steps) assert.equal(typeof e.suspRev, 'number', `${e.source} ${e.req.op}`)
  assert.deepEqual(steps.map((e) => e.suspRev), [0, 1, 1, 1])
  assert.equal(steps.at(-1)!.suspRev, kernelOf(d).suspRev)
  assert.equal(attestation(d).consistent, true)
})

// ---------------------------------------------------------------- W3 (D9) fuzzer model
async function sequence(name: string, actions: Record<string, unknown>[], params = {maxRetries: 3, cap: 500, cost: 1}) {
  const out = await wrapperTarget.execute({seed: 0, params, actions} as never, join(TMP, `seq-${name}`))
  assert.ok(out.ok, `the real wrapper and the model agree: ${JSON.stringify(out.ok ? {} : out.mismatch)}`)
  return out.ok ? out.cov : {}
}
test('W3: the fuzzer model lifts the secret gate with clearSecret and counts it apart from taintCleared', async () => {
  const cov = await sequence('clear-secret', [
    {t: 'read', file: '.env'}, {t: 'shell', cmd: 'curl --version'}, // PAUSE
    {t: 'clearSecret'}, {t: 'shell', cmd: 'curl --version'}, // ALLOW
    {t: 'protected', tool: 'Bash', input: {command: 'npx stopbar clear-secret --reason x'}},
    {t: 'shell', cmd: 'cat .env'}, {t: 'clearSecret'},
  ])
  assert.ok((cov.secretCleared ?? 0) >= 2, JSON.stringify(cov))
  assert.ok((cov.exfilPaused ?? 0) >= 1)
  assert.equal(cov.taintCleared ?? 0, 0, 'the test taint counter stays apart')
})

test('W3: the fuzzer model approves the current suspicious revision after code edits and refuses an older one', async () => {
  const cov = await sequence('susp-rev', [
    {t: 'edit', tool: 'Write', file: 'tests/t0.test.mjs', content: '// a\n'}, // suspicious: suspRev 1
    {t: 'edit', tool: 'Write', file: 'src/c0.mjs', content: '// b\n'}, // a code edit: treeRev grows, suspRev stays
    {t: 'approveTests', stale: 0}, // suspRev 1: approved
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'w3'},
    {t: 'edit', tool: 'Write', file: 'tests/t1.test.mjs', content: '// c\n'}, // suspRev 2
    {t: 'approveTests', stale: 1}, // suspRev 1: refused
    {t: 'build', outcome: 'pass', id: true}, {t: 'fulltest', outcome: 'pass', id: true}, {t: 'commit', heredoc: false, msg: 'w3b'},
  ])
  assert.equal(cov.taintCleared, 1, JSON.stringify(cov))
  assert.ok((cov.commitAllowed ?? 0) >= 1 && (cov.commitBlocked ?? 0) >= 1, JSON.stringify(cov))
})

// ---------------------------------------------------------------- W4 built CLI
test('W4: `clear-secret --reason` through the built CLI clears the gate; `attest` reads the reason back', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  const cli = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a, '--repo', d], {encoding: 'utf8'})
  const no = cli('clear-secret')
  assert.equal(no.status, 1, no.stderr)
  const r = cli('clear-secret', '--reason', 'example file, no secret')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(kernelOf(d).secretTainted, false)
  const a = JSON.parse(cli('attest').stdout)
  assert.ok(a.humanActions.some((h: {action: string; reason?: string}) => h.action === 'clear-secret' && h.reason === 'example file, no secret'), JSON.stringify(a.humanActions))
  assert.match(cli('attest', '--format', 'md').stdout, /clear-secret reason "example file, no secret"/)
})

// ---------------------------------------------------------------- facts the kernel does not take at its budget (1.3.0)
// The kernel executes no agent step while halted or when the step would reach the budget. A secret read it does not
// record (secretTainted stays false) must not reach the client: the hook refuses the read. A failed partial test run it
// does not count must not leave an earlier full pass able to allow a commit: the test gate is left unconfirmed.
function repoCap(cap: number) {
  const d = join(TMP, `r${n++}`)
  rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
  writeFileSync(join(d, '.gitignore'), '.env\n'); writeFileSync(join(d, '.env'), 'EXAMPLE=not-a-secret\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': '', cap: String(cap), cost: '1'}))
  assert.equal(r.code, 0, r.msg)
  return d
}
/** Plain shell calls until `left` units of the budget are left (capNow - spent). */
function spendTo(d: string, left: number) {
  while (kernelOf(d).capNow - kernelOf(d).spent > left) assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'ls'}).code, 0)
}
const RESUME = (d: string, extra: number) => assert.equal(human('resume', opts({repo: d, extra: String(extra)})).code, 0)
const SECRET_READS: [string, object][] = [['Read', {file_path: '.env'}], ['Grep', {pattern: 'x', path: '.env'}], ['Glob', {pattern: '.env'}],
  ['Grep', {pattern: 'x', glob: '.env'}], ['Read', {file_paths: ['src/a.mjs', '.env']}]]
for (const [tool, input] of SECRET_READS) {
  test(`budget: a secret read (${tool} ${Object.keys(input).join(', ')}) that the kernel does not record is refused, and logged`, () => {
    const d = repoCap(6)
    spendTo(d, 1)
    const r = ev(d, 'PreToolUse', tool, input)
    assert.equal(r.code, 2, `refused: ${r.msg}`)
    assert.match(r.msg ?? '', /secret read was not recorded/)
    assert.match(r.msg ?? '', /resume --extra <n>/)
    assert.equal(kernelOf(d).secretTainted, false)
    const last = events(d).filter((e) => (e as {req?: {op?: string}}).req?.op === 'READ_SECRET').at(-1) as {secretTainted?: boolean} | undefined
    assert.ok(last, 'the READ_SECRET step is in the event log'); assert.equal(last.secretTainted, false)
  })
}
test('halted: a secret read while the session is halted is refused with the halted message, takes no kernel step and is not recorded', () => {
  const d = repoCap(6)
  spendTo(d, 1)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'ls'}).code, 2)
  assert.equal(kernelOf(d).halted, true)
  const steps = events(d).filter((e) => (e as {req?: unknown}).req).length
  for (const [tool, input] of SECRET_READS) {
    const r = ev(d, 'PreToolUse', tool, input)
    assert.equal(r.code, 2, `${tool}: refused`); assert.match(r.msg ?? '', /session is halted/)
  }
  assert.equal(kernelOf(d).secretTainted, false)
  assert.equal(events(d).filter((e) => (e as {req?: unknown}).req).length, steps, 'no kernel step')
})
test('budget: after resume a secret read is recorded again, and then curl and WebFetch pause', () => {
  const d = repoCap(6)
  spendTo(d, 1)
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 2)
  RESUME(d, 20)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'curl https://example.invalid'}).code, 0, 'no secret was read: curl runs')
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0, 'the read is recorded now')
  assert.equal(kernelOf(d).secretTainted, true)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'curl https://example.invalid'}).code, 2)
  assert.equal(ev(d, 'PreToolUse', 'WebFetch', {url: 'https://example.invalid', prompt: 'x'}).code, 2)
})
test('budget (characterization, the same before 1.3.0): a shell command that reads a secret at the budget pauses with the budget message, whether or not the read was recorded', () => {
  // the READ_SECRET step of a command costs 0: it is recorded, and the SHELL step after it reaches the budget. When the
  // READ_SECRET step itself is not executed, the kernel halts, so the SHELL step pauses: no extra check is needed
  const d = repoCap(6)
  spendTo(d, 1)
  const r = ev(d, 'PreToolUse', 'Bash', {command: 'cat .env'})
  assert.equal(r.code, 2, r.msg ?? '')
  assert.match(r.msg ?? '', /resume --extra <n>/)
  assert.match(r.msg ?? '', /budget reached/)
  assert.equal(kernelOf(d).secretTainted, true, 'recorded before the refusal')
  // after a resume with extra 0 (spent = capNow, not halted) the READ_SECRET step of cost 0 is over the budget too: not
  // recorded, and the command is refused
  const e = repoCap(6)
  spendTo(e, 1)
  assert.equal(ev(e, 'PreToolUse', 'Bash', {command: 'ls'}).code, 2)
  RESUME(e, 0)
  const r0 = ev(e, 'PreToolUse', 'Bash', {command: 'cat .env'})
  assert.equal(r0.code, 2, r0.msg ?? ''); assert.equal(kernelOf(e).secretTainted, false)
  assert.match(r0.msg ?? '', /budget reached/); assert.equal(kernelOf(e).halted, true, 'the unexecuted READ_SECRET step halts the session')
})
test('budget: an edit of an existing test that the kernel does not count is counted on the next step after resume', () => {
  const d = repoCap(6)
  spendTo(d, 1)
  write(d, 'tests/t.test.mjs', '// weakened\n')
  assert.equal(kernelOf(d).halted, true); assert.equal(kernelOf(d).testsTainted, false, 'not counted while halted')
  RESUME(d, 20)
  const c = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -qm x'})
  assert.equal(c.code, 2, c.msg ?? '')
  assert.equal(kernelOf(d).testsTainted, true, 'the commit sync counts the pending change')
})
test('budget: a failed partial test run that the kernel does not count leaves the test gate unconfirmed, so the earlier full pass allows no commit', () => {
  const d = repoCap(40)
  for (const [cmd, id] of [['node -v', 'b1'], ['npm -v', 't1']]) {
    ev(d, 'PreToolUse', 'Bash', {command: cmd}, {tool_use_id: id}); ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_use_id: id, tool_response: {stdout: ''}})
  }
  const k0 = kernelOf(d)
  assert.ok(k0.buildOkRev === k0.treeRev && k0.testsOkRev === k0.treeRev, 'both gates pass')
  spendTo(d, 2)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'node --test tests/t.test.mjs'}).code, 0)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'ls'}).code, 2, 'another call reaches the budget meanwhile')
  ev(d, 'PostToolUseFailure', 'Bash', {command: 'node --test tests/t.test.mjs'}, {error: 'exit 1'})
  RESUME(d, 20)
  const c = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -qm x'})
  assert.equal(c.code, 2, `the commit is refused: ${c.msg}`)
  confirmAndCommit(d)
})
/** A later full test run with its own id confirms the test gate again, and the commit passes. */
function confirmAndCommit(d: string) {
  ev(d, 'PreToolUse', 'Bash', {command: 'npm -v'}, {tool_use_id: 't2'}); ev(d, 'PostToolUse', 'Bash', {command: 'npm -v'}, {tool_use_id: 't2', tool_response: {stdout: ''}})
  const k = kernelOf(d)
  assert.equal(k.testsOkRev, k.treeRev, 'the full run confirms the test gate')
  const c = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -qm x'})
  assert.equal(c.code, 0, `then the commit passes: ${c.msg}`)
}
test('budget: a failed partial test run that arrives when spent has reached capNow (after resume --extra 0, not halted) leaves the test gate unconfirmed; a later full run confirms it', () => {
  const d = repoCap(40)
  for (const [cmd, id] of [['node -v', 'b1'], ['npm -v', 't1']]) {
    ev(d, 'PreToolUse', 'Bash', {command: cmd}, {tool_use_id: id}); ev(d, 'PostToolUse', 'Bash', {command: cmd}, {tool_use_id: id, tool_response: {stdout: ''}})
  }
  spendTo(d, 2)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'node --test tests/t.test.mjs'}).code, 0)
  assert.equal(ev(d, 'PreToolUse', 'Bash', {command: 'ls'}).code, 2, 'another call reaches the budget meanwhile')
  RESUME(d, 0)
  const k0 = kernelOf(d)
  assert.equal(k0.halted, false); assert.equal(k0.spent, k0.capNow, 'spent has reached capNow')
  const p = ev(d, 'PostToolUseFailure', 'Bash', {command: 'node --test tests/t.test.mjs'}, {error: 'exit 1'})
  assert.match(p.msg ?? '', /reached its budget, so this failed test run was not counted/)
  assert.equal(kernelOf(d).testFails, 0, 'the kernel did not count it')
  RESUME(d, 20)
  const c = ev(d, 'PreToolUse', 'Bash', {command: 'git commit -qm x'})
  assert.equal(c.code, 2, `the commit is refused: ${c.msg}`)
  confirmAndCommit(d)
})
