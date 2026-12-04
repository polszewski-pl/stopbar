// Model 3M: replays one trace step by step and checks the same predicates as the enumerator.
//   node tests/model/replay.ts <trace>
// <trace>: a JSON trace {"gates":["build"],"root":"fresh","events":["PRE_ID:build","RES:build:ok:anon"]}, a file with
// one, `<report.json>:<n>` for violation n of a report, or `<report.json>:live<n>` for LIVE finding n. Options: --dist <dir> (default dist/), --work <dir>
// (default .test-out/model-replay), --each (observe after every step). Exit 1 if a violation shows up.
import {existsSync, readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {fmtEv, type Gate, ghostText, parseEv} from './ghost.ts'
import {type Cfg, type Ctx, exec, isolateGit, loadApi, makeRoot, observe, readSJ, restore, type Root, snap, WT} from './harness.ts'

export type Trace = {gates: Gate[]; root: Root; events: string[]; cfg?: Cfg}

export function readTrace(arg: string): Trace {
  const m = /^(.*\.json):(live)?(\d+)$/.exec(arg)
  if (m) {
    const rep = JSON.parse(readFileSync(m[1], 'utf8'))
    const v = (m[2] ? rep.live : rep.violations)[Number(m[3])]
    if (!v) throw new Error(`no ${m[2] ? 'LIVE finding' : 'violation'} ${m[3]} in ${m[1]}`)
    return v.trace as Trace
  }
  return JSON.parse(existsSync(arg) ? readFileSync(arg, 'utf8') : arg) as Trace
}

export async function replay(t: Trace, o: {dist: string; work: string; each?: boolean; log?: (s: string) => void}): Promise<{viol: string[]; live: string[]}> {
  const log = o.log ?? ((s: string) => console.log(s))
  const api = await loadApi(o.dist)
  isolateGit(o.work)
  const cfg = t.cfg ?? {maxR: 3, cap: 60}
  const c: Ctx = {api, root: join(o.work, 'repo'), cfg, tmp: o.work}
  const oc: Ctx = {...c, root: join(o.work, 'obs')}
  const r = await makeRoot(c, t.root, t.gates)
  const viol: string[] = [...r.n6], live: string[] = []
  let h = r.ghost, meta = r.meta
  log(`root ${t.root} (${t.gates.join(', ')}): ${ghostText(h)}${r.n6.length ? `\n  N6: ${r.n6.join('; ')}` : ''}`)
  const look = async (label: string) => {
    restore(oc.root, snap(c.root))
    const ob = await observe(oc, h)
    const al = (x: boolean) => (x ? 'ALLOW' : 'BLOCK')
    log(`  observe ${label}: commit ${al(ob.obs.c0)}; status ${JSON.stringify(ob.obs.st0)}; attest ${JSON.stringify(ob.obs.at0)}${ob.obs.oth ? `; other gate run ${JSON.stringify(ob.obs.oth)}, then commit ${al(ob.obs.c1)}, status ${JSON.stringify(ob.obs.st)}` : ''}; after clean runs ${al(ob.obs.c2)}${ob.obs.c3 === undefined ? '' : `, after resume ${al(ob.obs.c3)}`}`)
    for (const n of ob.notes) log(`  note: ${n}`)
    for (const v of ob.viol) log(`  VIOLATION ${v}`)
    for (const v of ob.live) log(`  ${v}`)
    viol.push(...ob.viol); live.push(...ob.live)
  }
  for (const [i, s] of t.events.entries()) {
    const ev = parseEv(s)
    const st = await exec(c, h, meta, ev)
    h = st.ghost; meta = st.meta
    const k = readSJ(c.root)?.kernel.scalars
    log(`${i + 1}. ${fmtEv(ev)}  exit ${st.codes.join(',')}  ghost: ${ghostText(h)}  kernel: buildOkRev=${k?.buildOkRev} testsOkRev=${k?.testsOkRev} treeRev=${k?.treeRev} fails=${k?.buildFails}/${k?.testFails} halted=${k?.halted}  runs=${JSON.stringify(readSJ(c.root)?.runs ?? null)}`)
    for (const n of st.notes) log(`  note: ${n}`)
    for (const v of st.viol) log(`  VIOLATION ${v}`)
    viol.push(...st.viol)
    if (o.each && i < t.events.length - 1) await look(`after step ${i + 1}`)
  }
  await look('final state')
  return {viol, live}
}

// main module (import.meta.main needs a newer Node than the engines field allows)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2)
  const get = (n: string) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined }
  const arg = a.find((x, i) => !x.startsWith('--') && !['--dist', '--work'].includes(a[i - 1] ?? ''))
  if (!arg) { console.error('usage: node tests/model/replay.ts <trace-json | file.json | report.json:<n>> [--dist dir] [--work dir] [--each]'); process.exit(2) }
  const r = await replay(readTrace(arg), {dist: resolve(get('dist') ?? join(WT, 'dist')), work: resolve(get('work') ?? join(WT, '.test-out', 'model-replay')), each: a.includes('--each')})
  console.log(r.viol.length ? `RESULT: ${r.viol.length} violation(s)` : `RESULT: no violation${r.live.length ? `, ${r.live.length} LIVE finding(s)` : ''}`)
  process.exitCode = r.viol.length ? 1 : 0
}
