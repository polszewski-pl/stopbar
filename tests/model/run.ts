// Model 3M: exhaustive enumeration of the gate event sequences, checked against the contract N1-N7 and liveness.
//   node tests/model/run.ts --depth1 6 --depth2 4
// Breadth-first search over canonical states (ghost + saved state, relabelled), with worker processes. Runs on Linux
// and Windows alike.
// --depth1 N     depth of the one-gate enumerations (build and test, each with its full alphabet), 0 skips them
// --depth2 N     depth of the two-gate enumeration (alphabet of the interactions between the gates), 0 skips it
// --gates1 a,b   gates of the one-gate enumerations (default build,test)
// --root-depth N depth from the roots of a 1.2.x state after `upgrade` (default 3, at most --depth1)
// --jobs N       worker processes (default: min(6, CPUs - 1))
// --limit-min M  stop after the level that passes M minutes (default 0: no limit); the report is then incomplete
// --dist <dir>   the built product to check (default dist/)
// --out <dir>    report.json, decisions.jsonl.gz and workers.log (default .test-out/model)
// --work <dir>   scratch repositories (default: a new directory from mkdtemp in the OS temp directory, removed at the
//                end; a directory given here is emptied first and kept)
// --head <sha>   the commit to name in the report (default: git rev-parse HEAD of the worktree; r1m, for a copy of
//                the tree without its git directory)
// --dup-every N  observe again 1 in N transitions into a known state and states with a cached observation, and at least
//                one of each kind of last event per level (dedup check, default 100; 0 = off)
// report.json is written after every level with `incomplete: true`; a run that stops early (signal, error, a worker that
// dies, the time limit) keeps that partial report with the reason. A finished run whose evidence has a gap (a crash not
// injected, a busy lock, a hook that threw, a failed second observation of a duplicate) is incomplete too (exit 2).
// Only a finished run without such gaps writes `incomplete: false`. The required run 6/4 has three parts (one-build and
// one-test to depth 6 with the 1.2.x roots to depth 3, two to depth 4), which may run apart (`--gates1 build --depth2 0`,
// `--gates1 test --depth2 0`, `--depth1 0 --depth2 4`); `parts` says which this run covers and whether each reached its
// depth, `requiredDepthReached` whether all of them did, and merge.ts joins the reports of the parts.
import {type ChildProcess, execFileSync, fork} from 'node:child_process'
import {closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {cpus, tmpdir} from 'node:os'
import {isAbsolute, join, relative, resolve} from 'node:path'
import {createGzip} from 'node:zlib'
import {alphabet, applicable, type Gate, type Ghost, ghostText, parseEv} from './ghost.ts'
import {canonical, type Cfg, classOf, clsOf, type Cls, type Ctx, DupKinds, hash, keyOf, isolateGit, judge, loadApi, makeRoot, type Meta, type Obs, obsKey, readSJ, type Root, saveOnce, snap, WT} from './harness.ts'
import type {ExpandOut, ObserveOut, RedeliverOut, SavedState, Task} from './worker.ts'

const a = process.argv.slice(2)
const arg = (n: string, d: string) => { const i = a.indexOf(`--${n}`); return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : d }
const num = (n: string, d: number) => Number(arg(n, String(d)))
const depth1 = num('depth1', 6), depth2 = num('depth2', 4), rootDepth = Math.min(num('root-depth', 3), depth1)
const gates1 = arg('gates1', 'build,test').split(',').filter(Boolean) as Gate[]
const jobs = num('jobs', Math.max(1, Math.min(6, cpus().length - 1)))
const limitMs = num('limit-min', 0) * 60000
const dist = resolve(arg('dist', join(WT, 'dist'))), out = resolve(arg('out', join(WT, '.test-out', 'model')))
const workGiven = a.includes('--work')
const work = workGiven ? resolve(arg('work', '')) : mkdtempSync(join(tmpdir(), 'stopbar-model-'))
const dupEvery = num('dup-every', 100)
const cfg: Cfg = {maxR: num('max-retries', 3), cap: num('cap', 60)}
const t0 = Date.now()
const secs = () => ((Date.now() - t0) / 1000).toFixed(0)

// --work is emptied first: only a directory that is empty or was made by an earlier run (its marker file)
const MARK = '.stopbar-model-work'
if (workGiven && existsSync(work) && readdirSync(work).length && !existsSync(join(work, MARK))) {
  console.error(`--work ${work}: not empty and not made by tests/model/run.ts (no ${MARK}); give an empty or new directory`)
  process.exit(2)
}
if (workGiven) rmSync(work, {recursive: true, force: true})
mkdirSync(work, {recursive: true})
writeFileSync(join(work, MARK), 'scratch repositories of tests/model/run.ts\n')
const head = a.includes('--head') ? arg('head', 'unknown') : (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: WT, encoding: 'utf8'}).trim() } catch { return 'unknown' } })()
/** What the run checks with: the SHA-256 of every file of tests/model, a SHA-256 of the manifest of the build (each file
 *  of dist/ with its SHA-256), the platform and Node. merge.ts joins only parts with the same fingerprint. */
const fingerprint = (() => {
  const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
  const filesOf = (dir: string) => (readdirSync(dir, {recursive: true, withFileTypes: true}) as {name: string; parentPath: string; isFile(): boolean}[])
    .filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)).replaceAll('\\', '/')).sort()
  const mdir = import.meta.dirname
  const model = Object.fromEntries(readdirSync(mdir, {withFileTypes: true}).filter((e) => e.isFile()).map((e) => e.name).sort().map((n) => [n, sha(readFileSync(join(mdir, n)))]))
  let manifest = '', files = 0
  try { for (const p of filesOf(dist)) { manifest += `${p} ${sha(readFileSync(join(dist, p)))}\n`; files++ } } catch { manifest = 'unreadable' }
  return {model, dist: {sha256: sha(manifest), files}, platform: `${process.platform} ${process.arch}`, node: process.version}
})()
isolateGit(work) // after reading HEAD of the worktree: the scratch repositories and the product use no global git configuration
mkdirSync(out, {recursive: true})

// ---------------------------------------------------------------- worker pool
type Reply = {tid: number; ok: boolean; r?: unknown; error?: string}
const workers: ChildProcess[] = []
const idle: ChildProcess[] = []
const waiting = new Map<number, (x: Reply) => void>()
let tidN = 0
const log = openSync(join(out, 'workers.log'), 'w')
let stopping = false
const spawnWorkers = () => Promise.all(Array.from({length: jobs}, (_, i) => new Promise<void>((ok) => {
  const w = fork(join(import.meta.dirname, 'worker.ts'), [dist, join(work, `w${i}`)], {stdio: ['ignore', log, log, 'ipc']})
  w.on('message', (m: Reply & {ready?: boolean}) => {
    if (m.ready) { workers.push(w); idle.push(w); ok(); return }
    const f = waiting.get(m.tid); waiting.delete(m.tid); idle.push(w); pump(); f?.(m)
  })
  w.on('exit', (code, sig) => { if (!stopping) void stop(`worker ${i} exited (${code ?? sig})`, 2) })
})))
/** Two queues, observations first (a judged state frees its ghost), each read from a head index. */
type Q = {items: ({t: Task; f: (x: Reply) => void} | undefined)[]; head: number}
const qObs: Q = {items: [], head: 0}, qExp: Q = {items: [], head: 0}
const take = (q: Q) => { const x = q.items[q.head]!; q.items[q.head++] = undefined; if (q.head > 4096 && q.head * 2 > q.items.length) { q.items = q.items.slice(q.head); q.head = 0 } return x }
const size = (q: Q) => q.items.length - q.head
/** The kinds of transitions the coordinator checked for dedup, sent with each expansion when it goes to a worker (r1k). */
const dupK = new DupKinds()
function pump() {
  while (idle.length && (size(qObs) || size(qExp))) {
    const w = idle.pop()!, q = take(size(qObs) ? qObs : qExp)
    if (q.t.type === 'expand') q.t.dupKinds = dupK.list(q.t.level)
    waiting.set(q.t.tid, q.f); w.send(q.t)
  }
}
const run = (t: Task) => new Promise<Reply>((f) => { (t.type === 'expand' ? qExp : qObs).items.push({t, f}); pump() })

// ---------------------------------------------------------------- enumeration
type Trace = {gates: Gate[]; root: Root; events: string[]; cfg: Cfg}
/** A state: its parent and the event from it (the trace is rebuilt), its ghost and meta (`gj`) only until it is judged and
 *  expanded, and the number of its violations and LIVE findings. */
/** `cls`: a state reached from the fresh root and from a 1.2.x root is two states (their depth limits differ), and `bad` a
 *  state reached by a violating transition (never expanded) is another one: which states are expanded does not depend on
 *  the order in which the workers answer (r1j). */
type S = {cls: Cls; bad: boolean; sid: number; hash: string; okey: string; depth: number; limit: number; root: Root; parent: number; ev: string | null; gj: {ghost: Ghost; meta: Meta} | null; viol: number; live: number}
type Finding = {enum: string; pred: string; text: string; depth: number; classP?: true; trace: Trace; replay?: string}
const violations: Finding[] = [], lives: Finding[] = [], counts: Record<string, number> = {}, liveCount: Record<string, number> = {}
const coverage: Record<string, number> = {}, notes: Record<string, number> = {}
const enumsOut: unknown[] = []
const decisions = createGzip()
const decFile = join(out, 'decisions.jsonl.gz')
const decStream = createWriteStream(decFile)
decisions.pipe(decStream)
const dec = (o: unknown) => decisions.write(JSON.stringify(o) + '\n')
let timedOut = false
let progress: unknown = null
const obsStats = {observed: 0, cached: 0}
type Mismatch = {enum: string; hash: string; first: unknown; again: unknown; trace: Trace}
/** Dedup check: the count of mismatches and the first 50 of them (each holds two observations). */
/** r1l: `transitions` copies of transitions into a known state checked, `dropped` copies not checked (a state new to
 *  the coordinator, or a checked kind out of the sample); `kinds` in the report: the kinds checked. */
const dedup = {checked: 0, transitions: 0, dropped: 0, redelivered: 0, mismatches: 0, examples: [] as Mismatch[]}
const mismatch = (x: Mismatch) => { dedup.mismatches++; if (dedup.examples.length < 50) dedup.examples.push(x) }

const knownP: Record<string, number> = {}, knownA: Record<string, number> = {}
function record(list: Finding[], cnt: Record<string, number>, en: string, s: {depth: number; root: Root; events: string[]}, gates: Gate[], texts: string[]) {
  for (const text of texts) {
    const pred = text.split(' ')[0]
    const k = `${en} ${pred}`
    cnt[k] = (cnt[k] ?? 0) + 1
    // r1k: P only for SAFE, N3, HALT, LIVENESS (never a FAIL); r1m: class A apart from the other violations
    const cl = list === violations ? classOf(pred, s.events) : 'other'
    if (cl === 'P') knownP[k] = (knownP[k] ?? 0) + 1
    if (cl === 'A') knownA[k] = (knownA[k] ?? 0) + 1
    // 20 examples of each predicate in P, 20 in A and 20 of the others: neither class hides another violation
    const n = cl === 'P' ? knownP[k] : cl === 'A' ? knownA[k] : cnt[k] - (knownP[k] ?? 0) - (knownA[k] ?? 0)
    if (n <= 20) list.push({enum: en, pred, text, depth: s.depth, ...(cl === 'P' ? {classP: true} : cl === 'A' ? {classA: true} : {}), trace: {gates, root: s.root, events: s.events, cfg}})
  }
}
const obsView = (o: Obs | undefined) => o
/** Gaps in the evidence: a finished run with one of them is incomplete (exit 2). */
const GAP = /^(crash .* not injected|ENV lock busy|ENV late write|HOOK threw|ATTEST gave no answer|EDIT blocked while not halted)/
const gaps: Record<string, number> = {}
const gap = (k: string) => { gaps[k] = (gaps[k] ?? 0) + 1 }
/** A failure of the harness (an expansion or observation that failed, an error while a result is handled): a FAIL finding
 *  (exit 1) and a gap (the run is incomplete). */
const harnessFail = (what: string, err: unknown, en: string, s: {depth: number; root: Root; events: string[]}, gates: Gate[]) => {
  gap(`harness error in ${what}`)
  record(violations, counts, en, s, gates, [`FAIL harness error in ${what}: ${(err as Error)?.stack ?? err}`.slice(0, 2000)])
}
const REQUIRED = {depth1: 6, depth2: 4, rootDepth: 3}
const reached: Record<string, number> = {}
/** The parts of the required run that this run covers (asked for by its parameters). */
const PARTS = [{id: 'one-build', need: REQUIRED.depth1}, {id: 'one-test', need: REQUIRED.depth1}, {id: 'two', need: REQUIRED.depth2}]
const planned = PARTS.filter((p) => (p.id === 'two' ? depth2 > 0 : depth1 > 0 && gates1.includes(p.id.slice(4) as Gate)))
const parts = (incomplete: boolean) => planned.map((p) => {
  const got = reached[p.id] ?? 0, roots = p.id === 'two' || rootDepth >= REQUIRED.rootDepth
  return {id: p.id, required: p.need, requested: p.id === 'two' ? depth2 : depth1, reached: got, ...(p.id === 'two' ? {} : {rootDepth}), ok: !incomplete && got >= p.need && roots}
})

const repPath = relative(WT, join(out, 'report.json'))
const repArg = repPath.startsWith('..') || isAbsolute(repPath) ? join(out, 'report.json') : repPath.replaceAll('\\', '/')
const distArg = dist === join(WT, 'dist') ? '' : ` --dist ${dist}`
const nViol = () => Object.values(counts).reduce((x, y) => x + y, 0)
/** report.json, written whole each time (a temporary file renamed over it). */
function writeReport(incomplete: boolean, reason: string) {
  violations.forEach((v, i) => { v.replay = `node tests/model/replay.ts ${repArg}:${i}${distArg}` })
  lives.forEach((v, i) => { v.replay = `node tests/model/replay.ts ${repArg}:live${i}${distArg}` })
  const report = {
    model: '3M', head, dist: relative(WT, dist).replaceAll('\\', '/') || '.', generated: new Date().toISOString(), fingerprint,
    platform: `${process.platform} ${process.arch}, node ${process.version}, ${cpus().length} CPUs`,
    params: {depth1, depth2, gates1, rootDepth, jobs, cfg, limitMin: limitMs / 60000, dupEvery},
    incomplete, status: incomplete ? 'incomplete' : 'complete', reason, ...(incomplete ? {progress, decisionsComplete: false} : {}),
    requiredDepth: REQUIRED, depthReached: reached, parts: parts(incomplete),
    // true when every part this run covers reached its depth; coversAllParts: the run is the whole required run
    requiredDepthReached: planned.length > 0 && parts(incomplete).every((p) => p.ok), coversAllParts: planned.length === PARTS.length,
    evidenceGaps: gaps,
    seconds: (Date.now() - t0) / 1000, timedOut,
    enumerations: enumsOut,
    violationCounts: counts, violations,
    // violations whose trace has the signature of the known product defect P (by the order of events, all of them), and the rest
    knownProductDefectP: knownP, classAViolationCounts: knownA,
    otherViolationCounts: Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, n - (knownP[k] ?? 0) - (knownA[k] ?? 0)]).filter(([, n]) => n)),
    liveCounts: liveCount, live: lives,
    observations: obsStats,
    dedupCheck: {checked: dedup.checked, transitions: dedup.transitions, kinds: dupK.size, dropped: dedup.dropped, redelivered: dedup.redelivered, mismatches: dedup.mismatches, examples: dedup.examples},
    coverage, notes,
    decisions: 'decisions.jsonl.gz: one line per state {type: state, enum, sid, depth, trace, ghost, obs} and per transition {type: edge, enum, from, ev, to, codes}',
  }
  const f = join(out, 'report.json')
  writeFileSync(`${f}.tmp`, JSON.stringify(report, null, 1) + '\n')
  renameSync(`${f}.tmp`, f)
}
function cleanup() {
  try { closeSync(log) } catch { /* closed */ }
  process.chdir(WT)
  if (!workGiven) { try { rmSync(work, {recursive: true, force: true}) } catch { /* a worker may still hold a file */ } }
}
/** Ends the run early: the partial report says why, the workers stop, a temporary work directory is removed. */
async function stop(reason: string, code: number) {
  if (stopping) return
  stopping = true
  console.error(`[${secs()} s] stopping: ${reason}`)
  writeReport(true, reason)
  for (const w of workers) w.kill()
  decisions.end()
  await new Promise((ok) => setTimeout(ok, 500)) // let the workers exit before their directories go
  cleanup()
  process.exit(code)
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => void stop(`signal ${sig}`, 130))
process.on('unhandledRejection', (e) => { harnessFail('the coordinator (unhandled rejection)', e, 'run', {depth: 0, root: 'fresh', events: []}, []); void stop(`error: ${(e as Error)?.stack ?? e}`.slice(0, 2000), 1) })


async function enumerate(en: string, gates: Gate[], depth: number, roots: Root[]) {
  const e0 = Date.now()
  const statesDir = join(work, en, 'states'), dupDir = join(work, en, 'dups')
  mkdirSync(statesDir, {recursive: true}); mkdirSync(dupDir, {recursive: true})
  const api = await loadApi(dist)
  // Memory (r1i): a state keeps its parent and the event from it (the trace is rebuilt on demand), and its ghost and meta
  // only until it is judged and, if it is expanded, until then. Results are handled as they come, observations go before
  // expansions, and a state's line in the decisions is written when it is judged.
  const states = new Map<string, number>(), byId: S[] = []
  const eFrom: number[] = [], eTo: number[] = []
  const add = (s: Omit<S, 'sid'>): S => { const x = {...s, sid: byId.length} as S; byId.push(x); states.set(keyOf(x.cls, x.bad, x.hash), x.sid); return x }
  const blobFile = (h: string) => join(statesDir, `${h}.json`)
  const traceOf = (s: S, ev?: string) => {
    const events: string[] = ev ? [ev] : []
    let x = s
    while (x.parent >= 0) { events.push(x.ev!); x = byId[x.parent] }
    return {depth: s.depth + (ev ? 1 : 0), root: x.root, events: events.reverse()}
  }
  const tr = (s: S, ev?: string): Trace => { const t = traceOf(s, ev); return {gates, root: t.root, events: t.events, cfg} }
  const view = (v: Obs) => JSON.stringify(v)
  const noteAll = (ns: string[]) => { for (const n of ns) { notes[n] = (notes[n] ?? 0) + 1; if (GAP.test(n)) gap(n.split(':')[0]) } }
  // observations depend on the product's state only (obsKey): one observation per key, judged against each ghost
  const obsCache = new Map<string, Obs>(), pending = new Map<string, Promise<Obs | null>>()
  let kinds = new Set<string>() // kinds of last event rechecked at this level
  const observe = (blob: string) => run({type: 'observe', tid: tidN++, cfg, blobFile: blob, gates})
  /** The observation of a state's key: from the cache, from an observation in flight, or a new one (this state's). */
  const obsOf = (s: S): {p: Promise<Obs | null>; first: boolean} => {
    const c = obsCache.get(s.okey)
    if (c) return {p: Promise.resolve(c), first: false}
    const q = pending.get(s.okey)
    if (q) return {p: q, first: false}
    obsStats.observed++
    const p = observe(blobFile(s.hash)).then((r) => {
      pending.delete(s.okey)
      if (!r.ok) { s.viol++; harnessFail('observe', r.error, en, traceOf(s), gates); return null }
      const o = r.r as ObserveOut
      noteAll(o.notes)
      if (o.viol.length) { s.viol += o.viol.length; record(violations, counts, en, traceOf(s), gates, o.viol) }
      obsCache.set(s.okey, o.obs)
      return o.obs
    })
    pending.set(s.okey, p)
    return {p, first: true}
  }
  /** Judge a state against its observation; R3: a sample of the states that share an observation, and one of each kind
   *  of last event per level, are observed again and compared. */
  const judgeState = async (s: S, ghost: Ghost) => {
    const {p, first} = obsOf(s)
    if (!first) obsStats.cached++
    const kind = (s.ev ?? 'root').replace(/:(build|test)/, ':g')
    const recheck = !first && dupEvery > 0 && (!kinds.has(kind) || parseInt(s.hash.slice(0, 8), 16) % dupEvery === 0)
    if (recheck) kinds.add(kind)
    const [obs, again] = await Promise.all([p, recheck ? observe(blobFile(s.hash)) : Promise.resolve(null)])
    if (again) {
      if (!again.ok) { gap('second observation of a duplicate failed'); notes[`dedup observe error: ${again.error?.split('\n')[0]}`] = 1 }
      else if (obs) {
        const x = again.r as ObserveOut
        noteAll(x.notes)
        dedup.checked++
        if (view(x.obs) !== view(obs)) mismatch({enum: en, hash: s.hash, first: obsView(obs), again: obsView(x.obs), trace: tr(s)})
      }
    }
    if (!obs) return
    const j = judge(ghost, obs)
    s.viol += j.viol.length; s.live += j.live.length
    record(violations, counts, en, traceOf(s), gates, j.viol); record(lives, liveCount, en, traceOf(s), gates, j.live)
    for (const v of j.viol) coverage[`pred ${v.split(' ')[0]} fail`] = (coverage[`pred ${v.split(' ')[0]} fail`] ?? 0) + 1
    dec({type: 'state', enum: en, sid: s.sid, hash: s.hash, depth: s.depth, root: traceOf(s).root, trace: traceOf(s).events.join(' '), ghost: ghostText(ghost), obs: obsView(obs),
      ...(j.viol.length ? {viol: j.viol} : {}), ...(j.live.length ? {live: j.live} : {})})
  }
  // roots
  let frontier: S[] = []
  const judging: Promise<void>[] = []
  for (const root of roots) {
    const c: Ctx = {api, root: join(work, en, 'root', 'repo'), cfg, tmp: join(work, en, 'root')}
    const r = await makeRoot(c, root, gates)
    const sj = readSJ(c.root)
    const h = hash(canonical(r.ghost, sj, r.meta))
    const cls = clsOf(root)
    if (!saveOnce(blobFile(h), JSON.stringify({blob: snap(c.root), ghost: r.ghost, meta: r.meta}))) {
      const sv = JSON.parse(readFileSync(blobFile(h), 'utf8')) as SavedState
      r.ghost = sv.ghost!; r.meta = sv.meta!
    }
    if (states.has(keyOf(cls, false, h))) continue
    const s = add({cls, bad: false, hash: h, okey: hash(obsKey(r.ghost, sj, r.meta)), depth: 0, limit: root === 'fresh' ? depth : Math.min(rootDepth, depth), root, parent: -1, ev: null,
      gj: {ghost: r.ghost, meta: r.meta}, viol: r.n6.length, live: 0})
    if (r.n6.length) record(violations, counts, en, traceOf(s), gates, r.n6)
    frontier.push(s)
    judging.push(judgeState(s, r.ghost).catch((e) => { s.viol++; harnessFail('judge', e, en, traceOf(s), gates) }))
  }
  process.chdir(WT)
  await Promise.all(judging)
  const alpha = alphabet(gates)
  const perLevel: unknown[] = []
  for (let d = 0; d < depth; d++) {
    if (limitMs > 0 && Date.now() - t0 > limitMs) { timedOut = true; break }
    const l0 = Date.now()
    kinds = new Set()
    const from: S[] = []
    for (const s of frontier) { if (s.viol === 0 && s.depth < s.limit) from.push(s); else s.gj = null }
    const next: S[] = [], work2: Promise<void>[] = []
    let nTrans = 0
    await Promise.all(from.map((src) => {
      const {ghost, meta} = src.gj!
      const events = alpha.filter((e) => applicable(ghost, parseEv(e), src.depth))
      return run({type: 'expand', tid: tidN++, cfg, statesDir, dupDir, dupEvery, blobFile: blobFile(src.hash), fromHash: src.hash, ghost, meta, events, level: `${en} ${d}`}).then((r) => {
        src.gj = null // expanded: its ghost is no longer needed
        if (!r.ok) { harnessFail('expand', r.error, en, traceOf(src), gates); return }
        for (const o of (r.r as {out: ExpandOut[]}).out) {
          nTrans++
          const ev = o.ev.replace(/:(build|test)/, ':g')
          coverage[`event ${ev}`] = (coverage[`event ${ev}`] ?? 0) + 1
          noteAll(o.notes)
          if (o.viol.length) record(violations, counts, en, traceOf(src, o.ev), gates, o.viol)
          const bad = o.viol.length > 0, key = keyOf(src.cls, bad, o.hash)
          let tid = states.get(key)
          if (tid === undefined) {
            // the ghost and meta of the transition that wrote the saved files (another transition may reach the same key
            // with other ids): sent by the worker that wrote them, else read from the file
            const gm = o.ghost && o.meta ? {ghost: o.ghost, meta: o.meta} : (() => { const sv = JSON.parse(readFileSync(blobFile(o.hash), 'utf8')) as SavedState; return {ghost: sv.ghost!, meta: sv.meta!} })()
            const t = add({cls: src.cls, bad, hash: o.hash, okey: o.okey, depth: src.depth + 1, limit: src.limit, root: src.root, parent: src.sid, ev: o.ev, gj: gm, viol: o.viol.length, live: 0})
            tid = t.sid
            next.push(t)
            if (o.dupBlob) { rmSync(o.dupBlob, {force: true}); dedup.dropped++ } // a state new to the coordinator: no duplicate, its kind stays unconfirmed
            work2.push(judgeState(t, gm.ghost).then(() => { if (t.depth >= t.limit || t.viol > 0) t.gj = null }).catch((e) => { t.viol++; harnessFail('judge', e, en, traceOf(t), gates) }))
          } else if (o.dupBlob && !dupK.accept(`${en} ${d}`, src.hash, o.ev, dupEvery)) { rmSync(o.dupBlob, {force: true}); dedup.dropped++ } // r1k: the kind is checked and this one is out of the sample
          else if (o.dupBlob) {
            // R3: a transition into a known state, observed again; the observation of a merged state must be the same
            const t = byId[tid], blob = o.dupBlob, trace = tr(src, o.ev)
            dedup.transitions++
            work2.push(Promise.all([obsOf(t).p, observe(blob), run({type: 'redeliver', tid: tidN++, cfg, files: [blobFile(t.hash), blob]})]).then(([first, again, red]) => {
              // r1j: two copies of one state (their own ids) go to one state on REDELIVER
              if (!red.ok) gap('REDELIVER of a duplicate failed')
              else {
                const {res, notes: ns} = red.r as RedeliverOut
                noteAll(ns)
                if (res[0] !== null || res[1] !== null) dedup.redelivered++
                if (res[0] !== res[1]) mismatch({enum: en, hash: t.hash, first: {redeliver: res[0]}, again: {redeliver: res[1]}, trace})
              }
              if (!again.ok) { gap('second observation of a duplicate failed'); notes[`dedup observe error: ${again.error?.split('\n')[0]}`] = 1; return }
              if (!first) return
              const x = again.r as ObserveOut
              noteAll(x.notes)
              dedup.checked++
              if (view(x.obs) !== view(first)) mismatch({enum: en, hash: t.hash, first: obsView(first), again: obsView(x.obs), trace})
            }).catch((e) => harnessFail('dedup check', e, en, traceOf(src, o.ev), gates)))
          }
          eFrom.push(src.sid); eTo.push(tid)
          dec({type: 'edge', enum: en, from: src.sid, ev: o.ev, to: tid, codes: o.codes, ...(o.viol.length ? {viol: o.viol} : {})})
        }
      }).catch((e) => { src.gj = null; harnessFail('handling an expansion', e, en, traceOf(src), gates) })
    }))
    await Promise.all(work2)
    perLevel.push({depth: d + 1, expanded: from.length, transitions: nTrans, newStates: next.length, seconds: (Date.now() - l0) / 1000})
    console.log(`[${secs()} s] ${en} depth ${d + 1}: expanded ${from.length}, transitions ${nTrans}, new states ${next.length}, total ${byId.length}, observed ${obsStats.observed}, cached ${obsStats.cached}, dedup checks ${dedup.checked}, heap ${Math.round(process.memoryUsage().heapUsed / 2 ** 20)} MB`)
    frontier = next
    reached[en] = d + 1
    progress = {enumeration: en, depth: d + 1, states: byId.length, transitions: eFrom.length}
    writeReport(true, 'running')
  }
  for (const s of frontier) s.gj = null
  // number of event sequences of length <= depth from the roots (paths in the graph; violating states end a path)
  const n = byId.length, m = eFrom.length
  const off = new Int32Array(n + 1)
  for (let i = 0; i < m; i++) off[eFrom[i] + 1]++
  for (let i = 0; i < n; i++) off[i + 1] += off[i]
  const adj = new Int32Array(m), fill = off.slice(0, n)
  for (let i = 0; i < m; i++) adj[fill[eFrom[i]]++] = eTo[i]
  let cur = new Float64Array(n)
  for (const s of byId) if (s.depth === 0) cur[s.sid] = 1
  let total = 0
  for (let k = 0; k <= depth; k++) {
    const nxt = new Float64Array(n)
    for (let v = 0; v < n; v++) { const c = cur[v]; if (!c) continue; total += c; for (let i = off[v]; i < off[v + 1]; i++) nxt[adj[i]] += c }
    cur = nxt
  }
  if (!timedOut && frontier.length === 0) reached[en] = depth // the state space is exhausted before the depth
  // the set of states of each root class, as a count and a SHA-256 of the sorted keys (root-check.ts)
  const sets = Object.fromEntries((['fresh', '1.2.x'] as Cls[]).map((cls) => {
    const l = byId.filter((s) => s.cls === cls).map((s) => keyOf(cls, s.bad, s.hash)).sort()
    const sha = createHash('sha256')
    for (const k of l) sha.update(k + '\n')
    return [cls, {states: l.length, sha256: sha.digest('hex')}]
  }))
  enumsOut.push({id: en, gates, depth, reached: reached[en] ?? 0, roots, rootDepth, alphabet: alpha, states: byId.length, statesByRoot: sets, transitions: m, sequences: String(total),
    statesWithViolation: byId.filter((s) => s.viol > 0).length, statesWithLive: byId.filter((s) => s.live > 0).length, levels: perLevel, seconds: (Date.now() - e0) / 1000})
}

writeReport(true, 'running')
try {
  await loadApi(dist)
  await spawnWorkers()
  for (const g of depth1 > 0 ? gates1 : []) await enumerate(`one-${g}`, [g], depth1, ['fresh', 'v2green', 'v2run'])
  if (depth2 > 0) await enumerate('two', ['build', 'test'], depth2, ['fresh'])
} catch (e) {
  await stop(`error: ${(e as Error).stack ?? e}`.slice(0, 2000), 2)
}
stopping = true
for (const w of workers) w.kill()
decisions.end()
await new Promise<void>((ok) => decStream.on('close', () => ok()))
const gapText = Object.entries(gaps).map(([k, n]) => `${k} (${n})`).join(', ')
writeReport(timedOut || !!gapText, timedOut ? `time limit of ${limitMs / 60000} min` : gapText ? `gaps in the evidence: ${gapText}` : 'finished')
cleanup()
console.log(`[${secs()} s] ${timedOut ? 'stopped at the time limit' : 'done'}: ${enumsOut.map((e) => { const x = e as {id: string; states: number; transitions: number; sequences: string}; return `${x.id} ${x.states} states, ${x.transitions} transitions, ${x.sequences} sequences` }).join('; ')}`)
console.log(`violations ${nViol()} (${JSON.stringify(counts)}), LIVE ${JSON.stringify(liveCount)}, dedup ${dedup.checked} checked, ${dedup.redelivered} redelivered / ${dedup.mismatches} mismatches${timedOut ? ', INCOMPLETE' : ''}`)
console.log(`report: ${join(out, 'report.json')}, decisions: ${decFile}`)
if (gapText) console.log(`INCOMPLETE: gaps in the evidence: ${gapText}`)
process.exitCode = nViol() || dedup.mismatches ? 1 : gapText ? 2 : timedOut ? 3 : 0
