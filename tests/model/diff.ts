// Model 3M: differential check of the harness. The same random sequences run once through the entry points in this
// process (as the enumerator does) and once through the CLI, one process per call (`node bin/stopbar.mjs ...`).
// Equal canonical states, exit codes and observations show that the in-process calls keep no memory between calls,
// so each call behaves as after a restart.
//   node tests/model/diff.ts [--seqs 200] [--seed 1] [--dist dir] [--work dir]
// Crash injection needs the process, so CRASH and RUN:<g>:lost are left out here. Exit 1 on a difference.
import {spawnSync} from 'node:child_process'
import {join, resolve} from 'node:path'
import {alphabet, applicable, type Gate, type Ghost, parseEv} from './ghost.ts'
import {type Api, canonical, type Cfg, type Ctx, exec, isolateGit, loadApi, makeRoot, type Meta, type Obs, observe, type Opts, readSJ, restore, type Root, snap, WT} from './harness.ts'

const a = process.argv.slice(2)
const arg = (n: string, d: string) => { const i = a.indexOf(`--${n}`); return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : d }
const seqs = Number(arg('seqs', '200')), seed = Number(arg('seed', '1'))
const dist = resolve(arg('dist', join(WT, 'dist'))), work = resolve(arg('work', join(WT, '.test-out', 'model-diff')))
const bin = join(dist, '..', 'bin', 'stopbar.mjs')
const cfg: Cfg = {maxR: 3, cap: 60}

/** The same API as loadApi, each call a separate CLI process. */
function cliApi(inproc: Api): Api {
  const flags = (o: Opts) => Object.entries(o.m ?? {}).flatMap(([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, v]))
  const cli = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [bin, ...args], {input, encoding: 'utf8', cwd: process.cwd(), env: process.env})
    return {code: r.status ?? 2, stdout: r.stdout, stderr: r.stderr}
  }
  const out = (r: {code: number; stdout: string; stderr: string}) => ({code: r.code, msg: r.code === 0 ? r.stdout : r.stderr || r.stdout})
  return {
    init: (o) => out(cli(['init', ...flags(o)])), upgrade: (o) => out(cli(['upgrade', ...flags(o)])),
    human: (cmd, o) => out(cli([cmd, ...flags(o)])),
    handle: (raw, which) => cli(['hook', '--adapter', which], raw),
    runGate: (g, o) => out(cli(['run', g, ...flags(o)])),
    attest: (o) => out(cli(['attest', '--repo', o.repo, '--format', o.format])),
    v2Fields: inproc.v2Fields, bin,
  }
}

let s = seed >>> 0
const rnd = (n: number) => { s = (s * 1664525 + 1013904223) >>> 0; return s % n }

type Run = {keys: string[]; codes: number[][]; obs: Obs}
/** Plays `events`; with `len`, first picks random applicable events (without crash injection) up to that length. */
async function play(api: Api, dir: string, gates: Gate[], root: Root, events: string[], len = 0): Promise<Run> {
  const c: Ctx = {api, root: join(dir, 'repo'), cfg, tmp: dir}
  const r = await makeRoot(c, root, gates)
  let h: Ghost = r.ghost, meta: Meta = r.meta
  const keys: string[] = [], codes: number[][] = []
  const alpha = alphabet(gates).filter((e) => !e.startsWith('CRASH') && !e.endsWith(':lost'))
  for (let d = 0; d < Math.max(len, events.length); d++) {
    if (d >= events.length) { const ok = alpha.filter((e) => applicable(h, parseEv(e), d)); events.push(ok[rnd(ok.length)]) }
    const e = events[d]
    const st = await exec(c, h, meta, parseEv(e))
    h = st.ghost; meta = st.meta
    keys.push(canonical(h, readSJ(c.root), meta)); codes.push(st.codes)
  }
  const oc: Ctx = {...c, root: join(dir, 'obs')}
  restore(oc.root, snap(c.root))
  return {keys, codes, obs: (await observe(oc, h)).obs}
}

const inproc = await loadApi(dist)
isolateGit(work)
const cli = cliApi(inproc)
let diffs = 0
const t0 = Date.now()
for (let i = 0; i < seqs; i++) {
  const kind = rnd(3)
  const gates: Gate[] = kind === 0 ? ['build'] : kind === 1 ? ['test'] : ['build', 'test']
  const root: Root = gates.length === 2 ? 'fresh' : (['fresh', 'fresh', 'v2green', 'v2run'] as Root[])[rnd(4)]
  const len = gates.length === 2 ? 4 : 6
  // the events: random applicable ones, chosen on the ghost during the in-process run, then replayed through the CLI
  const events: string[] = []
  const x = await play(inproc, join(work, 'in'), gates, root, events, len)
  const y = await play(cli, join(work, 'cli'), gates, root, events)
  const view = (o: Obs) => JSON.stringify({...o, st0: {...o.st0, error: o.st0.error ? 'error' : undefined}, st: {...o.st, error: o.st.error ? 'error' : undefined}})
  const bad = x.keys.findIndex((k, j) => k !== y.keys[j] || JSON.stringify(x.codes[j]) !== JSON.stringify(y.codes[j]))
  if (bad >= 0 || view(x.obs) !== view(y.obs)) {
    diffs++
    console.log(`DIFF ${i} ${JSON.stringify({gates, root, events})} at step ${bad >= 0 ? bad + 1 : 'final'}`)
    if (bad >= 0) console.log(`  in-process codes ${JSON.stringify(x.codes[bad])} key ${x.keys[bad]}\n  cli        codes ${JSON.stringify(y.codes[bad])} key ${y.keys[bad]}`)
    else console.log(`  in-process ${view(x.obs)}\n  cli        ${view(y.obs)}`)
  }
  if ((i + 1) % 10 === 0) console.log(`[${((Date.now() - t0) / 1000).toFixed(0)} s] ${i + 1}/${seqs} sequences, ${diffs} difference(s)`)
}
console.log(`RESULT: ${seqs} sequences, ${diffs} difference(s) between in-process calls and CLI processes`)
process.exitCode = diffs ? 1 : 0
