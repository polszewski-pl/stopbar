// Model 3M: classifies the violations of finished runs again with the classes of this version (r1l, r1m), from their
// decisions, without running the product again.
//   node tests/model/reclass.ts <part dir | decisions.jsonl.gz> ...
// Each state line holds its trace, the violations of its state and its observation; each edge line the violations of
// its transition (classified with the trace of its source and its own event). Output (JSON on stdout): per enumeration
// and predicate the violations inside the signature of P (`knownProductDefectP`), in class A (`classAViolationCounts`)
// and the rest (`otherViolationCounts`), as run.ts counts them, and `consNoList`: the states whose observation (`at0`,
// or `at` after the other gate's run) has an answer of attest with exit 0 or 1 and no list of checks, which the oracle
// of r1l reports as CONS (r1k did not). A state with such an answer would end its path in r1l (a violating state is not
// expanded), so the run counts as one of r1l only when `consNoList` is 0. Not in the decisions: the violations of the
// roots made before the enumeration (N6 of a 1.2.x root) and findings of the harness (FAIL); both are in report.json.
// Exit code: 0 all read, 1 all read and consNoList above 0, 2 a file missing or damaged (r1m: then `incomplete: true` and
// `errors` in the JSON, and the counts cover only what was read).
import {createReadStream, existsSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {createGunzip} from 'node:zlib'
import {classOf} from './harness.ts'

type Att = {code: number; failed?: string[]}
const args = process.argv.slice(2)
if (!args.length) { console.error('usage: node tests/model/reclass.ts <part dir | decisions.jsonl.gz> ...'); process.exit(2) }
const files = args.map((a) => existsSync(a) && statSync(a).isDirectory() ? join(a, 'decisions.jsonl.gz') : a)
const counts = {P: {} as Record<string, number>, A: {} as Record<string, number>, other: {} as Record<string, number>}
const cons = {count: 0, examples: [] as {enum: string; sid: number; trace: string; where: string; code: number}[]}
const add = (x: Record<string, number>, k: string) => { x[k] = (x[k] ?? 0) + 1 }
const errors: string[] = []
const one = async (f: string) => {
  // the trace of each state by its id; an edge comes after its source state (run.ts writes a state when it is judged,
  // before it is expanded)
  const trace = new Map<string, string[]>()
  const input = createReadStream(f).pipe(createGunzip())
  const rl = createInterface({input, crlfDelay: Infinity})
  // an error of the file or of gunzip ends the reading with that error (readline alone would end it without one)
  const failed = new Promise<never>((_, no) => input.on('error', no))
  const read = (async () => {
    for await (const l of rl) {
      if (!l) continue
      const o = JSON.parse(l) as {type: string; enum: string; sid?: number; from?: number; ev?: string; trace?: string; viol?: string[]; obs?: {at0?: Att; at?: Att}}
      if (o.type === 'state') {
        const ev = o.trace ? o.trace.split(' ') : []
        trace.set(`${o.enum} ${o.sid}`, ev)
        for (const v of o.viol ?? []) { const p = v.split(' ')[0]; add(counts[classOf(p, ev)], `${o.enum} ${p}`) }
        for (const where of ['at0', 'at'] as const) {
          const a = o.obs?.[where]
          if (a && (a.code === 0 || a.code === 1) && !Array.isArray(a.failed)) {
            cons.count++
            if (cons.examples.length < 20) cons.examples.push({enum: o.enum, sid: o.sid!, trace: o.trace ?? '', where, code: a.code})
          }
        }
      } else if (o.type === 'edge' && o.viol?.length) {
        const src = trace.get(`${o.enum} ${o.from}`)
        if (!src) { errors.push(`${f}: an edge from state ${o.from} before its state line`); continue }
        const ev = [...src, o.ev!]
        for (const v of o.viol) { const p = v.split(' ')[0]; add(counts[classOf(p, ev)], `${o.enum} ${p}`) }
      }
    }
  })()
  await Promise.race([read, failed])
}
for (const f of files) {
  if (!existsSync(f)) { errors.push(`${f}: missing`); continue }
  try { await one(f) } catch (e) { errors.push(`${f}: ${(e as Error).message}`) }
}
const incomplete = errors.length > 0
console.log(JSON.stringify({files, incomplete, ...(incomplete ? {errors} : {}), knownProductDefectP: counts.P, classAViolationCounts: counts.A,
  otherViolationCounts: counts.other, consNoList: cons}, null, 1))
process.exitCode = incomplete ? 2 : cons.count ? 1 : 0
