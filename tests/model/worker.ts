// Model 3M: one worker process of the enumerator (run.ts). It restores a state into its own scratch repository, runs
// events or observations and answers over IPC. Arguments: <dist dir> <work dir>.
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {applicable, type Gate, type Ghost, parseEv} from './ghost.ts'
import {type Blob, canonical, type Cfg, type Ctx, dupWanted, env, exec, hash, isolateGit, loadApi, type Meta, type Obs, obsKey, observeRaw, readSJ, restore, saveOnce, snap} from './harness.ts'

export type ExpandTask = {type: 'expand'; tid: number; cfg: Cfg; statesDir: string; dupDir: string; dupEvery: number; blobFile: string; fromHash: string; ghost: Ghost; meta: Meta; events: string[]; level: string; dupKinds?: string[]}
export type ObserveTask = {type: 'observe'; tid: number; cfg: Cfg; blobFile: string; gates: Gate[]}
/** R3 (r1j): REDELIVER from two saved copies of one canonical state. */
export type RedeliverTask = {type: 'redeliver'; tid: number; cfg: Cfg; files: [string, string]}
export type Task = ExpandTask | ObserveTask | RedeliverTask
export type RedeliverOut = {res: [string | null, string | null]; notes: string[]}
/** `ghost` and `meta` only for a state this worker saved (a new state for the coordinator unless another worker saved it
 *  first; then the coordinator reads them from the file). */
export type ExpandOut = {ev: string; hash: string; okey: string; ghost?: Ghost; meta?: Meta; codes: number[]; viol: string[]; notes: string[]; dupBlob?: string}
export type ObserveOut = {obs: Obs; notes: string[]; viol: string[]}
/** A saved state: the files and the ghost and meta of the transition that wrote them. States with one canonical key
 *  can carry other ids, so a state keeps the ghost that names its own ids. */
export type SavedState = {blob: Blob; ghost?: Ghost; meta?: Meta}

const [dist, work] = process.argv.slice(2)
isolateGit(work)
const api = await loadApi(dist)
mkdirSync(work, {recursive: true})
const blobs = new Map<string, Blob>()
const blobOf = (f: string): Blob => {
  let b = blobs.get(f)
  if (!b) { b = (JSON.parse(readFileSync(f, 'utf8')) as SavedState).blob; if (blobs.size > 64) blobs.clear(); blobs.set(f, b) }
  return b
}
/** What this worker left in each of its directories after its last step: a later change there came from elsewhere. */
const left = new Map<string, Blob>()
function lateWrites(dir: string): string | null {
  const was = left.get(dir)
  if (!was) return null
  const now = snap(dir)
  const diff = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((f) => was[f] !== now[f])
  return diff.length ? diff.slice(0, 4).join(', ') : null
}
async function expand(t: ExpandTask) {
  const blob = blobOf(t.blobFile)
  const c: Ctx = {api, root: join(work, 'repo'), cfg: t.cfg, tmp: work}
  const out: ExpandOut[] = []
  for (const ev of t.events) {
    const late = lateWrites(c.root)
    restore(c.root, blob)
    env.lockBusy = 0
    let st = await exec(c, t.ghost, t.meta, parseEv(ev))
    if (env.lockBusy) { // environment: repeat the step once on a fresh copy
      restore(c.root, blob); env.lockBusy = 0
      st = await exec(c, t.ghost, t.meta, parseEv(ev))
      st.notes.push(env.lockBusy ? 'ENV lock busy, also when repeated' : 'ENV lock busy, step repeated')
    }
    if (late) st.notes.push(`ENV late write into the work directory before this step: ${late}`)
    const sj = readSJ(c.root)
    const h = hash(canonical(st.ghost, sj, st.meta))
    const f = join(t.statesDir, `${h}.json`)
    const o: ExpandOut = {ev, hash: h, okey: hash(obsKey(st.ghost, sj, st.meta)), codes: st.codes, viol: st.viol, notes: st.notes}
    const lockN = env.lockLeft
    if (!existsSync(f)) {
      const data = JSON.stringify({blob: snap(c.root), ghost: st.ghost, meta: st.meta})
      if (saveOnce(f, data)) { o.ghost = st.ghost; o.meta = st.meta }
    }
    // r1k: the kinds the coordinator confirmed when it sent the task (a saved file may be a state new to it)
    else if (dupWanted(t.dupKinds ?? [], t.level, t.fromHash, ev, t.dupEvery)) {
      // R3: a sample of the transitions into a known state keeps its own copy, observed again by the coordinator
      o.dupBlob = join(t.dupDir, `${h}-${t.tid}-${createHash('sha256').update(`${t.fromHash} ${ev}`).digest('hex').slice(0, 12)}.json`)
      writeFileSync(o.dupBlob, JSON.stringify({blob: snap(c.root), ghost: st.ghost, meta: st.meta}))
    }
    left.set(c.root, snap(c.root))
    if (env.lockLeft > lockN) o.notes.push(`ENV a Stopbar lock of ${env.lockWho} was left after the step (left out of the saved state)`)
    out.push(o)
  }
  return {out}
}
async function look(t: ObserveTask): Promise<ObserveOut> {
  const c: Ctx = {api, root: join(work, 'obs'), cfg: t.cfg, tmp: work}
  restore(c.root, blobOf(t.blobFile))
  env.lockBusy = 0
  const threw0 = env.threw
  const obs = await observeRaw(c, t.gates)
  const threw = () => (env.threw > threw0 ? [`HOOK threw: ${env.threwText}`] : [])
  if (!env.lockBusy) return {obs, notes: threw(), viol: []}
  // environment: repeat the observation once on a fresh copy
  restore(c.root, blobOf(t.blobFile)); env.lockBusy = 0
  const again = await observeRaw(c, t.gates)
  // a lock that stays busy is a gap in the evidence (run.ts: incomplete, exit 2), as in expand
  return {obs: again, notes: [env.lockBusy ? 'ENV lock busy in an observation, also when repeated' : 'ENV lock busy, observation repeated', ...threw()], viol: []}
}

/** REDELIVER from each copy with its own ghost and meta (its own ids): the canonical state after it, with the number of
 *  its violations. Null where REDELIVER is not applicable. */
async function redeliver(t: RedeliverTask): Promise<RedeliverOut> {
  const c: Ctx = {api, root: join(work, 'red'), cfg: t.cfg, tmp: work}
  const notes: string[] = []
  const one = async (f: string) => {
    const sv = JSON.parse(readFileSync(f, 'utf8')) as SavedState
    const ev = parseEv('REDELIVER')
    if (!applicable(sv.ghost!, ev, 0)) return null
    const step = async () => { restore(c.root, sv.blob); env.lockBusy = 0; return exec(c, sv.ghost!, sv.meta!, ev) }
    let st = await step()
    if (env.lockBusy) { st = await step(); notes.push(env.lockBusy ? 'ENV lock busy, also when repeated' : 'ENV lock busy, step repeated') }
    notes.push(...st.notes)
    return `${hash(canonical(st.ghost, readSJ(c.root), st.meta))} ${st.viol.length}`
  }
  return {res: [await one(t.files[0]), await one(t.files[1])], notes}
}

process.on('message', (t: Task) => {
  const p: Promise<unknown> = t.type === 'expand' ? expand(t) : t.type === 'observe' ? look(t) : redeliver(t)
  p.then((r) => process.send!({tid: t.tid, ok: true, r}), (e: Error) => process.send!({tid: t.tid, ok: false, error: `${e.message}\n${e.stack ?? ''}`.slice(0, 2000)}))
})
console.log(`worker pid ${process.pid} dir ${work}`)
process.send!({ready: true})
