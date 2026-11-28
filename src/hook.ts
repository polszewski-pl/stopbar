// Claude Code hooks: PreToolUse, PostToolUse, PostToolUseFailure, Stop. JSON on stdin; exit 0 = allow,
// exit 2 = block (stderr goes to the agent). Any wrapper error is exit 2 (fail closed).
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import * as K from './classify.ts'
import {cliOf, type Config, DEFAULT_SAFE_TOOLS} from './config.ts'
import {matchAny} from './glob.ts'
import {decode, kstep, type Req, type View} from './engine.ts'
import {changesSinceHead, countedEntries, diffEntries, differsFromHead, type Entries, FailClosed, findRepo, gitCalls, markCounted, oidOf, readHooksPath, refEntries, type Repo, type Snap, snapshot} from './repo.ts'
import {appendEvent, type Gate, type GateRun, MAX_DONE_RUNS, readConfig, readState, type Runs, type Saved, withLock, writeState} from './store.ts'
import {codeDirs} from './pkg.ts'

/** What one hook call saved in state.json, for `stopbar run` (never read from the event log): `code` the handler's own
 *  exit code before the hook-timing entry, `started` the gate run it started, `saved` the gate result it saved, `skipped`
 *  why it recorded no result, `failed` an error after a save. */
export type Facts = {code?: number; started?: GateRun & {gate: Gate}; saved?: {gate: Gate; passed: boolean}; skipped?: string; failed?: string}
/** `diag`: only the hook-timing entry failed, after the decision and the state were saved. */
export type Out = {code: number; msg?: string; facts?: Facts; diag?: string}
type Ctx = {repo: Repo; cfg: Config; s: Saved; protect: K.Protect; dirty: boolean; now?: Snap; facts: Facts}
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
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
// client tools without the mcp__ prefix that send data out (Claude desktop app)
const CLIENT_OUTBOUND = new Set(['Artifact', 'ArtifactData', 'ArtifactComments', 'SendUserFile'])
const OUTBOUND = (t: string) => t === 'WebFetch' || t === 'WebSearch' || t.startsWith('mcp__') || CLIENT_OUTBOUND.has(t)

/** One kernel step and its log entry. `save`: state.json is written before the log entry and before anything else the
 *  call does, so a later error cannot lose the step (a gate result and its failure counter). */
function step(ctx: Ctx, req: Req, source: string, extra: Record<string, unknown> = {}, save = false): {before: View; after: View} {
  const before = decode(ctx.s.kernel)
  ctx.s.kernel = kstep(ctx.s.params, ctx.s.kernel, req)
  ctx.dirty = true
  if (save) { writeState(ctx.repo, ctx.s); ctx.dirty = false }
  const after = decode(ctx.s.kernel)
  appendEvent(ctx.repo, {source, req, decision: after.decision, halted: after.halted, testsTainted: after.testsTainted,
    secretTainted: after.secretTainted, shellToken: after.shellToken, treeRev: after.treeRev, buildOkRev: after.buildOkRev,
    testsOkRev: after.testsOkRev, spent: after.spent, capNow: after.capNow, testFails: after.testFails, buildFails: after.buildFails,
    commitExecuted: after.commitExecuted, ...extra})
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

/** `<cli> run build|test`: the Stopbar command that runs a gate and records its real exit status (config.cliCmd). */
export const runHint = (cfg: Pick<Config, 'cliCmd'>, which: 'build' | 'test') => `${cliOf(cfg)} run ${which}`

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
 *  that is still open is replaced: its late result is not recorded. */
function startRun(ctx: Ctx, gate: Gate, id: string): GateRun {
  const run: GateRun = {id, rev: decode(ctx.s.kernel).treeRev, snapshot: ctx.s.snapshot}
  const prev = ctx.s.runs?.[gate]
  ctx.s.runs = {...ctx.s.runs, [gate]: run, ...(prev ? {done: keepDone(ctx.s.runs?.done, prev.id)} : {})}
  writeState(ctx.repo, ctx.s); ctx.dirty = false
  ctx.facts.started = {gate, ...run}
  return run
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
/** The open run a post event of `gate` closes. `stopbar run` names its run; a client's post event closes the run its
 *  PreToolUse started (matched by tool_use_id when the client sends one, else the open run of that gate). `older`: this
 *  result belongs to a run that a newer one replaced or that was closed already: it is not recorded. Neither: no open
 *  run and no known id (no PreToolUse before it, as in 1.2): the result is recorded as before. */
function runOf(ctx: Ctx, gate: Gate, input: HookEvent, meta: Meta): {own?: GateRun; older: boolean} {
  const open = ctx.s.runs?.[gate]
  if (meta.attempt !== undefined) return open?.id === meta.attempt ? {own: open, older: false} : {older: true}
  const id = toolUseId(input)
  if (open && (id === undefined || open.id === id)) return {own: open, older: false}
  if (id !== undefined && (open || ctx.s.runs?.done?.includes(id))) return {older: true}
  return {older: false}
}

export function whyBlocked(v: View, cfg: Pick<Config, 'buildCmd' | 'fullTestCmd' | 'cliCmd'>, open: readonly Gate[] = []): string {
  const r: string[] = []
  const unsaved = (g: Gate, what: string) => `the ${what} run started at revision ${v.treeRev} has no saved result (still running, interrupted, or its result could not be saved): re-run \`${runHint(cfg, g)}\``
  if (open.includes('build')) r.push(unsaved('build', 'build'))
  else if (v.buildOkRev !== v.treeRev) r.push(`no passing build at revision ${v.treeRev} (run \`${cfg.buildCmd}\` exactly, alone, or \`${runHint(cfg, 'build')}\`)`)
  if (open.includes('test')) r.push(unsaved('test', 'FULL test suite'))
  else if (v.testsOkRev !== v.treeRev) r.push(`no passing FULL test suite at revision ${v.treeRev} (run \`${cfg.fullTestCmd}\` exactly, alone, or \`${runHint(cfg, 'test')}\`)`)
  if (v.testsTainted) r.push(`existing tests or test config changed: a human must review and run \`stopbar approve-tests --rev ${v.treeRev}\``)
  return r.join('; ') || 'kernel decision'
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
  return K.classifyTreeChange(changes, (p) => inRef.has(p), cfg.paths, same)
}

/** Counts a working-tree change the kernel has not seen yet. */
function syncTree(ctx: Ctx, cost: number, source: string) {
  const {repo, s, cfg} = ctx
  const snap = snapshot(repo)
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
  if (after.treeRev > before.treeRev) { s.snapshot = snap.id; markCounted(repo); ctx.dirty = true }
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

function isBackgroundInput(ti: Record<string, unknown>): boolean {
  return ti.run_in_background === true || ti.run_in_background === 'true' || ti.background === true
}
function isBackgroundResponse(tr: unknown): boolean {
  const r = obj(tr)
  return (typeof r.backgroundTaskId === 'string' && r.backgroundTaskId.length > 0) ||
    (typeof r.background_task_id === 'string' && r.background_task_id.length > 0) ||
    r.isAsync === true || r.background === true
}

// ---------------------------------------------------------------- PreToolUse
function pre(ctx: Ctx, input: HookEvent): Out {
  const tool = String(input.tool_name ?? ''), ti = obj(input.tool_input)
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
    appendEvent(repo, {source: 'pre', tool, wrapper: 'PAUSE', reason: 'halted'})
    return {code: 2, msg: `PAUSE (stopbar): the session is halted (testFails=${v.testFails}, buildFails=${v.buildFails}, spent=${v.spent}/${v.capNow}). A human must run: stopbar resume --extra <n>`}
  }
  const cost = cfg.costPerCall
  if (READ_TOOLS.has(tool)) {
    // the first secret path in the order file_path, path, glob, pattern, file_paths (as in 1.2)
    scan: for (const field of ['file_path', 'path', 'glob', 'pattern', 'file_paths']) {
      for (const p of strings(ti[field])) {
        const pattern = K.secretPattern(p, cfg.paths)
        if (pattern) { step(ctx, {op: 'READ_SECRET', cost}, `pre:${tool}`, secretFields(repo, pattern, p, tool, 'file', field)); break scan }
      }
    }
    return {code: 0}
  }
  if (EDIT_TOOLS.has(tool)) return {code: 0} // cost and tree change are counted in PostToolUse
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command ?? '')
    const base = typeof input.cwd === 'string' && input.cwd ? input.cwd : repo.root
    const exists = (t: string) => existsSync(resolve(base, t)) || existsSync(resolve(repo.root, t))
    const k = K.classifyBash(cmd, cfg, shell, exists)
    if (k.kind === 'commit-chained') {
      appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `chained commit (${k.reason})${k.via ? ` via git ${k.via}` : ''}`})
      if (k.via) return block(`\`git ${k.via}\` writes a commit outside \`git commit\`: run it as a single command (${k.reason}): no &&, ;, |, redirections or $(...). ${makerHint(k.via)}`)
      return block(`run \`git commit\` / \`git push\` as a single command (${k.reason}): no &&, ;, |, redirections or $(...). ` +
        `For a multi-line message use -m "..." or exactly: git commit -m "$(cat <<'EOF'\\n<message>\\nEOF\\n)" with the quoted 'EOF' delimiter and nothing else in the command.`)
    }
    if (k.kind === 'gate-chained') {
      appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `chained gate command (${k.reason})`})
      return block(`run \`${k.gate}\` exactly as configured, alone: no ;, &&, ||, |, redirections or $(...). Chained operators hide its exit status.`)
    }
    if (k.kind === 'build' || k.kind === 'fulltest') {
      if (isBackgroundInput(ti)) {
        const which = k.kind === 'build' ? 'build' : 'test'
        const gate = k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `background gate command (${k.kind})`})
        return block(`do not run \`${gate}\` in the background (run_in_background): the hook fires before the process finishes, so its exit status is unknown. Run \`${gate}\` in the foreground, or start \`${runHint(cfg, which)}\` in the background so Stopbar records the real exit status only when it finishes.`)
      }
      // a counted run starts: saved as open before the command runs (a failed write refuses it); the result is recorded
      // in PostToolUse. With config.requireRun the agent's own run is not counted, so it opens nothing.
      if (cfg.requireRun !== true) startRun(ctx, k.kind === 'build' ? 'build' : 'test', toolUseId(input) ?? randomUUID())
      return {code: 0}
    }
    if (k.kind === 'commit') {
      if (k.input) { const r = commitInputRefusal(k, repo.root); appendEvent(repo, {...r.event, tool}); return {code: 2, msg: r.msg} }
      syncTree(ctx, 0, 'pre:commit-sync') // a change nobody reported (background job, human edit) is counted first
      const via = k.via ? ` \`git ${k.via}\` writes a commit outside \`git commit\`, so the commit gate applies. ${makerHint(k.via)}` : ''
      const open = openRuns(ctx.s), v1 = decode(ctx.s.kernel)
      if (open.length && !v1.halted) {
        // the result of a gate run at this revision is not known: an earlier pass of the same gate allows nothing
        appendEvent(repo, {source: 'pre', tool, wrapper: 'BLOCK', reason: `gate run without a saved result (${open.join(', ')})`, treeRev: v1.treeRev})
        return {code: 2, msg: `BLOCK (stopbar): commit refused: ${whyBlocked(v1, cfg, open)}${via}`}
      }
      const {after} = step(ctx, {op: 'COMMIT', cost}, `pre:${tool}:commit${k.heredoc ? ':heredoc' : ''}${k.via ? `:${k.via}` : ''}`)
      if (after.decision !== 'ALLOW') {
        return {code: 2, msg: `${after.decision} (stopbar): commit refused: ${after.halted ? 'session halted' : whyBlocked(after, cfg)}${via}`}
      }
      if (k.push) {
        const r = step(ctx, {op: 'SHELL', risky: true}, `pre:${tool}:push`)
        if (r.after.decision === 'PAUSE') return {code: 2, msg: 'PAUSE (stopbar): git push after a secret was read; a human must run `stopbar approve-shell`'}
      }
      return {code: 0}
    }
    if (k.secret) step(ctx, {op: 'READ_SECRET'}, `pre:${tool}:secret-mention`, secretFields(repo, k.secret.pattern, k.secret.token, tool, k.secret.pattern.startsWith('env:') ? 'env' : 'command', 'command'))
    const {after} = step(ctx, {op: 'SHELL', risky: k.risky, cost}, `pre:${tool}`)
    if (after.decision === 'PAUSE') {
      return {code: 2, msg: after.halted ? 'PAUSE (stopbar): budget reached; a human must run `stopbar resume --extra <n>`'
        : 'PAUSE (stopbar): risky or outbound command after a secret was read; a human must run `stopbar approve-shell` (one call)'}
    }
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
// PostToolUse carries no exit code: success unless is_error / interrupted. Failure is the event type itself.
function exitCodeOf(tr: unknown): number | undefined {
  const r = obj(tr)
  for (const k of ['exitCode', 'exit_code', 'returnCode', 'code']) { const v = r[k]; if (typeof v === 'number') return v }
  return undefined
}

function post(ctx: Ctx, input: HookEvent, failure: boolean): Out {
  const tool = String(input.tool_name ?? ''), ti = obj(input.tool_input)
  const {repo, cfg} = ctx
  const msgs: string[] = []
  if (SHELL_TOOLS.has(tool)) {
    const k = K.classifyBash(String(ti.command ?? ''), cfg, tool === 'PowerShell' ? 'powershell' : 'bash')
    const tr = input.tool_response, r = obj(tr)
    const meta = metaOf(input.stopbar)
    appendEvent(repo, {source: `payload:${String(input.hook_event_name)}`, tool, ...(meta.adapter ? {adapter: meta.adapter, rawKeys: meta.rawKeys} : {inputKeys: Object.keys(input)}),
      toolResponseKeys: tr && typeof tr === 'object' ? Object.keys(tr) : typeof tr})
    const bg = isBackgroundInput(ti) || isBackgroundResponse(tr)
    const staleRun = typeof meta.expectedSnapshot === 'string' &&
      (meta.expectedSnapshot !== ctx.s.snapshot || (typeof meta.expectedRev === 'number' && meta.expectedRev !== decode(ctx.s.kernel).treeRev))
    const code = exitCodeOf(tr)
    const flagged = input.is_error === true || r.is_error === true || r.interrupted === true
    // some clients send the same post event for success and failure: then only an explicit exit code 0 is a pass
    const unknown = meta.requireExitCode === true && code === undefined
    const passed = failure ? false : code !== undefined ? code === 0 : !flagged && !unknown
    const note = failure ? ' (PostToolUseFailure)' : code !== undefined ? ` (exit ${code})` : unknown ? ' (no exit code: not counted as a pass)' : ` (no exit code; is_error/interrupted=${flagged})`
    const gate: Gate | null = k.kind === 'build' ? 'build' : k.kind === 'fulltest' ? 'test' : null
    const {own, older} = gate ? runOf(ctx, gate, input, meta) : {own: undefined, older: false}
    // a run the client reported but Stopbar does not count closes without a result: the gate stays as it was before it
    const closeOwn = (why: string) => { if (gate && own) closeRun(ctx, gate); if (gate) ctx.facts.skipped = why }
    const curRev = decode(ctx.s.kernel).treeRev
    const ownStale = !!own && (own.rev !== curRev || own.snapshot !== ctx.s.snapshot)
    if (failure && input.is_interrupt === true) {
      // Ctrl+C by the user: not a failed gate and not a retry; the tree is still checked below
      appendEvent(repo, {source: 'post:user-interrupt', tool, kind: k.kind})
      closeOwn('interrupted by the user')
    } else if (cfg.requireRun === true && meta.adapter !== 'run' && (k.kind === 'build' || k.kind === 'fulltest')) {
      // config.requireRun: a gate counts only through `stopbar run build|test`, never from the agent's own shell
      const which = k.kind === 'build' ? 'build' : 'test'
      appendEvent(repo, {source: 'post:require-run', tool, kind: k.kind, ...(meta.adapter ? {adapter: meta.adapter} : {})})
      msgs.push(`NOTE (stopbar): this repository records gates only through \`${runHint(cfg, which)}\` (config.requireRun), so \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\` run from the agent's shell is not recorded. Run \`${runHint(cfg, which)}\` instead: it runs the same command and records its real exit status.`)
    } else if (!failure && bg && (k.kind === 'build' || k.kind === 'fulltest' || (k.kind === 'shell' && k.partialTests))) {
      // a background launch fires PostToolUse before the process finishes (e.g. Claude Code backgroundTaskId): never count it
      appendEvent(repo, {source: 'post:background-gate-ignored', tool, kind: k.kind === 'shell' ? 'partial-tests' : k.kind,
        ...(typeof r.backgroundTaskId === 'string' ? {backgroundTaskId: r.backgroundTaskId} : typeof r.background_task_id === 'string' ? {backgroundTaskId: r.background_task_id} : {})})
      if (k.kind !== 'shell') {
        const which = k.kind === 'build' ? 'build' : 'test'
        const gate = k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd
        msgs.push(`BLOCK (stopbar): \`${gate}\` was started in the background, so its exit status is not known yet and the run is not recorded. Run \`${gate}\` in the foreground, or start \`${runHint(cfg, which)}\` in the background.`)
      }
      closeOwn('started in the background')
    } else if (gate && older) {
      // a newer run of this gate started after this one (or this run was closed already): only the newer run decides
      appendEvent(repo, {source: 'post:superseded-gate-run', tool, kind: k.kind, ...(meta.attempt ? {attempt: meta.attempt} : {}), currentRev: curRev})
      ctx.facts.skipped = 'a newer run of the gate was started after this one, or this run was closed already'
      msgs.push(`NOTE (stopbar): a newer run of \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\` was started after this one (or this run was already closed), so this result was not recorded. The newer run decides; if it does not finish, re-run \`${runHint(cfg, gate)}\`.`)
    } else if (gate && (staleRun || ownStale)) {
      const startedRev = own?.rev ?? meta.expectedRev
      appendEvent(repo, {source: 'post:stale-gate-run', tool, kind: k.kind, expectedRev: startedRev, currentRev: curRev})
      msgs.push(`NOTE (stopbar): working tree changed while \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\` was running (started at revision ${startedRev}, now ${curRev}), so the result was not recorded. Re-run on the current tree.`)
      closeOwn('the working tree changed while it was running')
    } else if (!failure && unknown && (k.kind === 'build' || k.kind === 'fulltest' || (k.kind === 'shell' && k.partialTests))) {
      // no exit status in the client's post event: neither a pass nor a failure is recorded (no evidence either way)
      appendEvent(repo, {source: 'post:gate-without-exit-code', tool, kind: k.kind})
      if (k.kind !== 'shell') msgs.push(`NOTE (stopbar): this client does not report the exit status of \`${k.kind === 'build' ? cfg.buildCmd : cfg.fullTestCmd}\`, so the run is not recorded. Run \`${runHint(cfg, k.kind === 'build' ? 'build' : 'test')}\` instead: it runs the same command and records its real exit status.`)
      closeOwn('no exit status')
    } else if (gate) {
      // the result, its failure counter and the closing of the run go to disk in one write, before the tree sync and
      // the log entry: an error after this point cannot bring back an earlier pass
      closeRun(ctx, gate)
      if (gate === 'build') step(ctx, {op: 'RUN_BUILD', passed, cost: cfg.costPerCall}, `post:build${note}`, {}, true)
      else step(ctx, {op: 'RUN_TESTS', passed, fullSuite: true, cost: cfg.costPerCall}, `post:fulltest${note}`, {}, true)
      ctx.facts.saved = {gate, passed}
    } else if (k.kind === 'shell' && k.partialTests) {
      step(ctx, {op: 'RUN_TESTS', passed, fullSuite: false}, `post:partial-tests${note}`, {}, true)
    }
  }
  if (SHELL_TOOLS.has(tool) || EDIT_TOOLS.has(tool)) {
    // after SHELL the cost was paid in PreToolUse; an edit pays here
    const r = syncTree(ctx, EDIT_TOOLS.has(tool) ? cfg.costPerCall : 0, `post:${tool}`)
    if (r?.cls.suspicious) msgs.push(`PAUSE (stopbar): existing tests or test config changed (${r.cls.why.join(', ')}). Commit is blocked until a human reviews the change and runs \`stopbar approve-tests\`.`)
  }
  const v = decode(ctx.s.kernel)
  // `stopbar run`: its sync event also saves the start of the run (a failed write throws: the command is not started)
  const start = metaOf(input.stopbar).start
  if (start && !v.halted) startRun(ctx, start, randomUUID())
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
  let input: unknown
  try { input = JSON.parse(raw) } catch (e) { return {code: 2, msg: `STOPBAR FAIL-CLOSED: hook input is not JSON (${(e as Error).message})`} }
  if (!input || typeof input !== 'object') return {code: 2, msg: 'STOPBAR FAIL-CLOSED: hook input must be a JSON object'}
  return runEvent(input as HookEvent, t0)
}

/** Self-protection of this repository: .git, the Stopbar state and code, and a custom core.hooksPath read from the git
 *  config files (no git process). */
export const protectOf = (repo: Repo): K.Protect => ({gitDir: repo.gitDir, stateDir: repo.stateDir, codeDirs: codeDirs(), ...K.hooksProtect(repo.root, readHooksPath(repo))})

/** One normalised hook event (Claude Code's shape; adapters translate other clients into it). Never throws. */
export function runEvent(input: HookEvent, t0 = performance.now()): Out {
  // what the handler saved, also when a later step throws (`stopbar run` reads it, never the message)
  const facts: Facts = {}
  try {
    const repo = findRepo(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd())
    const g0 = gitCalls
    return withLock(repo, () => {
      const cfg = readConfig(repo)
      const ctx: Ctx = {repo, cfg, s: readState(repo), protect: protectOf(repo), dirty: false, facts}
      const ev = input.hook_event_name, meta = metaOf(input.stopbar)
      const res = ev === 'PreToolUse' ? pre(ctx, input)
        : ev === 'PostToolUse' ? post(ctx, input, false)
          : ev === 'PostToolUseFailure' ? post(ctx, input, true)
            : ev === 'Stop' ? stop(ctx, input) : {code: 0}
      if (ctx.dirty) writeState(repo, ctx.s)
      facts.code = res.code
      try {
        appendEvent(repo, {source: 'hook-timing', event: ev, tool: input.tool_name, ...(meta.adapter ? {adapter: meta.adapter} : {}), ...(meta.adapter === 'git' && meta.event ? {gitHook: meta.event} : {}), exit: res.code, gitCalls: gitCalls - g0,
          handlerMs: Math.round(performance.now() - t0), processMs: Math.round(process.uptime() * 1000)})
      } catch (e) {
        // diagnostics only: the decision and the state were saved before this entry; the hook still fails closed
        const diag = e instanceof Error ? e.message : String(e)
        return {code: 2, msg: [res.msg, `STOPBAR FAIL-CLOSED: the hook-timing entry could not be written (${diag}); the state was saved before it`].filter(Boolean).join('\n'), facts, diag}
      }
      return {...res, facts}
    })
  } catch (e) {
    const msg = failMsg(e)
    facts.failed = msg
    return {code: 2, msg, facts}
  }
}
