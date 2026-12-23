// State, config and event log in <git-dir>/stopbar/. Lock for concurrent hooks. Damaged files fail closed.
import {createHash, randomUUID} from 'node:crypto'
import {closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {type Config, ConfigError, validateConfig} from './config.ts'
import {CODEC} from './kernel.gen.js'
import {type PushClaim, validPushClaim} from './push-claim.ts'
import {FailClosed, type Repo} from './repo.ts'

export const VERSION = '1.8.1'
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
/** `journalHead` (since 1.3.0, optional: a state.json written before it has none): the hash of the last entry of
 *  events.jsonl this state knows. A field of the wrapper, no kernel field: writeState sets it, no caller does. */
export type Saved = {version: 3; kernel: KState; snapshot: string; params: {maxRetries: number; cap: number}; runs?: Runs; journalHead?: string; pushClaim?: PushClaim
  /** Since 1.7.0: set at the first approval by digest and gone after init and reset. Every approval names it, so that an
   *  interrupted reset ends the earlier ones too. */
  epoch?: string
  /** `tree` and `changes` (since 1.7.0): the base tree and one hash per approved change, only to say what differs later. */
  review?: {digest: string; protectedHash: string; tree?: string; changes?: string[]}
  /** Since 1.6.0: the suspicious changes an approval by revision alone covered, one hash each (review-tests.ts). */
  approvedChanges?: string[]}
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
const errno = (e: unknown) => (e as NodeJS.ErrnoException).code
function ended(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return false } catch (e) { return errno(e) === 'ESRCH' }
}

// Windows may briefly deny access to a file or directory while another handle closes.
// Retry only lock metadata operations. Never replay a writer or retry a removal without
// rechecking its ownership. Release gets a bounded retry window even after a long write.
function retryLockIO<T>(op: () => T, until = Infinity): T {
  for (let retries = 0; ; retries++) {
    try { return op() }
    catch (e) {
      if (retries >= 20 || Date.now() >= until || !['EPERM', 'EACCES', 'EBUSY'].includes(errno(e) ?? '')) throw e
      sleep(5)
    }
  }
}

// A stale lock file cannot be reclaimed with a read followed by unlink: a second waiter could
// unlink the next writer's lock. Serialize acquisition and recovery with a nonempty directory,
// published in one rename. Never transfer ownership by renaming a shared source marker:
// concurrent Windows renames can operate on handles to the same file. Removing a dead
// marker only permits another election. Every writer must publish its own nonempty directory.
function dropClaim(dir: string, marker: string) {
  try { retryLockIO(() => unlinkSync(join(dir, marker))) } catch (e) { if (errno(e) !== 'ENOENT') throw e }
  // Only remove an empty directory. A successor's marker must survive any retry.
  try { retryLockIO(() => rmdirSync(dir)) } catch (e) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errno(e) ?? '')) throw e
  }
}

type FileId = {dev: bigint, ino: bigint}
function claim(lock: string, until: number, interrupted: FileId | undefined) {
  const marker = `${process.pid}-${randomUUID()}`, ready = `${lock}.${marker}`, dir = lock + '.owner'
  mkdirSync(ready)
  let published = false
  try {
    writeFileSync(join(ready, marker), '')
    for (;;) {
      try { renameSync(ready, dir); published = true; break }
      catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(errno(e) ?? '')) throw e
        try {
          const names = readdirSync(dir)
          if (!names.length) rmdirSync(dir)
          else if (names.length === 1 && /^\d+-[a-f0-9-]{36}$/.test(names[0]) && ended(Number(names[0].split('-')[0]))) {
            // Remember only the empty PID file observed before retiring this exact
            // marker. A different file, even an empty one, needs its own evidence.
            let empty: FileId | undefined
            try {
              const file = statSync(lock, {bigint: true})
              if (file.size === 0n) empty = file
            } catch (err) { if (errno(err) !== 'ENOENT') throw err }
            unlinkSync(join(dir, names[0]))
            interrupted = empty
            try { rmdirSync(dir) } catch (err) {
              if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errno(err) ?? '')) throw err
            }
          }
        } catch (err) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(errno(err) ?? '')) throw err
        }
        if (Date.now() >= until) throw new FailClosed(`lock ${lock} busy`, 'wait for the running Stopbar hook')
        sleep(5)
      }
    }
  } finally { if (!published) dropClaim(ready, marker) }
  return {interrupted, release: () => dropClaim(dir, marker)}
}

// Preserve the PID file for older hooks and journal readers. A short Windows delete-pending
// window may give EPERM instead of EEXIST. Never treat a lasting permission error as success.
function publishPid(lock: string, until: number, interrupted?: FileId) {
  for (;;) {
    let fd: number
    try { fd = retryLockIO(() => openSync(lock, 'wx'), until) }
    catch (e) {
      if (errno(e) !== 'EEXIST') throw e
      const available = retryLockIO(() => {
        let pid: string
        try { pid = readFileSync(lock, 'utf8') }
        catch (err) { if (errno(err) === 'ENOENT') return true; throw err }
        if (pid === '') {
          if (!interrupted) return false
          const current = statSync(lock, {bigint: true})
          if (current.dev !== interrupted.dev || current.ino !== interrupted.ino) return false
        } else if (!ended(Number(pid))) return false
        rmSync(lock, {force: true})
        return true
      }, until)
      if (Date.now() >= until) throw new FailClosed(`lock ${lock} busy`, 'wait for the running Stopbar hook')
      if (!available) return undefined
      continue
    }
    try {
      writeSync(fd, String(process.pid))
      return fstatSync(fd,{bigint:true})
    } finally { closeSync(fd) }
  }
}

function acquire(lock: string, until: number) {
  let interrupted: FileId | undefined
  for (;;) {
    const claimed = claim(lock, until, interrupted)
    interrupted = claimed.interrupted
    const {release} = claimed
    let owner
    try { owner = publishPid(lock, until, interrupted) }
    catch (e) { release(); throw e }
    if (!owner) {
      // Another contender may hold the evidence for an interrupted empty PID.
      release()
      sleep(5)
      continue
    }
    return () => {
      try {
        retryLockIO(() => {
          const current = statSync(lock, {bigint: true})
          if (owner.dev !== current.dev || owner.ino !== current.ino || readFileSync(lock, 'utf8') !== String(process.pid)) {
            throw new FailClosed(`lock ${lock} owner changed`)
          }
          rmSync(lock, {force: true})
        })
      } finally { release() }
    }
  }
}

/** The wait bounds the contender. The owner keeps exclusivity until release or process exit. */
export function withLock<T>(r: Repo, f: () => T, waitMs = 20000): T {
  mkdirSync(r.stateDir, {recursive: true})
  const release = acquire(files(r).lock, Date.now() + waitMs)
  // the journal head of this call: the first entry reads it from the file, the last one is saved to state.json
  const call = newCall()
  calls.set(r.stateDir, call)
  try {
    const out = f()
    saveHead(r, call)
    return out
  } finally { calls.delete(r.stateDir); release() }
}

// ---------------------------------------------------------------- the journal head of one call
/** What a state.json says of the journal head. `bound` false: there is no state.json of this kernel version to bind the
 *  journal to (missing, damaged, or of 1.2.x, which has no journal head before `stopbar upgrade`). `head`: the head it
 *  names (null: none). */
type StateSeen = {bound: boolean; head: string | null}
/** What one call under the lock knows of the chain of events.jsonl. `state`: what state.json said of the journal head
 *  when the call first looked (undefined: not read yet). `head`: the hash of the last entry this call appended.
 *  `saved`: the head in the last state.json this call wrote, and `json` that state.json. */
type Call = {state: StateSeen | undefined; head: string | null; appended: number; saved: string | null | undefined; json: string | null; persistenceMs: number}
const newCall = (): Call => ({state: undefined, head: null, appended: 0, saved: undefined, json: null, persistenceMs: 0})
const calls = new Map<string, Call>()
/** State saves and journal appends completed so far under this lock, including early saves. */
export const persistenceMs = (r: Repo) => calls.get(r.stateDir)?.persistenceMs ?? 0
const HEX64 = /^[0-9a-f]{64}$/
const isHash = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x)
const UNBOUND: StateSeen = {bound: false, head: null}
function seenIn(o: unknown): StateSeen {
  if (!o || typeof o !== 'object' || Array.isArray(o) || (o as {version?: unknown}).version !== KERNEL_VERSION) return UNBOUND
  const h = (o as {journalHead?: unknown}).journalHead
  return h === undefined ? {bound: true, head: null} : isHash(h) ? {bound: true, head: h} : UNBOUND
}
function seenInText(text: string | null): StateSeen {
  if (text === null) return UNBOUND
  try { return seenIn(JSON.parse(text)) } catch { return UNBOUND }
}
/** What state.json said of the journal head before this call wrote anything (read once per call; without a call: read now). */
function stateSeen(r: Repo, call: Call | undefined): StateSeen {
  if (call?.state) return call.state
  let text: string | null = null
  try { text = readFileSync(files(r).state, 'utf8') } catch { /* no state.json */ }
  const seen = seenInText(text)
  if (call) call.state = seen
  return seen
}
/** The end of a call that appended entries: state.json gets the hash of its last entry, and only that field changes.
 *  Calls that append nothing write nothing. A failure here never changes the result of the call: state.json then stays
 *  behind the journal, which `stopbar doctor` and `stopbar attest` report as an unfinished call, and the next call that
 *  appends saves the head. Never creates a state.json. */
function saveHead(r: Repo, call: Call) {
  if (!call.appended || call.head === call.saved) return
  try {
    const o: unknown = JSON.parse(call.json ?? readFileSync(files(r).state, 'utf8'))
    if (!o || typeof o !== 'object' || Array.isArray(o) || (o as {version?: unknown}).version !== KERNEL_VERSION) return
    atomicWrite(files(r).state, JSON.stringify({...o, journalHead: call.head}))
  } catch { /* reported by doctor and attest as an unfinished call */ }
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
  if (o.journalHead !== undefined && !isHash(o.journalHead)) bad('journalHead must be a sha256 in lower-case hex')
  if (o.epoch !== undefined && !isHash(o.epoch)) bad('epoch must be 64 lower-case hex digits')
  if (Object.hasOwn(o, 'pushClaim') && (version !== 3 || !validPushClaim(o.pushClaim))) bad('invalid pushClaim')
  if (Object.hasOwn(o, 'review') && (version !== 3 || !o.review || !isHash(o.review.digest) || !isHash(o.review.protectedHash) ||
    (o.review.tree !== undefined && typeof o.review.tree !== 'string') || (o.review.changes !== undefined && (!Array.isArray(o.review.changes) || !o.review.changes.every(isHash))))) bad('invalid review')
  if (Object.hasOwn(o, 'approvedChanges') && (version !== 3 || !Array.isArray(o.approvedChanges) || !o.approvedChanges.every(isHash))) bad('invalid approvedChanges')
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
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (e) { throw new FailClosed(`state.json is not valid JSON (${(e as Error).message}): ${f}`, RESET_FIX) }
  // the first read of a call also tells it which journal head the state names (no second read for the first entry)
  const call = calls.get(r.stateDir)
  if (call && !call.state) call.state = seenIn(parsed)
  return parsed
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
/** Writes state.json with the journal head: the hash of the last entry this call appended, else the head state.json
 *  already names (so a state object read earlier never moves the head back), else the head of `s`. Where there is no
 *  state.json to take the head from (missing, damaged, of 1.2.x: init, reset, upgrade), the new one names the last
 *  chained entry of the journal: a process that ends before the entry of its command then leaves a state.json that
 *  names an entry of the journal, and no state without a head beside a journal that has one. */
export function writeState(r: Repo, s: Saved) {
  const start = performance.now()
  const call = calls.get(r.stateDir)
  const seen = stateSeen(r, call)
  const head = call?.head ?? (seen.bound ? seen.head : journalEnd(r)) ?? (isHash(s.journalHead) ? s.journalHead : null)
  const out: Record<string, unknown> = {...s}
  delete out.journalHead
  if (head) out.journalHead = head
  const json = JSON.stringify(out)
  atomicWrite(files(r).state, json)
  if (call) { call.saved = head; call.json = json; call.persistenceMs += performance.now() - start }
}

// ---------------------------------------------------------------- event log
// The hash chain (since 1.3.0). Every entry carries `prevHash` (the hash of the chained entry before it; 64 zeros at the
// start of a chain) and `hash` = sha256("stopbar-journal-1\n" + prevHash + "\n" + canonical form of every other field).
// The first entry of every call also carries `stateHead`: the journal head state.json named when the entry was written
// (null: none), which is the head the call found, or the head of the state.json the call itself wrote before the entry.
// The first entry of every chain carries `chainStart`: the head of the chain before it (null: there was none) and
// the count and sha256 of the lines before it, so the journal before a chain (entries of 1.2.x and of early 1.3.0
// builds, an older chain) is bound too. A chain starts at the first chained write to a journal and a state that have
// none, and again at init, reset and upgrade from kernel version 2; the record of these three also keeps what the check
// of the journal against the state.json they found reported (`found`).
//
// Write points and what a process that ends there leaves (a process ending, not a power loss: nothing is fsynced, so
// after a power loss the end of the journal can be missing, which is reported as a truncated end):
//   1. inside the write of an entry: a torn last line. The next write starts a new line and links to the last complete
//      entry; the torn line stays, as before.
//   2. after an entry, before state.json is written (kernel steps without an early save, wrapper entries, hook-timing,
//      probe:result, the head save at the end of a call): state.json is behind the journal by the entries of that call.
//   3. after state.json is written, before the entry (kernel steps saved first, gate starts and results, init, reset):
//      state.json names the head it knew (written where none was readable: the last chained entry of the journal), the
//      journal has no entry of the step. The chain is whole.
//   4. after the last entry, before the lock is removed: journal and state agree; the lock of the ended process is taken over.
// States 1 and 2 are told from manipulation by `stateHead`: after a crash, every call that starts later finds the head
// state.json still names, so its first entry says so; a state.json put back from an older copy names a head that an
// earlier call start in the journal has already moved past.
export const JOURNAL_GENESIS = '0'.repeat(64)
const JOURNAL_DOMAIN = 'stopbar-journal-1'
/** Field names the chain owns. An entry that brings its own keeps them under `shadowed`. */
const CHAIN_OWNED: readonly string[] = ['prevHash', 'hash', 'stateHead', 'chainStart', 'shadowed']
/** The sources that may start a new chain after an older one. */
const CHAIN_STARTERS: readonly string[] = ['human:init', 'human:reset', 'human:upgrade']
/** The sizes of the reads of events.jsonl and the patience of readJournalChain. Fixed in use; the tests lower them, to
 *  put the edges of a read inside a small file. `tail`: the first read from the end of the file for the next write.
 *  `chunk`: the piece in which a longer read goes on, so the journal is never one text in memory. `pairTries` and
 *  `pairPauseMs`: how often, and how far apart, readJournalChain reads state.json and the journal to get one pair. */
export const JOURNAL_IO = {tail: 4096, chunk: 1 << 16, pairTries: 80, pairPauseMs: 25}

/** The canonical text of a JSON value: keys in UTF-16 code unit order, no whitespace, strings and numbers as
 *  JSON.stringify writes them. The value must have been through JSON (journalHash does that for the writer; the verifier
 *  has JSON.parse(line)), so both see the same value: no undefined, no -0, no Date. Text is built directly and no object
 *  is rebuilt, so a key named __proto__ is a key like any other. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`
}
/** The hash of one entry: the one function the writer and the verifier use. The entry goes through JSON first, so the
 *  object the writer built and the line the verifier parsed give the same text; its own `prevHash` and `hash` fields
 *  are no part of the hashed text. */
export function journalHash(prevHash: string, entry: Record<string, unknown>): string {
  const o = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>
  const body = Object.keys(o).filter((k) => k !== 'prevHash' && k !== 'hash').sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')
  return createHash('sha256').update(`${JOURNAL_DOMAIN}\n${prevHash}\n{${body}}`, 'utf8').digest('hex')
}
/** The text of one journal line, without its line feed: the one function the writer and the verifier use. `prevHash` and
 *  `hash` are its last two fields. */
function journalLine(body: Record<string, unknown>, prevHash: string, hash: string): string {
  return `${JSON.stringify(body).slice(0, -1)},"prevHash":"${prevHash}","hash":"${hash}"}`
}
const chainedHash = (e: unknown): string | null => {
  const o = e && typeof e === 'object' && !Array.isArray(e) ? e as {hash?: unknown; prevHash?: unknown} : null
  return o && isHash(o.hash) && isHash(o.prevHash) ? o.hash : null
}
/** A line with a number and no content: empty, or a lone carriage return. No line of the journal for the count and the
 *  sha256 a chain start records. */
const blankLine = (raw: Buffer) => raw.length === 0 || (raw.length === 1 && raw[0] === 0x0d)
/** The lines of a buffer, each without its line feed. */
function* bufferLines(b: Buffer): Generator<Buffer> {
  let from = 0
  for (let nl = b.indexOf(0x0a); nl >= 0; nl = b.indexOf(0x0a, from)) { yield b.subarray(from, nl); from = nl + 1 }
  if (from < b.length) yield b.subarray(from)
}
/** The lines of the first `size` bytes of a file, each without its line feed, read in pieces of JOURNAL_IO.chunk bytes:
 *  the file is never one text in memory (a line longer than a piece is put together from its parts). A line is valid
 *  until the next one is asked for. */
function* fileLines(fd: number, size: number): Generator<Buffer> {
  const buf = Buffer.alloc(Math.max(1, Math.min(JOURNAL_IO.chunk, size)))
  let carry: Buffer[] = []
  for (let pos = 0; pos < size;) {
    const got = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos)
    if (got <= 0) break
    pos += got
    let from = 0
    for (let nl = buf.indexOf(0x0a); nl >= 0 && nl < got; nl = buf.indexOf(0x0a, from)) {
      const piece = buf.subarray(from, nl)
      yield carry.length ? Buffer.concat([...carry, piece]) : piece
      carry = []
      from = nl + 1
    }
    if (from < got) carry.push(Buffer.from(buf.subarray(from, got)))
  }
  if (carry.length) yield Buffer.concat(carry)
}
/** Whether a newline must go before the next entry: the file does not end with one (a torn last line). */
function lacksLineEnd(fd: number, size: number): boolean {
  if (size === 0) return false
  const b = Buffer.alloc(1)
  readSync(fd, b, 0, 1, size - 1)
  return b[0] !== 0x0a
}
/** The end of the journal for the next write: whether a newline must go first (the last line has none), and the hash of
 *  the last complete chained entry. An ordinary hook event, whose file ends with a chained entry, reads only the last
 *  JOURNAL_IO.tail bytes. While no chained entry is found (a longer last entry, torn lines, lines without the chain of
 *  an older build) the read goes on towards the start of the file, piece by piece and line by line: a link to the head
 *  state.json names instead would give two entries the same prevHash whenever state.json is behind the journal. */
function journalTail(fd: number, size: number): {lead: string; hash: string | null} {
  let lead = '', end = size, win = Math.max(1, JOURNAL_IO.tail)
  let carry: Buffer[] = [] // the end of the line whose start is not read yet
  const hashOf = (line: Buffer): string | null => {
    if (blankLine(line)) return null
    try { return chainedHash(JSON.parse(line.toString('utf8'))) } catch { return null } // a torn line
  }
  while (end > 0) {
    const start = Math.max(0, end - win)
    const b = Buffer.alloc(end - start)
    readSync(fd, b, 0, b.length, start)
    if (end === size) lead = b[b.length - 1] === 0x0a ? '' : '\n'
    let to = b.length
    for (let nl = b.lastIndexOf(0x0a); nl >= 0; nl = to > 0 ? b.lastIndexOf(0x0a, to - 1) : -1) {
      const piece = b.subarray(nl + 1, to)
      const h = hashOf(carry.length ? Buffer.concat([piece, ...carry]) : piece)
      if (h) return {lead, hash: h}
      carry = []
      to = nl
    }
    if (to > 0) carry.unshift(b.subarray(0, to)) // before the first line feed of this piece: a whole line only at the start of the file
    if (start === 0) return {lead, hash: hashOf(Buffer.concat(carry))}
    end = start
    win = Math.min(win * 4, Math.max(JOURNAL_IO.chunk, JOURNAL_IO.tail))
  }
  return {lead, hash: null}
}
/** The hash of the last complete chained entry of the journal (null: none, or no journal). */
function journalEnd(r: Repo): string | null {
  let fd: number
  try { fd = openSync(files(r).events, 'r') } catch { return null }
  try { return journalTail(fd, fstatSync(fd).size).hash } finally { closeSync(fd) }
}

/** Appends one JSON line with the kernel version (kernelVersion: 3) and its link in the hash chain. If the last line was
 *  torn (a crash mid-write left no final newline), a newline goes first, so the torn fragment stays a line of its own and
 *  the new entry is never glued onto it. The file is append-only: no command rewrites or truncates it. Call under the lock.
 *  The first entry of a call links to the last complete chained entry of the file, read from its end; later entries of
 *  the call link to the one before them without reading the file. A file without a chained entry: the entry links to
 *  the head state.json names, and where it names none the entry starts the chain.
 *  `newChain` (init, reset, upgrade from kernel version 2): the entry starts a new chain. Every entry that starts a
 *  chain binds the lines before it and names the head before it (chainStart), so what came before is kept as evidence
 *  and a state that no longer continues the old chain is no break. */
export function appendEvent(r: Repo, entry: Record<string, unknown>, opts: {newChain?: boolean} = {}) {
  const start = performance.now()
  const f = files(r).events
  const call = calls.get(r.stateDir) ?? newCall() // without the lock: every entry is a call of its own
  const body: Record<string, unknown> = {ts: new Date().toISOString(), kernelVersion: KERNEL_VERSION, ...entry}
  const own = CHAIN_OWNED.filter((k) => Object.hasOwn(entry, k))
  if (own.length) {
    for (const k of own) delete body[k]
    body.shadowed = Object.fromEntries(own.map((k) => [k, entry[k]]))
  }
  const fd = openSync(f, 'a+')
  try {
    const size = fstatSync(fd).size
    let lead = '', prev: string
    if (call.head !== null && !opts.newChain) {
      // a later entry of the same call: the file ends with this call's last entry
      if (lacksLineEnd(fd, size)) lead = '\n'
      prev = call.head
    } else {
      const seen = stateSeen(r, call)
      const tail = opts.newChain ? null : journalTail(fd, size)
      if (!tail || (tail.hash === null && seen.head === null)) {
        // the start of a chain: one pass over the journal, in pieces, gives the lines the entry binds. A command that
        // starts a new chain also checks the journal against the state.json it found, and its record keeps what that
        // check reported: after the command, state.json is a new one and no longer shows it.
        const before = verifyJournal(fileLines(fd, size), tail || !seen.bound ? undefined : seen.head)
        if (lacksLineEnd(fd, size)) lead = '\n'
        prev = JOURNAL_GENESIS
        const previousHead = before.head ?? seen.head
        const found = tail || !before.problemCount ? {} : {found: {problems: before.problemCount, firstLine: before.firstBadLine, rules: [...new Set(before.problems.map((p) => p.rule))]}}
        const record = {previousHead, lines: before.lines, sha256: before.linesSha256, ...found}
        body.chainStart = record
      } else {
        lead = tail.lead
        prev = tail.hash ?? (seen.head as string)
      }
      // the head state.json names now: as the call found it, or as the call wrote it before this entry (a state.json
      // written where none was readable names the last chained entry)
      if (call.appended === 0) body.stateHead = call.saved !== undefined ? call.saved : seen.head
    }
    const hash = journalHash(prev, body)
    // one write per entry; the head in memory moves only after the write, so state.json never names an entry that is not in the file
    writeSync(fd, `${lead}${journalLine(body, prev, hash)}\n`)
    call.head = hash
    call.appended++
  } finally { closeSync(fd) }
  call.persistenceMs += performance.now() - start
}

export type ChainRule = 'changed' | 'link' | 'unchained' | 'start' | 'state-missing' | 'state-rollback' | 'state-headless'
export type ChainProblem = {line: number; rule: ChainRule; detail: string}
/** `status`: `none` no chained entry; `ok`; `crash` a state a process that ended mid-call leaves (see `crash`), no sign
 *  of manipulation; `broken` at least one problem. `head`: the hash of the last chained entry; `entries`: the chained
 *  entries; `firstLine`: the line of the first one. `problems` lists at most MAX_CHAIN_PROBLEMS, `problemCount` counts
 *  all. `notes`: problems that predate a new chain started by a human command that also wrote state.json. `lines` and
 *  `linesSha256`: the count and the sha256 of the lines (each as it is in the file, with one line feed; blank lines are
 *  no lines), as a chainStart binds them. `starts`: the lines where a chain starts (the first chained entry and every
 *  accepted new chain record). `stateBound`: whether there was a state.json head to check against. `afterStateHead`:
 *  the chained entries after the one state.json names (0: the state names the last entry; null: no state, or it names
 *  no entry of the journal). `recovered`: what earlier crashes left and later writes took in: torn lines that are not
 *  the last line, and calls that began with state.json behind the journal and continued the chain. `busy` (only from
 *  readJournalChain): state.json and the journal could not be read as one pair, because a live process held the lock
 *  or state.json kept changing; what `crash` lists may then be a call in progress, and is no finding. */
export type JournalChain = {status: 'none' | 'ok' | 'crash' | 'broken'; head: string | null; entries: number; firstLine: number | null; firstBadLine: number | null
  problems: ChainProblem[]; problemCount: number; crash: string[]; notes: string[]; lines: number; linesSha256: string
  starts: number[]; stateBound: boolean; afterStateHead: number | null; recovered: {tornLines: number; stateBehind: number}; busy: boolean}
export const MAX_CHAIN_PROBLEMS = 20
const short = (h: unknown) => (typeof h === 'string' ? h.slice(0, 16) : String(h))
type Found = {problems: number; firstLine: number | null; rules: string[]}
/** What a new chain record says its command found (`found`), read without trust in its form. */
function foundIn(cs: Record<string, unknown>): Found | null {
  const f = cs.found && typeof cs.found === 'object' && !Array.isArray(cs.found) ? cs.found as Record<string, unknown> : null
  if (!f || !isNat(f.problems) || !f.problems) return null
  return {problems: f.problems as number, firstLine: isNat(f.firstLine) ? f.firstLine as number : null, rules: Array.isArray(f.rules) ? f.rules.filter((x): x is string => typeof x === 'string').slice(0, 8) : []}
}

/** Verifies the hash chain of events.jsonl (`journal`: its text, its bytes, or its lines without their line feeds) and
 *  its binding to state.json (`stateHead`: the head the state names, null when it names none, undefined when there is
 *  no readable state to bind to). One pass, line by line; lines are numbered as in the file (blank lines count and are
 *  skipped).
 *
 *  Reported, each with its line: an entry that does not match its hash, or whose line is not the bytes the writer gives
 *  for it (a duplicate key, another key order, white space, another spelling of a value, a carriage return: changed);
 *  an entry whose prevHash is not the hash of the chained entry before it (removed from the middle, swapped, repeated:
 *  link); an entry without valid prevHash and hash after the chain began (written by an older build or by hand:
 *  unchained); a chain that does not begin with zeros, a chain start without a chainStart that matches the lines
 *  before it (a line before the chain changed, removed or added, also before a chain that starts in line 1), or a chain
 *  that begins again in the middle without the record of init, reset or upgrade (start); a head in state.json or in a
 *  call start that is no entry of the journal (truncated end, another journal: state-missing); a state.json older than
 *  a later call start says (state-rollback); a state.json without a head while calls have seen one (state-headless).
 *
 *  A new chain record (chainStart) clears the problems before it only when its command also wrote state.json: the next
 *  call start, or state.json itself when no call follows, names an entry of the new chain. A record appended by hand
 *  leaves state.json naming an entry before it, so a removal it was meant to cover stays reported with its line.
 *
 *  THE BOUNDARY. The chain has no key: nothing here is secret, so it detects damage and partial edits, not a careful
 *  forger. Not detected, or not told from a crash:
 *  - a consistent rewrite of both files: whoever can write events.jsonl and state.json can recompute every hash from the
 *    changed line to the end and put the new head into state.json;
 *  - entries appended with a correct link (and no claim about state.json): they look like the entries of a call that
 *    did not finish, and are reported only as state.json being behind the journal, with their count;
 *  - entries after the head state.json names, removed or replaced while state.json is behind the journal: the entries of
 *    the last unfinished call removed again leave the bytes a crash leaves;
 *  - state.json put back by exactly one call with no call after it: also the bytes a crash leaves;
 *  - a new chain record appended by hand over a journal that is whole: it reads like a `stopbar reset` whose process
 *    ended before it saved the head, and after the next call like any reset of a human;
 *  - a journal that has no chained entry yet (1.2.x, early 1.3.0 builds): nothing binds its lines until the first
 *    chained write; lines that are no JSON and blank lines after a chain began are covered only by the chainStart of a
 *    later reset;
 *  - concurrent writes made by older releases or outside the lock: their entries can
 *    link to the same entry, which is reported as a broken link, not told apart from an edit.
 *  `stopbar doctor` and `stopbar attest` give the count of entries after the head state.json names, so a human sees how
 *  much of the journal rests on the chain alone. A check that needs a secret (a signed head, an anchor outside the
 *  repository) is the next step, not this one. */
export function verifyJournal(journal: string | Buffer | Iterable<Buffer>, stateHead: string | null | undefined): JournalChain {
  const source = typeof journal === 'string' ? bufferLines(Buffer.from(journal, 'utf8')) : Buffer.isBuffer(journal) ? bufferLines(journal) : journal
  const crash: string[] = [], notes: string[] = []
  let unconfirmed: string[] = [] // notes on new chain records that cleared nothing; a later record that clears takes them along
  type Seen = {count: number; first: number | null; list: ChainProblem[]}
  const none = (): Seen => ({count: 0, first: null, list: []})
  // `cur`: the problems since the last new chain record; `pre`: those before it, while it is not known yet whether the
  // command of that record wrote state.json (`pending`)
  let cur = none(), pre = none()
  const bad = (line: number, rule: ChainRule, detail: string) => {
    cur.count++
    if (cur.first === null || line < cur.first) cur.first = line
    if (cur.list.length < MAX_CHAIN_PROBLEMS) cur.list.push({line, rule, detail})
  }
  const open: {pending: {line: number; source: string; found: Found | null} | null} = {pending: null}
  let boundary = 0 // the line of the last new chain record whose command wrote state.json
  const settle = (confirmed: boolean) => {
    const rec = open.pending
    if (!rec) return
    if (confirmed) {
      boundary = rec.line
      unconfirmed = []
      // what the command recorded (it also saw the state.json it replaced), or at least what this pass sees before it
      const f = rec.found, count = Math.max(pre.count, f?.problems ?? 0)
      const first = [pre.first, f?.firstLine ?? null].filter((x): x is number => x !== null).sort((a, b) => a - b)[0] ?? null
      if (count) notes.push(`${count} problem(s) before line ${rec.line} predate the new chain that ${rec.source} started there (first at line ${first})${f ? `, as that command recorded them (${f.rules.join(', ')})` : ''}: the lines before it are as that command found them`)
    } else {
      if (pre.count) unconfirmed.push(`the new chain record of line ${rec.line} (${rec.source}) does not clear the ${pre.count} problem(s) before it: the command that writes such a record also writes state.json, and state.json named no entry of that new chain afterwards. A human runs \`stopbar reset\``)
      cur = {count: pre.count + cur.count, first: pre.first ?? cur.first, list: [...pre.list, ...cur.list].slice(0, MAX_CHAIN_PROBLEMS)}
    }
    pre = none()
    open.pending = null
  }
  const at = new Map<string, {line: number; n: number}>() // hash -> the chained entry
  const callStarts: {line: number; head: unknown}[] = [] // the first entries of calls
  const chained: number[] = [] // the line of every chained entry, in file order
  const starts: number[] = []
  const digest = createHash('sha256')
  let lines = 0, lastLine = 0, tornLast = false, torn = 0, entries = 0, firstLine: number | null = null, stateBehind = 0
  let prev: {hash: string; line: number} | null = null
  let seen = -1 // the furthest line a call start has named as the head of state.json
  let no = 0
  for (const raw of source) {
    no++
    if (blankLine(raw)) continue
    const linesBefore = lines
    lines++; lastLine = no
    let parsed: unknown
    try { parsed = JSON.parse(raw.toString('utf8')) } catch { parsed = undefined }
    tornLast = parsed === undefined
    if (tornLast) torn++
    else {
      const o = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
      if (!o || !isHash(o.hash) || !isHash(o.prevHash)) {
        if (prev) bad(no, 'unchained', o && ('hash' in o || 'prevHash' in o) ? 'prevHash and hash must both be a sha256: the entry is no link of the chain'
          : `an entry without prevHash and hash after the chain began at line ${firstLine}: an entry of an older build after the chain began (a Stopbar from before the hash chain ran on this repository), or one written by hand. A human runs \`stopbar reset\`: it starts a new chain and keeps these lines as evidence`)
      } else {
        const hash = o.hash, prevHash = o.prevHash as string
        entries++
        firstLine ??= no
        const rest: Record<string, unknown> = {...o}
        delete rest.prevHash; delete rest.hash
        const hashOk = journalHash(prevHash, o) === hash
        const sameText = raw.equals(Buffer.from(journalLine(rest, prevHash, hash), 'utf8'))
        const intact = hashOk && sameText
        if (!hashOk) bad(no, 'changed', 'the entry does not match its hash: it was changed after it was written')
        else if (!sameText) bad(no, 'changed', 'the line is not the text Stopbar writes for this entry (a duplicate key, another key order, white space, another spelling of a value, or a carriage return): it was rewritten after it was written')
        const isCall = 'stateHead' in o
        const h = o.stateHead
        const p = !isCall ? undefined : h === null ? -1 : typeof h === 'string' ? at.get(h)?.line : undefined
        // a call start says whether the command of the new chain record before it wrote state.json
        if (isCall && open.pending) settle(p !== undefined && p >= open.pending.line)
        const cs = o.chainStart && typeof o.chainStart === 'object' && !Array.isArray(o.chainStart) ? o.chainStart as Record<string, unknown> : null
        let started = false
        if (prevHash === JOURNAL_GENESIS) {
          // the start of a chain: always with a record, which must match the lines before it. After an older chain only
          // init, reset and upgrade may write it, and it names the last entry of that chain.
          if (!prev) starts.push(no)
          if (!cs) bad(no, 'start', prev ? `a chain starts again here without the record of init, reset or upgrade (the chain before it ends at line ${prev.line})`
            : 'the chain starts here without the record of the lines before it (chainStart): its first entry was replaced or written by hand')
          else {
            const why = prev && !CHAIN_STARTERS.includes(String(o.source)) ? `a new chain may be started by init, reset or upgrade, not by ${JSON.stringify(o.source)}`
              : (prev ? cs.previousHead !== prev.hash : cs.previousHead !== null && !isHash(cs.previousHead)) ? `it names ${short(cs.previousHead)} as the head before it, the chained entry before it${prev ? ` (line ${prev.line})` : ''} has ${prev ? short(prev.hash) : 'none'}`
                : cs.lines !== linesBefore || cs.sha256 !== digest.copy().digest('hex') ? `it recorded ${String(cs.lines)} line(s) before it with sha256 ${short(cs.sha256)}, the file has ${linesBefore} with another content: a line before it was changed, removed or added`
                  : ''
            if (why) bad(no, 'start', `the chain that ${String(o.source)} starts here does not match the journal before it: ${why}`)
            else if (intact) {
              started = true
              settle(false) // a record with no call start since the record before it: that one stays unconfirmed
              pre = cur
              cur = none()
              open.pending = {line: no, source: String(o.source), found: foundIn(cs)}
              if (prev) starts.push(no)
            }
          }
        } else if (!prev) bad(no, 'start', `the first chained entry links to ${short(prevHash)}, an entry that is not in the file: the entries before it were removed`)
        // A fork in a journal written by an older release is reported here like an edit.
        else if (prevHash !== prev.hash) bad(no, 'link', `prevHash ${short(prevHash)} is not the hash of the chained entry before it (line ${prev.line}, ${short(prev.hash)}): an entry was removed, added or moved here`)
        if (isCall) {
          if (started) seen = p ?? -1 // the command took state.json as it was
          else if (p === undefined) bad(no, 'state-missing', `the call that starts here found state.json naming the journal head ${short(h)}, which is no entry before it: entries were removed`)
          else if (p < seen) {
            bad(no, h === null ? 'state-headless' : 'state-rollback', `the call that starts here found state.json ${h === null ? 'naming no journal head' : `naming the entry of line ${p}`}, after an earlier call had found it naming line ${seen}: state.json was replaced by an older copy`)
          } else {
            if (prev && p < prev.line) stateBehind++ // an earlier call had not saved the head: this call took its entries in
            seen = p
          }
          callStarts.push({line: no, head: h})
        }
        at.set(hash, {line: no, n: entries})
        chained.push(no)
        prev = {hash, line: no}
      }
    }
    digest.update(raw)
    digest.update('\n')
  }
  const last: {hash: string; line: number} | null = prev
  if (tornLast) crash.push(`line ${lastLine} is a torn write (no complete entry): a process ended inside it; the next write starts a new line${last ? ` and links to line ${last.line}` : ''}`)
  // a new chain record with no call after it: the state.json its command wrote names an entry of the new chain
  if (open.pending) settle(typeof stateHead === 'string' && (at.get(stateHead)?.line ?? -1) >= open.pending.line)
  let afterStateHead: number | null = null
  if (stateHead !== undefined) {
    if (!last) {
      if (stateHead !== null) bad(lastLine + 1, 'state-missing', `state.json names the journal head ${short(stateHead)} and events.jsonl has no chained entry: the journal was emptied or replaced`)
      else afterStateHead = 0
    } else {
      const named = stateHead === null ? {line: -1, n: 0} : at.get(stateHead)
      if (!named) bad(lastLine + 1, 'state-missing', `state.json names the journal head ${short(stateHead)}, which is no entry of events.jsonl (its last chained entry is line ${last.line}): the end of the journal was removed, or state.json belongs to another journal`)
      else {
        afterStateHead = entries - named.n
        // every call that started after the entry state.json names must have found exactly that head; calls before a
        // later new chain are the history that command took over
        const wrong = callStarts.find((s) => s.line > named.line && s.line >= boundary && s.head !== stateHead)
        if (wrong) {
          const sawLine = typeof wrong.head === 'string' ? at.get(wrong.head)?.line : undefined
          bad(wrong.line, stateHead === null ? 'state-headless' : 'state-rollback', stateHead === null
            ? `state.json names no journal head, and the call that starts here found it naming ${short(wrong.head)}: state.json was replaced`
            : `state.json names the entry of line ${named.line}, and the call that starts here found it naming ${sawLine ? `line ${sawLine}` : short(wrong.head)}: state.json was replaced by an older copy`)
        } else if (last.line > named.line) {
          const behind = entries - named.n
          const firstBehind = chained[named.n] ?? last.line
          const unfinished = callStarts.filter((s) => s.line > named.line).length
          crash.push(`state.json is behind the journal by ${behind} entr${behind === 1 ? 'y' : 'ies'} (line${behind === 1 ? ` ${firstBehind}` : `s ${firstBehind}-${last.line}`}) of ${unfinished > 1 ? `${unfinished} calls` : 'one call'} that did not finish: a process ended before it saved the journal head; the next call saves it`)
        }
      }
    }
  }
  return {status: cur.count ? 'broken' : crash.length ? 'crash' : entries ? 'ok' : 'none', head: last ? last.hash : null, entries, firstLine, firstBadLine: cur.first,
    problems: cur.list, problemCount: cur.count, crash, notes: [...notes, ...unconfirmed], lines, linesSha256: digest.digest('hex'), starts, stateBound: stateHead !== undefined, afterStateHead,
    recovered: {tornLines: torn - (tornLast ? 1 : 0), stateBehind}, busy: false}
}
/** A live or indeterminate PID stays busy regardless of the marker's age. */
function lockHeld(lock: string): boolean {
  try { return !ended(Number(readFileSync(lock, 'utf8'))) }
  catch (e) { return errno(e) !== 'ENOENT' }
}
/** The chain of this repository's events.jsonl against its state.json. Read-only and without the lock, so the two files
 *  are read as one pair: state.json, the journal, then state.json again. A call in progress (the lock is held) or a
 *  state.json that changed while the journal was read means the pair is of two moments, which would read as a state
 *  behind the journal or as a torn end; the read is then repeated, JOURNAL_IO.pairTries times at most (about 2 s).
 *  If there is still no pair, the last one is verified and the result says `busy`: a break in it is a break (state.json
 *  is read first, and never names an entry that is not yet in the journal), an unfinished call may be a call in progress. */
export function readJournalChain(r: Repo): JournalChain {
  const f = files(r)
  const read = (p: string): Buffer | null => { try { return readFileSync(p) } catch { return null } }
  let state: Buffer | null = null, log: Buffer | null = null, busy = true
  for (let i = 0; i < JOURNAL_IO.pairTries; i++) {
    if (i) sleep(JOURNAL_IO.pairPauseMs)
    state = read(f.state)
    log = read(f.events)
    const held = lockHeld(f.lock)
    const again = read(f.state)
    const unchanged = state === null ? again === null : again !== null && state.equals(again)
    if (!held && unchanged) { busy = false; break }
  }
  const seen = seenInText(state ? state.toString('utf8') : null)
  return {...verifyJournal(log ?? Buffer.alloc(0), seen.bound ? seen.head : undefined), busy}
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
