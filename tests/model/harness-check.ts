// Model 3M: tests of the harness itself, not of the oracle (r1k-r1m): the keys of the states and their roots, the dedup
// sample (the helpers and a real worker), the sums of merge.ts, reclass.ts on made-up decisions, and run.ts on copies of
// tests/model: a control run, injected faults (FAIL, outside P, a gap, exit 1) and findings it classifies itself (P, A,
// other, a transition with its own event).
//   node --test tests/model/harness-check.ts
// The run.ts cases use the build in dist/, at most 6 processes at a time, a few minutes. Not part of the project's test
// script.
import assert from 'node:assert/strict'
import {execFile, fork} from 'node:child_process'
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {gzipSync} from 'node:zlib'
import {type Ctx, clsOf, DupKinds, dupKind, dupWanted, isolateGit, keyOf, loadApi, makeRoot, pickDup, snap, WT} from './harness.ts'
import type {ExpandOut, ExpandTask} from './worker.ts'

const tmpIn = () => { mkdirSync(join(WT, '.test-out'), {recursive: true}); return mkdtempSync(join(WT, '.test-out', 'harness-')) }
const node = (args: string[], cwd = WT) => new Promise<{code: number; out: string}>((ok) =>
  execFile(process.execPath, args, {cwd, maxBuffer: 1 << 26}, (e, so, se) => ok({code: e ? (typeof e.code === 'number' ? e.code : 99) : 0, out: `${so}\n${se}`})))

test('r1k: the key of a state holds the class of its root and whether a violating transition reached it', () => {
  assert.equal(clsOf('fresh'), 'fresh')
  assert.equal(clsOf('v2green'), '1.2.x')
  assert.equal(clsOf('v2run'), '1.2.x')
  const h = 'abc'
  const keys = [keyOf('fresh', false, h), keyOf('1.2.x', false, h), keyOf('fresh', true, h), keyOf('1.2.x', true, h)]
  assert.equal(new Set(keys).size, 4, keys.join(' '))
  assert.equal(keyOf('fresh', false, h), keyOf(clsOf('fresh'), false, h))
  assert.equal(keyOf('1.2.x', false, h), keyOf(clsOf('v2run'), false, h), 'the 1.2.x roots share one class')
  // the class and the mark are a prefix of fixed letters before the hex hash: one key per class, mark and hash
  assert.match(keyOf('1.2.x', true, 'ab12'), /^v!ab12$/)
})

test('r1k: a kind of transition counts as checked only when the coordinator takes a duplicate of it', () => {
  const k = new DupKinds(), lv = 'one-build 2', every = 10
  assert.equal(dupKind(lv, 'RES:build:ok:cur'), dupKind(lv, 'RES:test:ok:cur'), 'the gate is no part of the kind')
  // the worker keeps a copy of every transition into a saved state of a kind not yet confirmed
  assert.equal(dupWanted(k.list(lv), lv, 'h1', 'EDIT', every), true)
  assert.equal(k.accept(lv, 'h3', 'EDIT', every), true)
  assert.deepEqual(k.list(lv), [dupKind(lv, 'EDIT')])
  assert.deepEqual(k.list('one-build 3'), [], 'per level')
  // confirmed: only the sample from now on, on both sides
  let picked = 0
  for (let i = 0; i < 200; i++) {
    const w = dupWanted(k.list(lv), lv, `s${i}`, 'EDIT', every)
    assert.equal(w, pickDup(`s${i} EDIT`, every))
    assert.equal(k.accept(lv, `s${i}`, 'EDIT', every), w)
    if (w) picked++
  }
  assert.ok(picked > 0 && picked < 200, `sampled ${picked} of 200`)
  assert.equal(dupWanted([], lv, 'h1', 'EDIT', 0), false, 'no check with --dup-every 0')
})

test('r1l: worker.ts keeps a copy while the coordinator has not confirmed the kind, and only the sample after', async () => {
  // a real worker on a saved fresh root: the same transition four times (its target saved by the first)
  const tmp = tmpIn(), dist = join(WT, 'dist'), cwd = process.cwd()
  const w = fork(join(WT, 'tests', 'model', 'worker.ts'), [dist, join(tmp, 'w')], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']})
  try {
    isolateGit(tmp)
    const api = await loadApi(dist), c: Ctx = {api, root: join(tmp, 'root', 'repo'), cfg: {maxR: 3, cap: 60}, tmp: join(tmp, 'root')}
    const r = await makeRoot(c, 'fresh', ['build'])
    const blobFile = join(tmp, 'root.json'), statesDir = join(tmp, 'states'), dupDir = join(tmp, 'dups')
    writeFileSync(blobFile, JSON.stringify({blob: snap(c.root), ghost: r.ghost, meta: r.meta}))
    mkdirSync(statesDir); mkdirSync(dupDir)
    const replies = new Map<number, (x: {ok: boolean; r?: {out: ExpandOut[]}; error?: string}) => void>()
    w.on('message', (m: {tid?: number; ok: boolean; r?: {out: ExpandOut[]}; error?: string}) => { if (m.tid !== undefined) replies.get(m.tid)?.(m) })
    let tid = 0
    const lv = 'one-build 1', every = 1e9 // the sample picks nothing here (checked below)
    assert.equal(pickDup('src EDIT_RAW', every), false)
    const send = (dupKinds: string[]) => new Promise<ExpandOut>((ok, no) => {
      const t: ExpandTask = {type: 'expand', tid: tid++, cfg: c.cfg, statesDir, dupDir, dupEvery: every, blobFile, fromHash: 'src', ghost: r.ghost, meta: r.meta, events: ['EDIT_RAW'], level: lv, dupKinds}
      replies.set(t.tid, (m) => m.ok ? ok(m.r!.out[0]) : no(new Error(m.error)))
      w.send(t)
    })
    const first = await send([])
    assert.ok(first.ghost && !first.dupBlob, 'the first saves the state')
    assert.ok((await send([])).dupBlob, 'into a saved state, the kind not confirmed: a copy')
    assert.ok((await send([])).dupBlob, 'again: the coordinator did not confirm it, so a copy again (r1k item 4)')
    assert.equal((await send([dupKind(lv, 'EDIT_RAW')])).dupBlob, undefined, 'confirmed and out of the sample: no copy')
  } finally { w.kill(); process.chdir(cwd); rmSync(tmp, {recursive: true, force: true}) }
})

/** A report of one part, as run.ts writes it (only the fields merge.ts reads). */
function part(dir: string, id: 'one-build' | 'one-test' | 'two', o: {incomplete?: boolean; p?: number; other?: number; red?: number}) {
  mkdirSync(dir, {recursive: true})
  const need = id === 'two' ? 4 : 6, k = `${id} SAFE`, p = o.p ?? 0, other = o.other ?? 0
  const r = {model: '3M', head: 'h', dist: 'dist', platform: 'x', fingerprint: {f: 1}, params: {cfg: {maxR: 3, cap: 60}, dupEvery: 10},
    incomplete: o.incomplete ?? false, reason: o.incomplete ? 'signal' : 'done',
    parts: [{id, required: need, requested: need, reached: o.incomplete ? need - 1 : need, ...(id === 'two' ? {} : {rootDepth: 3}), ok: !o.incomplete}],
    seconds: 1, enumerations: [{id}], violationCounts: p + other ? {[k]: p + other} : {}, violations: [], liveCounts: {}, live: [], observations: {observed: 1, cached: 0},
    knownProductDefectP: p ? {[k]: p} : {}, otherViolationCounts: other ? {[k]: other} : {},
    dedupCheck: {checked: 2, redelivered: o.red ?? 0, mismatches: 0, examples: []}, coverage: {}, notes: {}, evidenceGaps: {}}
  writeFileSync(join(dir, 'report.json'), JSON.stringify(r))
  writeFileSync(join(dir, 'decisions.jsonl.gz'), gzipSync(JSON.stringify({type: 'state', sid: 0}) + '\n'))
}

test('r1k: merge.ts sums the classes of the violations and the redelivered duplicates; an incomplete part fails the depth', async () => {
  const tmp = tmpIn()
  try {
    const d = (n: string) => join(tmp, n)
    part(d('b'), 'one-build', {p: 5, other: 2, red: 3}); part(d('t'), 'one-test', {p: 1, red: 4}); part(d('w'), 'two', {other: 7, red: 1})
    const m = await node([join(WT, 'tests/model/merge.ts'), '--out', d('m'), d('b'), d('t'), d('w')])
    assert.equal(m.code, 1, m.out) // violations
    const r = JSON.parse(readFileSync(join(d('m'), 'report.json'), 'utf8'))
    assert.deepEqual(r.knownProductDefectP, {'one-build SAFE': 5, 'one-test SAFE': 1})
    assert.deepEqual(r.otherViolationCounts, {'one-build SAFE': 2, 'two SAFE': 7})
    assert.equal(r.dedupCheck.redelivered, 8)
    assert.equal(r.dedupCheck.checked, 6)
    assert.equal(r.requiredDepthReached, true, 'three complete parts at their depth')
    part(d('t2'), 'one-test', {incomplete: true})
    const n = await node([join(WT, 'tests/model/merge.ts'), '--out', d('m2'), d('b'), d('t2'), d('w')])
    const r2 = JSON.parse(readFileSync(join(d('m2'), 'report.json'), 'utf8'))
    assert.equal(r2.incomplete, true, n.out)
    assert.equal(r2.requiredDepthReached, false)
  } finally { rmSync(tmp, {recursive: true, force: true}) }
})

test('r1l, r1m: reclass.ts classifies the violations of a decisions file again and finds attest answers without a list', async () => {
  const tmp = tmpIn()
  try {
    const P = 'EDIT_RAW PRE_ID:build EDIT_BACK RES:build:ok:cur', A = 'RUN:build:ok EDIT_RAW PRE_ID:build EDIT_BACK RES:build:int:cur'
    const ok = {code: 0, consistent: true, allowed: false, failed: []}, noList = {code: 0, consistent: true, allowed: false}
    const lines = [
      {type: 'state', enum: 'one-build', sid: 0, trace: '', obs: {at0: ok, at: ok}},
      {type: 'state', enum: 'one-build', sid: 1, trace: P, obs: {at0: ok, at: ok}, viol: ['SAFE a', 'N1a b', 'FAIL c']},
      {type: 'edge', enum: 'one-build', from: 0, ev: 'EDIT', to: 2, viol: ['N3 d']},
      {type: 'edge', enum: 'one-build', from: 1, ev: 'REDELIVER', to: 3, viol: ['N3 e']},
      {type: 'state', enum: 'one-build', sid: 2, trace: 'EDIT', obs: {at0: noList, at: ok}},
      // r1m (U8): the event of the transition decides: the same source, a result of the run (P) or EXHAUST (other)
      {type: 'state', enum: 'one-build', sid: 4, trace: 'EDIT_RAW PRE_ID:build EDIT_BACK', obs: {at0: ok, at: noList}},
      {type: 'edge', enum: 'one-build', from: 4, ev: 'RES:build:fail:cur', to: 5, viol: ['N3 f']},
      {type: 'edge', enum: 'one-build', from: 4, ev: 'EXHAUST', to: 6, viol: ['HALT g']},
      // class A
      {type: 'state', enum: 'one-build', sid: 7, trace: A, obs: {at0: ok, at: ok}, viol: ['SAFE h']},
    ]
    mkdirSync(join(tmp, 'p'))
    writeFileSync(join(tmp, 'p', 'decisions.jsonl.gz'), gzipSync(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'))
    const x = await node([join(WT, 'tests/model/reclass.ts'), join(tmp, 'p')])
    assert.equal(x.code, 1, x.out) // answers without a list
    const r = JSON.parse(x.out.slice(0, x.out.lastIndexOf('}') + 1))
    assert.equal(r.incomplete, false)
    assert.deepEqual(r.knownProductDefectP, {'one-build SAFE': 1, 'one-build N3': 2})
    assert.deepEqual(r.classAViolationCounts, {'one-build SAFE': 1})
    assert.deepEqual(r.otherViolationCounts, {'one-build N1a': 1, 'one-build FAIL': 1, 'one-build N3': 1, 'one-build HALT': 1})
    assert.equal(r.consNoList.count, 2)
    assert.deepEqual(r.consNoList.examples, [{enum: 'one-build', sid: 2, trace: 'EDIT', where: 'at0', code: 0},
      {enum: 'one-build', sid: 4, trace: 'EDIT_RAW PRE_ID:build EDIT_BACK', where: 'at', code: 0}])
    // r1m (U7, U8): a damaged or missing file: exit 2 and incomplete in the JSON, also next to a good file
    const gz = readFileSync(join(tmp, 'p', 'decisions.jsonl.gz'))
    writeFileSync(join(tmp, 'cut.jsonl.gz'), gz.subarray(0, gz.length - 12))
    for (const [what, f] of [['damaged', join(tmp, 'cut.jsonl.gz')], ['missing', join(tmp, 'none.jsonl.gz')]] as const) {
      const y = await node([join(WT, 'tests/model/reclass.ts'), join(tmp, 'p'), f])
      assert.equal(y.code, 2, `${what}: ${y.out}`)
      const q = JSON.parse(y.out.slice(0, y.out.lastIndexOf('}') + 1))
      assert.equal(q.incomplete, true, what)
      assert.ok(q.errors.some((e: string) => e.startsWith(f)), `${what}: ${JSON.stringify(q.errors)}`)
    }
  } finally { rmSync(tmp, {recursive: true, force: true}) }
})

type Rep = {violations: {pred: string; text: string}[]; violationCounts: Record<string, number>; otherViolationCounts: Record<string, number>;
  knownProductDefectP: Record<string, number>; classAViolationCounts: Record<string, number>; incomplete: boolean; head: string; evidenceGaps: Record<string, number>;
  dedupCheck: {checked: number; transitions: number; kinds: number; dropped: number; mismatches: number}}
/** run.ts of a copy of tests/model with replacements (none for a control run); its exit code and report. Two gates to
 *  depth 1 with one worker unless `args` says otherwise; `jobs` workers. */
async function faulty(tmp: string, name: string, patches: [string, string, string][], o: {args?: string[]; jobs?: number; dupEvery?: string} = {}) {
  const root = join(tmp, name), dst = join(root, 'tests', 'model')
  cpSync(join(WT, 'tests', 'model'), dst, {recursive: true})
  for (const [file, a, b] of patches) {
    const f = join(dst, file), s = readFileSync(f, 'utf8')
    assert.equal(s.split(a).length, 2, `${name}: the anchor occurs once in ${file}`)
    writeFileSync(f, s.replace(a, () => b))
  }
  const out = join(root, 'out')
  const r = await node([join(dst, 'run.ts'), '--dist', join(WT, 'dist'), ...(o.args ?? ['--depth1', '0', '--depth2', '1']), '--jobs', String(o.jobs ?? 1),
    '--dup-every', o.dupEvery ?? '0', '--head', 'h-of-the-test', '--out', out, '--work', join(root, 'work')])
  return {...r, rep: JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) as Rep}
}
/** r1m (U12): at most 6 processes at a time (a run is its coordinator and its workers). */
function pool(cap: number) {
  let used = 0
  const wait: (() => void)[] = []
  return async <T>(n: number, f: () => Promise<T>): Promise<T> => {
    while (used + n > cap) await new Promise<void>((ok) => wait.push(ok))
    used += n
    try { return await f() } finally { used -= n; wait.splice(0).forEach((w) => w()) }
  }
}

test('r1k: a failure of the harness is a FAIL finding, outside P, a gap and exit 1; r1l, r1m: through run.ts', async () => {
  const tmp = tmpIn(), slot = pool(6)
  // r1l: findings with the trace of P, recorded by run.ts itself: a FAIL stays outside P, a SAFE goes into it; r1m: a
  // SAFE with the trace of class A goes into A
  const tr = (e: string[]) => `{depth: ${e.length}, root: 'fresh' as const, events: ${JSON.stringify(e)}}`
  const pTrace = tr(['EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:ok:cur']), aTrace = tr(['RUN:build:ok', 'EDIT_RAW', 'PRE_ID:build', 'EDIT_BACK', 'RES:build:int:cur'])
  const api = '  const api = await loadApi(dist)\n'
  try {
    const [control, judgeF, unhandled, ptrace] = await Promise.all([
      // r1m (U5): one gate to depth 1 from its three roots, where more copies of a kind arrive than kinds (two gates to
      // depth 1 gave 2 copies of 2 kinds, so a coordinator that took every copy passed too)
      slot(3, () => faulty(tmp, 'control', [], {args: ['--depth1', '1', '--gates1', 'build', '--depth2', '0'], jobs: 2, dupEvery: '1000000000'})),
      slot(2, () => faulty(tmp, 'judge', [['run.ts', "    if (!obs) return\n    const j = judge(ghost, obs)",
        "    if (!obs) return\n    if (s.depth === 1 && s.ev === 'EDIT') throw new Error('injected fault in judge')\n    const j = judge(ghost, obs)"]])),
      slot(2, () => faulty(tmp, 'unhandled', [['run.ts', api, `${api}  void Promise.reject(new Error('injected unhandled rejection'))\n`]])),
      slot(2, () => faulty(tmp, 'ptrace', [
        ['run.ts', api, `${api}  harnessFail('injected with the trace of P', new Error('x'), 'two', ${pTrace}, ['build'])\n  record(violations, counts, 'two', ${pTrace}, ['build'], ['SAFE injected with the trace of P'])\n  record(violations, counts, 'two', ${aTrace}, ['build'], ['SAFE injected with the trace of A'])\n`],
        // r1m (U6): a violation on the transition EDIT_RAW from the root, and a classifier that puts exactly the trace
        // [EDIT_RAW] into P: run.ts must classify a transition with its own event (the trace of its source is empty)
        ['worker.ts', '    const o: ExpandOut = {', "    if (ev === 'EDIT_RAW' && t.level === 'two 0') st.viol.push('N3 injected on the transition EDIT_RAW')\n    const o: ExpandOut = {"],
        ['harness.ts', 'export const isP = (pred: string, events: string[]) => P_PREDS.has(pred) && classP(events)',
          "export const isP = (pred: string, events: string[]) => (pred === 'N3' && events.join(' ') === 'EDIT_RAW') || (P_PREDS.has(pred) && classP(events))"],
      ])),
    ])
    // the run without a fault: clean, complete, exit 0 (so the exit, the gap and `incomplete` below come from the fault)
    assert.equal(control.code, 0, control.out.slice(-2000))
    assert.equal(control.rep.incomplete, false)
    assert.deepEqual(control.rep.violationCounts, {})
    assert.deepEqual(control.rep.evidenceGaps, {})
    assert.equal(control.rep.head, 'h-of-the-test', 'r1m U11: --head goes to the report')
    // the dedup sample through run.ts and worker.ts: with a sample that picks nothing, each kind of transition into a known
    // state is checked once, when the coordinator takes its first copy; the other copies are dropped
    const dc = control.rep.dedupCheck, why = JSON.stringify(dc)
    assert.ok(dc.kinds > 0, why)
    assert.equal(dc.transitions, dc.kinds, why)
    assert.ok(dc.dropped > 0, `more copies than kinds arrived, so some were dropped: ${why}`)
    assert.ok(dc.checked >= dc.transitions, why)
    assert.equal(dc.mismatches, 0, why)
    for (const [name, x, what] of [['judge', judgeF, 'harness error in judge'], ['unhandled', unhandled, 'harness error in the coordinator (unhandled rejection)']] as const) {
      assert.equal(x.code, 1, `${name}: ${x.out.slice(-2000)}`)
      assert.ok(x.rep.violations.some((v) => v.pred === 'FAIL' && v.text.includes(what)), `${name}: ${JSON.stringify(x.rep.violationCounts)}`)
      assert.ok(Object.keys(x.rep.otherViolationCounts).some((k) => k.endsWith(' FAIL')), `${name}: FAIL is no P`)
      assert.equal(x.rep.incomplete, true, name)
      assert.ok(x.rep.evidenceGaps[what] > 0, `${name}: ${JSON.stringify(x.rep.evidenceGaps)}`)
    }
    // run.ts classifies with isP and classA: the FAIL with the trace of P is another violation, the SAFE with it is P,
    // the SAFE with the trace of A is A, and the transition is classified with its own event
    const p = ptrace.rep
    assert.equal(ptrace.code, 1, ptrace.out.slice(-2000))
    assert.equal(p.knownProductDefectP['two FAIL'], undefined, JSON.stringify(p.knownProductDefectP))
    assert.equal(p.otherViolationCounts['two FAIL'], 1, JSON.stringify(p.otherViolationCounts))
    assert.equal(p.knownProductDefectP['two SAFE'], 1, JSON.stringify(p.knownProductDefectP))
    assert.equal(p.classAViolationCounts['two SAFE'], 1, JSON.stringify(p.classAViolationCounts))
    assert.equal(p.otherViolationCounts['two SAFE'], undefined, JSON.stringify(p.otherViolationCounts))
    assert.equal(p.knownProductDefectP['two N3'], 1, `the transition with its event: ${JSON.stringify(p.knownProductDefectP)} ${JSON.stringify(p.otherViolationCounts)}`)
    assert.equal(p.otherViolationCounts['two N3'], undefined, JSON.stringify(p.otherViolationCounts))
  } finally { rmSync(tmp, {recursive: true, force: true}) }
})
