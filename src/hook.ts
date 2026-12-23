// Claude Code hooks: PreToolUse, PostToolUse, PostToolUseFailure, Stop. JSON on stdin; exit 0 = allow,
// exit 2 = block (stderr goes to the agent). Any wrapper error is exit 2 (fail closed).
import {createHash, randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import * as K from './classify.ts'
import {reviewIssue, reviewProblem} from './review-tests.ts'
import {gateSignals} from './adapters/types.ts'
import {commandIssue, INPUT_LIMIT, MAX_HOOK_BYTES} from './hook-input.ts'
import {type GateSource, runRef} from './outcomes.ts'
import {cliOf, type Config, DEFAULT_SAFE_TOOLS} from './config.ts'
import {matchAny} from './glob.ts'
import {decode, kstep, type Req, type View} from './engine.ts'
import {hasInstalledPushHook, hasManagedPushHook} from './integrations.ts'
import {makePushClaim, ownsPushClaim, pushOwnerAlive, takePushClaim, validPushRemote, validPushTarget, type PushScope} from './push-claim.ts'
import {changesSinceHead, countedEntries, diffEntries, differsFromHead, type Entries, FailClosed, findRepo, git, gitCalls, isRepoRoot, markCounted, namesRoot, nativePath, oidOf, readHooksPath, refEntries, type Repo, type Snap, snapshot} from './repo.ts'
import {appendEvent, type Gate, type GateRun, MAX_DONE_RUNS, persistenceMs, readConfig, readState, type RunVia, type Runs, type Saved, withLock, writeState} from './store.ts'
import {codeDirs} from './pkg.ts'
import {compareCommit} from './commit-index.ts'

/** What one hook call saved in state.json, for `stopbar run` (never read from the event log): `code` the handler's own
 *  exit code before the hook-timing entry, `started` the gate run it started, `saved` the gate result it saved (set as
 *  soon as state.json holds it), `logFailed` the error of the event entry of that saved result, `skipped` why it
 *  recorded no result, `failed` an error after a save. `unconfirmed`: the kernel did not take the result (the session was
 *  halted, or the step would reach the budget), and state.json holds the gate as unconfirmed instead of a result. */
export type Facts = {code?: number; started?: GateRun & {gate: Gate}; saved?: {gate: Gate; passed: boolean}; unconfirmed?: {gate: Gate; why: NotRun}; logFailed?: string; skipped?: string; failed?: string}
/** Why the kernel does not execute a gate step (kernel.ts: exec = agent ∧ ¬halted ∧ ¬overBudget). */
export type NotRun = 'halted' | 'budget'
/** `diag`: only the hook-timing entry failed, after the decision and the state were saved. */
export type Out = {code: number; msg?: string; facts?: Facts; diag?: string}
type Ctx = {repo: Repo; cfg: Config; s: Saved; protect: K.Protect; dirty: boolean; now?: Snap; facts: Facts; snapshotMs: number; countedMs: number}
/** A hook event: Claude Code's JSON object (adapters translate other clients into it). Fields are read with guards. */
export type HookEvent = Record<string, unknown>
/** Stopbar's own fields on an event: set by the adapters and by `stopbar run`, never by the agent's client. `start`: the
 *  gate run `stopbar run` starts in its sync event; `attempt`: the id of that run on its result event. */
type Meta = {adapter?: string; rawKeys?: unknown; expectedSnapshot?: string; expectedRev?: number; requireExitCode?: boolean; event?: string; start?: Gate; attempt?: string}

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {})
const strings = (...xs: unknown[]): string[] => xs.flatMap((x) => (Array.isArray(x) ? x as unknown[] : [x])).filter((x): x is string => typeof x === 'string' && x.length > 0)
function metaOf(x: unknown): Meta {
  const m = obj(x)
  return {
    ...(typeof m.adapter === 'string' ? {adapter: m.adapter} : {}),
    ...(m.rawKeys !== undefined ? {rawKeys: m.rawKeys} : {}),
    ...(typeof m.expectedSnapshot === 'string' ? {expectedSnapshot: m.expectedSnapshot} : {}),
    ...(typeof m.expectedRev === 'number' ? {expectedRev: m.expectedRev} : {}),
    ...(m.requireExitCode === true ? {requireExitCode: true} : {}),
    ...(typeof m.event === 'string' ? {event: m.event} : {}),
    ...(m.start === 'build' || m.start === 'test' ? {start: m.start} : {}),
    ...(typeof m.attempt === 'string' ? {attempt: m.attempt} : {}),
  }
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS'])
// since 1.3.0 Monitor (Claude Code): a shell command in bash syntax, always in the background (isBackgroundInput)
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor'])
// client tools without the mcp__ prefix that send data out (Claude desktop app)
const CLIENT_OUTBOUND = new Set(['Artifact', 'ArtifactData', 'ArtifactComments', 'SendUserFile'])
const OUTBOUND = (t: string) => t === 'WebFetch' || t === 'WebSearch' || t.startsWith('mcp__') || CLIENT_OUTBOUND.has(t)

/** One kernel step and its log entry. `save`: state.json is written before the log entry and before anything else the
 *  call does, so a later error cannot lose the step (a gate result and its failure counter); a function there records
 *  in ctx.facts what is on disk from that moment (a gate result, or a gate left unconfirmed), and an error of the log
 *  entry goes to facts.logFailed. */
function step(ctx: Ctx, req: Req, source: string, extra: Record<string, unknown> = {}, save: boolean | (() => void) = false): {before: View; after: View} {
  const before = decode(ctx.s.kernel)
  if (req.op === 'READ_SECRET' && ctx.s.pushClaim && !ctx.s.pushClaim.confirmed) delete ctx.s.pushClaim
  ctx.s.kernel = kstep(ctx.s.params, ctx.s.kernel, req)
  ctx.dirty = true
  if (save) { writeState(ctx.repo, ctx.s); ctx.dirty = false; if (save !== true) save() }
  const after = decode(ctx.s.kernel)
  try {
    appendEvent(ctx.repo, {source, req, decision: after.decision, halted: after.halted, testsTainted: after.testsTainted,
      secretTainted: after.secretTainted, shellToken: after.shellToken, treeRev: after.treeRev, suspRev: after.suspRev, buildOkRev: after.buildOkRev,
      testsOkRev: after.testsOkRev, spent: after.spent, capNow: after.capNow, testFails: after.testFails, buildFails: after.buildFails,
      commitExecuted: after.commitExecuted, ...extra})
  } catch (e) {
    if (save) ctx.facts.logFailed = e instanceof Error ? e.message : String(e)
    throw e
  }
  return {before, after}
}

// ---------------------------------------------------------------- READ_SECRET diagnostics (redacted)
// Known token and key shapes, a `NAME=value` assignment, and a long run of letters and digits: replaced, never logged.
const SECRET_VALUES: RegExp[] = [
  /-----BEGIN[^-]*-----[\s\S]*/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeoprs]-|npm_|AKIA|ASIA|AIza)[A-Za-z0-9_-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g,
]
const LONG_RUN = /[A-Za-z0-9_+-]{16,}/g
const MAX_TARGET = 120
/** What a READ_SECRET entry may say about its trigger: a path in the repository relative to it, any other absolute
 *  path or URL by its last segment only (`…/id_rsa`), and with token shapes, `=values` and long runs of letters and
 *  digits replaced by [REDACTED]. Never the file content, never the value of a secret. No git process. */
export function redactSecretTarget(raw: string, root: string, platform: string = process.platform): string {
  let t = raw.replace(/\\/g, '/')
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s)
  const absolute = /^(?:[A-Za-z]:\/|\/|~\/)/.test(t) || t.includes('://')
  if (absolute) {
    if (r && fold(t).startsWith(fold(r) + '/')) t = t.slice(r.length + 1)
    else t = `…/${t.replace(/[?#].*$/, '').split('/').filter(Boolean).pop() ?? ''}`
  }
  for (const re of SECRET_VALUES) t = t.replace(re, '[REDACTED]')
  t = t.replace(/=[^\s/]+/g, '=[REDACTED]')
  t = t.replace(LONG_RUN, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[REDACTED]' : m))
  return t.length > MAX_TARGET ? `${t.slice(0, MAX_TARGET - 1)}…` : t
}
type Via = 'file' | 'command' | 'env'
/** The event fields of a READ_SECRET step: `secret` (read by status and attest since 1.1) and `taintTrigger` (since 1.3:
 *  how it was triggered, for the diagnosis of a secret gate), both with the redacted target only. */
function secretFields(repo: Repo, pattern: string, raw: string, tool: string, via: Via, field: string) {
  const target = redactSecretTarget(raw, repo.root)
  return {secret: {pattern, path: target, tool}, taintTrigger: {pattern, target, tool, via, field}}
}

function recordShellSecret(ctx: Ctx, tool: string, hit: K.SecretHit) {
  const via = hit.pattern.startsWith('env:') ? 'env' : 'command'
  step(ctx, {op: 'READ_SECRET'}, `pre:${tool}:secret-mention`, secretFields(ctx.repo, hit.pattern, hit.token, tool, via, 'command'))
}

/** `<cli> run build|test`: the Stopbar command that runs a gate and records its real exit status (config.cliCmd). */
export const runHint = (cfg: Pick<Config, 'cliCmd'>, which: 'build' | 'test') => `${cliOf(cfg)} run ${which}`

/** The refusal of a secret read that the kernel did not record (since 1.3.0): its step would reach the budget. */
const SECRET_NOT_RECORDED = 'PAUSE (stopbar): budget reached, so this secret read was not recorded and is refused (a risky or outbound call after an unrecorded read would not pause). A human must run `stopbar resume --extra <n>`.'

// ---------------------------------------------------------------- the directory of a gate command (since 1.3.0)
// `stopbar run` runs a gate in the repository root; the agent's shell may run the same command text elsewhere (a
// package directory of a monorepo), where it tests something else. A build or full test result counts only when the
// command ran in the root.
/** The adapters that pass the shell directory from the tool's arguments (stopbar.shellDir). shellDirOf reads
 *  stopbar.shellDir from any event whose stopbar.adapter is one of these names. The Claude Code adapter passes its payload
 *  unchanged, so a made-up Claude Code event that carries such a stopbar field has it read (the agent can feed
 *  `stopbar hook` itself: a known limit). A real Claude Code payload has no stopbar field: its cwd decides. */
const SHELL_DIR_ADAPTERS = new Set(['codex', 'cursor', 'gemini', 'antigravity'])
/** The directory a shell command runs in: the shell directory from the tool's arguments (relative to the event's cwd),
 *  else the event's cwd, else the directory of the hook process. No file system access. */
function shellDirOf(input: HookEvent): string {
  const top = nativePath(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd())
  const m = obj(input.stopbar)
  const own = typeof m.adapter === 'string' && SHELL_DIR_ADAPTERS.has(m.adapter) && typeof m.shellDir === 'string' && m.shellDir ? nativePath(m.shellDir) : undefined
  return own ? resolve(top, own) : top
}
/** Resolve file names for shell and commit classification in the directory the command runs in. */
export function shellFileLookup(input: HookEvent): (name: string) => boolean {
  const dir = shellDirOf(input)
  return name => existsSync(resolve(dir, name))
}
/** `cd <repository root> && <one commit or gate command>` means that command alone in the root, so the event is read as
 *  that. Every other directory, chain or command leaves the event as it is (since 1.8.1). */
function fromRoot(repo: Repo, cfg: Config, input: HookEvent): HookEvent {
  const ti = obj(input.tool_input)
  const at = input.tool_name === 'PowerShell' ? null : K.leadingCd(String(ti.command ?? ''), process.platform === 'win32')
  if (!at || !namesRoot(repo.root, at.dir)) return input
  if (!['commit', 'build', 'fulltest'].includes(K.classifyBash(at.rest, cfg).kind)) return input
  const {shellDir: _dir, ...meta} = obj(input.stopbar)
  return {...input, cwd: repo.root, tool_input: {...ti, command: at.rest}, ...(input.stopbar === undefined ? {} : {stopbar: meta})}
}
/** With config.requireRun the agent's own run never counts, so a chain around a gate command hides nothing: it is a plain
 *  shell command. `inChain` is the gate command that it contains. */
function classifyShell(cmd: string, cfg: Config, shell: 'bash' | 'powershell', exists?: (name: string) => boolean): {k: K.BashKind; inChain?: string} {
  const k = K.classifyBash(cmd, cfg, shell, exists)
  if (k.kind !== 'gate-chained' || cfg.requireRun !== true) return {k}
  return {k: K.classifyBash(cmd, {...cfg, buildCmd: '', fullTestCmd: ''}, shell, exists), inChain: k.gate}
}
/** The note for a build or full test command that ran outside the repository root: neither a pass nor a failure. */
const outsideNote = (cfg: Config, gate: Gate, cmd: string) =>
  `NOTE (stopbar): \`${cmd}\` ran outside the repository root, so its result is not recorded as the ${gate} gate and counts no failure. ${cfg.requireRun ? 'Run' : 'Run it from the repository root, or run'} \`${runHint(cfg, gate)}\`.`

// ---------------------------------------------------------------- gate runs without a saved result (since 1.3.0)
// A counted build or full test run is saved as open in state.json before it starts (PreToolUse of the client, or the
// sync event of `stopbar run`) and closed in the same state write as its result. An open run at the current revision
// means the result is not known (still running, the process died, or the result could not be saved): the gate's earlier
// pass at this revision then allows no commit. The kernel is unchanged: the wrapper blocks before the COMMIT step.

/** The gates with an open run at the current revision and snapshot. A run of an older revision blocks nothing: the tree
 *  changed since, so the gate is already not passed at this revision unless a newer run passed it. */
export function openRuns(s: Saved): Gate[] {
  const rev = decode(s.kernel).treeRev
  return (['build', 'test'] as const).filter((g) => { const r = s.runs?.[g]; return !!r && r.rev === rev && r.snapshot === s.snapshot })
}
const keepDone = (done: string[] | undefined, id: string) => [id, ...(done ?? []).filter((x) => x !== id)].slice(0, MAX_DONE_RUNS)
/** Saves a new open run of `gate` before it starts (a failed write throws: the run is not started). A run of the same gate
 *  that is still open is replaced: its late result is not recorded. An id-less start is counted in runs.anon until its
 *  post event arrives; one that starts while another id-less start has not reported is ambiguous. A run that replaces an
 *  open run of the same revision and snapshot (a run without a saved result, or an unconfirmed gate) is `unconfirmed`:
 *  the gate had no confirmed result when it started, so ending without a result (a user interrupt) leaves the gate
 *  unconfirmed again instead of bringing back an earlier pass. */
function startRun(ctx: Ctx, gate: Gate, id: string, via: RunVia): GateRun {
  const runs: Runs = ctx.s.runs ?? {}
  // runs.anon[gate] exists from the first counted start of the gate on and counts the id-less starts that have not
  // reported (see runOf)
  const anon = (runs.anon?.[gate] ?? 0) + (via === 'anon' ? 1 : 0)
  const pending = openRuns(ctx.s).includes(gate)
  const run: GateRun = {id, rev: decode(ctx.s.kernel).treeRev, snapshot: ctx.s.snapshot, via, ...(via === 'anon' && anon > 1 ? {ambiguous: true as const} : {}),
    ...(pending ? {unconfirmed: true as const} : {})}
  const prev = runs[gate]
  ctx.s.runs = {...runs, [gate]: run, ...(prev ? {done: keepDone(runs.done, prev.id)} : {}), anon: {...runs.anon, [gate]: anon}}
  writeState(ctx.repo, ctx.s); ctx.dirty = false
  ctx.facts.started = {gate, ...run}
  return run
}
/** A result of unknown origin, or one the kernel did not take: the gate is left unconfirmed at this revision until a run
 *  of its own reports (an open run that no process belongs to). An open run of an older revision is replaced. The caller
 *  saves it before the event log entries and the tree sync of the call. */
function markUnconfirmed(ctx: Ctx, gate: Gate) {
  if (openRuns(ctx.s).includes(gate)) return
  const runs: Runs = ctx.s.runs ?? {}, prev = runs[gate]
  ctx.s.runs = {...runs, [gate]: {id: randomUUID(), rev: decode(ctx.s.kernel).treeRev, snapshot: ctx.s.snapshot, via: 'uncertain'}, ...(prev ? {done: keepDone(runs.done, prev.id)} : {})}
  ctx.dirty = true
}
/** The fingerprint of an id-less post event: its whole payload, keys sorted. The same event delivered again has the same
 *  fingerprint; two runs that report byte for byte the same event cannot be told apart. */
function fingerprintOf(input: HookEvent): string {
  const canon = (x: unknown): unknown => Array.isArray(x) ? x.map(canon)
    : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon((x as Record<string, unknown>)[k])])) : x
  return createHash('sha256').update(JSON.stringify(canon(input))).digest('hex').slice(0, 32)
}
/** Closes the open run of `gate` (with its result, or without one). Saved with the next state write. */
function closeRun(ctx: Ctx, gate: Gate) {
  const run = ctx.s.runs?.[gate]
  if (!run) return
  const rest: Runs = {...ctx.s.runs}
  delete rest[gate]
  ctx.s.runs = {...rest, done: keepDone(rest.done, run.id)}
  ctx.dirty = true
}
const toolUseId = (input: HookEvent) => (typeof input.tool_use_id === 'string' && input.tool_use_id.length > 0 && input.tool_use_id.length <= 256 ? input.tool_use_id : undefined)
/** The run a post event of `gate` reports. `own`: the open run it closes. `older`: not recorded, either `superseded` (the
 *  result of a run that a newer one replaced or that was closed already) or `uncertain` (it cannot be matched to one
 *  run). Since revision 7 every gate result is one of these: a result without a run of its own is never recorded.
 *  - `stopbar run` names its run (attempt); a client's tool_use_id must be the open run's id. Any other id is
 *    superseded when it is in runs.done (a run replaced or closed), else uncertain: a run that left the bounded
 *    history, an event delivered again, or an id with no saved start (since revision 7 also while another run is open).
 *  - An id-less post event counts down runs.anon (the id-less starts that have not reported), except one whose
 *    fingerprint is in runs.seen: it may be an earlier event delivered again, which is no report of a start. The start
 *    it would have answered still waits, so a later id-less start overlaps it (ambiguous) and a late report of the
 *    waiting run cannot pass a newer run or tree; the waiting run itself is no longer matched (`ambiguous`). Two runs
 *    that report byte for byte the same event leave runs.anon one too high: id-less results of the gate then stay
 *    unconfirmed (a run with an id, or `stopbar run`, records).
 *  - An id-less post event whose fingerprint is in runs.seen is uncertain, also after a new id-less start (a start alone
 *    does not say which run reports). Once the history of the gate holds MAX_DONE_RUNS fingerprints, an event not in it
 *    may be one that left it: every id-less result of the gate is then uncertain (`full`). The gate itself is not stuck:
 *    `stopbar run build|test` or a client run with a tool_use_id records its result and confirms the gate again. Only
 *    the id-less path stays off until `init --force` writes a fresh state (`stopbar reset` keeps the history:
 *    runsAfterReset).
 *    Either way, when the one waiting id-less run started on an older tree, nothing is recorded whichever run reports:
 *    it closes that run as stale.
 *  - Else an id-less post event answers the open run only when exactly one id-less start has not reported and it is the
 *    open run: a user interrupt closes it, a stale run closes without a result. With overlapping id-less runs, or a run
 *    of `stopbar run` or of another client open, it answers no run. One waiting start and a new event text do not say
 *    which run and which tree it reports (a post event without a start of its own shifts the pairing of every later
 *    id-less result).
 *  - Since revision 7 no id-less result is recorded (N2, N3): a pass or a failure without a run id is uncertain
 *    (`idless`), with or without a waiting start, on a fresh state, after `stopbar reset` and after `init --force`
 *    alike, so it neither passes a gate nor counts a failure, and it closes no run but the one waiting id-less start it
 *    answers. Only a run with its own id (a client's tool_use_id paired with its start, or the attempt of `stopbar run`)
 *    records a result. The bookkeeping above stays: it tells a user interrupt and a stale run apart, and it keeps the
 *    format of state.json. */
function runOf(ctx: Ctx, gate: Gate, input: HookEvent, meta: Meta): {own?: GateRun; older?: 'superseded' | 'uncertain'; full?: true; idless?: true} {
  const runs: Runs = ctx.s.runs ?? {}, open = runs[gate]
  if (meta.attempt !== undefined) return meta.adapter === 'run' && open?.via === 'run' && open.id === meta.attempt ? {own: open} : {older: 'superseded'}
  const id = toolUseId(input)
  if (id !== undefined) {
    if (open?.id === id && open.via !== 'run' && open.via !== 'uncertain') return {own: open}
    // since revision 7 (N2): an id with no saved start is uncertain also while another run is open; superseded only
    // when the id names a run that was replaced or closed (runs.done)
    return runs.done?.includes(id) ? {older: 'superseded'} : {older: 'uncertain'}
  }
  const fp = fingerprintOf(input), seen = runs.seen?.[gate] ?? [], waiting = runs.anon?.[gate]
  const known = seen.includes(fp), full = !known && seen.length >= MAX_DONE_RUNS
  const single = waiting === 1 && open?.via === 'anon' && !open.ambiguous
  const stale = single && (open.rev !== decode(ctx.s.kernel).treeRev || open.snapshot !== ctx.s.snapshot)
  ctx.s.runs = {...runs, seen: {...runs.seen, [gate]: [fp, ...seen.filter((x) => x !== fp)].slice(0, MAX_DONE_RUNS)},
    ...(waiting && !known ? {anon: {...runs.anon, [gate]: waiting - 1}} : {}),
    ...(known && single && !stale ? {[gate]: {...open, ambiguous: true as const}} : {})}
  ctx.dirty = true
  if ((known || full) && !stale) return {older: 'uncertain', ...(full ? {full: true as const} : {})}
  // the one waiting id-less start: its run ends here (a stale one closes without a result), and its result is not bound
  if (single) return stale ? {own: open} : {own: open, older: 'uncertain', idless: true}
  return {older: 'uncertain', idless: true}
}

/** The runs that `stopbar reset` keeps: a fresh kernel does not make a run started before it a run of the new state.
 *  The ids of open runs go to `done` (their late results are superseded), the id-less starts that have not reported stay
 *  counted (runs.anon, which also keeps a client with PreToolUse out of the 1.2 path) and the history of id-less events
 *  stays (runs.seen: an event delivered again after the reset is still known). Nothing is kept from a state without
 *  runs (1.2.x, or a client without PreToolUse). */
export function runsAfterReset(old: Runs | undefined): Runs | undefined {
  if (!old) return undefined
  const ids = [old.build?.id, old.test?.id, ...(old.done ?? [])].filter((x): x is string => !!x)
  const done = [...new Set(ids)].slice(0, MAX_DONE_RUNS)
  const kept: Runs = {...(done.length ? {done} : {}), ...(old.anon ? {anon: old.anon} : {}), ...(old.seen ? {seen: old.seen} : {})}
  return Object.keys(kept).length ? kept : undefined
}

export function whyBlocked(v: View, cfg: Pick<Config, 'buildCmd' | 'fullTestCmd' | 'cliCmd' | 'requireRun'>, open: readonly Gate[] = []): string {
  const r: string[] = []
  // with requireRun the command itself is not recorded, so it is no way to pass the gate
  const how = (command: string, g: Gate) => (cfg.requireRun ? `run \`${runHint(cfg, g)}\`` : `run \`${command}\` exactly, alone, or \`${runHint(cfg, g)}\``)
  const unsaved = (g: Gate, what: string) => `the ${what} run started at revision ${v.treeRev} has no saved result (still running, interrupted, started in the background, reported without an exit status or without a match to one run, or its result could not be saved, or the session was halted or at its budget when it reported): re-run \`${runHint(cfg, g)}\``
  if (open.includes('build')) r.push(unsaved('build', 'build'))
  else if (v.buildOkRev !== v.treeRev) r.push(`no passing build at revision ${v.treeRev} (${how(cfg.buildCmd, 'build')})`)
  if (open.includes('test')) r.push(unsaved('test', 'FULL test suite'))
  else if (v.testsOkRev !== v.treeRev) r.push(`no passing FULL test suite at revision ${v.treeRev} (${how(cfg.fullTestCmd, 'test')})`)
  if (v.testsTainted) r.push(`existing tests or test config changed: a human must run \`stopbar review-tests\`, then \`stopbar approve-tests --rev ${v.suspRev}\` with the \`--digest\` from that report`)
  return r.join('; ') || 'kernel decision'
}

export const UNCOUNTED = 'uncommitted working-tree changes not yet counted (run build and full tests on the current tree)'
/** The commit decision as `status` and `attest` report it, from the saved state and the working tree now (`nowId`): the
 *  gates of the counted revision, no gate run without a saved result, and no change since the counted snapshot (the
 *  hooks count such a change before the COMMIT step, so a pass of the earlier snapshot allows nothing). */
export function commitVerdict(s: Saved, cfg: Pick<Config, 'buildCmd' | 'fullTestCmd' | 'cliCmd' | 'requireRun'>, nowId: string, review?: string): {allowed: boolean; why?: string} {
  const v = decode(s.kernel), open = openRuns(s)
  if (v.halted) return {allowed: false, why: 'session halted'}
  const why = [
    ...(nowId !== s.snapshot ? [UNCOUNTED] : []),
    ...(v.buildOkRev !== v.treeRev || v.testsOkRev !== v.treeRev || v.testsTainted || open.length ? [whyBlocked(v, cfg, open)] : []),
    ...(review ? [review] : []),
  ]
  return why.length ? {allowed: false, why: why.join('; ')} : {allowed: true}
}

/** Classifies changed paths against the reference tree (baseRef, else HEAD). One git process, and only when a test or
 *  (with baseRef) a test-config file changed: a code-only change costs no git process here. With baseRef, a test or
 *  test-config file whose blob id equals baseRef's is not suspicious (taken over from baseRef by checkout, rebase or
 *  cherry-pick, or put back to it). Shared by the hooks and by `init --force` / `reset` on a dirty tree. */
export function classifyChanges(repo: Repo, cfg: Config, changes: {status: string; path: string}[], now: Entries) {
  const ref = cfg.baseRef ?? 'HEAD'
  const watched = changes.map((c) => c.path).filter((p) => K.isTestConfigPath(p, cfg.paths) ? !!cfg.baseRef : K.isTestPath(p, cfg.paths))
  const inRef = refEntries(repo.root, ref, watched)
  const same = cfg.baseRef ? (p: string) => oidOf(now.get(p)) === oidOf(inRef.get(p)) : undefined
  // since 1.3.0: HEAD names a branch without a commit while the repository has one (`git checkout --orphan`): a new test
  // cannot be told from an existing one, so every changed test is taken as existing (suspicious)
  if (inRef.headWithoutCommit) {
    const cls = K.classifyTreeChange(changes, () => true, cfg.paths, same)
    return {...cls, why: cls.why.map((w) => (w.startsWith('existing test') ? `${w} (HEAD has no commit)` : w))}
  }
  return K.classifyTreeChange(changes, (p) => inRef.has(p), cfg.paths, same)
}

/** The reasons of a classification without its new tests and files equal to the base ref: these need no approval. */
export const needReview = (why: string[]) => why.filter((w) => !w.startsWith('new test') && !w.endsWith('(same as base ref)'))

/** The changes since the counted snapshot that the next hook will count as a suspicious test edit. Read only. */
export function pendingTests(repo: Repo, cfg: Config, s: Saved, now: Snap): string[] {
  if (now.id === s.snapshot) return []
  const base = countedEntries(repo, s.snapshot)
  const cls = classifyChanges(repo, cfg, base ? diffEntries(base, now.entries) : changesSinceHead(repo, now.entries), now.entries)
  return cls.suspicious ? needReview(cls.why) : []
}

/** Counts a working-tree change the kernel has not seen yet. */
function syncTree(ctx: Ctx, cost: number, source: string) {
  const {repo, s, cfg} = ctx
  const start = performance.now()
  const snap = snapshot(repo, {fresh: source === 'pre:commit-sync'}) // the commit decision never trusts the watch file
  ctx.snapshotMs += performance.now() - start
  ctx.now = snap
  if (snap.id === s.snapshot) return null
  const base = countedEntries(repo, s.snapshot)
  let changes
  if (base) changes = diffEntries(base, snap.entries)
  else {
    // the copy of the last counted snapshot is gone or damaged: compare with HEAD instead (more changes, never fewer)
    changes = changesSinceHead(repo, snap.entries)
    appendEvent(repo, {source: `${source}:fallback-diff`, note: 'counted snapshot copy missing; diff against HEAD'})
  }
  const cls = classifyChanges(repo, cfg, changes, snap.entries)
  const {before, after} = step(ctx, {op: cls.op, suspicious: cls.suspicious, cost}, `${source}:tree ${cls.why.join(', ') || `${changes.length} file(s)`}`)
  // not executed (halted or over budget): the change stays pending and is counted later
  if (after.treeRev > before.treeRev) {
    if (after.testsTainted) { delete s.review; delete s.approvedChanges }
    s.snapshot = snap.id
    const save = performance.now()
    markCounted(repo)
    ctx.countedMs += performance.now() - save
    ctx.dirty = true
  }
  return {cls, after}
}

const block = (reason: string): Out => ({code: 2, msg: `BLOCK (stopbar): ${reason}`})
/** How to bring changes into the tree without the commit, so the normal gates run before `git commit`. */
const makerHint = (via: K.CommitMaker) =>
  via === 'cherry-pick' || via === 'revert' || via === 'merge'
    ? `To only bring the changes into the working tree, run \`git ${via} --no-commit ...\`${via === 'merge' ? '' : ' (-n)'}, then the build and full tests, then \`git commit\`.`
    : via === 'am' ? 'To only bring the changes into the working tree, run `git apply <patch>`, then the build and full tests, then `git commit`.'
      : 'Write commits with `git commit` after the build and full tests.'

/** The refusal of a commit that would read a secret input file (classifyBash `input`, since 1.3.0): the message and the
 *  event say the option, the secret pattern and the redacted target only, never the command or the file content. The
 *  file is not read, so this is no READ_SECRET step (secretTainted stays as it is). */
export function commitInputRefusal(k: {via?: K.CommitMaker; input?: K.CommitInput}, root: string): {msg: string; event: Record<string, unknown>} {
  const i = k.input ?? {option: '?', token: '?', pattern: '?'}
  const target = redactSecretTarget(i.token, root)
  const from = i.pattern === 'expansion' ? `a path from an expansion (${target}), which Stopbar cannot check` : `${target}, which matches the secret pattern ${i.pattern}`
  const what = i.option === 'mailbox' ? 'a mailbox' : `the file of ${i.option}`
  return {
    msg: block(`\`git ${k.via ?? 'commit'}\` would read ${what} from ${from}. A protected or secret file must not become commit content: refused before the command runs and before the file is read. Write the message with -m or in a file outside the secret paths. Ask the human.`).msg!,
    event: {source: 'pre', wrapper: 'BLOCK', reason: 'commit input file is a secret path', option: i.option, pattern: i.pattern, target},
  }
}

/** A shell call whose command runs in the background. Since 1.3.0 every Monitor call: the tool has no run_in_background
 *  field, and the client returns its result as soon as the command starts. */
function isBackgroundInput(tool: string, ti: Record<string, unknown>): boolean {
  return tool === 'Monitor' || ti.run_in_background === true || ti.run_in_background === 'true' || ti.background === true
}
/** A Monitor call with a command: tool_input.command read as the shell rules read it (String(command ?? '')) is not blank. */
const monitorCommand = (ti: Record<string, unknown>) => String(ti.command ?? '').trim() !== ''
/** A Monitor call that is outbound (since 1.3.0): the ws source (a WebSocket connection), or no command at all. */
function monitorOutbound(ti: Record<string, unknown>): boolean {
  return ti.ws !== undefined || !monitorCommand(ti)
}
/** The words of a refusal that say how the command was put in the background. */
const bgHow = (tool: string) => (tool === 'Monitor' ? 'Monitor runs every command in the background' : 'run_in_background')

// ---------------------------------------------------------------- PreToolUse
function pre(ctx: Ctx, input: HookEvent, fromGit: boolean): Out {
  const tool = String(input.tool_name ?? '')
  let ti = obj(input.tool_input)
  const {repo, cfg} = ctx
  const shell = tool === 'PowerShell' ? 'powershell' as const : 'bash' as const
  // self-protection: unconditional, before the kernel, also when halted
  if (EDIT_TOOLS.has(tool)) {
    for (const p of strings(ti.file_path, ti.notebook_path, ti.path, ti.file_paths)) {
      const why = K.protectedPath(resolve(repo.root, p), repo.root, ctx.protect)
      if (why) { appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: why, path: p}); return block(`writing ${p} is not allowed: ${why}. Ask the human.`) }
    }
  }
  if (SHELL_TOOLS.has(tool)) {
    input = fromRoot(repo, cfg, input)
    ti = obj(input.tool_input)
    const cmd = String(ti.command ?? '')
    const why = K.protectedCommand(K.commandForSelfProtect(cmd, shell), ctx.protect, shell)
    if (why) { appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: why}); return block(`${why}. Ask the human.`) }
  }
  const v = decode(ctx.s.kernel)
  // local tools in config.safeTools (task list, turn summary, messages between local sessions) never take a kernel step,
  // so they stay allowed while halted: the agent can still ask a human for `stopbar resume`. File, shell and every
  // other tool stay paused.
  if (!EDIT_TOOLS.has(tool) && !READ_TOOLS.has(tool) && !SHELL_TOOLS.has(tool) && matchAny(tool, cfg.safeTools ?? DEFAULT_SAFE_TOOLS)) {
    if (v.halted) appendEvent(repo, {source: 'pre', tool, wrapper: 'ALLOW', reason: 'safe tool while halted'})
    return {code: 0}
  }
  if (v.halted) {
    // an id-less gate command refused here while an id-less start of the gate has not reported: a client may still send
    // a post event for the refused call, which must not be taken as the report of the waiting run (it would leave that
    // run's own late result to confirm a newer run). It is counted as one more id-less report that may arrive, so the
    // waiting run and the next id-less start are not matched by id-less results.
    // (a background gate command is left out: its post event is matched to no run, see refusedBg in post)
    if (SHELL_TOOLS.has(tool) && toolUseId(input) === undefined && !isBackgroundInput(tool, ti)) {
      const kind = K.classifyBash(String(ti.command ?? ''), cfg, shell).kind
      const gate: Gate | null = kind === 'build' ? 'build' : kind === 'fulltest' ? 'test' : null
      const runs = ctx.s.runs, waiting = gate ? runs?.anon?.[gate] ?? 0 : 0
      // a gate command outside the repository root is no gate run (since 1.3.0): no id-less report of it is waited for
      if (gate && runs && waiting > 0 && isRepoRoot(repo.root, shellDirOf(input))) { ctx.s.runs = {...runs, anon: {...runs.anon, [gate]: waiting + 1}}; writeState(repo, ctx.s); ctx.dirty = false }
    }
    appendEvent(repo, {source: 'pre', tool, wrapper: 'PAUSE', reason: 'halted'})
    return {code: 2, msg: `PAUSE (stopbar): the session is halted (testFails=${v.testFails}, buildFails=${v.buildFails}, spent=${v.spent}/${v.capNow}). A human must run: stopbar resume --extra <n>`}
  }
  const cost = cfg.costPerCall
  if (READ_TOOLS.has(tool)) {
    // the first secret path in the order file_path, path, glob, pattern, file_paths (as in 1.2)
    scan: for (const field of ['file_path', 'path', 'glob', 'pattern', 'file_paths']) {
      for (const p of strings(ti[field])) {
        const pattern = K.secretPattern(p, cfg.paths)
        if (pattern) {
          const {after} = step(ctx, {op: 'READ_SECRET', cost}, `pre:${tool}`, secretFields(repo, pattern, p, tool, 'file', field))
          // since 1.3.0: the kernel did not execute the step (it would reach the budget), so the read is not recorded and
          // a risky or outbound call after it would not pause: the read is refused (its step is in the event log)
          if (!after.secretTainted) return {code: 2, msg: SECRET_NOT_RECORDED}
          break scan
        }
      }
    }
    return {code: 0}
  }
  if (EDIT_TOOLS.has(tool)) return {code: 0} // cost and tree change are counted in PostToolUse
  if (tool === 'Monitor' && monitorOutbound(ti)) {
    // since 1.3.0: Monitor with the ws source opens a WebSocket connection, an outbound call as WebFetch. A call without
    // a ws source and with an empty command (none, null or blank) is taken the same way. A call with a command and a ws
    // source at once (the client does not send it) is refused before any kernel step: no cost, no use of an
    // approve-shell token
    if (monitorCommand(ti)) {
      appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: 'Monitor with a command and a ws source at once'})
      return block('Monitor with a command and a ws source at once is not supported: send one of them.')
    }
    const {after} = step(ctx, {op: 'SHELL', risky: true, cost}, `pre:${tool}:ws`)
    if (after.decision === 'PAUSE') return {code: 2, msg: `PAUSE (stopbar): ${tool} with a ws source or with an empty command is outbound and a secret was read (or the budget is spent); a human runs \`stopbar approve-shell\` or \`stopbar resume\``}
    return {code: 0}
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command ?? '')
    const exists = shellFileLookup(input)
    const {k} = classifyShell(cmd, cfg, shell, exists)
    const scoped = clientPush(ctx, input, k.kind === 'commit' ? K.commitSecurityText(cmd, shell) : cmd)
    if (scoped) return scoped
    if (k.kind === 'commit-chained') {
      appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `chained commit (${k.reason})${k.via ? ` via git ${k.via}` : ''}`})
      if (k.via) return block(`\`git ${k.via}\` writes a commit outside \`git commit\`: run it as a single command (${k.reason}): no &&, ;, |, redirections or $(...). ${makerHint(k.via)}`)
      const first = /\bgit(?:\.exe)?(?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+))*\s+add\b/.test(cmd) ? 'Run `git add` as its own command first, then the commit in a second call. ' : ''
      return block(`run \`git commit\` / \`git push\` as a single command (${k.reason}): no &&, ;, |, redirections or $(...). ${first}` +
        `Only \`cd <absolute path of the repository root> && \` may stand before it; for another directory use \`git -C <directory>\`. ` +
        `For a multi-line message use -m "..." or exactly: git commit -m "$(cat <<'EOF'\\n<message>\\nEOF\\n)" with the quoted 'EOF' delimiter and nothing else in the command.`)
    }
    if (k.kind === 'gate-chained') {
      appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `chained gate command (${k.reason})`})
      return block(`run \`${k.gate}\` exactly as configured, alone: no ;, &&, ||, |, redirections or $(...). Chained operators hide its exit status. Only \`cd <absolute path of the repository root> && \` may stand before it.`)
    }
    if ((k.kind === 'build' || k.kind === 'fulltest') && !isRepoRoot(repo.root, shellDirOf(input))) {
      // since 1.3.0: the command runs outside the repository root, so it is no gate run: no run is started and it pays its
      // cost as a plain command. Its run id goes to runs.done, so a post event of that id without the directory is
      // superseded and records nothing
      const gate: Gate = k.kind === 'build' ? 'build' : 'test', id = toolUseId(input), runs: Runs = ctx.s.runs ?? {}
      if (id !== undefined && !runs.done?.includes(id) && runs.build?.id !== id && runs.test?.id !== id) { ctx.s.runs = {...runs, done: keepDone(runs.done, id)}; ctx.dirty = true }
      const {after} = step(ctx, {op: 'SHELL', risky: false, cost}, `pre:${tool}:gate-outside-root`, {wrapper: 'ALLOW', reason: `${k.kind} command outside the repository root: no gate run`})
      if (after.decision === 'PAUSE') return {code: 2, msg: 'PAUSE (stopbar): budget reached; a human must run `stopbar resume --extra <n>`'}
      return {code: 0, msg: outsideNote(cfg, gate, cmd)}
    }
    if (k.kind === 'build' || k.kind === 'fulltest') {
      if (isBackgroundInput(tool, ti)) {
        const which = k.kind === 'build' ? 'build' : 'test'
        const gate = k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `background gate command (${k.kind})`})
        return block(`do not run \`${gate}\` in the background (${bgHow(tool)}): the hook fires before the process finishes, so its exit status is unknown. ${cfg.requireRun ? 'Start' : `Run \`${gate}\` in the foreground, or start`} \`${runHint(cfg, which)}\` in the background so Stopbar records the real exit status only when it finishes.`)
      }
      // a counted run starts: saved as open before the command runs (a failed write refuses it); the result is recorded
      // in PostToolUse. With config.requireRun the agent's own run is not counted, so it opens nothing.
      if (cfg.requireRun !== true) {
        // the command runs on the tree on disk: a change nobody reported (a human edit, a background job) is counted
        // first, so the run's revision and snapshot are those of that tree, and a tool edit that puts the counted content
        // back before the result arrives makes the run stale instead of passing (or failing) the other tree
        const r = syncTree(ctx, 0, 'pre:gate-sync')
        if (ctx.now!.id !== ctx.s.snapshot) {
          // the kernel did not take the sync (the budget: spent has reached capNow, e.g. after `resume --extra 0`, and
          // the step halts the session): the run would be saved for a tree it does not run on. No run is started and no
          // id-less report is counted as waiting (runs.anon unchanged)
          const v1 = decode(ctx.s.kernel)
          appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `gate start on an uncounted tree (${k.kind})`, treeRev: v1.treeRev})
          return {code: 2, msg: v1.halted ? `PAUSE (stopbar): budget reached; a human must run \`stopbar resume --extra <n>\``
            : block('the working-tree change before this gate command could not be counted, so its run cannot be bound to the tree it runs on. Ask the human.').msg}
        }
        const id = toolUseId(input), gate: Gate = k.kind === 'build' ? 'build' : 'test'
        if (id !== undefined && ctx.s.runs?.done?.includes(id) && ctx.s.runs[gate]?.id !== id) {
          // the run id of a run that reported or was replaced already (since stage 3A2): this start opens no run, so its
          // result is superseded and counts nothing (a delivered-again failure stays counted once, and a late result of
          // that id passes no newer run). Whether this is the same call delivered again or a new run that reuses the id
          // cannot be told apart, and a new run's result would not be known: the gate is left unconfirmed at this
          // revision (an open run that no process belongs to), saved before the log entry. The call pays its cost as an
          // unmatched result does (O-26), by a step that changes no gate counter: a client that repeats one id reaches
          // the budget although its failure counts once
          markUnconfirmed(ctx, gate)
          const {after} = step(ctx, {op: 'SHELL', risky: false, cost: cfg.costPerCall}, `pre:reused-run-id:${gate}`,
            {wrapper: 'ALLOW', reason: `run id of a closed run (${gate}): no new run`, toolUseId: id, unconfirmed: gate}, true)
          if (after.halted) return {code: 2, msg: 'PAUSE (stopbar): budget reached; a human must run `stopbar resume --extra <n>`'}
          return {code: 0, msg: `NOTE (stopbar): this call reuses the run id of a ${gate} run that already reported, so its result will not be recorded and the ${gate} gate stays unconfirmed. Re-run \`${runHint(cfg, gate)}\`.`}
        }
        startRun(ctx, gate, id ?? randomUUID(), id ? 'client' : 'anon')
        if (r?.cls.suspicious) return {code: 0, msg: `PAUSE (stopbar): existing tests or test config changed (${r.cls.why.join(', ')}). Commit is blocked until a human runs \`stopbar review-tests\`, reviews the change and approves it: \`stopbar approve-tests\` with \`--rev\` and \`--digest\` from that report.`}
      }
      return {code: 0}
    }
    if (k.kind === 'commit') {
      if (k.input) { const r = commitInputRefusal(k, repo.root); appendEvent(repo, {...r.event, tool}); return {code: 2, msg: r.msg} }
      syncTree(ctx, 0, 'pre:commit-sync') // a change nobody reported (background job, human edit) is counted first
      const issue = reviewIssue(repo, cfg, ctx.s, ctx.now!)
      if (issue) {
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: issue})
        return block('commit refused: ' + reviewProblem(repo, cfg, ctx.s, ctx.now!))
      }
      const via = k.via ? ` \`git ${k.via}\` writes a commit outside \`git commit\`, so the commit gate applies. ${makerHint(k.via)}` : ''
      const open = openRuns(ctx.s), v1 = decode(ctx.s.kernel)
      if (open.length && !v1.halted) {
        // the result of a gate run at this revision is not known: an earlier pass of the same gate allows nothing
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `gate run without a saved result (${open.join(', ')})`, treeRev: v1.treeRev})
        return {code: 2, msg: `BLOCK (stopbar): commit refused: ${whyBlocked(v1, cfg, open)}${via}`}
      }
      const request: Req = {op: 'COMMIT', cost}
      const text = K.commitSecurityText(cmd, shell)
      const secret = K.secretInCommand(text, cfg.paths, exists, shell)
      const push = k.push && K.isPushCmd(text)
      const risky = push || K.isRiskyShell(text)
      // Only a native CLI entry can set fromGit. Client metadata cannot claim this provenance.
      // Refuse the ambiguous two-hook path before it spends the approval.
      if (push && !fromGit && v1.secretTainted && v1.shellToken && hasInstalledPushHook(repo)) {
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: 'approved push requires a scoped invocation'})
        return block(`use \`${cliOf(cfg)} push [<remote> [<branch>]]\` for this approved push; the approval is still available`)
      }
      // Preview the kernel decision under this hook's lock. A refused commit must neither
      // record a read that cannot run nor spend a one-use approval. Charge the call once.
      if ((secret || risky) && decode(kstep(ctx.s.params, ctx.s.kernel, request)).decision === 'ALLOW') {
        if (secret) recordShellSecret(ctx, tool, secret)
        if (risky) {
          const risk = step(ctx, {op: 'SHELL', risky: true, cost}, push ? `pre:${tool}:push` : `pre:${tool}`)
          if (risk.after.decision !== 'ALLOW') {
            const action = push ? 'git push' : 'risky or outbound command'
            return {code: 2, msg: `PAUSE (stopbar): ${action} after a secret was read; a human must run \`stopbar approve-shell\``}
          }
          request.cost = 0
        }
      }
      const {after} = step(ctx, request, `pre:${tool}:commit${k.heredoc ? ':heredoc' : ''}${k.via ? `:${k.via}` : ''}`)
      if (after.decision !== 'ALLOW') {
        return {code: 2, msg: `${after.decision} (stopbar): commit refused: ${after.halted ? 'session halted' : whyBlocked(after, cfg)}${via}`}
      }
      return {code: 0}
    }
    if (k.secret) recordShellSecret(ctx, tool, k.secret)
    const {after} = step(ctx, {op: 'SHELL', risky: k.risky, cost}, `pre:${tool}`)
    if (after.decision === 'PAUSE') {
      return {code: 2, msg: after.halted ? 'PAUSE (stopbar): budget reached; a human must run `stopbar resume --extra <n>`'
        : 'PAUSE (stopbar): risky or outbound command after a secret was read; a human must run `stopbar approve-shell` (one call)'}
    }
    // a command that reads a secret: when its READ_SECRET step (cost 0) is not executed, spent has reached capNow, so the
    // kernel halts and the SHELL step above pauses with the budget message; the read is never let through unrecorded
    return {code: 0}
  }
  if (OUTBOUND(tool)) { // tools in config.safeTools returned above
    const {after} = step(ctx, {op: 'SHELL', risky: true, cost}, `pre:${tool}`)
    if (after.decision === 'PAUSE') return {code: 2, msg: `PAUSE (stopbar): ${tool} is outbound and a secret was read (or the budget is spent); a human runs \`stopbar approve-shell\` or \`stopbar resume\``}
  }
  return {code: 0}
}

// ---------------------------------------------------------------- PostToolUse / PostToolUseFailure
// Claude Code sends PostToolUse after success and PostToolUseFailure after an error (non-zero exit of Bash).
// PostToolUse carries no exit code: success unless is_error / interrupted. Failure is the event type itself. For a run
// with its own id, signals that disagree or say nothing leave the result unknown (unknownEnd in post).
// Since 1.3.0, when several of these fields carry a number, any non-zero one is the exit code (a failure): one field
// cannot hide another. Only number fields at the top level of tool_response; no text and no metadata on this path.
function exitCodeOf(tr: unknown): number | undefined {
  const r = obj(tr)
  const codes = ['exitCode', 'exit_code', 'returnCode', 'code'].map((k) => r[k]).filter((v): v is number => typeof v === 'number')
  return codes.length ? codes.find((c) => c !== 0) ?? 0 : undefined
}

function post(ctx: Ctx, input: HookEvent, failure: boolean): Out {
  const {repo, cfg} = ctx
  const tool = String(input.tool_name ?? '')
  if (SHELL_TOOLS.has(tool)) input = fromRoot(repo, cfg, input)
  const ti = obj(input.tool_input)
  const msgs: string[] = []
  if (SHELL_TOOLS.has(tool)) {
    const {k, inChain} = classifyShell(String(ti.command ?? ''), cfg, tool === 'PowerShell' ? 'powershell' : 'bash')
    const tr = input.tool_response, r = obj(tr)
    const meta = metaOf(input.stopbar)
    // the event log entries of this call, written once the gate outcome (a result, a closed run, an unconfirmed gate) is
    // on disk: an error of an entry, or of the tree sync after them, cannot bring back an earlier pass
    const logs: Record<string, unknown>[] = [{source: `payload:${String(input.hook_event_name)}`, tool, ...(meta.adapter ? {adapter: meta.adapter, rawKeys: meta.rawKeys} : {inputKeys: Object.keys(input)}),
      toolResponseKeys: tr && typeof tr === 'object' ? Object.keys(tr) : typeof tr}]
    const log = (e: Record<string, unknown>) => { logs.push(e) }
    const signals = {...gateSignals(input), ...gateSignals(tr)}
    const bg = isBackgroundInput(tool, ti) || signals.background === true
    const staleRun = typeof meta.expectedSnapshot === 'string' &&
      (meta.expectedSnapshot !== ctx.s.snapshot || (typeof meta.expectedRev === 'number' && meta.expectedRev !== decode(ctx.s.kernel).treeRev))
    const code = exitCodeOf(tr)
    const errorFlag = input.is_error === true || r.is_error === true
    const flagged = errorFlag || r.interrupted === true
    // the result of a run with its own id whose signals disagree or say nothing (since 1.3.0): exit code 0 with an
    // interrupt or an error flag, PostToolUseFailure with exit code 0, or an interrupt with no exit code and no error
    // flag. Neither a pass nor a failure: the gate is left unconfirmed and no failure is counted. A user interrupt
    // (is_interrupt) is handled before. A structured timeout takes precedence over exit codes below.
    const unknownEnd = failure ? code === 0 : code === 0 ? flagged : code === undefined && r.interrupted === true && !errorFlag
    // some clients send the same post event for success and failure: then only an explicit exit code 0 is a pass
    const unknown = (meta.requireExitCode === true || meta.adapter === 'run') && code === undefined
    const passed = failure ? false : code !== undefined ? code === 0 : !flagged && !unknown
    const note = failure ? ' (PostToolUseFailure)' : code !== undefined ? ` (exit ${code})` : unknown ? ' (no exit code: not counted as a pass)' : ` (no exit code; is_error/interrupted=${flagged})`
    const gate: Gate | null = k.kind === 'build' ? 'build' : k.kind === 'fulltest' ? 'test' : null
    // PreToolUse refuses every gate command with run_in_background, so an id-less post event of one reports a call that
    // never ran as a counted run: it is matched to no run and leaves the id-less starts and their history as they are
    const refusedBg = !!gate && isBackgroundInput(tool, ti) && meta.attempt === undefined && toolUseId(input) === undefined
    // since 1.3.0: a build or full test command that ran outside the repository root reports no gate run: matched to no
    // run, neither a pass nor a failure, and no partial test run either
    const outside = !!gate && !isRepoRoot(repo.root, shellDirOf(input))
    const {own, older, full, idless} = gate && !refusedBg && !outside ? runOf(ctx, gate, input, meta) : {}
    const gateCmd = k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd
    // a run the user interrupted, or one whose tree changed meanwhile, closes without a result: the gate stays as it was
    // before it
    const closeOwn = (why: string) => { if (gate && own) closeRun(ctx, gate); if (gate) ctx.facts.skipped = why }
    // a run reported without its exit status (a background launch, a client without exit codes) stays open: the gate is
    // unconfirmed until a run with a known result
    const keepOwn = (why: string) => { if (gate) ctx.facts.skipped = why; return own ? ` Until a run with a known exit status reports, the ${gate} gate stays unconfirmed and allows no commit.` : '' }
    const curRev = decode(ctx.s.kernel).treeRev
    const ownStale = !!own && (own.rev !== curRev || own.snapshot !== ctx.s.snapshot)
    const partial = k.kind === 'shell' && k.partialTests
    if (inChain !== undefined) {
      const which = inChain === cfg.buildCmd.trim() ? 'build' : 'test'
      msgs.push(`NOTE (stopbar): \`${inChain}\` from the agent's shell is not recorded (config.requireRun). Only \`${runHint(cfg, which)}\` counts.`)
    }
    const via = meta.adapter === 'run' ? 'run' : 'client'
    const countedSource: GateSource = code !== undefined ? 'exit-code' : passed ? 'adapter-success' : 'failure-event'
    // Keep evidence on the existing kernel entry, or on the payload for an ignored post.
    const evidence = (source: GateSource) => ({gateScope: partial ? 'partialTests' : gate === 'test' ? 'fullTests' : 'build',
      gateSource: source, gateVia: via, gateSnapshot: ctx.s.snapshot})
    const ignored = (source: GateSource) => {
      if (!gate && !partial) return
      const current = gate && ctx.s.runs?.[gate]
      Object.assign(logs[0], evidence(source), {treeRev: curRev}, current ? {gateRunRef: runRef(current.id)} : {})
    }
    if (outside && gate) {
      ignored('unmatched')
      log({source: 'post:gate-outside-root', tool, kind: k.kind})
      ctx.facts.skipped = 'the command ran outside the repository root'
      msgs.push(outsideNote(cfg, gate, gateCmd))
    } else if (failure && input.is_interrupt === true) {
      // Ctrl+C by the user: not a failed gate and not a retry; the tree is still checked below. An interrupt is no result:
      // a run that started while the gate was unconfirmed at this revision leaves it unconfirmed again, so an earlier pass
      // does not come back; after a valid pass with nothing pending the gate stays as it was
      const back = !!gate && !!own?.unconfirmed && !ownStale
      log({source: 'post:user-interrupt', tool, kind: k.kind, ...(back ? {unconfirmed: gate} : {})})
      closeOwn('interrupted by the user')
      if (back && gate) markUnconfirmed(ctx, gate)
      ignored('interrupted')
    } else if (refusedBg && gate) {
      ignored('background')
      log({source: 'post:refused-background-gate', tool, kind: k.kind})
      ctx.facts.skipped = 'a gate command with run_in_background is refused in PreToolUse'
      msgs.push(`BLOCK (stopbar): \`${gateCmd}\` with ${tool === 'Monitor' ? 'Monitor' : 'run_in_background'} is refused before it runs, so this result reports no counted run and was not recorded. ${cfg.requireRun ? 'Start' : `Run \`${gateCmd}\` in the foreground, or start`} \`${runHint(cfg, gate)}\` in the background.`)
    } else if (cfg.requireRun === true && (meta.adapter !== 'run' || !meta.attempt) && (k.kind === 'build' || k.kind === 'fulltest')) {
      ignored('require-run')
      // config.requireRun: a gate counts only through `stopbar run build|test`, never from the agent's own shell
      const which = k.kind === 'build' ? 'build' : 'test'
      log({source: 'post:require-run', tool, kind: k.kind, ...(meta.adapter ? {adapter: meta.adapter} : {})})
      msgs.push(`NOTE (stopbar): this repository records gates only through \`${runHint(cfg, which)}\` (config.requireRun), so \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\` run from the agent's shell is not recorded. Run \`${runHint(cfg, which)}\` instead: it runs the same command and records its real exit status.`)
    } else if (!failure && bg && !(gate && older === 'uncertain' && !own) && (gate || partial)) {
      ignored('background')
      // (since revision 7, N4: a background confirmation that names no saved run goes to the unmatched branch below,
      // so an earlier pass does not stand for it)
      // a background launch fires PostToolUse before the process finishes (e.g. Claude Code backgroundTaskId): never count it
      log({source: 'post:background-gate-ignored', tool, kind: k.kind === 'shell' ? 'partial-tests' : k.kind,
        ...(typeof r.backgroundTaskId === 'string' ? {backgroundTaskId: r.backgroundTaskId} : typeof r.background_task_id === 'string' ? {backgroundTaskId: r.background_task_id} : {})})
      const still = keepOwn('started in the background')
      if (gate) msgs.push(`BLOCK (stopbar): \`${gateCmd}\` was started in the background, so its exit status is not known yet and the run is not recorded. Run \`${gateCmd}\` in the foreground, or start \`${runHint(cfg, gate)}\` in the background.${still}`)
    } else if (gate && older === 'superseded') {
      ignored('stale')
      // a newer run of this gate started after this one (or this run was closed already): only the newer run decides
      log({source: 'post:superseded-gate-run', tool, kind: k.kind, ...(meta.attempt ? {attempt: meta.attempt} : {}), currentRev: curRev})
      ctx.facts.skipped = 'a newer run of the gate was started after this one, or this run was closed already'
      // since stage 3A2 (O-26): the call pays its cost as an unmatched result does, by a step that changes no gate
      // counter (state.json is written before its log entry), so a client that repeats one id reaches the budget
      step(ctx, {op: 'SHELL', risky: false, cost: cfg.costPerCall}, `post:superseded-gate-run:${gate}`, {}, true)
      msgs.push(`NOTE (stopbar): a newer run of \`${gateCmd}\` was started after this one (or this run was already closed), so this result was not recorded. The newer run decides; if it does not finish, re-run \`${runHint(cfg, gate)}\`.`)
    } else if (gate && older === 'uncertain' && !(idless && own && !failure && unknown)) {
      // the result cannot be matched to one run (no run id, overlapping runs, a run of another process open, an id
      // Stopbar does not know): neither a pass nor a failure is recorded, no failure is counted, and the gate is not
      // confirmed by an older pass (N2, N3). The id-less result of the one waiting id-less start (idless with own): that
      // start has reported, so its run is closed and a run that no process belongs to leaves the gate unconfirmed. A run
      // of another process stays open (unconfirmed from now on). The id-less report without an exit status (a client
      // with requireExitCode) of the one waiting id-less start is no result at all: it goes to the branch for a missing
      // exit status below, which keeps that run open. Without a run of its own it is unmatched here (N4).
      if (idless && own) closeRun(ctx, gate)
      const opened = !openRuns(ctx.s).includes(gate)
      if (opened) markUnconfirmed(ctx, gate)
      else {
        // the open run of this revision may be the one this result reports: it is unconfirmed from now on, so ending it
        // without a result (a user interrupt) leaves the gate unconfirmed (saved with the state write before the log)
        const o = ctx.s.runs?.[gate]
        if (o && !o.unconfirmed) { ctx.s.runs = {...ctx.s.runs, [gate]: {...o, unconfirmed: true}}; ctx.dirty = true }
      }
      log({source: 'post:unmatched-gate-run', tool, kind: k.kind, ...(toolUseId(input) ? {toolUseId: toolUseId(input)} : {}), currentRev: curRev, ...(opened ? {unconfirmed: gate} : {})})
      ctx.facts.skipped = 'the result cannot be matched to one run of the gate'
      ignored(bg ? 'background' : 'unmatched')
      // since revision 7: the call still pays its cost as a gate call does, by a step that changes no gate counter
      // (state.json, with the unconfirmed gate, is written before its log entry)
      step(ctx, {op: 'SHELL', risky: false, cost: cfg.costPerCall}, `post:unmatched-gate-run:${gate}`, {}, true)
      const why = idless ? 'this client sends no run id, so neither a pass nor a failure can be bound to the run and the tree it reports'
        : full ? `this client sends no run id and the history of results without a run id of the ${gate} gate is full (${MAX_DONE_RUNS} events), so an earlier event delivered again cannot be told apart`
        : toolUseId(input) ? 'its run id has no saved start of this gate'
          : 'no run id while runs overlap, another run of the gate is open, or the event was delivered again'
      msgs.push(`NOTE (stopbar): this result of \`${gateCmd}\` cannot be matched to one run (${why}), so it was not recorded, no failure was counted, and the ${gate} gate stays unconfirmed. Run \`${runHint(cfg, gate)}\`: it records the result of its own run, and its failures count toward maxRetries (${ctx.s.params.maxRetries}).`)
    } else if (gate && (staleRun || ownStale)) {
      const startedRev = own?.rev ?? meta.expectedRev
      log({source: 'post:stale-gate-run', tool, kind: k.kind, expectedRev: startedRev, currentRev: curRev})
      msgs.push(`NOTE (stopbar): working tree changed while \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\` was running (started at revision ${startedRev}, now ${curRev}), so the result was not recorded. Re-run on the current tree.`)
      closeOwn('the working tree changed while it was running')
      ignored('stale')
    } else if ((signals.timedOut && ((gate && own) || partial)) || (partial && unknownEnd)) {
      if (gate) {
        closeRun(ctx, gate)
        markUnconfirmed(ctx, gate)
        ctx.facts.skipped = 'the command timed out'
        msgs.push(`NOTE (stopbar): the ${gate} command timed out. Result UNKNOWN. No failure was counted. Inspect the cause before retrying \`${runHint(cfg, gate)}\`.`)
      }
      const source = signals.timedOut ? 'timeout' : 'conflicting'
      ignored(source)
      step(ctx, {op: 'SHELL', risky: false, cost: gate ? cfg.costPerCall : 0}, `post:${source}`, gate ? {unconfirmed: gate} : {}, true)
    } else if (!failure && unknown && (k.kind === 'build' || k.kind === 'fulltest' || (k.kind === 'shell' && k.partialTests))) {
      ignored('missing')
      // no exit status in the client's post event: neither a pass nor a failure is recorded (no evidence either way)
      log({source: 'post:gate-without-exit-code', tool, kind: k.kind})
      const still = keepOwn('no exit status')
      if (gate) msgs.push(`NOTE (stopbar): this client does not report the exit status of \`${gateCmd}\`, so the run is not recorded. Run \`${runHint(cfg, gate)}\` instead: it runs the same command and records its real exit status.${still}`)
    } else if (gate && own && unknownEnd) {
      // the run it names ends here without a known result: closed (a later report of the same id is superseded) and the
      // gate left unconfirmed at this revision, so an earlier pass allows no commit, also after a restart. The call pays
      // its cost as a gate call does, by a step that changes no gate counter (state.json is written before its log entry)
      closeRun(ctx, gate)
      markUnconfirmed(ctx, gate)
      ignored('conflicting')
      log({source: 'post:unknown-gate-result', tool, kind: k.kind, ...(toolUseId(input) ? {toolUseId: toolUseId(input)} : {}), exitCode: code ?? null,
        interrupted: r.interrupted === true, isError: errorFlag, currentRev: curRev, unconfirmed: gate})
      ctx.facts.skipped = 'the exit status and the error flags of the result give no known result'
      step(ctx, {op: 'SHELL', risky: false, cost: cfg.costPerCall}, `post:unknown-gate-result:${gate}`, {}, true)
      const why = failure ? 'a failure event with exit code 0' : code === 0 ? `exit code 0 with ${r.interrupted === true ? 'an interrupt' : 'an error flag'}` : 'an interrupt without an exit code'
      msgs.push(`NOTE (stopbar): the result of \`${gateCmd}\` is not known (${why}), so it was not recorded, no failure was counted, and the ${gate} gate stays unconfirmed and allows no commit. Re-run \`${runHint(cfg, gate)}\`.`)
    } else if (gate && own) {
      // the result of the run it names (own), its failure counter and the closing of the run go to disk in one write,
      // before the tree sync and the log entry: an error after this point cannot bring back an earlier pass. Since
      // revision 7 (N2) runOf gives no result without a run of its own, so a delivered-again result finds its run
      // closed (superseded) and is counted once.
      // The kernel does not execute the step while the session is halted or when it would reach the budget (kernel.ts:
      // exec): the result is not counted, so the gate is left unconfirmed at this revision, in the same write, and an
      // earlier pass allows no commit after `stopbar resume` either. Read from the kernel state before the step.
      const v0 = decode(ctx.s.kernel), cost = cfg.costPerCall
      const notRun: NotRun | undefined = v0.halted ? 'halted' : v0.capNow <= v0.spent + cost ? 'budget' : undefined
      if (own) closeRun(ctx, gate)
      if (notRun) {
        markUnconfirmed(ctx, gate)
        msgs.push(`NOTE (stopbar): the session ${notRun === 'halted' ? 'is halted' : 'reached its budget'}, so this result of \`${gateCmd}\` was not counted: the ${gate} gate stays unconfirmed and allows no commit. After \`stopbar resume\`, re-run \`${runHint(cfg, gate)}\`.`)
      }
      const saved = notRun ? () => { ctx.facts.unconfirmed = {gate, why: notRun} } : () => { ctx.facts.saved = {gate, passed} }
      const extra = notRun ? {...evidence('not-executed'), gateRunRef: runRef(ctx.s.runs![gate]!.id), notExecuted: notRun, unconfirmed: gate} : evidence(countedSource)
      if (gate === 'build') step(ctx, {op: 'RUN_BUILD', passed, cost}, `post:build${note}`, extra, saved)
      else step(ctx, {op: 'RUN_TESTS', passed, fullSuite: true, cost}, `post:fulltest${note}`, extra, saved)
    } else if (k.kind === 'shell' && k.partialTests) {
      // since 1.3.0: a failure the kernel does not count (the session is halted, or spent has reached capNow) would leave an
      // earlier full pass of this tree in place: the test gate is left unconfirmed at this revision, in the same write
      const v0 = decode(ctx.s.kernel)
      const notRun: NotRun | undefined = v0.halted ? 'halted' : v0.capNow <= v0.spent ? 'budget' : undefined
      if (notRun && !passed) {
        markUnconfirmed(ctx, 'test')
        msgs.push(`NOTE (stopbar): the session ${notRun === 'halted' ? 'is halted' : 'reached its budget'}, so this failed test run was not counted: the test gate stays unconfirmed and allows no commit. After \`stopbar resume\`, re-run \`${runHint(cfg, 'test')}\`.`)
      }
      step(ctx, {op: 'RUN_TESTS', passed, fullSuite: false}, `post:partial-tests${note}`,
        {...evidence(notRun ? 'not-executed' : countedSource), ...(notRun ? {notExecuted: notRun} : {}), ...(notRun && !passed ? {unconfirmed: 'test'} : {})}, true)
    }
    if (ctx.dirty) { writeState(repo, ctx.s); ctx.dirty = false }
    for (const e of logs) appendEvent(repo, e)
  }
  if (SHELL_TOOLS.has(tool) || EDIT_TOOLS.has(tool)) {
    // after SHELL the cost was paid in PreToolUse; an edit pays here
    const r = syncTree(ctx, EDIT_TOOLS.has(tool) ? cfg.costPerCall : 0, `post:${tool}`)
    if (r?.cls.suspicious) msgs.push(`PAUSE (stopbar): existing tests or test config changed (${r.cls.why.join(', ')}). Commit is blocked until a human runs \`stopbar review-tests\`, reviews the change and approves it: \`stopbar approve-tests\` with \`--rev\` and \`--digest\` from that report.`)
  }
  const v = decode(ctx.s.kernel)
  // `stopbar run`: its sync event also saves the start of the run (a failed write throws: the command is not started)
  const start = metaOf(input.stopbar).start
  if (start && !v.halted) startRun(ctx, start, randomUUID(), 'run')
  if (v.halted) msgs.push(`PAUSE (stopbar): session halted (testFails=${v.testFails}, buildFails=${v.buildFails}, spent=${v.spent}/${v.capNow}). A human must run \`stopbar resume --extra <n>\`.`)
  return msgs.length ? {code: 2, msg: msgs.join('\n')} : {code: 0}
}

// ---------------------------------------------------------------- Stop: "I am done" = the COMMIT gate when the tree differs from HEAD
// stopGate 'warn': the turn may end with unverified changes (e.g. to ask the human a question). Only the Stop hook
// changes: no COMMIT step is taken, so `git commit` / `git push` in PreToolUse and the git hooks stay fully gated.
function stop(ctx: Ctx, input: HookEvent): Out {
  if (input.stop_hook_active) return {code: 0}
  syncTree(ctx, 0, 'stop:sync')
  if (!differsFromHead(ctx.repo, ctx.now!.entries)) return {code: 0}
  const v = decode(ctx.s.kernel), open = openRuns(ctx.s)
  const issue = reviewIssue(ctx.repo, ctx.cfg, ctx.s, ctx.now!)
  if (issue) {
    const warn = ctx.cfg.stopGate === 'warn'
    appendEvent(ctx.repo, {source: warn ? 'stop:warn' : 'stop:review', reason: issue, treeRev: v.treeRev})
    const problem = reviewProblem(ctx.repo, ctx.cfg, ctx.s, ctx.now!)
    return warn ? {code: 0, msg: 'WARN (stopbar): ' + problem} : block(problem ?? issue)
  }
  if (ctx.cfg.stopGate === 'warn') {
    const commitOk = !v.halted && v.buildOkRev === v.treeRev && v.testsOkRev === v.treeRev && !v.testsTainted && !open.length
    if (!commitOk) {
      const reason = v.halted ? 'session halted' : whyBlocked(v, ctx.cfg, open)
      appendEvent(ctx.repo, {source: 'stop:warn', reason, treeRev: v.treeRev, buildOkRev: v.buildOkRev, testsOkRev: v.testsOkRev, testsTainted: v.testsTainted, halted: v.halted, ...(open.length ? {openRuns: open} : {})})
      return {code: 0, msg: `WARN (stopbar): uncommitted changes are not yet verified (${reason}); commit remains blocked until gates pass.`}
    }
  }
  if (open.length && !v.halted) {
    // as in PreToolUse: a gate run without a saved result at this revision; no COMMIT step, its earlier pass allows nothing
    appendEvent(ctx.repo, {source: 'stop:open-run', wrapper: 'BLOCK', openRuns: open, treeRev: v.treeRev})
    return {code: 2, msg: `Not done (stopbar): uncommitted changes and ${whyBlocked(v, ctx.cfg, open)}.`}
  }
  const {after} = step(ctx, {op: 'COMMIT'}, 'stop:declare-done')
  return after.decision === 'ALLOW' ? {code: 0}
    : {code: 2, msg: `Not done (stopbar): uncommitted changes and ${after.halted ? 'the session is halted' : whyBlocked(after, ctx.cfg)}.`}
}

// ---------------------------------------------------------------- entry
export function failMsg(e: unknown): string {
  if (e instanceof FailClosed) return `STOPBAR FAIL-CLOSED: ${e.message}${e.fix ? `\nFix: ${e.fix}` : ''}`
  return `STOPBAR FAIL-CLOSED: ${e instanceof Error ? e.message : String(e)}`
}

/** One hook call with Claude Code's JSON on stdin (the v1.0 interface). Never throws. */
export function runHook(raw: string, t0 = performance.now()): Out {
  if (Buffer.byteLength(raw) > MAX_HOOK_BYTES) return {code: 2, msg: 'STOPBAR FAIL-CLOSED: ' + INPUT_LIMIT}
  let input: unknown
  try { input = JSON.parse(raw) } catch { return {code: 2, msg: 'STOPBAR FAIL-CLOSED: hook input is not JSON'} }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {code: 2, msg: 'STOPBAR FAIL-CLOSED: hook input must be a JSON object'}
  const issue = commandIssue(input as HookEvent)
  if (issue) return {code: 2, msg: 'STOPBAR FAIL-CLOSED: ' + issue}
  return runEvent(input as HookEvent, t0)
}

/** Self-protection of this repository: .git, the Stopbar state and code, and a custom core.hooksPath read from the git
 *  config files (no git process). */
export const protectOf = (repo: Repo): K.Protect => ({gitDir: repo.gitDir, stateDir: repo.stateDir, codeDirs: codeDirs(), ...K.hooksProtect(repo.root, readHooksPath(repo))})

/** Only a standalone literal invocation in the same worktree can defer the debit to the runner. */
function clientPush(ctx: Ctx, input: HookEvent, command: string): Out | undefined {
  const args = K.scopedPushArgs(command.trim(), cliOf(ctx.cfg))
  if (args === undefined) return
  const literal = args !== null && args.length <= 2 &&
    args.every(arg => /^[a-zA-Z0-9._/-]+$/.test(arg)) && (!args.length || validPushRemote(args[0])) &&
    (args.length < 2 || validPushTarget('refs/heads/' + args[1]))
  if (!literal || isBackgroundInput(String(input.tool_name), obj(input.tool_input))) {
    return block('run stopbar push by itself, in the foreground, with a literal remote and optional branch')
  }
  if (!isRepoRoot(ctx.repo.root, findRepo(shellDirOf(input)).root)) return block('start stopbar push in this worktree')
  if (!hasManagedPushHook(ctx.repo)) return block('stopbar push needs the current Stopbar-managed pre-push hook')
  const preview = decode(kstep(ctx.s.params, ctx.s.kernel, {op: 'SHELL', risky: true, cost: ctx.cfg.costPerCall}))
  if (preview.decision !== 'ALLOW') return block('the push requires human approval or more budget; check stopbar status')
  // The actual runner rechecks both gates and spends the approval under the repository lock before starting Git.
  return {code: 0}
}

function pushDecision(cwd: string, decide: (ctx: Ctx) => Out): Out {
  try {
    const repo = findRepo(cwd)
    return withLock(repo, () => {
      const ctx: Ctx = {repo, cfg: readConfig(repo), s: readState(repo), protect: protectOf(repo), dirty: false, facts: {}, snapshotMs: 0, countedMs: 0}
      const result = decide(ctx)
      if (ctx.dirty) writeState(repo, ctx.s)
      return result
    })
  } catch (e) { return {code: 2, msg: failMsg(e)} }
}

/** Recheck the working tree, open runs, budget and HEAD while holding the repository lock. */
function pushGates(ctx: Ctx, oid: string, cost: number): Out | undefined {
  syncTree(ctx, 0, 'pre:commit-sync')
  const verdict = commitVerdict(ctx.s, ctx.cfg, ctx.now!.id, reviewProblem(ctx.repo, ctx.cfg, ctx.s, ctx.now!))
  if (!verdict.allowed) return block(`push refused: ${verdict.why}`)
  if (git(ctx.repo.root, ['rev-parse', '--verify', 'HEAD']) !== oid) return block('HEAD changed before the push')
  const req: Req = {op: 'COMMIT', cost}
  if (decode(kstep(ctx.s.params, ctx.s.kernel, req)).decision !== 'ALLOW') {
    step(ctx, req, 'push:commit-refused')
    return block('push refused by the commit gate or budget')
  }
}

/** Only the runner calls this entry before it starts a transport. The policy spends consent and publishes the
 *  bound reservation in the same state write. The owner keeps the proof in process memory. */
export function authorizePush(cwd: string, scope: PushScope, nonce: string): Out {
  return pushDecision(cwd, ctx => {
    if (ctx.s.pushClaim && pushOwnerAlive(ctx.s.pushClaim)) return block('another scoped push is in progress')
    const cost = ctx.cfg.costPerCall
    const refused = pushGates(ctx, scope.oid, cost)
    if (refused) return refused
    const claim = makePushClaim(scope, nonce, ctx.s.snapshot, decode(ctx.s.kernel).treeRev)
    const {after} = step(ctx, {op: 'SHELL', risky: true, cost}, 'push:authorize')
    if (after.decision !== 'ALLOW') return block('push needs a human approval or more budget; check stopbar status')
    ctx.s.pushClaim = claim
    return {code: 0}
  })
}

/** Git reports no ref lines for an up-to-date destination. The same remote, HEAD and gate checks still apply. */
type ObservedPush = Pick<PushScope, 'remote' | 'locationHash'> & Partial<Pick<PushScope, 'target' | 'oid'>>
export function nativePush(cwd: string, observed: ObservedPush, nonce: string): Out {
  return pushDecision(cwd, ctx => {
    const claim = ctx.s.pushClaim
    if (!claim || claim.confirmed || !ownsPushClaim(claim, nonce)) return block('no matching pending push authorization')
    const refused = pushGates(ctx, claim.oid, 0)
    const noop = observed.target === undefined && observed.oid === undefined
    const target = noop ? claim.target : observed.target, oid = noop ? claim.oid : observed.oid
    if (refused || !target || !oid || !takePushClaim(ctx.s, {...observed, target, oid}, nonce)) {
      delete ctx.s.pushClaim
      ctx.dirty = true
      return refused ?? block('the push no longer matches the authorized operation')
    }
    const {after} = step(ctx, {op: 'COMMIT', cost: 0}, 'push:native', {upToDate: noop})
    if (after.decision !== 'ALLOW') {
      delete ctx.s.pushClaim
      return block('push refused by the native commit gate')
    }
    return {code: 0}
  })
}

/** Cleanup after Git exits, including transport errors. A failed attempt never restores spent approval. */
export function finishPush(cwd: string, nonce: string): boolean {
  const repo = findRepo(cwd)
  return withLock(repo, () => {
    const s = readState(repo), claim = s.pushClaim
    if (!claim || claim.ownerPid !== process.pid || !ownsPushClaim(claim, nonce)) return false
    delete s.pushClaim
    writeState(repo, s)
    return claim.confirmed === true
  })
}

/** One normalised hook event (Claude Code's shape; adapters translate other clients into it). Never throws. */
export function runEvent(input: HookEvent, t0 = performance.now()): Out {
  return dispatch(input, t0, false)
}

/** Entry from the native git-hook command. Provenance is never taken from the client's input. */
export function runGitEvent(input: HookEvent): Out {
  return dispatch(input, performance.now(), true)
}

// Same interval as handlerMs: the timing entry itself, final journal head and unlock come later.
// Decision includes input handling, reads and classification outside snapshot() and writes.
function handlerTiming(ctx: Ctx, t0: number, lockWaitMs: number) {
  const writes = persistenceMs(ctx.repo) + ctx.countedMs
  const total = performance.now() - t0
  const ms = (n: number) => Math.round(n * 1000) / 1000
  return {handlerMs: Math.round(total), lockWaitMs: ms(lockWaitMs), snapshotMs: ms(ctx.snapshotMs),
    decisionMs: ms(Math.max(0, total - lockWaitMs - ctx.snapshotMs - writes)), persistenceMs: ms(writes)}
}

function dispatch(input: HookEvent, t0: number, fromGit: boolean): Out {
  // what the handler saved, also when a later step throws (`stopbar run` reads it, never the message)
  const facts: Facts = {}
  try {
    const repo = findRepo(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd())
    const g0 = gitCalls, wait = performance.now()
    return withLock(repo, () => {
      const lockWaitMs = performance.now() - wait
      const cfg = readConfig(repo)
      const ctx: Ctx = {repo, cfg, s: readState(repo), protect: protectOf(repo), dirty: false, facts, snapshotMs: 0, countedMs: 0}
      const ev = input.hook_event_name, meta = metaOf(input.stopbar)
      const decided: Out = ev === 'PreToolUse' ? pre(ctx, input, fromGit)
        : ev === 'PostToolUse' ? post(ctx, input, false)
          : ev === 'PostToolUseFailure' ? post(ctx, input, true)
            : ev === 'Stop' ? stop(ctx, input) : {code: 0}
      if (ctx.dirty) writeState(repo, ctx.s)
      facts.code = decided.code
      const compared = fromGit && meta.event === 'pre-commit' && decided.code === 0 ? compareCommit(repo) : null
      const res: Out = compared ? {code: 0, msg: compared.msg} : decided
      try {
        appendEvent(repo, {source: 'hook-timing', event: ev, tool: input.tool_name, node: process.versions.node, ...(compared?.indexDiffers ? {indexDiffers: compared.indexDiffers} : {}), ...(meta.adapter ? {adapter: meta.adapter} : {}), ...(meta.adapter === 'git' && meta.event ? {gitHook: meta.event} : {}), exit: res.code, gitCalls: gitCalls - g0,
          ...(res.code === 2 ? {blockedAt: fromGit ? 'native_git' : meta.adapter === 'run' ? 'wrapper' :
            ev === 'Stop' ? 'end_of_turn' : ev === 'PreToolUse' ? 'command_precheck' : 'unknown'} : {}),
          ...handlerTiming(ctx, t0, lockWaitMs), processMs: Math.round(process.uptime() * 1000)})
      } catch (e) {
        // diagnostics only: the decision and the state were saved before this entry; the hook still fails closed
        const diag = e instanceof Error ? e.message : String(e)
        return {code: 2, msg: [res.msg, `STOPBAR FAIL-CLOSED: the hook-timing entry could not be written (${diag}); the state was saved before it`].filter(Boolean).join('\n'), facts, diag}
      }
      return {...res, facts}
    })
  } catch (e) {
    const saved = facts.saved ? `\nNOTE (stopbar): the ${facts.saved.gate} result (${facts.saved.passed ? 'a pass' : 'a failure'}) was saved in state.json before this error${facts.logFailed ? '; its event log entry is missing' : ''}`
      : facts.unconfirmed ? `\nNOTE (stopbar): the ${facts.unconfirmed.gate} gate was saved as unconfirmed in state.json before this error (the result was not counted)` : ''
    const msg = failMsg(e) + saved
    facts.failed = msg
    return {code: 2, msg, facts}
  }
}
