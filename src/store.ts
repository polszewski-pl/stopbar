// State, config and event log in <git-dir>/stopbar/. Lock for concurrent hooks. Damaged files fail closed.
import {closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {type Config, ConfigError, validateConfig} from './config.ts'
import {CODEC} from './kernel.gen.js'
import {FailClosed, type Repo} from './repo.ts'

export const VERSION = '1.2.3'
/** The kernel generation (state.json `version`, events.jsonl `kernelVersion`): 3 since 1.3.0 (suspRev, CLEAR_SECRET).
 *  1.2.x wrote state version 2 and log entries without kernelVersion. */
export const KERNEL_VERSION = 3
export type KState = {scalars: Record<string, number>; maps: Record<string, unknown>}
export type Gate = 'build' | 'test'
/** Who started a gate run, so how its result is matched: `client` a PreToolUse with a tool_use_id, `anon` a PreToolUse
 *  without one, `run` the sync event of `stopbar run` (its result names the run), `uncertain` no process at all: a result
 *  of unknown origin left the gate unconfirmed. */
export type RunVia = 'client' | 'anon' | 'run' | 'uncertain'
/** A counted run of a gate that has started and has no saved result yet: its id, and the revision and snapshot it runs on.
 *  `via` and `ambiguous` are optional (a run saved before they existed has neither and is matched by its id only).
 *  `ambiguous`: an id-less run started while an earlier id-less run of the gate had not reported yet, so no id-less post
 *  event can be matched to it. `unconfirmed` (since 1.3.0, revision 5): the run replaced an open run or an unconfirmed
 *  gate at the same revision and snapshot, so the gate had no confirmed result when it started; a run that ends without
 *  a result (a user interrupt) leaves the gate unconfirmed again. */
export type GateRun = {id: string; rev: number; snapshot: string; via?: RunVia; ambiguous?: true; unconfirmed?: true}
/** Open gate runs (since 1.3.0, optional: a state.json of 1.2.x has none), `done`: the ids of the last runs that were
 *  closed or replaced by a newer run, whose late results are not recorded, `anon`: per gate, the id-less starts whose
 *  post event has not arrived yet (present from the first counted start of the gate, of any kind; absent: no start seen,
 *  as with a client without PreToolUse), and `seen`: per gate, the fingerprints of the last id-less post events. */
export type Runs = {build?: GateRun; test?: GateRun; done?: string[]; anon?: {build?: number; test?: number}; seen?: {build?: string[]; test?: string[]}}
const RUN_VIA: readonly string[] = ['client', 'anon', 'run', 'uncertain']
const RUN_KEYS: readonly string[] = ['id', 'rev', 'snapshot', 'via', 'ambiguous', 'unconfirmed']
export type Saved = {version: 3; kernel: KState; snapshot: string; params: {maxRetries: number; cap: number}; runs?: Runs}
/** The kernel fields of a state.json of 1.2.x (version 2): no suspRev, gSuspRev; gMaxSusp, gone since version 3. */
export const V2_FIELDS: readonly string[] = ['treeRev', 'buildOkRev', 'testsOkRev', 'testsTainted', 'secretTainted', 'shellToken', 'buildFails', 'testFails', 'spent', 'capNow',
  'halted', 'decision', 'commitExecuted', 'gRev', 'gBuildOk', 'gTestsOk', 'gMaxSusp', 'gMaxAppr', 'gBuildFails', 'gTestFails']
export type SavedV2 = Omit<Saved, 'version'> & {version: 2}
const V2_HINT = 'state.json of Stopbar 1.2.x (kernel version 2): the hooks do not migrate it; a human runs `stopbar upgrade` (kernel version 3; with tainted tests: `stopbar reset`)'
export const MAX_DONE_RUNS = 16

const files = (r: Repo) => ({
  config: join(r.stateDir, 'config.json'), state: join(r.stateDir, 'state.json'),
  events: join(r.stateDir, 'events.jsonl'), lock: join(r.stateDir, 'lock'),
})
export const paths = files

// ---------------------------------------------------------------- lock
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}
/** Exclusive lock file with the owner's pid. A lock whose owner died, or older than 60 s, is stale and taken over. */
export function withLock<T>(r: Repo, f: () => T, waitMs = 20000): T {
  const lock = files(r).lock
  mkdirSync(r.stateDir, {recursive: true})
  const until = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(lock, 'wx')
      writeSync(fd, String(process.pid)); closeSync(fd)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      let stale = false
      try {
        const pid = Number(readFileSync(lock, 'utf8'))
        const age = Date.now() - statSync(lock).mtimeMs
        stale = (Number.isSafeInteger(pid) && pid > 0 && !alive(pid)) || age > 60000
      } catch { /* lock vanished between calls */ }
      if (stale) { rmSync(lock, {force: true}); continue }
      if (Date.now() > until) throw new FailClosed(`lock ${lock} busy for ${waitMs / 1000} s`, 'another Stopbar hook is running; if none is, delete the lock file')
      sleep(5)
    }
  }
  try { return f() } finally { rmSync(lock, {force: true}) }
}

// ---------------------------------------------------------------- config
export function readConfig(r: Repo): Config {
  const f = files(r).config
  if (!existsSync(f)) throw new FailClosed(`Stopbar is not initialised in ${r.root} (no ${f})`, 'a human runs: stopbar init --build "<cmd>" --test "<cmd>"')
  const raw = readFileSync(f, 'utf8')
  if (!raw.trim()) throw new FailClosed(`config.json is empty: ${f}`, 'a human runs `stopbar init --force --build "<cmd>" --test "<cmd>"` to write it again')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (e) {
    throw new FailClosed(`config.json is not valid JSON (${(e as Error).message}): ${f}`, 'a human fixes the file or runs `stopbar init --force --build "<cmd>" --test "<cmd>"`')
  }
  try { return validateConfig(parsed) } catch (e) {
    if (e instanceof ConfigError) throw new FailClosed(`config.json is invalid: ${e.message}: ${f}`, 'a human fixes the field or runs `stopbar init --force ...`')
    throw e
  }
}
export function writeConfig(r: Repo, c: Config) {
  mkdirSync(r.stateDir, {recursive: true})
  atomicWrite(files(r).config, JSON.stringify(c, null, 2) + '\n')
}

// ---------------------------------------------------------------- state
function atomicWrite(f: string, data: string) {
  const tmp = `${f}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  for (let i = 0; ; i++) {
    try { renameSync(tmp, f); return } catch (e) {
      // Windows: a reader (antivirus, indexer) may hold the target for a moment
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) { rmSync(tmp, {force: true}); throw e }
      sleep(10)
    }
  }
}

const isNat = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
export function validateState(s: unknown): Saved { return validate(s, KERNEL_VERSION) as Saved }
/** A state.json of 1.2.x (version 2) with its own kernel fields: read only by `stopbar upgrade` and `stopbar reset`. */
export function validateStateV2(s: unknown): SavedV2 { return validate(s, 2) as SavedV2 }
function validate(s: unknown, version: 2 | 3): Saved | SavedV2 {
  const bad = (why: string): never => { throw new Error(why) }
  if (!s || typeof s !== 'object') bad('not an object')
  const o = s as Saved | SavedV2
  if (o.version !== version) bad(`version must be ${version}, got ${JSON.stringify(o.version)}`)
  if (typeof o.snapshot !== 'string' || !/^[0-9a-f]{40,64}$/.test(o.snapshot)) bad('snapshot must be a git tree id')
  if (!o.params || !isNat(o.params.maxRetries) || !isNat(o.params.cap) || o.params.maxRetries < 1 || o.params.cap < 1) bad('params.maxRetries and params.cap must be integers >= 1')
  const k = o.kernel
  if (!k || typeof k !== 'object' || !k.scalars || typeof k.scalars !== 'object' || !k.maps || typeof k.maps !== 'object') bad('kernel must hold scalars and maps')
  // version 2 has the fields of 1.2.x; its bool and oneOf fields are those of version 3 (same names, same kinds)
  const fields = version === 2 ? V2_FIELDS.map((name) => CODEC.state.find((f) => f.name === name) ?? {name, kind: 'nat' as const}) : CODEC.state
  const names = fields.map((f) => f.name)
  for (const name of Object.keys(k.scalars)) if (!names.includes(name)) bad(`unknown kernel field ${name}`)
  for (const f of fields) {
    const v = k.scalars[f.name]
    if (!isNat(v)) bad(`kernel field ${f.name} must be a natural number`)
    if (f.kind === 'bool' && v > 1) bad(`kernel field ${f.name} must be 0 or 1`)
    if (f.kind === 'oneOf' && v >= f.values!.length) bad(`kernel field ${f.name} out of range`)
  }
  if (o.runs !== undefined) {
    const r = o.runs as Record<string, unknown>
    if (!r || typeof r !== 'object' || Array.isArray(r)) bad('runs must be an object')
    const id = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 256
    for (const [key, v] of Object.entries(r)) {
      if (key === 'done') {
        if (!Array.isArray(v) || v.length > MAX_DONE_RUNS || !v.every(id)) bad(`runs.done must be a list of at most ${MAX_DONE_RUNS} run ids`)
        continue
      }
      if (key === 'anon') {
        const c = v as Record<string, unknown>
        if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.entries(c).every(([g, x]) => (g === 'build' || g === 'test') && isNat(x))) bad('runs.anon must map build and test to natural numbers')
        continue
      }
      if (key === 'seen') {
        const c = v as Record<string, unknown>
        const fps = (x: unknown) => Array.isArray(x) && x.length <= MAX_DONE_RUNS && x.every((y) => typeof y === 'string' && /^[0-9a-f]{16,64}$/.test(y))
        if (!c || typeof c !== 'object' || Array.isArray(c) || !Object.entries(c).every(([g, x]) => (g === 'build' || g === 'test') && fps(x))) bad(`runs.seen must map build and test to at most ${MAX_DONE_RUNS} fingerprints`)
        continue
      }
      if (key !== 'build' && key !== 'test') bad(`unknown gate in runs: ${key}`)
      const a = v as GateRun
      if (!a || typeof a !== 'object' || !id(a.id) || !isNat(a.rev) || a.rev < 1 || typeof a.snapshot !== 'string' || !/^[0-9a-f]{40,64}$/.test(a.snapshot) ||
        !Object.keys(a).every((k) => RUN_KEYS.includes(k)) || (a.via !== undefined && !RUN_VIA.includes(a.via)) || (a.ambiguous !== undefined && a.ambiguous !== true) || (a.unconfirmed !== undefined && a.unconfirmed !== true)) {
        bad(`runs.${key} must be {id, rev, snapshot} with optional via, ambiguous and unconfirmed`)
      }
    }
  }
  return o
}
const RESET_FIX = 'a human runs `stopbar reset` (fresh kernel state; the event log is kept) and re-runs the build and the full test suite'
function parseState(r: Repo): unknown {
  const f = files(r).state
  if (!existsSync(f)) throw new FailClosed(`state.json is missing: ${f}`, RESET_FIX)
  const raw = readFileSync(f, 'utf8')
  if (!raw.trim()) throw new FailClosed(`state.json is empty: ${f}`, RESET_FIX)
  try { return JSON.parse(raw) } catch (e) { throw new FailClosed(`state.json is not valid JSON (${(e as Error).message}): ${f}`, RESET_FIX) }
}
const isV2 = (x: unknown) => !!x && typeof x === 'object' && (x as {version?: unknown}).version === 2
/** The state of kernel version 3. A state of 1.2.x (version 2) fails closed with `stopbar upgrade`: never migrated here. */
export function readState(r: Repo): Saved {
  const parsed = parseState(r), f = files(r).state
  if (isV2(parsed)) throw new FailClosed(`${V2_HINT}: ${f}`, 'a human runs `stopbar upgrade` (state with tainted tests: `stopbar reset`)')
  try { return validateState(parsed) } catch (e) { throw new FailClosed(`state.json is invalid: ${(e as Error).message}: ${f}`, RESET_FIX) }
}
/** For `stopbar upgrade` and `stopbar reset`: the state as saved, of kernel version 3 or of 1.2.x (version 2). */
export function readAnyState(r: Repo): Saved | SavedV2 {
  const parsed = parseState(r), f = files(r).state
  try { return isV2(parsed) ? validateStateV2(parsed) : validateState(parsed) } catch (e) { throw new FailClosed(`state.json is invalid: ${(e as Error).message}: ${f}`, RESET_FIX) }
}
export function writeState(r: Repo, s: Saved) { atomicWrite(files(r).state, JSON.stringify(s)) }

// ---------------------------------------------------------------- event log
/** Appends one JSON line with the kernel version (kernelVersion: 3). If the last line was torn (a crash mid-write left
 *  no final newline), a newline goes first, so the torn fragment stays a line of its own and the new entry is never glued
 *  onto it. The file is append-only: no command rewrites or truncates it. Call under the lock. */
export function appendEvent(r: Repo, entry: Record<string, unknown>) {
  const f = files(r).events
  const line = JSON.stringify({ts: new Date().toISOString(), kernelVersion: KERNEL_VERSION, ...entry}) + '\n'
  const fd = openSync(f, 'a+')
  try {
    const size = fstatSync(fd).size
    let lead = ''
    if (size > 0) {
      const b = Buffer.alloc(1)
      readSync(fd, b, 0, 1, size - 1)
      if (b[0] !== 0x0a) lead = '\n'
    }
    writeSync(fd, lead + line)
  } finally { closeSync(fd) }
}

/** One parsed line of events.jsonl: the fields read by status, doctor and attest are typed; the rest stay unknown. */
/** `kernelVersion`: 3 on every entry since 1.3.0; absent on the entries of 1.2.x (kernelVersionOf gives 'none'). */
export type EventEntry = {source?: string; kernelVersion?: number; req?: {op?: string}; secretTainted?: boolean; treeRev?: number; secret?: {pattern: string; path: string; tool: string}; [k: string]: unknown}
export const kernelVersionOf = (e: {kernelVersion?: unknown}): string => (typeof e.kernelVersion === 'number' ? String(e.kernelVersion) : 'none')
export type EventLog = {events: EventEntry[]; torn: {line: number; text: string}[]}
export function readEvents(r: Repo): EventLog {
  const f = files(r).events
  if (!existsSync(f)) return {events: [], torn: []}
  const out: EventLog = {events: [], torn: []}
  readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
    if (!l) return
    try { const e: unknown = JSON.parse(l); out.events.push(e && typeof e === 'object' && !Array.isArray(e) ? e as EventEntry : {value: e}) } catch { out.torn.push({line: i + 1, text: l.slice(0, 120)}) }
  })
  return out
}
