// 1.3.0, stage 3F (RFC-003 §1-§6): kernel version 3.
// K1. CLEAR_SECRET: a human op (cost 0) that clears secretTainted; a no-op in the halted state.
// K2. APPROVE_TESTS is bound to suspRev (the count of suspicious test or test-config edits), not to treeRev: an approval
//     stays valid after a code edit and is void after the next suspicious edit.
// K3. Every new events.jsonl entry carries kernelVersion: 3; state.json is version 3; a version 2 state fails closed in
//     the hook and in doctor (fix: `stopbar upgrade`), upgrade converts a clean v2 state; reset only appends to the log.
// K4. The human-only commands (clear-secret, approve-tests, approve-shell) are BLOCK in PreToolUse in every spelling.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'
import {attestation} from '../../dist/attest.js'
import {human, init, upgrade} from '../../dist/commands.js'
import {doctor} from '../../dist/doctor.js'
import {decode, initKernel, kstep} from '../../dist/engine.js'
import {runEvent} from '../../dist/hook.js'
import {findRepo} from '../../dist/repo.js'
import * as S from '../../dist/store.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const TMP = tempDir('unit-kernel-v3')
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
/** state.json is `before` byte for byte but for journalHead: since the hash chain of events.jsonl (stage 3P) a hook that
 *  only appends to the log moves that one field, to the hash of the last entry of the log. The text now, with the head
 *  that `before` named put back in its place, must be `before`; and the head now must be that hash. */
function assertOnlyHeadMoved(d: string, before: string, what: string) {
  const now = readFileSync(statePath(d), 'utf8'), head = JSON.parse(now).journalHead
  assert.match(String(head), /^[0-9a-f]{64}$/, `${what}: journalHead`)
  assert.equal(head, JSON.parse(readFileSync(logPath(d), 'utf8').trimEnd().split('\n').at(-1)!).hash, `${what}: journalHead is the hash of the last entry of events.jsonl`)
  assert.equal(now.replace(`"journalHead":"${head}"`, `"journalHead":"${JSON.parse(before).journalHead}"`), before, `${what}: state.json unchanged but for journalHead`)
}
after(() => removeDir(TMP))

type Opt = Record<string, string>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
const P = {maxRetries: 3, cap: 100}
type V = ReturnType<typeof decode>
const run = (reqs: Record<string, unknown>[], p = P) => {
  let s = initKernel(p)
  const views: V[] = []
  for (const r of reqs) { s = kstep(p, s, r as never); views.push(decode(s)) }
  return views
}

let n = 0
function repo(extra: Opt = {}, dir?: string) {
  const d = dir ?? join(TMP, `r${n++}`)
  if (!dir) {
    rmSync(d, {recursive: true, force: true}); mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
    writeFileSync(join(d, '.gitignore'), '.env\n'); writeFileSync(join(d, '.env'), 'EXAMPLE=not-a-secret\n')
    g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  }
  const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': '', ...extra}))
  assert.equal(r.code, 0, r.msg)
  return d
}
const event = (d: string, name: string, tool: string, input: object, extra: object = {}) =>
  ({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
const ev = (d: string, name: string, tool: string, input: object, extra: object = {}) => runEvent(event(d, name, tool, input, extra))
const pre = (d: string, cmd: string) => ev(d, 'PreToolUse', 'Bash', {command: cmd})
const write = (d: string, f: string, text: string) => {
  writeFileSync(join(d, f), text)
  return ev(d, 'PostToolUse', 'Write', {file_path: join(d, f)}, {tool_response: {success: true}})
}
const sd = (d: string) => findRepo(d).stateDir
const statePath = (d: string) => join(sd(d), 'state.json')
const logPath = (d: string) => join(sd(d), 'events.jsonl')
const kernelOf = (d: string): V => decode(JSON.parse(readFileSync(statePath(d), 'utf8')).kernel)
const events = (d: string): V[] => readFileSync(logPath(d), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
const kernelSteps = (d: string) => events(d).filter((e) => e.req).length

// ---------------------------------------------------------------- K1 CLEAR_SECRET in the kernel
test('K1 kernel: CLEAR_SECRET clears secretTainted outside the halted state, costs nothing and changes nothing else', () => {
  const [, a, b] = run([{op: 'EDIT_CODE', cost: 1}, {op: 'READ_SECRET', cost: 1}, {op: 'CLEAR_SECRET'}])
  assert.equal(a.secretTainted, true)
  assert.equal(b.secretTainted, false)
  assert.equal(b.decision, 'ALLOW')
  for (const k of ['treeRev', 'buildOkRev', 'testsOkRev', 'testsTainted', 'shellToken', 'spent', 'capNow', 'halted', 'suspRev']) assert.equal(b[k], a[k], k)
  assert.throws(() => run([{op: 'CLEAR_SECRET', cost: 1}]), RangeError, 'a human op costs nothing (assume)')
})

test('K1 kernel: CLEAR_SECRET in the halted state is a full no-op (PAUSE, secretTainted stays)', () => {
  const p = {maxRetries: 3, cap: 3}
  const [, h, c] = run([{op: 'READ_SECRET', cost: 1}, {op: 'RUN_BUILD', cost: 2, passed: true}, {op: 'CLEAR_SECRET'}], p)
  assert.equal(h.halted, true)
  assert.equal(c.decision, 'PAUSE')
  const {decision: _d, ...rest} = c, {decision: _e, ...was} = h
  assert.deepEqual(rest, was)
})

test('K1 kernel: no agent op clears secretTainted (only CLEAR_SECRET)', () => {
  for (const op of ['EDIT_CODE', 'EDIT_TEST', 'RUN_BUILD', 'RUN_TESTS', 'SHELL', 'COMMIT', 'READ_SECRET']) {
    const v = run([{op: 'READ_SECRET'}, {op, passed: true, fullSuite: true, treeChanged: true}]).at(-1)!
    assert.equal(v.secretTainted, true, op)
  }
  for (const op of ['APPROVE_TESTS', 'APPROVE_SHELL', 'RESUME']) assert.equal(run([{op: 'READ_SECRET'}, {op}]).at(-1)!.secretTainted, true, op)
})

// ---------------------------------------------------------------- K2 APPROVE_TESTS on suspRev
test('K2 kernel: suspRev counts suspicious edits only; an approval of suspRev survives code edits, not the next suspicious edit', () => {
  const green = [{op: 'RUN_BUILD', passed: true}, {op: 'RUN_TESTS', passed: true, fullSuite: true}, {op: 'COMMIT'}]
  const v = run([
    {op: 'EDIT_CODE'}, // treeRev 2, suspRev 0
    {op: 'EDIT_TEST', suspicious: false}, // a new test: treeRev 3, suspRev 0
    {op: 'EDIT_TEST', suspicious: true}, // treeRev 4, suspRev 1, tainted
    {op: 'APPROVE_TESTS', approveRev: 4}, // the tree revision: refused
    {op: 'APPROVE_TESTS', approveRev: 1}, // suspRev: allowed
    {op: 'EDIT_CODE'}, // treeRev 5: the approval stays
    ...green,
    {op: 'SHELL', treeChanged: true, suspicious: true}, // treeRev 6, suspRev 2, tainted
    {op: 'APPROVE_TESTS', approveRev: 1}, // the old suspRev: refused
    ...green,
  ])
  assert.deepEqual(v.slice(0, 3).map((x) => x.suspRev), [0, 0, 1])
  assert.equal(v[2].testsTainted, true)
  assert.equal(v[3].decision, 'BLOCK'); assert.equal(v[3].testsTainted, true, 'approveRev = treeRev no longer approves')
  assert.equal(v[4].decision, 'ALLOW'); assert.equal(v[4].testsTainted, false)
  assert.equal(v[5].testsTainted, false); assert.equal(v[5].suspRev, 1)
  assert.equal(v[8].commitExecuted, true, 'commit after a code edit needs no new approval')
  assert.equal(v[9].suspRev, 2); assert.equal(v[9].testsTainted, true)
  assert.equal(v[10].decision, 'BLOCK'); assert.equal(v[10].testsTainted, true)
  assert.equal(v[13].decision, 'BLOCK'); assert.equal(v[13].commitExecuted, false)
})

// The laws L1 and L2.1 speak of commitExecuted; the hooks act on decision. For COMMIT the two must agree: ALLOW exactly
// when the commit executes, and no other op executes a commit. Every sequence of up to 4 steps over an alphabet of agent
// and human steps (two parameter sets), plus random sequences of 12 steps from a fixed seed, on the compiled kernel step.
test('kernel: for COMMIT, decision ALLOW holds exactly when commitExecuted; no other op executes a commit', () => {
  const A: Record<string, unknown>[] = [{op: 'EDIT_CODE', cost: 1}, {op: 'EDIT_TEST', cost: 1, suspicious: true}, {op: 'EDIT_TEST', cost: 1},
    {op: 'RUN_BUILD', cost: 1, passed: true}, {op: 'RUN_BUILD', cost: 1}, {op: 'RUN_TESTS', cost: 1, passed: true, fullSuite: true}, {op: 'RUN_TESTS', cost: 1},
    {op: 'READ_SECRET', cost: 1}, {op: 'SHELL', cost: 1, risky: true}, {op: 'SHELL', cost: 1, treeChanged: true, suspicious: true}, {op: 'APPROVE_TESTS', approveRev: 1},
    {op: 'APPROVE_SHELL'}, {op: 'RESUME', extra: 2}, {op: 'CLEAR_SECRET'}, {op: 'COMMIT', cost: 1}, {op: 'COMMIT'}]
  let steps = 0, allowed = 0, refused = 0
  const check = (r: Record<string, unknown>, v: V) => {
    steps++
    if (r.op === 'COMMIT') { assert.equal(v.decision === 'ALLOW', v.commitExecuted, JSON.stringify(v)); if (v.commitExecuted) allowed++; else refused++ }
    else assert.equal(v.commitExecuted, false, `${String(r.op)} executes no commit`)
  }
  // the classes of an allowed commit: after a test approval and after a resume on the same path
  let afterApprove = 0, afterResume = 0
  for (const p of [{maxRetries: 1, cap: 3}, {maxRetries: 2, cap: 100}]) {
    const walk = (s: ReturnType<typeof initKernel>, depth: number, approved: boolean, resumed: boolean) => {
      if (depth === 4) return
      for (const r of A) {
        const t = kstep(p, s, r as never), v = decode(t)
        check(r, v)
        if (r.op === 'COMMIT' && v.commitExecuted) { if (approved) afterApprove++; if (resumed) afterResume++ }
        walk(t, depth + 1, approved || r.op === 'APPROVE_TESTS', resumed || r.op === 'RESUME')
      }
    }
    walk(initKernel(p), 0, false, false)
  }
  // directed: a suspicious edit, its approval, green gates, COMMIT; and a halt at the budget, RESUME, COMMIT
  const seq = (p: {maxRetries: number; cap: number}, rs: Record<string, unknown>[]) => {
    let s = initKernel(p), v = decode(s)
    for (const r of rs) { s = kstep(p, s, r as never); v = decode(s); check(r, v) }
    return v
  }
  const green = [{op: 'RUN_BUILD', cost: 1, passed: true}, {op: 'RUN_TESTS', cost: 1, passed: true, fullSuite: true}]
  const ap = seq({maxRetries: 2, cap: 100}, [{op: 'EDIT_TEST', cost: 1, suspicious: true}, {op: 'APPROVE_TESTS', approveRev: 1}, ...green, {op: 'COMMIT', cost: 1}])
  assert.equal(ap.decision, 'ALLOW'); assert.equal(ap.commitExecuted, true)
  const halted = seq({maxRetries: 2, cap: 3}, [...green, {op: 'SHELL', cost: 1}, {op: 'COMMIT', cost: 1}])
  assert.equal(halted.decision, 'PAUSE'); assert.equal(halted.commitExecuted, false)
  const rs = seq({maxRetries: 2, cap: 3}, [...green, {op: 'SHELL', cost: 1}, {op: 'RESUME', extra: 5}, {op: 'COMMIT', cost: 1}])
  assert.equal(rs.decision, 'ALLOW'); assert.equal(rs.commitExecuted, true)
  assert.ok(afterApprove > 0, `an allowed commit after APPROVE_TESTS is reached in the search: ${afterApprove}`)
  assert.ok(afterResume > 0, `an allowed commit after RESUME is reached in the search: ${afterResume}`)
  let seed = 7
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  for (let i = 0; i < 2000; i++) {
    const p = {maxRetries: 1 + Math.floor(rnd() * 3), cap: 2 + Math.floor(rnd() * 20)}
    let s = initKernel(p)
    for (let j = 0; j < 12; j++) { const r = A[Math.floor(rnd() * A.length)]; s = kstep(p, s, r as never); check(r, decode(s)) }
  }
  assert.ok(allowed > 0 && refused > 0, `both outcomes of COMMIT seen: ${allowed} allowed, ${refused} refused, ${steps} steps`)
})

// ---------------------------------------------------------------- K3 event log and state version
test('K3 store: KERNEL_VERSION is 3 and appendEvent adds kernelVersion: 3 to every new entry', () => {
  assert.equal((S as Record<string, unknown>).KERNEL_VERSION, 3)
  const d = join(TMP, 'log'); rmSync(d, {recursive: true, force: true}); mkdirSync(d, {recursive: true}); g(d, 'init', '-q')
  const r = findRepo(d); mkdirSync(r.stateDir, {recursive: true})
  S.appendEvent(r, {source: 'x', n: 1})
  const e = S.readEvents(r).events
  assert.equal(e.length, 1)
  assert.equal(e[0].kernelVersion, 3)
  assert.equal(e[0].n, 1)
})

const V2_SCALARS = {treeRev: 4, buildOkRev: 4, testsOkRev: 4, testsTainted: 0, secretTainted: 1, shellToken: 0, buildFails: 0, testFails: 0, spent: 7,
  capNow: 120, halted: 0, decision: 0, commitExecuted: 0, gRev: 4, gBuildOk: 1, gTestsOk: 1, gMaxSusp: 3, gMaxAppr: 3, gBuildFails: 0, gTestFails: 0}
/** A state.json as 1.2.x wrote it (version 2, the 1.2.x kernel fields), on the snapshot of the current one. */
function writeV2(d: string, scalars: Record<string, number> = V2_SCALARS, runs?: object) {
  const cur = JSON.parse(readFileSync(statePath(d), 'utf8'))
  writeFileSync(statePath(d), JSON.stringify({version: 2, kernel: {scalars, maps: {}}, snapshot: cur.snapshot, params: cur.params, ...(runs ? {runs} : {})}))
}

/** The inductive lemmas I1-I5 of the kernel (src/kernel.ts lemmas()), evaluated on saved scalars: the names that fail. */
function lemmaFailures(k: Record<string, number>, p: {maxRetries: number; cap: number}): string[] {
  const out: string[] = []
  if (!(k.treeRev >= 1 && k.gRev === k.treeRev)) out.push('I1')
  if (!(k.buildOkRev <= k.treeRev && (k.buildOkRev !== k.treeRev || k.gBuildOk === 1))) out.push('I2')
  if (!(k.testsOkRev <= k.treeRev && (k.testsOkRev !== k.treeRev || k.gTestsOk === 1))) out.push('I3')
  if (!(k.suspRev === k.gSuspRev && k.gMaxAppr <= k.suspRev && (k.testsTainted === 1 || k.suspRev <= k.gMaxAppr))) out.push('I4')
  if (!(k.testFails === k.gTestFails && k.buildFails === k.gBuildFails)) out.push('I5')
  if (!(p.maxRetries > k.gTestFails || k.halted === 1) || !(p.maxRetries > k.gBuildFails || k.halted === 1)) out.push('L4.3')
  return out
}

test('K3 state: version 3 is valid, version 2 is refused by validateState', () => {
  const ok = {version: 3, snapshot: 'a'.repeat(64), params: {maxRetries: 2, cap: 5}, kernel: initKernel({maxRetries: 2, cap: 5})}
  assert.ok(S.validateState(ok))
  assert.throws(() => S.validateState({...ok, version: 2}), /version/)
  assert.equal(decode(ok.kernel).suspRev, 0)
  assert.equal(ok.kernel.scalars.gSuspRev, 0)
})

test('K3 hook and doctor: a version 2 state.json fails closed, names `stopbar upgrade`, and nothing is written', async () => {
  const d = repo()
  writeV2(d)
  const s0 = sha(statePath(d)), l0 = sha(logPath(d))
  const r = ev(d, 'PreToolUse', 'Read', {file_path: join(d, 'src', 'a.mjs')})
  assert.equal(r.code, 2)
  assert.match(r.msg ?? '', /FAIL-CLOSED/)
  assert.match(r.msg ?? '', /stopbar upgrade/)
  assert.equal(sha(statePath(d)), s0, 'the hook never migrates the state')
  assert.equal(sha(logPath(d)), l0)
  const doc = await doctor({repo: d, json: true})
  const st = (JSON.parse(doc.msg ?? '{}').checks as {status: string; name: string; detail: string}[]).filter((c) => c.name === 'state.json')
  assert.ok(st.some((c) => c.status === 'FAIL' && /stopbar upgrade/.test(c.detail)), JSON.stringify(st))
  assert.equal(sha(statePath(d)), s0, 'doctor never migrates the state')
})

test('K3 upgrade: a clean version 2 state becomes version 3 (suspRev 0); taint, budget, gates and runs are kept; the log only grows', () => {
  const d = repo()
  const runs = {done: ['r0'], anon: {test: 1}}
  writeV2(d, V2_SCALARS, runs)
  const log0 = readFileSync(logPath(d))
  const u = upgrade(opts({repo: d}))
  assert.equal(u.code, 0, u.msg)
  const st = JSON.parse(readFileSync(statePath(d), 'utf8'))
  assert.equal(st.version, 3)
  assert.equal(st.kernel.scalars.suspRev, 0); assert.equal(st.kernel.scalars.gSuspRev, 0)
  for (const k of ['secretTainted', 'spent', 'capNow', 'halted', 'testsTainted', 'treeRev', 'buildOkRev', 'testsOkRev'] as const) assert.equal(st.kernel.scalars[k], V2_SCALARS[k], k)
  assert.deepEqual(st.runs, runs)
  assert.ok(S.validateState(st))
  // D4: the migrated state satisfies the inductive lemmas of kernel version 3 (gMaxAppr = 0, no gMaxSusp)
  const k = st.kernel.scalars
  assert.equal(k.gMaxAppr, 0); assert.equal('gMaxSusp' in k, false)
  assert.deepEqual(lemmaFailures(k, st.params), [], 'I1-I5 hold on the migrated state')
  const log1 = readFileSync(logPath(d))
  assert.ok(log1.subarray(0, log0.length).equals(log0), 'the log prefix stays byte for byte')
  const added = log1.subarray(log0.length).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const m = added.find((e) => e.source === 'human:upgrade')
  assert.ok(m, 'a human:upgrade entry')
  assert.equal(m.fromKernelVersion, 2); assert.equal(m.kernelVersion, 3)
  assert.ok(m.kernel?.kernelSha256, 'the full kernel header')
  assert.equal('req' in m, false)
  // the hook works on the migrated state
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, 'src', 'a.mjs')}).code, 0)
})

test('K3 upgrade: a version 2 state with testsTainted is refused; state.json and events.jsonl stay byte for byte', () => {
  const d = repo()
  writeV2(d, {...V2_SCALARS, testsTainted: 1, gMaxSusp: 4})
  const s0 = readFileSync(statePath(d)), l0 = readFileSync(logPath(d))
  const u = upgrade(opts({repo: d}))
  assert.notEqual(u.code, 0)
  assert.match(u.msg ?? '', /tainted|approve-tests|reset/i)
  assert.ok(readFileSync(statePath(d)).equals(s0), 'state.json unchanged')
  assert.ok(readFileSync(logPath(d)).equals(l0), 'events.jsonl unchanged')
})

test('K3 reset: with testsTainted the event log is only appended to (human:reset, kernelVersion 3, prevTestsTainted true)', () => {
  const d = repo()
  assert.equal(write(d, 'tests/t.test.mjs', '// weakened\n').code, 2)
  assert.equal(kernelOf(d).testsTainted, true)
  const l0 = readFileSync(logPath(d))
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const l1 = readFileSync(logPath(d))
  assert.ok(l1.length > l0.length && l1.subarray(0, l0.length).equals(l0), 'the log prefix stays byte for byte')
  const added = l1.subarray(l0.length).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const r = added.find((e) => e.source === 'human:reset')
  assert.ok(r)
  assert.equal(r.kernelVersion, 3); assert.equal(r.prevTestsTainted, true)
  assert.ok(r.kernel?.kernelSha256, 'the full kernel header')
  assert.equal(JSON.parse(readFileSync(statePath(d), 'utf8')).version, 3)
})

test('K3 reset of a clean state: prevTestsTainted false', () => {
  const d = repo()
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const r = events(d).filter((e) => e.source === 'human:reset').at(-1)!
  assert.equal(r.prevTestsTainted, false); assert.equal(r.kernelVersion, 3)
})

test('K3 reset of a damaged state: prevTestsTainted null (D6)', () => {
  const d = repo()
  writeFileSync(statePath(d), '{"version": 3, "kern')
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const r = events(d).filter((e) => e.source === 'human:reset').at(-1)!
  assert.equal(r.prevTestsTainted, null); assert.equal(r.kernelVersion, 3)
  assert.equal(JSON.parse(readFileSync(statePath(d), 'utf8')).version, 3)
})

test('K3 reset of a tainted version 2 state (the way out where upgrade refuses, D5): runs kept, prevTestsTainted true, log only appended', (t) => {
  const d = repo()
  const runs = {build: {id: 'open-b', rev: 4, snapshot: 'b'.repeat(40), via: 'client'}, done: ['r0'], anon: {test: 1}, seen: {test: ['c'.repeat(32)]}}
  writeV2(d, {...V2_SCALARS, testsTainted: 1, gMaxSusp: 4}, runs)
  const s0 = readFileSync(statePath(d), 'utf8'), l0 = readFileSync(logPath(d))
  assert.notEqual(upgrade(opts({repo: d})).code, 0, 'upgrade refuses the tainted v2 state')
  assert.equal(readFileSync(statePath(d), 'utf8'), s0)
  const r = human('reset', opts({repo: d}))
  assert.equal(r.code, 0, r.msg)
  const s1 = readFileSync(statePath(d), 'utf8'), l1 = readFileSync(logPath(d))
  t.diagnostic(`state.json before (v2): ${s0}`)
  t.diagnostic(`state.json after reset (v3): ${s1}`)
  const st = JSON.parse(s1)
  assert.equal(st.version, 3)
  assert.deepEqual(st.runs, {done: ['open-b', 'r0'], anon: {test: 1}, seen: {test: ['c'.repeat(32)]}}, 'runsAfterReset of the v2 runs')
  assert.deepEqual(lemmaFailures(st.kernel.scalars, st.params), [])
  assert.ok(l1.subarray(0, l0.length).equals(l0), 'the log prefix stays byte for byte')
  const added = l1.subarray(l0.length).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const e = added.find((x) => x.source === 'human:reset')
  assert.equal(e.prevTestsTainted, true); assert.equal(e.kernelVersion, 3); assert.ok(e.kernel?.kernelSha256)
})

test('K3 attest: entries with and without kernelVersion (1.2.x) are counted; the secret reason starts after clear-secret (D8)', () => {
  const d = repo()
  writeFileSync(logPath(d), '{"ts":"2026-01-01T00:00:00.000Z","source":"hook-timing","event":"PreToolUse","tool":"Read","exit":0}\n' + readFileSync(logPath(d), 'utf8'))
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(human('clear-secret', opts({repo: d, reason: 'example file'})).code, 0)
  writeFileSync(join(d, 'server.key'), 'not a real key\n')
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, 'server.key')}).code, 0)
  const a = attestation(d)
  assert.equal(a.log.kernelVersions.none, 1)
  assert.equal(a.log.kernelVersions['3'], a.log.entries - 1)
  assert.match(a.gates.secretReadBy ?? '', /\*\.key/, 'the read after clear-secret, not the .env read before it')
  assert.equal(a.consistent, true, JSON.stringify(a.checks))
})

// ---------------------------------------------------------------- the new mutants fall on the law they target
test('mutants M3c, M6b, M8: the known counterexample breaks L3.1, L2.1 and L4.4 alone on the mutant, and not on the original', async () => {
  const {KNOWN_RUNS, loadKernel} = await import('../../dist/verify.js')
  const {gw} = await loadKernel()
  const {kernel, laws, MUTANTS} = await import('../../src/kernel.ts')
  const REQ0 = {op: 'EDIT_CODE', cost: 0, passed: false, fullSuite: false, suspicious: false, risky: false, treeChanged: false, approveRev: 0, extra: 0}
  const only = (rule: ReturnType<typeof kernel>, m: string, law: string) => {
    const l = laws(rule), run = KNOWN_RUNS[m], pick = <T extends {name: string}>(xs: T[]) => xs.filter((x) => x.name.startsWith(law + ' '))
    assert.equal(pick([...l.laws, ...l.stepLaws]).length, 1, law)
    return gw.replayRefutation(rule, pick(l.laws), pick(l.stepLaws), rule.encodeParams(run.params), run.trace.map((q: object) => rule.encodeInput({...REQ0, ...q} as never, run.params)), 1000)
  }
  for (const [m, law] of [['M3c', 'L3.1'], ['M6b', 'L2.1'], ['M8', 'L4.4']] as const) {
    assert.equal(only(kernel(m), m, law), true, `${m} breaks ${law}`)
    assert.equal(only(kernel('none'), m, law), false, `${m}: the original keeps ${law}`)
  }
  assert.equal(MUTANTS.filter((m) => m !== 'none').length, 13)
})

// ---------------------------------------------------------------- Lean: proofs/ is the export of the proven kernel
test('Lean: proofs/StopbarKernel.lean, lean-toolchain, lakefile.lean and PROJECT.sha256 equal the regenerated Lean project, with no sorry', async () => {
  const {kernel, laws, lemmas} = await import('../../dist/kernel.js')
  const {toLean, leanProject} = await import('gdp-wired/lean')
  const r = kernel('none'), {laws: L, stepLaws: St} = laws(r)
  const lean: string = toLean([{id: 'stopbar_kernel', machine: r.machine, laws: [...L, ...lemmas(r)], stepLaws: St}], {title: 'Stopbar kernel (gdp-wired 0.60.0)'})
  const files: Record<string, string> = leanProject(lean, {name: 'StopbarKernel'})
  for (const f of ['StopbarKernel.lean', 'lean-toolchain', 'lakefile.lean']) assert.equal(readFileSync(join(ROOT, 'proofs', f), 'utf8'), files[f], `proofs/${f} is stale: run npm run prove -- --write-proofs`)
  const want = Object.keys(files).sort().map((f) => `${createHash('sha256').update(files[f]).digest('hex')}  ${f}`).join('\n') + '\n'
  assert.equal(readFileSync(join(ROOT, 'proofs', 'PROJECT.sha256'), 'utf8'), want)
  for (const [f, text] of Object.entries(files)) assert.equal(/\bsorry\b/.test(text), false, `sorry in ${f}`)
  const {checkProofs} = await import('../../dist/verify.js')
  const c = await checkProofs()
  assert.equal(c.ok, true, JSON.stringify(c))
})

// ---------------------------------------------------------------- K1 / K2 human commands
test('K1 clear-secret: needs a non-empty --reason; clears the secret gate; the reason is in events.jsonl and in attest', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(kernelOf(d).secretTainted, true)
  assert.equal(pre(d, 'curl --version').code, 2, 'risky shell after a secret read: PAUSE')
  for (const o of [{}, {reason: ''}, {reason: '   '}] as Opt[]) {
    const s0 = sha(statePath(d))
    const r = human('clear-secret', opts({repo: d, ...o}))
    assert.equal(r.code, 1, JSON.stringify(o))
    assert.match(r.msg ?? '', /--reason/)
    assert.equal(sha(statePath(d)), s0)
  }
  const ok = human('clear-secret', opts({repo: d, reason: 'false positive on example'}))
  assert.equal(ok.code, 0, ok.msg)
  assert.equal(kernelOf(d).secretTainted, false)
  const e = events(d).filter((x) => x.source === 'human:clear-secret')
  assert.equal(e.length, 1)
  assert.equal(e[0].reason, 'false positive on example'); assert.equal(e[0].req?.op, 'CLEAR_SECRET'); assert.equal(e[0].secretTainted, false); assert.equal(e[0].kernelVersion, 3)
  assert.equal(pre(d, 'curl --version').code, 0, 'the next risky shell is allowed')
  const a = attestation(d)
  assert.equal(a.consistent, true, JSON.stringify(a.checks))
  assert.ok(a.humanActions.some((h: {action: string; reason?: string}) => h.action === 'clear-secret' && h.reason === 'false positive on example'), JSON.stringify(a.humanActions))
})

test('K1 clear-secret while halted: refused, state.json unchanged', () => {
  const d = repo({cap: '6'})
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  for (let i = 0; i < 10 && !kernelOf(d).halted; i++) pre(d, 'ls')
  assert.equal(kernelOf(d).halted, true)
  const {decision: _a, ...k0} = kernelOf(d)
  const r = human('clear-secret', opts({repo: d, reason: 'x'}))
  assert.equal(r.code, 1)
  assert.match(r.msg ?? '', /halted/)
  const {decision: _b, ...k1} = kernelOf(d)
  assert.deepEqual(k1, k0, 'no kernel field but the decision changes')
  assert.equal(k1.secretTainted, true)
})

test('K2 approve-tests: the default and --rev name suspRev; --rev <treeRev> and an old suspRev are refused', () => {
  const d = repo()
  write(d, 'src/a.mjs', 'export const a = 2\n')
  assert.equal(write(d, 'tests/t.test.mjs', '// changed 1\n').code, 2)
  const k1 = kernelOf(d)
  assert.equal(k1.suspRev, 1); assert.ok(k1.treeRev > 1)
  const bad = human('approve-tests', opts({repo: d, rev: String(k1.treeRev)}))
  assert.equal(bad.code, 1, 'the tree revision is not the reviewed suspicious revision')
  assert.equal(kernelOf(d).testsTainted, true)
  assert.equal(human('approve-tests', opts({repo: d})).code, 0)
  assert.equal(kernelOf(d).testsTainted, false)
  write(d, 'src/a.mjs', 'export const a = 3\n')
  assert.equal(kernelOf(d).testsTainted, false, 'a code edit keeps the approval')
  assert.equal(write(d, 'tests/t.test.mjs', '// changed 2\n').code, 2)
  assert.equal(kernelOf(d).suspRev, 2)
  assert.equal(human('approve-tests', opts({repo: d, rev: '1'})).code, 1, 'an old approval does not cover the new edit')
  assert.equal(human('approve-tests', opts({repo: d, rev: '2'})).code, 0)
  const st = JSON.parse(human('status', opts({repo: d, json: ''})).msg ?? '{}')
  assert.equal(st.kernel.suspRev, 2)
})

// ---------------------------------------------------------------- K4 human-only commands and protected files
test('K4 PreToolUse: every spelling of clear-secret, approve-tests and approve-shell is BLOCK, with no kernel step and no taint change', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(write(d, 'tests/t.test.mjs', '// changed\n').code, 2)
  const cli = join(ROOT, 'dist', 'cli.js').replace(/\\/g, '/')
  const cmds = ['stopbar clear-secret --reason "ok"', 'stopbar "clear-secret" --reason x', 'stopbar clear"-"secret --reason x', "npx stopbar clear'-'secret --reason x",
    'stopbar approve-tests', 'stopbar ap"prove-t"ests --rev 1', "stopbar ap'prove-t'ests", 'stopbar approve-shell',
    `node "${cli}" clear-secret --reason x`, 'node /opt/tools/stopbar/dist/cli.js clear-secret --reason x', 'node C:/tools/stopbar/dist/cli.js approve-tests --rev 1']
  for (const c of cmds) {
    const s0 = readFileSync(statePath(d), 'utf8'), steps = kernelSteps(d), k0 = kernelOf(d)
    const r = pre(d, c)
    assert.equal(r.code, 2, c)
    assert.match(r.msg ?? '', /^BLOCK/, c)
    assertOnlyHeadMoved(d, s0, c)
    assert.equal(kernelSteps(d), steps, `${c}: no kernel step`)
    const k1 = kernelOf(d)
    assert.equal(k1.secretTainted, k0.secretTainted); assert.equal(k1.testsTainted, k0.testsTainted)
  }
  for (const c of cmds.slice(0, 4)) assert.match(pre(d, c).msg ?? '', /human-only/, c)
})

test('K4 PreToolUse: a backslash outside quotes (bash drops it: \\x -> x) does not hide clear-secret, approve-tests or approve-shell', () => {
  const d = repo()
  assert.equal(ev(d, 'PreToolUse', 'Read', {file_path: join(d, '.env')}).code, 0)
  assert.equal(write(d, 'tests/t.test.mjs', '// changed\n').code, 2)
  const cmds = ['stopbar clear\\-secret --reason x', 'stopbar clear-sec\\ret --reason x', 'npx stopbar \\clear-secret --reason x',
    'stopbar ap\\prove-tests', 'stopbar approve-tests\\ --rev 1', 'stopbar approve\\-shell', 'stopbar a\\p\\p\\r\\o\\v\\e-shell',
    // bash drops backslash-newline inside "..." too; a nested shell drops the backslash of its own command text
    'stopbar "clear-\\\nsecret" --reason x', 'stopbar "approve-\\\ntests"', "bash -lc 'stopbar approve\\-tests'", "eval 'stopbar approve\\-shell'",
    // an escaped quote keeps the quotes paired: the backslashes drop after the quotes are read; a CRLF newline
    "echo \\'; stopbar a\\p\"p\"rove-tests --rev 1", 'echo "\\""; stopbar a\\p\'p\'rove-tests --rev 1', 'stopbar "clear-\\\r\nsecret" --reason x']
  // PowerShell: the backtick is its escape character (`- is -, a backtick-newline joins the lines, also CRLF)
  const ps = ['stopbar clear`-secret --reason x', 'stopbar app`rove-tests', 'stopbar approve-`\nshell', 'stopbar approve-`\r\nshell']
  for (const [c, tool] of [...cmds.map((x) => [x, 'Bash']), ...ps.map((x) => [x, 'PowerShell'])]) {
    const s0 = readFileSync(statePath(d), 'utf8'), steps = kernelSteps(d), k0 = kernelOf(d)
    const r = ev(d, 'PreToolUse', tool, {command: c})
    assert.equal(r.code, 2, c)
    assert.match(r.msg ?? '', /^BLOCK .*human-only/, c)
    assert.equal(events(d).filter((e) => e.source === 'hook-timing').at(-1)!.gitCalls, 0, `${c}: no git call`)
    assertOnlyHeadMoved(d, s0, c)
    assert.equal(kernelSteps(d), steps, `${c}: no kernel step`)
    const k1 = kernelOf(d)
    assert.equal(k1.secretTainted, true); assert.equal(k1.testsTainted, true)
    assert.equal(k1.secretTainted, k0.secretTainted); assert.equal(k1.testsTainted, k0.testsTainted)
  }
  // no false alarm: a backslash in a command that names no human-only command
  for (const c of ['echo a\\-b', 'node -e "console.log(1)" \\', 'ls src\\ tests', 'grep -n "x\\.y" src/a.mjs',
    'grep -n "clear\\-sec" src', 'grep -rn "approve\\-sh" src', 'echo C:\\work\\secrets-list.txt', 'echo "clear-\\\nlist"']) {
    const r = pre(d, c)
    assert.doesNotMatch(r.msg ?? '', /human-only/, c)
  }
  for (const c of ['Get-ChildItem C:\\work\\clear-list', 'Write-Output "a`-b"', 'Write-Output "approve`-sh"']) {
    const r = ev(d, 'PreToolUse', 'PowerShell', {command: c})
    assert.doesNotMatch(r.msg ?? '', /human-only/, c)
  }
})

test('K4 Write and Edit of state.json and events.jsonl are BLOCK with no git call, in a repository and in a git worktree', () => {
  const main = repo()
  const wt = join(TMP, `wt${n++}`); rmSync(wt, {recursive: true, force: true})
  g(main, 'worktree', 'add', '-q', wt)
  repo({}, wt)
  assert.match(sd(wt).replace(/\\/g, '/'), /\.git\/worktrees\/[^/]+\/stopbar$/)
  for (const d of [main, wt]) {
    for (const f of [statePath(d), logPath(d)]) {
      for (const [tool, input] of [['Write', {file_path: f, content: '{}'}], ['Edit', {file_path: f, old_string: '1', new_string: '2'}]] as const) {
        const s0 = readFileSync(statePath(d), 'utf8'), l0 = readFileSync(logPath(d))
        const r = ev(d, 'PreToolUse', tool, input)
        assert.equal(r.code, 2, `${tool} ${f}`)
        assert.match(r.msg ?? '', /^BLOCK/)
        assertOnlyHeadMoved(d, s0, `${tool} ${f}`)
        const l1 = readFileSync(logPath(d))
        assert.ok(l1.subarray(0, l0.length).equals(l0), `${tool} ${f}: events.jsonl only appended to by Stopbar`)
        const timing = events(d).filter((e) => e.source === 'hook-timing').at(-1)!
        assert.equal(timing.gitCalls, 0, `${tool} ${f}: no git call`)
      }
    }
  }
  assert.ok(existsSync(statePath(wt)))
})
