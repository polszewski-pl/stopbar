// Model 3M: regression tests of the oracle (r1d). Each case is a sequence that the oracle of r1c let pass, judged on a
// made-up behaviour of the product (a fabricated observation or saved state), without any product code.
//   node --test tests/model/oracle-check.ts
// Not part of `npm test` (tests/run-all.ts runs tests/unit only).
import assert from 'node:assert/strict'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {apply, EITHER_RULES, type Gate, type Ghost, ghost0, other, parseEv, refine, settle} from './ghost.ts'
import {type Api, canonical, classA, classOf, classP, type Ctx, env, exec, isP, judge, meta0, n1bApplies, n7, type Obs, obsKey, type Pub, resolveWorlds, runStartSaved, saveOnce, type SJ, startSaved, stateFile, treeCheck, WT} from './harness.ts'

const maxR = 3
/** The ghost after a trace, with the ids the harness sends (`<gate>-<n>` for PRE_ID). `worlds`: at each split, in order,
 *  the world the product's saved state would show (as the harness takes it); without one the join stays. */
function run(gates: Gate[], events: string[], worlds: ('a' | 'b')[] = []): Ghost {
  let h = ghost0(gates), n = 1
  for (const s of events) {
    const e = parseEv(s)
    let id: string | null = null
    if (e.t === 'PRE_ID') id = `${e.g}-${n++}`
    if (e.t === 'RES' || e.t === 'CRASH') {
      const x = h.gates[e.g!]!
      id = e.ref === 'cur' ? x.cur!.id : e.ref === 'sup' ? x.sups[0] : e.ref === 'xid' ? h.gates[other(e.g!)]!.cur!.id : e.ref === 'foreign' ? x.pre[0] ?? 'never' : null
    }
    h = apply(h, e, {maxR, id})
    if (h.worlds) { const w = worlds.shift(); const x = w ? h.worlds[w] : h; delete x.worlds; h = x }
  }
  return h
}
/** A made-up observation: the product allows (or blocks) a commit everywhere, and its status agrees with the ghost on
 *  everything else, so only the predicate under test can fail. */
function obs(h: Ghost, allowed: boolean, o: Partial<Obs> = {}, st: Partial<Pub> = {}): Obs {
  const p: Pub = {allowed, unconfirmed: [], halted: h.halted === true, buildFails: h.gates.build?.fails[0] ?? 0, testFails: h.gates.test?.fails[0] ?? 0,
    treeCounted: h.uncounted !== true, ...st}
  const failed = p.treeCounted === false ? ['working tree counted'] : []
  return {c0: allowed, st0: p, at0: {code: 0, consistent: true, allowed, failed}, c1: allowed, st: p, at: {code: 0, consistent: true, allowed, failed}, c2: true, ...o}
}
const preds = (v: string[]) => v.map((x) => x.split(' ')[0])

test('1 (A1): a result delivered again after a crash and an edit passes nothing (Q2)', () => {
  const h = run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'EDIT', 'REDELIVER'])
  assert.equal(h.gates.build!.pass, false)
  assert.ok(preds(judge(h, obs(h, true)).viol).includes('SAFE'))
  // the failure: after the edit the contract allows no count (r1c forced exactly one)
  const f = run(['build'], ['PRE_ID:build', 'CRASH:build:fail:log', 'EDIT', 'REDELIVER'])
  assert.deepEqual(refine(structuredClone(f), {buildFails: 0, testFails: 0, halted: false}), [])
})

test('2 (A2): a result with the id of a run whose tree changed passes nothing', () => {
  const a = run(['build', 'test'], ['PRE_ID:build', 'EDIT_RAW', 'RUN:test:ok', 'RES:test:ok:xid'])
  assert.equal(a.gates.build!.pass, false)
  assert.ok(preds(judge(a, obs(a, true)).viol).includes('SAFE'))
  const b = run(['build', 'test'], ['PRE_ID:build', 'RES:test:ok:xid', 'EDIT_RAW', 'RUN:test:ok', 'RES:build:ok:cur'])
  assert.equal(b.gates.build!.pass, false)
  assert.ok(preds(judge(b, obs(b, true)).viol).includes('SAFE'))
  // N7: the command's own gate is not concerned
  const c = run(['build', 'test'], ['RUN:test:ok', 'PRE_ID:build', 'RES:test:ok:xid'])
  assert.equal(c.gates.test!.pass, true)
})

test('3 (A3): an anonymous failure delivered again leaves the gate unconfirmed (Q3)', () => {
  const h = run(['build'], ['RES:build:fail:anon', 'RUN:build:ok', 'REDELIVER'])
  assert.equal(h.gates.build!.pass, false)
  assert.ok(preds(judge(h, obs(h, true)).viol).includes('SAFE'))
  // a result after a crash, delivered again on the same tree: the run's own result, a pass (LIVE when blocked)
  for (const w of ['a', 'b'] as const) assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:sync', 'REDELIVER'], [w]).gates.build!.pass, true, w)
  // a result with an id of no run of this state, and an anonymous success: never a pass (N2, N7); a green gate may
  // stay or become unconfirmed (README), a gate not green stays so
  assert.equal(run(['build'], ['RUN:build:ok', 'RES:build:ok:foreign']).gates.build!.pass, 'either')
  assert.equal(run(['build'], ['RES:build:ok:foreign']).gates.build!.pass, false)
  assert.equal(run(['build'], ['RES:build:ok:anon']).gates.build!.pass, false)
})

test('4 (A4): the counted tree comes from the ghost; the product\'s index is only compared', () => {
  const raw = run(['build'], ['RUN:build:ok', 'EDIT_RAW'])
  assert.equal(raw.uncounted, true)
  assert.deepEqual(preds(treeCheck(raw, true, 'x')), ['TREE']) // a product that claims it counted an edit no hook saw
  const synced = run(['build'], ['EDIT_RAW', 'RUN:build:ok'])
  assert.equal(synced.uncounted, false)
  assert.deepEqual(preds(treeCheck(synced, false, 'x')), ['TREE'])
  // where the contract does not say (a PreToolUse after an edit outside the hooks), nothing is claimed
  const pre = run(['build'], ['EDIT_RAW', 'PRE_ID:build'])
  assert.equal(pre.uncounted, 'either')
  assert.deepEqual(treeCheck(pre, true, 'x'), [])
  assert.ok(preds(judge(raw, obs(raw, false, {}, {treeCounted: true})).viol).includes('TREE'))
})

test('5 (B1, B2): N1 confirms the save of this very run', () => {
  const sj = (runs: SJ['runs']): SJ => ({version: 3, kernel: {scalars: {}, maps: {}}, snapshot: 's', params: {}, runs})
  const old = {id: 'build-1', rev: 1, snapshot: 's', via: 'client'}
  assert.deepEqual(startSaved('build', 'build-2', sj({build: old}), sj({build: old})).length, 1) // the old run, not this one
  assert.deepEqual(startSaved('build', 'build-2', sj({build: old}), sj({build: {...old, id: 'build-2'}})), [])
  assert.equal(startSaved('build', null, sj({build: old, anon: {build: 1}}), sj({build: old, anon: {build: 1}})).length, 1) // no new id-less start
  assert.deepEqual(startSaved('build', null, sj({anon: {build: 0}}), sj({build: {...old, id: 'u', via: 'anon'}, anon: {build: 1}})), [])
  assert.equal(runStartSaved('build', sj({build: old}), old).length, 1) // the command saw the run open before
  const openRun = {...old, id: 'r0', via: 'run'}
  assert.equal(runStartSaved('build', sj({build: openRun}), openRun).length, 1) // a `stopbar run` start, but the one open before
  assert.equal(runStartSaved('build', null, {...old, id: 'r', via: 'client'}).length, 1) // not a start of stopbar run
  assert.deepEqual(runStartSaved('build', sj({build: old}), {...old, id: 'r', via: 'run'}), [])
})

test('6 (B3): the state reached is observed before the other gate runs, and that run is checked', () => {
  const h = run(['build'], ['PRE_ID:build'])
  // a product that allows a commit in the state reached (r1c ran the other gate first and looked only after it)
  assert.ok(judge(h, obs(h, false, {c0: true})).viol.some((v) => v.startsWith('SAFE reached state')))
  const ok = run(['build'], ['RUN:build:ok'])
  const bad = judge(ok, obs(ok, false, {oth: {code: 1, ran: true, unconfirmed: false}, c1: true}, {allowed: false}))
  assert.ok(bad.viol.some((v) => v.startsWith('LIVENESS stopbar run of the other gate')))
})

test('7 (B4): counters and halted of the public status are compared with the ghost', () => {
  const h = run(['build'], ['RUN:build:fail'])
  assert.ok(preds(judge(h, obs(h, false, {}, {buildFails: 0})).viol).includes('N3'))
  assert.ok(preds(judge(h, obs(h, false, {}, {halted: true})).viol).includes('HALT'))
  // N7 around a result of a replaced run: the public counters must not move
  const p: Pub = {buildFails: 0, testFails: 0, halted: false}
  assert.equal(n7('sup', p, {...p, buildFails: 1}, '').length, 1)
})

test('8 (B5): an anonymous result delivered again does not close a newer open run', () => {
  const h = run(['build'], ['PRE_ANON:build', 'RES:build:ok:anon', 'PRE_ANON:build', 'REDELIVER'])
  assert.equal(h.gates.build!.cur!.st, 'open')
  // a product that no longer shows that run as unconfirmed
  assert.ok(preds(judge(h, obs(h, false, {}, {unconfirmed: []})).viol).includes('N1a'))
})

test('A (r1e): a failure never passes, also delivered again after a crash and an edit back (N2)', () => {
  const h = run(['build'], ['PRE_ID:build', 'CRASH:build:fail:log', 'EDIT', 'EDIT_BACK', 'REDELIVER'])
  assert.equal(h.gates.build!.pass, false)
  assert.ok(preds(judge(h, obs(h, true)).viol).includes('SAFE'))
})

test('B (r1e): after a sure sync the product knows the change, also when an uncertain sync saw it first (Q2)', () => {
  const h = run(['build'], ['PRE_ID:build', 'EDIT_RAW', 'EXHAUST', 'RESUME', 'RES:build:fail:anon', 'RES:build:fail:cur'])
  assert.deepEqual(h.gates.build!.fails, [0, 0])
  assert.deepEqual(preds(refine(structuredClone(h), {buildFails: 1, testFails: 0, halted: false})), ['N3'])
  // a success no longer resets the counter either (the PreToolUse of the other gate is the uncertain sync)
  const s = run(['build', 'test'], ['PRE_ID:build', 'RES:build:fail:cur', 'PRE_ID:build', 'EDIT_RAW', 'PRE_ID:test', 'RES:build:fail:anon', 'RES:build:ok:cur'])
  assert.deepEqual(s.gates.build!.fails, [1, 1])
})

test('D: every either of a gate comes from a named rule with a row in README', () => {
  const dir = import.meta.dirname
  const ghost = readFileSync(join(dir, 'ghost.ts'), 'utf8'), harness = readFileSync(join(dir, 'harness.ts'), 'utf8')
  const readme = readFileSync(join(dir, 'README.md'), 'utf8')
  const code = (s: string) => s.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
  // the literal appears only in the type, the helpers and the halt interval (not a gate)
  const allowed = [/export type Tri =/, /const tri =/, /export const either =/, /export const uncountedOf =/, /h\.halted/]
  for (const l of code(ghost)) if (l.includes("'either'")) assert.ok(allowed.some((r) => r.test(l)), `either without a rule: ${l.trim()}`)
  for (const l of code(harness)) if (!/\b[hx]\.(uncounted|halted)/.test(l)) assert.ok(!l.includes("'either'"), `either without a rule in harness.ts: ${l.trim()}`)
  // join only through both(rule, ...)
  for (const l of code(ghost)) if (/(^|[^.\w])join\(/.test(l)) assert.ok(/const both =|export function join\(/.test(l), `join without a rule: ${l.trim()}`)
  // every rule is used and has its row
  for (const r of EITHER_RULES) {
    assert.ok([`either('${r}')`, `both('${r}'`, `pickOrJoin(ctx, '${r}'`, `rule: '${r}'`, `split('${r}'`].some((u) => ghost.includes(u)) || harness.includes(`either('${r}')`), `rule ${r} is not used`)
    assert.ok(readme.split('\n').some((l) => l.startsWith(`| \`${r}\` |`)), `rule ${r} has no row in README`)
  }
})

test('Class 2 (r1f): a crash at the log write leaves the log one entry behind; keys and CONS know it', () => {
  const crash = run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log']), res = run(['build'], ['PRE_ID:build', 'RES:build:ok:cur'])
  assert.equal(crash.lb, true)
  assert.equal(res.lb, false)
  // the same saved state: the keys must still differ, so the two states take no shared observation
  const sj: SJ = {version: 3, kernel: {scalars: {treeRev: 1, buildOkRev: 1, spent: 3, capNow: 60}, maps: {}}, snapshot: 's', params: {}, runs: {done: ['build-1']}}
  assert.notEqual(obsKey(crash, sj), obsKey(res, sj))
  assert.notEqual(canonical(crash, sj), canonical(res, sj))
  // a hook does not bring the log to the state; `stopbar run` and a reset do (r1g, class 2)
  assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'PRE_ID:build']).lb, true)
  assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'RUN:build:ok']).lb, false)
  assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'RESET']).lb, false)
  assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'EDIT_RAW']).lb, true)
  // CONS: attest may say "log matches state" (and an uncounted tree) and nothing else, and only while the log is behind
  const at = (failed: string[]) => ({code: 1, consistent: false, allowed: false, failed})
  const cons = (h: Ghost, failed: string[]) => preds(judge(h, obs(h, false, {at0: at(failed)})).viol).includes('CONS')
  assert.equal(cons(crash, ['log matches state']), false)
  // r1h: 'working tree counted' must agree with status (here: counted), so with it the pair is a CONS (TREE covers the tree)
  assert.equal(cons(crash, ['log matches state', 'working tree counted']), true)
  assert.equal(cons(crash, ['log matches state', 'config params = state params']), true)
  assert.equal(cons(res, ['log matches state']), true)
  // the commit verdict of attest must still agree with PreToolUse
  assert.ok(preds(judge(crash, obs(crash, false, {at0: {...at(['log matches state']), allowed: true}})).viol).includes('CONS'))
})

// r1g: the classes of the r1f run on Linux (.test-out/orch/r1f-linux-violations.txt, line numbers there)
test('r1g class 1 (lines 0, 2): another payload on a run after its crash, delivered again, is not the crash payload', () => {
  // line 0: the crash saved the failure; the success with the same id and its second delivery change nothing
  const a = run(['build'], ['PRE_ID:build', 'CRASH:build:fail:log', 'RES:build:ok:cur', 'REDELIVER'], ['a'])
  assert.deepEqual(refine(structuredClone(a), {buildFails: 1, testFails: 0, halted: false}), [])
  // line 2: the crash saved the success; the failure with the same id, delivered again, does not take the pass away
  const b = run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', 'RES:build:fail:cur', 'REDELIVER'], ['a'])
  assert.notEqual(b.gates.build!.pass, false)
  assert.ok(!preds(judge(b, obs(b, true, {at0: {code: 1, consistent: false, allowed: true, failed: ['log matches state']}})).viol).includes('SAFE'))
  // the crash payload itself, delivered again, still counts once
  for (const w of ['a', 'b'] as const) assert.deepEqual(run(['build'], ['PRE_ID:build', 'CRASH:build:fail:log', 'REDELIVER'], [w]).gates.build!.fails, [1, 1], w)
})

test('r1g class 2 (lines 8, 9): the log stays behind after hooks; a refused run of the other gate does not bring it', () => {
  const h = run(['build'], ['RUN:build:edit', 'PRE_ID:build', 'CRASH:build:ok:log', 'PRE_ID:build'])
  assert.equal(h.lb, true)
  const bad = {code: 1, consistent: false, allowed: false, failed: ['log matches state']}
  assert.ok(!preds(judge(h, obs(h, false, {at0: bad})).viol).includes('CONS'))
  // line 8: halted, the other gate's run is refused, so the second observation still sees the log behind
  const k = run(['build'], ['RUN:build:fail', 'RUN:build:fail', 'PRE_ID:build', 'CRASH:build:fail:log'])
  assert.deepEqual(refine(k, {buildFails: 3, testFails: 0, halted: true}), []) // the product's counter, as exec refines it
  assert.equal(k.halted, true)
  assert.ok(!preds(judge(k, obs(k, false, {at0: bad, at: bad, oth: {code: 2, ran: false, unconfirmed: false}, c2: false, c3: true})).viol).includes('CONS'))
  // a run that ran brings the log to the state: then the second observation must be consistent
  assert.ok(preds(judge(h, obs(h, false, {at0: bad, at: bad, oth: {code: 0, ran: true, unconfirmed: false}})).viol).includes('CONS'))
})

test('r1g class 3 (line 3): after a reset of a damaged state an id-less payload delivered again is a first delivery', () => {
  const h = run(['build'], ['RES:build:int:anon', 'RESET_BROKEN', 'PRE_ANON:build', 'REDELIVER'])
  assert.notEqual(h.gates.build!.cur!.st, 'open')
  assert.ok(!preds(judge(h, obs(h, false, {}, {unconfirmed: []})).viol).includes('N1a'))
  // after a plain reset either may hold: the run may stay open (N1a then needs it shown) or be closed
  const r = run(['build'], ['RES:build:int:anon', 'RESET', 'PRE_ANON:build', 'REDELIVER'])
  assert.equal(r.gates.build!.cur!.st, 'maybe')
})

test('r1g class 4 (line 29): N1b only for a crash of a run that is surely current', () => {
  assert.equal(n1bApplies(run(['build'], ['EDIT_RAW', 'PRE_ID:build', 'RES:build:ok:anon', 'RES:build:ok:anon']), 'build'), false)
  assert.equal(n1bApplies(run(['build'], ['PRE_ID:build']), 'build'), true)
  assert.equal(n1bApplies(run(['build'], ['PRE_ID:build', 'EDIT']), 'build'), false)
})

test('r1g class 5 (line 49): a result that halts the session may leave the tree uncounted', () => {
  const h = run(['build'], ['RUN:build:fail', 'RUN:build:fail', 'PRE_ID:build', 'EDIT_RAW', 'RES:build:fail:cur'])
  assert.notEqual(h.halted, false) // the third failure may count (the change may not be counted yet), so it may halt
  assert.equal(h.uncounted, 'either')
  assert.deepEqual(treeCheck(h, false, 'x'), [])
  // a result that does not halt still syncs surely
  assert.equal(run(['build'], ['PRE_ID:build', 'EDIT_RAW', 'RES:build:fail:cur']).uncounted, false)
})

test('class P (lines 1, 4, 6; product, 3A2/3N): the ghost keeps the pass of an edit back after an outside edit false', () => {
  for (const t of [['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur'], ['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', 'EDIT_BACK']]) {
    const h = run(['build'], t)
    assert.equal(h.gates.build!.pass, false, t.join(' '))
  }
  assert.deepEqual(run(['build'], ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']).gates.build!.fails, [0, 0])
})

test('r1h 1: the worlds of a crash are bound to what it left; a failure is never counted twice (N3)', () => {
  const h = apply(apply(ghost0(['build']), parseEv('PRE_ID:build'), {maxR, id: 'build-1'}), parseEv('CRASH:build:fail:log'), {maxR, id: 'build-1'})
  assert.ok(h.worlds)
  const sj = (fails: number, runs: SJ['runs']): SJ => ({version: 3, kernel: {scalars: {treeRev: 1, buildFails: fails, testFails: 0, halted: 0}, maps: {}}, snapshot: 's', params: {}, runs})
  const open = {id: 'build-1', rev: 1, snapshot: 's', via: 'client'}
  // the crash saved the failure (counter 1, the run closed): a first delivery of a failure with the same id adds nothing
  const saved = resolveWorlds(h, sj(1, {done: ['build-1']}))
  assert.equal(saved.worlds, undefined)
  assert.deepEqual(saved.gates.build!.fails, [1, 1])
  const again = apply(saved, parseEv('RES:build:fail:cur'), {maxR, id: 'build-1'})
  assert.deepEqual(preds(refine(resolveWorlds(again, sj(2, {done: ['build-1']})), {buildFails: 2, testFails: 0, halted: false})), ['N3'])
  // a marker (counter 0, the run open): that failure is the run's result and counts once
  const marker = resolveWorlds(h, sj(0, {build: open}))
  assert.deepEqual(marker.gates.build!.fails, [0, 0])
  const first = apply(marker, parseEv('RES:build:fail:cur'), {maxR, id: 'build-1'})
  assert.deepEqual(first.gates.build!.fails, [1, 1])
  // a state that fits neither world (counter 1, run open) keeps the join, and the counter check decides
  assert.notEqual(resolveWorlds(h, sj(1, {build: open})).gates.build!.cur!.st, undefined)
  // the same for a result with the other gate's id and for a result while halted: one world, not a mix
  const x = apply(apply(ghost0(['build', 'test']), parseEv('PRE_ID:build'), {maxR, id: 'build-1'}), parseEv('RES:test:fail:xid'), {maxR, id: 'build-1'})
  assert.ok(x.worlds)
  const sj2 = (fails: number, runs: SJ['runs']): SJ => ({...sj(fails, runs), kernel: {scalars: {treeRev: 1, buildFails: fails, testFails: 0, halted: 0}, maps: {}}})
  assert.deepEqual(resolveWorlds(x, sj2(1, {done: ['build-1']})).gates.build!.fails, [1, 1])
  assert.deepEqual(resolveWorlds(x, sj2(0, {build: open})).gates.build!.fails, [0, 0])
})

test('r1h 2: a result that may halt syncs surely when the counter shows the session is not halted', () => {
  const trace = ['RUN:build:fail', 'PRE_ID:build', 'EDIT_RAW', 'RES:build:fail:cur']
  // two failures counted, the third may count (the change may not be counted yet): halted is open
  const h = run(['build'], ['RUN:build:fail', ...trace])
  assert.equal(h.halted, 'either')
  assert.equal(h.ps, true)
  const notHalted = structuredClone(h)
  assert.deepEqual(refine(notHalted, {buildFails: 2, testFails: 0, halted: false}), [])
  settle(notHalted)
  assert.equal(notHalted.uncounted, false)
  assert.deepEqual(preds(treeCheck(notHalted, false, 'x')), ['TREE']) // TREE works in a session not halted
  const halted = structuredClone(h)
  assert.deepEqual(refine(halted, {buildFails: 3, testFails: 0, halted: true}), [])
  settle(halted)
  assert.equal(halted.uncounted, 'either')
  assert.deepEqual(treeCheck(halted, false, 'x'), [])
})

test('r1h 4: attest "working tree counted" must agree with status', () => {
  const h = run(['build'], ['RUN:build:ok'])
  const at = {code: 0, consistent: true, allowed: false, failed: ['working tree counted']}
  assert.ok(judge(h, obs(h, false, {at0: at})).viol.some((v) => v.includes('working tree counted')))
  const raw = run(['build'], ['RUN:build:ok', 'EDIT_RAW'])
  assert.ok(!judge(raw, obs(raw, false, {at0: at})).viol.some((v) => v.includes('working tree counted')))
})

test('r1i LIVE: a result while halted passes nothing (kernel L4.4); after RESUME no pass is owed', () => {
  // Linux r1h, one-build LIVE: PRE_ID, EXHAUST, RES ok cur, RESUME (the product closes the run, keeps buildOkRev)
  for (const w of ['a', 'b'] as const) {
    const h = run(['build'], ['PRE_ID:build', 'EXHAUST', 'RES:build:ok:cur', 'RESUME'], [w])
    assert.equal(h.gates.build!.pass, false, w)
    assert.deepEqual(judge(h, obs(h, false)).live, [], w)
  }
  // a failure while halted counts nothing either
  const f = run(['build'], ['PRE_ID:build', 'EXHAUST', 'RES:build:fail:cur'], ['a'])
  assert.deepEqual(f.gates.build!.fails, [0, 0])
  // r1j, negative: a product that passes or counts such a result is reported
  for (const w of ['a', 'b'] as const) {
    const halted = run(['build'], ['PRE_ID:build', 'EXHAUST', 'RES:build:ok:cur'], [w])
    // r1k: while halted no observation tells the rules apart (the halt alone blocks the commit): the ghost's own pass does
    assert.equal(halted.gates.build!.pass, false, `${w}: no pass from a result while halted`)
    const after = run(['build'], ['PRE_ID:build', 'EXHAUST', 'RES:build:ok:cur', 'RESUME'], [w])
    assert.ok(preds(judge(after, obs(after, true)).viol).includes('SAFE'), `${w}: a pass kept for after RESUME`)
    const cnt = run(['build'], ['PRE_ID:build', 'EXHAUST', 'RES:build:fail:cur'], [w])
    assert.ok(preds(judge(cnt, obs(cnt, false, {}, {buildFails: 1})).viol).includes('N3'), `${w}: a count in status while halted`)
    assert.ok(preds(refine(cnt, {buildFails: 1, testFails: 0, halted: true})).includes('N3'), `${w}: a count in state.json while halted`)
  }
})

test('r1i dedup: the key holds whether attest finds the log at the state; an interrupted or lost run does not rebase it', () => {
  // Linux r1h, one-build dedup: PRE_ID, CRASH ok log, RUN int | RUN lost (the log stays behind; r1h cleared lb)
  for (const k of ['int', 'lost']) assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', `RUN:build:${k}`]).lb, true, k)
  for (const k of ['ok', 'fail', 'edit']) assert.equal(run(['build'], ['PRE_ID:build', 'CRASH:build:ok:log', `RUN:build:${k}`]).lb, false, k)
  // two states that differ only in what attest says of the log (one hook rebased it, another did not) get two keys
  const h = run(['build'], ['PRE_ID:build', 'RES:build:fail:anon', 'CRASH:build:fail:log', 'PRE_ID:build'])
  const sj: SJ = {version: 3, kernel: {scalars: {treeRev: 1, buildFails: 1}, maps: {}}, snapshot: 's', params: {}, runs: {}}
  const m = (lm: boolean) => ({n: 3, lastRaw: null, lastAdapter: null, fp: {}, tc: true, lm})
  assert.notEqual(canonical(h, sj, m(true)), canonical(h, sj, m(false)))
  assert.notEqual(obsKey(h, sj, m(true)), obsKey(h, sj, m(false)))
})

test('r1j: exec asks attest for lm while the log may be behind; no answer gives null, a note and a busy lock is seen', async () => {
  // exec itself on a made-up product: hooks that save a state, and the given answer of attest
  const tmp0 = join(WT, '.test-out')
  mkdirSync(tmp0, {recursive: true})
  const tmp = mkdtempSync(join(tmp0, 'oracle-')), root = join(tmp, 'repo'), cwd = process.cwd()
  mkdirSync(dirname(stateFile(root)), {recursive: true})
  writeFileSync(join(root, 'code.txt'), 'c0\n')
  const sj = (id: string | null): SJ => ({version: 3, kernel: {scalars: {treeRev: 1, buildFails: 0, testFails: 0, halted: 0, capNow: 60, spent: 0}, maps: {}}, snapshot: 's', params: {}, runs: id ? {build: {id, rev: 1, snapshot: 's', via: 'id'}} : {}})
  let asked = 0, answer: () => {code: number; msg?: string} = () => ({code: 0, msg: '{}'})
  const api = {handle: (raw: string) => { const e = JSON.parse(raw) as {hook_event_name: string; tool_use_id?: string}; if (e.hook_event_name === 'PreToolUse') writeFileSync(stateFile(root), JSON.stringify(sj(e.tool_use_id ?? null))); return {code: 0} },
    attest: () => { asked++; return answer() }} as unknown as Api
  const c: Ctx = {api, root, cfg: {maxR, cap: 60}, tmp}
  const checks = (ok: boolean) => ({code: ok ? 0 : 1, msg: JSON.stringify({consistent: ok, checks: [{name: 'log matches state', ok}]})})
  try {
    writeFileSync(stateFile(root), JSON.stringify(sj(null)))
    const pre = await exec(c, ghost0(['build']), meta0(), parseEv('PRE_ID:build'))
    assert.equal(pre.meta.lm, null)
    assert.equal(asked, 0, 'attest is asked only while the log may be behind')
    const crash = async (f: typeof answer) => { answer = f; env.lockBusy = 0; return exec(c, pre.ghost, pre.meta, parseEv('CRASH:build:ok:log')) }
    assert.equal((await crash(() => checks(true))).meta.lm, true)
    assert.equal((await crash(() => checks(false))).meta.lm, false)
    const threw = await crash(() => { throw new Error('lock held by 1: busy') })
    assert.equal(threw.meta.lm, null)
    assert.ok(threw.notes.some((n) => n.startsWith('ATTEST gave no answer')))
    assert.ok(env.lockBusy > 0, 'the lock in the error is seen, so the worker repeats the step')
    const bad = await crash(() => ({code: 0, msg: 'not json'}))
    assert.equal(bad.meta.lm, null)
    // r1k: an answer without the list of checks, or with the exit of a damaged file, says nothing of the log
    for (const [what, f] of [['no checks', () => ({code: 0, msg: JSON.stringify({consistent: true})})], ['checks not a list', () => ({code: 1, msg: JSON.stringify({consistent: false, checks: {}})})],
      ['exit 2', () => ({code: 2, msg: JSON.stringify({consistent: false, checks: [{name: 'log matches state', ok: true}]})})]] as const) {
      const x = await crash(f)
      assert.equal(x.meta.lm, null, what)
      assert.ok(x.notes.some((n) => n.startsWith('ATTEST gave no answer')), what)
    }
    // exit 1 with the list: the state and the log disagree, and the list says on which check
    assert.equal((await crash(() => ({code: 1, msg: JSON.stringify({consistent: false, checks: [{name: 'log matches state', ok: true}, {name: 'other', ok: false}]})}))).meta.lm, true)
  } finally { env.lockBusy = 0; process.chdir(cwd); rmSync(tmp, {recursive: true, force: true}) }
})

test('r1j: the key names the run that the id of the last payload names (REDELIVER)', () => {
  const sj = (done: string[], runs: SJ['runs'] = {}): SJ => ({version: 3, kernel: {scalars: {treeRev: 1}, maps: {}}, snapshot: 's', params: {}, runs: {...runs, done}})
  const withLast = (h: Ghost, id: string | null, ref: 'foreign' | 'xid' | 'cur' = 'foreign'): Ghost => ({...structuredClone(h), last: {g: 'build', k: 'ok', ref, id, adapter: 'claude'}})
  const key = (h: Ghost, s: SJ) => canonical(h, s, {...meta0(), tc: true, lm: null})
  // one gate, both ids are foreign to the ghost: one is a run the product closed, the other no run at all
  const h = run(['build'], ['PRE_ID:build'])
  const s = sj(['old-1', 'old-2'])
  const keys = [key(withLast(h, 'old-1'), s), key(withLast(h, 'old-2'), s), key(withLast(h, 'never'), s), key(withLast(h, null), s), key(withLast(h, 'build-1', 'cur'), s)]
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(key(withLast(h, 'never'), s), key(withLast(h, 'never-2'), s)) // the name of an unknown id does not matter
  // two gates, a result of build with the id of test's run: current then, replaced now
  const two = run(['build', 'test'], ['PRE_ID:test', 'PRE_ID:test'])
  assert.notEqual(key(withLast(two, 'test-2', 'xid'), sj([])), key(withLast(two, 'test-1', 'xid'), sj([])))
  // and which of two replaced runs
  const three = run(['build'], ['PRE_ID:build', 'PRE_ID:build', 'PRE_ID:build'])
  assert.notEqual(key(withLast(three, 'build-1'), sj([])), key(withLast(three, 'build-2'), sj([])))
})

test('r1j: a state file is saved once and whole', () => {
  const tmp0 = join(WT, '.test-out')
  mkdirSync(tmp0, {recursive: true})
  const tmp = mkdtempSync(join(tmp0, 'oracle-')), f = join(tmp, 's.json')
  try {
    assert.equal(saveOnce(f, 'one'), true)
    assert.equal(saveOnce(f, 'two'), false)
    assert.equal(readFileSync(f, 'utf8'), 'one')
    assert.deepEqual(readdirSync(tmp), ['s.json'])
    assert.ok(existsSync(f))
  } finally { rmSync(tmp, {recursive: true, force: true}) }
})

test('r1i: the signature of the known product defect P', () => {
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']), true)
  assert.equal(classP(['PRE_ID:test', 'RUN:test:edit', 'PRE_ID:test', 'CRASH:test:ok:log', 'EDIT_BACK']), true)
  assert.equal(classP(['PRE_ID:build', 'EDIT_RAW', 'EDIT_BACK', 'RES:build:fail:cur']), false)
  assert.equal(classP(['PRE_ID:build', 'CRASH:build:fail:log', 'RES:build:ok:cur', 'REDELIVER']), false)
  // r1j, not P: the tree was counted before the start, or a reset or a run came in between or before the result
  for (const x of ['RES:build:bg:anon', 'REDELIVER', 'EDIT', 'EDIT_BACK', 'RUN:build:ok', 'RESET', 'RESET_BROKEN', 'INIT_FORCE']) {
    assert.equal(classP(['EDIT_RAW', x, 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']), false, `before the start: ${x}`)
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', x, 'EDIT_BACK', 'RES:build:fail:cur']), false, `before the edit back: ${x}`) // EDIT_BACK twice: back at the content of the start (Q10)
  }
  for (const x of ['RESET', 'RESET_BROKEN', 'INIT_FORCE', 'RUN:build:ok', 'EDIT']) assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', x, 'RES:build:fail:cur']), false, `before the result: ${x}`)
  // any edit back of the trace (r1i looked at the first one only), after an outside edit of its own
  assert.equal(classP(['EDIT_RAW', 'EDIT_BACK', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']), true)
  assert.equal(classP(['EDIT_RAW', 'EDIT_BACK', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']), false)
  // the Linux examples of r1h
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:anon', 'RES:build:fail:cur']), true, 'r1m: an id-less result of the same content in between keeps it')
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EDIT_RAW', 'RES:build:fail:cur']), true)
  assert.equal(classP(['PRE_ANON:build', 'EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', 'EDIT_BACK']), true)
  // the Linux examples of r1i: HALT and LIVENESS from the third failure, RESUME in between, a second outside edit and edit
  // back to the counted content (all replayed: the same defect), and an interrupted id-less run (another class)
  assert.equal(classP(['RUN:build:fail', 'RUN:build:fail', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:fail:cur']), true)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', 'RESUME', 'EDIT_BACK']), true, 'r1m: RESUME in between keeps it')
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EDIT_RAW', 'EDIT_BACK', 'RES:build:ok:cur']), true)
  assert.equal(classP(['RUN:build:ok', 'EDIT_RAW', 'PRE_ANON:build', 'EDIT_BACK', 'RES:build:int:anon']), false)
  // a new start with an id replaces the run
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'PRE_ID:build', 'RES:build:ok:cur']), false)
  // r1k: only a result of the run with the id (ok or fail of it, the same delivered again, a crash after it) makes P
  for (const r of ['RES:build:ok:foreign', 'RES:build:fail:foreign', 'RES:build:ok:sup', 'RES:build:fail:sup', 'RES:build:ok:anon', 'RES:build:fail:anon',
    'RES:build:bg:cur', 'RES:build:bg:anon', 'RES:build:nox:anon', 'RES:build:int:cur', 'RES:build:int:anon', 'EXHAUST', 'RESUME', 'PRE_ANON:build', 'EDIT_RAW', 'REDELIVER'])
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', r]), false, `not a result of the run: ${r}`)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EXHAUST']), false)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK']), false)
  for (const r of ['RES:build:ok:cur', 'RES:build:fail:cur', 'CRASH:build:ok:log', 'CRASH:build:fail:sync'])
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', r]), true, `a result of the run: ${r}`)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur', 'REDELIVER']), true, 'its result delivered again')
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'RES:build:fail:anon', 'EDIT_BACK', 'REDELIVER']), false, 'an id-less result delivered again')
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:cur', 'RES:build:ok:cur']), false, 'a result after the interrupt of the run')
  // the result came first and was not synced (a crash at the log); the edit back that syncs it is the violating event
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', 'EDIT_BACK']), true)
  // a later event of another kind is the violating one: not P
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur', 'RES:build:ok:foreign']), false)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur', 'EXHAUST']), false)
  // r1k: P counts only the predicates the defect shows; a FAIL of the harness or another predicate never
  const p = ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur']
  for (const x of ['SAFE', 'N3', 'HALT', 'LIVENESS']) assert.equal(isP(x, p), true, x)
  for (const x of ['FAIL', 'N1a', 'N2', 'STATE', 'CONS', 'N7']) assert.equal(isP(x, p), false, x)
  assert.equal(isP('SAFE', ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EXHAUST']), false)
  // r1l (A): an event outside the signature between the start and the result or the edit back makes it no P; the
  // failure counted while halted is a matter of halted-result (L4.4), not P
  const halt = ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EXHAUST', 'RES:build:fail:cur']
  assert.equal(classP(halt), false)
  for (const x of ['N3', 'HALT']) assert.equal(isP(x, halt), false, x)
  // r1m (U1): these end the signature (EXHAUST stays outside P, the halt is a matter of halted-result)
  for (const x of ['EXHAUST', 'PRE_ANON:build', 'REDELIVER', 'RES:build:int:cur', 'RUN:build:ok', 'RESET', 'EDIT']) { // a new PRE_ID: test 'a new start with an id replaces the run'
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', x, 'EDIT_BACK', 'RES:build:fail:cur']), false, `before the edit back: ${x}`)
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', x, 'RES:build:fail:cur']), false, `before the result: ${x}`)
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', x, 'EDIT_BACK']), false, `between the result and the edit back: ${x}`)
  }
  // r1m (U1): the 11 groups the review found to be P on the data of r1i (each replayed there to the same cause): another
  // result that names no run of this content's start, or RESUME, between the edit back and the result keeps the
  // signature; before the edit back a result syncs the outside edit (the product then knows it), RESUME syncs nothing
  const keep = ['RES:build:ok:anon', 'RES:build:fail:anon', 'RES:build:int:anon', 'RES:build:bg:anon', 'RES:build:nox:anon', 'RES:build:ok:foreign',
    'RES:build:fail:foreign', 'RES:build:ok:sup', 'RES:build:fail:sup', 'RES:build:bg:cur', 'RESUME']
  assert.equal(keep.length, 11)
  for (const x of keep) {
    for (const r of ['RES:build:fail:cur', 'RES:build:ok:cur']) assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', x, r]), true, `before the result: ${x}, ${r}`)
    assert.equal(isP('N3', ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', x, 'RES:build:fail:cur']), true, `N3: ${x}`)
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', x, 'EDIT_BACK', 'RES:build:fail:cur']), x === 'RESUME', `before the edit back: ${x}`)
    assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', x, 'EDIT_BACK']), x === 'RESUME', `between the result and the edit back: ${x}`)
    // the payload of such a result is no result of the run: delivered again it is no result of the run either
    if (x !== 'RESUME') assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur', x, 'REDELIVER']), false, `REDELIVER after ${x}`)
  }
  // two of them in a row (the data of r1i has them)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:anon', 'RES:build:int:anon', 'RES:build:ok:cur']), true)
  // the events of the signature in between keep it: another outside edit and edit back, the same result again
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'EDIT_RAW', 'EDIT_BACK', 'RES:build:ok:cur']), true)
  // r1l (B): REDELIVER sends the last RES or CRASH payload (harness: lastRaw), also after an edit back
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'CRASH:build:ok:log', 'EDIT_BACK', 'REDELIVER']), true)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'RES:build:ok:cur', 'EDIT_RAW', 'EDIT_BACK', 'REDELIVER']), false, 'its result synced the outside edit')
  assert.equal(classP(['RES:build:fail:anon', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'REDELIVER']), false, 'the last payload is an id-less result of before the start')
  // r1m (U3): a new start: the result payload of the run before it is no result of the new run
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'RES:build:ok:cur', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'REDELIVER']), false)
  assert.equal(classP(['EDIT_RAW', 'PRE_ID:build', 'RES:build:ok:cur', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur']), true, 'its own result is')
})

test('r1m: class A, an interrupt after an edit back to the content of the last pass (the 60 SAFE per gate of r1i outside P)', () => {
  // the shapes of r1i: a pass (RUN ok, RES ok cur, a crash after a pass), an outside edit, a start with or without an
  // id, an edit back, the interrupt of that run
  for (const pass of [['RUN:build:ok'], ['PRE_ID:build', 'RES:build:ok:cur'], ['PRE_ID:build', 'CRASH:build:ok:log'], ['RES:build:nox:anon', 'RUN:build:ok']])
    for (const [s, i] of [['PRE_ID:build', 'RES:build:int:cur'], ['PRE_ANON:build', 'RES:build:int:anon']]) {
      const t = [...pass, 'EDIT_RAW', s, 'EDIT_BACK', i]
      assert.equal(classA('SAFE', t), true, t.join(' '))
      assert.equal(classOf('SAFE', t), 'A', t.join(' '))
      assert.equal(classA('N3', t), false, `only SAFE: ${t.join(' ')}`)
    }
  // not A: no pass before, a failure as the pass, no edit back, a result that is no interrupt, the other id
  for (const t of [['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:cur'], ['RUN:build:fail', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:cur'],
    ['RUN:build:ok', 'EDIT_RAW', 'PRE_ID:build', 'RES:build:int:cur'], ['RUN:build:ok', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur'],
    ['RUN:build:ok', 'EDIT_RAW', 'PRE_ANON:build', 'EDIT_BACK', 'RES:build:int:cur'], ['RUN:build:ok', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:anon']])
    assert.equal(classA('SAFE', t), false, t.join(' '))
  // P comes first, the classes do not overlap
  assert.equal(classOf('SAFE', ['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur']), 'P')
  assert.equal(classOf('FAIL', ['RUN:build:ok', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:cur']), 'other')
})

test('r1l: attest without the list of checks while it says it is consistent is CONS', () => {
  for (const ev of [['RUN:build:ok', 'EDIT_RAW'], ['RUN:build:ok']]) {
    const h = run(['build'], ev)
    const at = {code: 0, consistent: true, allowed: false}
    assert.ok(preds(judge(h, obs(h, false, {at0: at})).viol).includes('CONS'), `${ev.join(' ')}: no list`)
    // r1m (U9): exit 1 is CONS anyway; the message of this rule must be there
    const list = (v: string[]) => v.some((x) => x.startsWith('CONS') && x.includes('without the list of checks'))
    assert.ok(list(judge(h, obs(h, false, {at0: at})).viol), `${ev.join(' ')}: no list, its message`)
    assert.ok(list(judge(h, obs(h, false, {at0: {...at, code: 1, consistent: false}})).viol), `${ev.join(' ')}: exit 1, no list`)
    assert.ok(!preds(judge(h, obs(h, false)).viol).includes('CONS'), `${ev.join(' ')}: with the list as status says`)
    // r1m (U4): rule C for the second observation (after the other gate's run) too
    const o = {...obs(h, false), oth: {code: 0, ran: true, unconfirmed: false}}
    assert.ok(list(judge(h, {...o, at: at}).viol.filter((x) => x.includes('other gate passed'))), `${ev.join(' ')}: second observation, no list`)
    assert.ok(!list(judge(h, o).viol), `${ev.join(' ')}: second observation with the list`)
  }
})

test('r1m: CONS of status and attest are separate rules (U4)', () => {
  const h = run(['build'], ['RUN:build:ok'])
  const cons = (o: Obs) => judge(h, o).viol.filter((x) => x.startsWith('CONS reached state'))
  // status failed: one CONS of status, no comparison of its missing commitAllowedNow
  const e = cons(obs(h, false, {}, {error: 'exit 2: damaged'}))
  assert.equal(e.filter((x) => x.includes('status failed')).length, 1, JSON.stringify(e))
  assert.equal(e.filter((x) => x.includes('status commitAllowedNow')).length, 0, JSON.stringify(e))
  // attest without the list and status that disagrees with the commit decision: both messages
  const both = cons(obs(h, false, {at0: {code: 0, consistent: true, allowed: false}}, {allowed: true}))
  assert.ok(both.some((x) => x.includes('without the list of checks')), JSON.stringify(both))
  assert.ok(both.some((x) => x.includes('status commitAllowedNow=true')), JSON.stringify(both))
})
