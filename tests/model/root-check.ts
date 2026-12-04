// Model 3M (r1j): the states of the fresh root do not depend on the depth of the 1.2.x roots, nor on the order in which the
// workers answer.
//   node tests/model/root-check.ts [--depth N] [--gate build|test] [--jobs N] [--dist <dir>] [--out <dir>]
//     runs run.ts twice for one gate, with --root-depth 1 and with --root-depth 3 (and another number of workers), and compares
//   node tests/model/root-check.ts --compare <dir A> <dir B> [--all]
//     compares two reports of run.ts; --all: the 1.2.x states too (two runs with the same --root-depth)
// Compared: the number of states and the SHA-256 of the sorted state keys (`statesByRoot` of each enumeration). Exit code: 0
// equal, 1 different, 2 a report missing, incomplete or of other model files or build, or a run that failed.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {WT} from './harness.ts'

const a = process.argv.slice(2)
const arg = (n: string, d: string) => { const i = a.indexOf(`--${n}`); return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : d }
type Set = {states: number; sha256: string}
type Report = {incomplete: boolean; fingerprint: unknown; params: {rootDepth: number; jobs: number}; enumerations: {id: string; depth: number; statesByRoot?: Record<string, Set>}[]}
const ci = a.indexOf('--compare')
let dirs: string[]
if (ci >= 0) dirs = [a[ci + 1], a[ci + 2]].map((d) => resolve(d ?? ''))
else {
  const out = resolve(arg('out', join(WT, '.test-out', 'model-root'))), jobs = Number(arg('jobs', '6')), depth = Number(arg('depth', '3'))
  if (depth < 3) { console.error('--depth must be at least 3 (root-depth 3)'); process.exit(2) }
  dirs = [1, 3].map((r) => join(out, `root${r}`))
  for (const [i, r] of [1, 3].entries()) {
    try {
      execFileSync(process.execPath, [join(import.meta.dirname, 'run.ts'), '--gates1', arg('gate', 'build'), '--depth1', String(depth), '--depth2', '0', '--root-depth', String(r),
        '--jobs', String(Math.max(1, jobs - i)), '--out', dirs[i], ...(a.includes('--dist') ? ['--dist', arg('dist', '')] : [])], {stdio: 'inherit'})
    } catch (e) { if ((e as {status?: number}).status !== 1) { console.error(`run.ts with --root-depth ${r} failed`); process.exit(2) } } // 1: a finding, compared all the same
  }
}
const reps = dirs.map((d) => { try { return JSON.parse(readFileSync(join(d, 'report.json'), 'utf8')) as Report } catch (e) { console.error(`${d}: ${(e as Error).message}`); process.exit(2) } })
if (reps.some((r) => r.incomplete) || JSON.stringify(reps[0].fingerprint) !== JSON.stringify(reps[1].fingerprint)) {
  console.error('a report is incomplete, or the reports have different fingerprints (model files, build, platform, Node)')
  process.exit(2)
}
let bad = 0, compared = 0
for (const x of reps[0].enumerations) {
  const y = reps[1].enumerations.find((e) => e.id === x.id)
  if (!y || y.depth !== x.depth) { console.log(`${x.id}: not in both reports at one depth`); bad++; continue }
  for (const cls of a.includes('--all') ? ['fresh', '1.2.x'] : ['fresh']) {
    const p = x.statesByRoot?.[cls], q = y.statesByRoot?.[cls]
    if (!p || !q) { console.log(`${x.id} ${cls}: no statesByRoot`); bad++; continue }
    compared++
    const same = p.states === q.states && p.sha256 === q.sha256
    if (!same) bad++
    console.log(`${x.id} depth ${x.depth} ${cls}: ${p.states} (root-depth ${reps[0].params.rootDepth}, ${reps[0].params.jobs} jobs) / ${q.states} (root-depth ${reps[1].params.rootDepth}, ${reps[1].params.jobs} jobs), sets ${same ? 'equal' : 'DIFFERENT'} ${p.sha256.slice(0, 16)} ${q.sha256.slice(0, 16)}`)
  }
}
if (!compared) { console.error('nothing compared'); bad++ }
process.exitCode = bad ? 1 : 0
