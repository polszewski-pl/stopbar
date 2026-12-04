// Model 3M: joins the reports of the parts of the required run (6/4) into one report.
//   node tests/model/merge.ts --out <dir> <part dir> <part dir> ...
// Each <part dir> holds report.json and decisions.jsonl.gz of one run of run.ts (for example `--gates1 build --depth2 0`,
// `--gates1 test --depth2 0`, `--depth1 0 --depth2 4`). The parts must come from the same commit and build and must not
// cover a part twice. The merged report.json says which parts are covered and whether each reached its depth
// (`requiredDepthReached` only when all three did, each complete); decisions.jsonl.gz is the decisions of the parts, one
// after another, each line with its `part`. Violations and LIVE findings keep a replay command for their own report.
// The parts must have the same fingerprint (the SHA-256 of every file of tests/model, the manifest of dist/, the platform
// and Node). merge.ts checks each part's depth itself (one-build and one-test 6 with the 1.2.x roots to 3, two 4).
// Exit code: 1 a violation or a dedup mismatch (also with a gap); otherwise 2 a part missing, incomplete or with a gap,
// covered twice, of another commit, build or fingerprint, or a report or decisions file that cannot be read; otherwise 0
// (requiredDepthReached says whether the depths were reached). The merged report is written in every case.
import {createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {createGunzip, createGzip} from 'node:zlib'
import {WT} from './harness.ts'

const a = process.argv.slice(2)
const oi = a.indexOf('--out')
if (oi < 0 || !a[oi + 1]) { console.error('usage: node tests/model/merge.ts --out <dir> <part dir> ...'); process.exit(2) }
const out = resolve(a[oi + 1])
const dirs = a.filter((_, i) => i !== oi && i !== oi + 1).map((d) => resolve(d))
if (!dirs.length) { console.error('no part dirs'); process.exit(2) }

type Part = {id: string; required: number; requested: number; reached: number; rootDepth?: number; ok: boolean}
type Finding = {enum: string; pred: string; text: string; depth: number; classP?: true; classA?: true; trace: unknown; replay?: string}
type Report = {model: string; head: string; dist: string; platform: string; fingerprint?: unknown; params: Record<string, unknown>; incomplete: boolean; reason: string;
  parts?: Part[]; seconds: number; enumerations: {id: string}[]; violationCounts: Record<string, number>; violations: Finding[];
  liveCounts: Record<string, number>; live: Finding[]; observations: {observed: number; cached: number};
  knownProductDefectP?: Record<string, number>; classAViolationCounts?: Record<string, number>; otherViolationCounts?: Record<string, number>;
  dedupCheck: {checked: number; transitions?: number; kinds?: number; dropped?: number; redelivered?: number; mismatches: number; examples: unknown[]}; coverage: Record<string, number>; notes: Record<string, number>;
  evidenceGaps?: Record<string, number>}
const PARTS = [{id: 'one-build', need: 6}, {id: 'one-test', need: 6}, {id: 'two', need: 4}]
const add = (x: Record<string, number>, y: Record<string, number> | undefined) => { for (const [k, v] of Object.entries(y ?? {})) x[k] = (x[k] ?? 0) + v }

const errors: string[] = []
const reps = dirs.map((d) => {
  const f = join(d, 'report.json')
  if (!existsSync(f)) { errors.push(`${f}: missing`); return null }
  try { return {dir: d, r: JSON.parse(readFileSync(f, 'utf8')) as Report} } catch (e) { errors.push(`${f}: ${(e as Error).message}`); return null }
}).filter((x): x is {dir: string; r: Report} => x !== null)
for (const {dir, r} of reps) if (!r.fingerprint) errors.push(`${dir}: a report without a fingerprint (made before r1h)`)
for (const k of ['head', 'dist', 'model', 'fingerprint'] as const) {
  const v = new Set(reps.map((x) => JSON.stringify(x.r[k])))
  if (v.size > 1) errors.push(`the parts differ in ${k}${k === 'fingerprint' ? ' (tests/model files, dist manifest, platform or Node)' : `: ${[...v].join(', ')}`}`)
}
for (const k of ['cfg', 'dupEvery'] as const) {
  const v = new Set(reps.map((x) => JSON.stringify(x.r.params[k])))
  if (v.size > 1) errors.push(`the parts differ in params.${k}: ${[...v].join(', ')}`)
}
const partOf = new Map<string, {dir: string; part: Part}>()
for (const {dir, r} of reps) {
  if (!r.parts) { errors.push(`${dir}: a report without parts (made before r1g)`); continue }
  for (const p of r.parts) {
    if (partOf.has(p.id)) errors.push(`part ${p.id} in ${partOf.get(p.id)!.dir} and in ${dir}`)
    else partOf.set(p.id, {dir, part: p})
  }
}

const counts: Record<string, number> = {}, liveCounts: Record<string, number> = {}, coverage: Record<string, number> = {}, notes: Record<string, number> = {}, gaps: Record<string, number> = {}
const violations: (Finding & {source: string})[] = [], live: (Finding & {source: string})[] = []
const knownP: Record<string, number> = {}, knownA: Record<string, number> = {}, otherCounts: Record<string, number> = {}
const obs = {observed: 0, cached: 0}, dedup = {checked: 0, transitions: 0, kinds: 0, dropped: 0, redelivered: 0, mismatches: 0, examples: [] as unknown[]}
for (const {dir, r} of reps) {
  const src = relative(WT, join(dir, 'report.json')).replaceAll('\\', '/')
  add(counts, r.violationCounts); add(knownP, r.knownProductDefectP); add(knownA, r.classAViolationCounts); add(otherCounts, r.otherViolationCounts); add(liveCounts, r.liveCounts); add(coverage, r.coverage); add(notes, r.notes); add(gaps, r.evidenceGaps)
  violations.push(...r.violations.map((v) => ({...v, source: src})))
  live.push(...r.live.map((v) => ({...v, source: src})))
  obs.observed += r.observations.observed; obs.cached += r.observations.cached
  dedup.checked += r.dedupCheck.checked; dedup.transitions += r.dedupCheck.transitions ?? 0; dedup.kinds += r.dedupCheck.kinds ?? 0; dedup.dropped += r.dedupCheck.dropped ?? 0; dedup.redelivered += r.dedupCheck.redelivered ?? 0; dedup.mismatches += r.dedupCheck.mismatches; dedup.examples.push(...r.dedupCheck.examples)
}
const parts = PARTS.map((p) => {
  const x = partOf.get(p.id)
  if (!x) return {id: p.id, required: p.need, reached: 0, ok: false, source: null}
  const q = x.part
  if (q.required !== p.need) errors.push(`part ${p.id}: required depth ${q.required} in its report, ${p.need} here`)
  // the part's own check, not its `ok`: the depth reached, and the 1.2.x roots of a one-gate part to depth 3
  const ok = q.reached >= p.need && (p.id === 'two' || (q.rootDepth ?? 0) >= 3)
  return {...q, ok, source: relative(WT, x.dir).replaceAll('\\', '/')}
})
const incompleteParts = reps.filter((x) => x.r.incomplete).map((x) => `${relative(WT, x.dir)}: ${x.r.reason}`)
const missing = parts.filter((p) => p.source === null).map((p) => p.id)

// decisions: the parts one after another, each line with its part
mkdirSync(out, {recursive: true})
const decFile = join(out, 'decisions.jsonl.gz')
const gz = createGzip(), ws = createWriteStream(`${decFile}.tmp`)
gz.pipe(ws)
let lines = 0
for (const {dir, r} of reps) {
  const f = join(dir, 'decisions.jsonl.gz')
  if (!existsSync(f)) { errors.push(`${f}: missing`); continue }
  const part = r.parts?.map((p) => p.id).join(',') ?? relative(WT, dir)
  const rl = createInterface({input: createReadStream(f).pipe(createGunzip()), crlfDelay: Infinity})
  try {
    for await (const line of rl) {
      if (!line) continue
      const o = JSON.parse(line) as Record<string, unknown>
      if (!gz.write(JSON.stringify({part, ...o}) + '\n')) await new Promise((ok) => gz.once('drain', ok))
      lines++
    }
  } catch (e) { errors.push(`${f}: ${(e as Error).message} (a part stopped early leaves its decisions unfinished)`) }
}
gz.end()
await new Promise<void>((ok) => ws.on('close', () => ok()))
renameSync(`${decFile}.tmp`, decFile)

// incomplete: a part is missing, stopped early or not merged; a complete part below its depth is complete, as in run.ts
const incomplete = errors.length > 0 || missing.length > 0 || incompleteParts.length > 0
// after the decisions were read: a decisions file that cannot be read is an error
const requiredDepthReached = !incomplete && parts.every((p) => p.ok)
const report = {
  model: reps[0]?.r.model ?? '3M', head: reps[0]?.r.head ?? 'unknown', dist: reps[0]?.r.dist ?? 'unknown', merged: new Date().toISOString(),
  sources: reps.map((x) => ({report: relative(WT, join(x.dir, 'report.json')).replaceAll('\\', '/'), platform: x.r.platform, params: x.r.params,
    status: x.r.incomplete ? 'incomplete' : 'complete', reason: x.r.reason, seconds: x.r.seconds})),
  incomplete, status: incomplete ? 'incomplete' : 'complete',
  reason: [...errors, ...missing.map((m) => `part ${m} missing`), ...incompleteParts.map((p) => `incomplete: ${p}`),
    ...parts.filter((p) => p.source !== null && !p.ok).map((p) => `part ${p.id} reached depth ${p.reached} of ${p.required}`)].join('; ') || 'merged',
  requiredDepth: {depth1: 6, depth2: 4, rootDepth: 3}, parts, requiredDepthReached, coversAllParts: missing.length === 0,
  evidenceGaps: gaps, seconds: reps.reduce((x, y) => x + y.r.seconds, 0),
  enumerations: reps.flatMap((x) => x.r.enumerations),
  violationCounts: counts, violations, knownProductDefectP: knownP, classAViolationCounts: knownA, otherViolationCounts: otherCounts, liveCounts, live,
  observations: obs, dedupCheck: {...dedup, examples: dedup.examples.slice(0, 20)}, coverage, notes,
  decisions: `decisions.jsonl.gz: the decisions of the parts (${lines} lines), each line with its part`,
}
const rf = join(out, 'report.json')
writeFileSync(`${rf}.tmp`, JSON.stringify(report, null, 1) + '\n')
renameSync(`${rf}.tmp`, rf)
const nViol = Object.values(counts).reduce((x, y) => x + y, 0)
console.log(`merged ${reps.length} report(s): parts ${parts.map((p) => `${p.id} ${p.source === null ? 'missing' : `${p.reached}/${p.required}${p.ok ? '' : ' (not reached)'}`}`).join(', ')}`)
console.log(`requiredDepthReached ${requiredDepthReached}, violations ${nViol} (${JSON.stringify(counts)}; signature P ${JSON.stringify(knownP)}, class A ${JSON.stringify(knownA)}, other ${JSON.stringify(otherCounts)}), LIVE ${JSON.stringify(liveCounts)}, dedup ${dedup.checked} / ${dedup.mismatches} mismatches${errors.length ? `; ERRORS: ${errors.join('; ')}` : ''}`)
console.log(`report: ${rf}, decisions: ${decFile}`)
process.exitCode = nViol || dedup.mismatches ? 1 : incomplete ? 2 : 0
