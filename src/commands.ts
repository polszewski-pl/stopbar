// Human commands: init, upgrade, status, approve-tests, approve-shell, clear-secret, resume, reset. The agent cannot run them
// through its shell (classify.ts protectedCommand) and cannot edit their files (protectedPath).
import {randomBytes} from 'node:crypto'
import {approvedChanges, approveHint, listed, reviewedChanges, reviewProblem, reviewUnavailable, testReview, withLineCounts} from './review-tests.ts'
import {githubSummary, recovery} from './recovery.ts'
import {cpSync, existsSync, mkdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {hasChain, protectedCommand, UNGATED_BY_AGENT_HOOKS} from './classify.ts'
import {gatesWithoutResult, missingResult} from './outcomes.ts'
import {activePin, CLAUDE_POST_MATCHER, claudeHooks, hookCommand, installHooks, parseTargets, PINNED_CLI, type Target} from './integrations.ts'
import {cliOf, type Config, ConfigError, DEFAULT_SAFE_TOOLS, makeConfig, PROFILES} from './config.ts'
import {decode, initKernel, kstep, MACHINE, type Req} from './engine.ts'
import {classifyChanges, commitVerdict, needReview, openRuns, pendingTests, runsAfterReset} from './hook.ts'
import {CODE_PARTS, PKG_ROOT} from './pkg.ts'
import {changesSinceRef, findRepo, forgetSnapshots, hasRefTree, markCounted, type Repo, type Snap, snapshot} from './repo.ts'
import {appendEvent, type Gate, KERNEL_VERSION, paths, readAnyState, readConfig, readEvents, readState, type Saved, type SavedV2, validateState, VERSION, withLock, writeConfig, writeState} from './store.ts'
import {CODEC} from './kernel.gen.js'

export type Out = {code: number; msg?: string}

function freshWithSnap(r: Repo, c: Config): {s: Saved; snap: Snap} {
  forgetSnapshots(r)
  const params = {maxRetries: c.maxRetries, cap: c.cap}
  const snap = snapshot(r)
  markCounted(r)
  return {s: {version: KERNEL_VERSION, kernel: initKernel(params), snapshot: snap.id, params, epoch: randomBytes(32).toString('hex')}, snap}
}
export const fresh = (r: Repo, c: Config): Saved => freshWithSnap(r, c).s

/** `init --force` and `reset` start a fresh kernel on the current working tree. Uncommitted changes of existing tests or
 *  of test config (against baseRef, else HEAD) must not vanish with the old state: they are counted as one suspicious
 *  EDIT_TEST step of the kernel (testsTainted until `stopbar approve-tests`), written to state.json and to events.jsonl
 *  with every kernel field, so `stopbar attest` stays consistent. The first state written under the lock already counts
 *  this step. Its journal entry follows the human:init / human:reset boundary in that same call. */
type Dirty = {ref: string; suspicious: boolean; files: string[]}
const DIRTY_TEST_STEP: Req = {op: 'EDIT_TEST', suspicious: true, cost: 0}
function dirtyTests(r: Repo, cfg: Config, snap: Snap): Dirty {
  const ref = cfg.baseRef ?? 'HEAD'
  const cls = classifyChanges(r, cfg, changesSinceRef(r, ref, snap.entries), snap.entries)
  return {ref, suspicious: cls.suspicious, files: needReview(cls.why)}
}
function prepareSession(r: Repo, cfg: Config) {
  const {s, snap} = freshWithSnap(r, cfg)
  const dirty = dirtyTests(r, cfg, snap)
  if (dirty.suspicious) s.kernel = kstep(s.params, s.kernel, DIRTY_TEST_STEP)
  return {s, dirty}
}
function recordDirtyTests(r: Repo, s: Saved, d: Dirty, source: string): string[] {
  if (!d.suspicious) return []
  writeState(r, s) // checkpoint the new chain's boundary before appending its first kernel step
  const a = decode(s.kernel)
  appendEvent(r, {source, req: DIRTY_TEST_STEP, decision: a.decision, halted: a.halted, testsTainted: a.testsTainted,
    secretTainted: a.secretTainted, shellToken: a.shellToken, treeRev: a.treeRev, suspRev: a.suspRev, buildOkRev: a.buildOkRev, testsOkRev: a.testsOkRev,
    spent: a.spent, capNow: a.capNow, testFails: a.testFails, buildFails: a.buildFails, commitExecuted: a.commitExecuted, ref: d.ref, changes: d.files})
  // with a base ref the change can be committed already, as in a branch that starts from a reviewed one
  return [`WARN: ${d.ref === 'HEAD' ? 'uncommitted ' : ''}test or test-config changes against ${d.ref}: ${d.files.join(', ')}`,
    `  the session starts with testsTainted = true (suspicious revision ${a.suspRev}); a commit stays blocked until a human reviews them: ${approveHint(a.suspRev)}`,
    ...(d.ref === 'HEAD' ? [] : ['  if a reviewer approved exactly these changes by digest in another worktree of this clone: `stopbar approve-tests --from <that worktree>`'])]
}

function humanStep(r: Repo, s: Saved, req: Req, source: string, extra: Record<string, unknown> = {}) {
  s.kernel = kstep(s.params, s.kernel, req)
  const after = decode(s.kernel)
  appendEvent(r, {source, req, decision: after.decision, halted: after.halted, testsTainted: after.testsTainted,
    secretTainted: after.secretTainted, shellToken: after.shellToken, treeRev: after.treeRev, suspRev: after.suspRev, spent: after.spent, capNow: after.capNow,
    testFails: after.testFails, buildFails: after.buildFails, ...extra})
  return after
}

/** The human approval step. `keep` saves in the state what it covered, only when the kernel allows it. */
function approveStep(r: Repo, s: Saved, rev: number, extra: Record<string, unknown>, keep: () => void): Out {
  const after = humanStep(r, s, {op: 'APPROVE_TESTS', approveRev: rev}, 'human:approve-tests', extra)
  if (after.decision !== 'ALLOW') {
    return {code: 1, msg: after.halted ? 'refused: the session is halted; run `stopbar resume` first' : `refused: revision ${rev} is not the current suspicious revision ${after.suspRev}`}
  }
  keep()
  return {code: 0, msg: `approved: test changes up to suspicious revision ${rev}; tainted=${after.testsTainted}`}
}
/** Approves the counted comparison of `report` and writes the state. The caller holds the lock and checked the digest. */
export function bindApproval(r: Repo, s: Saved, report: ReturnType<typeof testReview>, extra: Record<string, unknown> = {}): Out {
  const {digest, protectedHash, tree, reviewRevision} = report
  const res = approveStep(r, s, reviewRevision, {reviewDigest: digest, reviewTree: tree, ...(s.epoch ? {epoch: s.epoch} : {}), ...extra}, () => {
    s.review = {digest, protectedHash, tree, changes: reviewedChanges(report)}
    delete s.approvedChanges
  })
  writeState(r, s)
  return res
}

/** Kernel version 2 (1.2.x) -> 3: every field of 1.2.x is kept but the ghost gMaxSusp (gone); suspRev, gSuspRev and the
 *  ghost gMaxAppr start at 0, so the state satisfies the lemmas of version 3 (I4: gMaxAppr <= suspRev = gSuspRev).
 *  Only for a state without tainted tests: an approval of 1.2.x named a tree revision, not a suspicious one. */
export function migrateV2(old: SavedV2): Saved {
  const v2 = old.kernel.scalars
  const scalars: Record<string, number> = {}
  for (const f of CODEC.state) scalars[f.name] = f.name === 'suspRev' || f.name === 'gSuspRev' || f.name === 'gMaxAppr' ? 0 : v2[f.name]
  return validateState({...old, version: KERNEL_VERSION, kernel: {scalars, maps: old.kernel.maps}})
}

// ---------------------------------------------------------------- hooks config (Claude Code; other clients in integrations.ts)
export const HOOK_MATCHERS = {post: CLAUDE_POST_MATCHER}
export {hookCommand}
export const hooksConfig = (command: string) => ({hooks: claudeHooks(command)})
/** Frozen copy of the runtime (bin/, dist/, package.json) in <git-dir>/stopbar/runtime. The hooks run this copy, so an
 *  agent that edits or rebuilds a Stopbar checkout cannot change the code that judges it. No node_modules needed. */
export function pinRuntime(r: Repo): string {
  const dst = join(r.stateDir, 'runtime')
  rmSync(dst, {recursive: true, force: true})
  return copyRuntime(dst)
}

export function copyRuntime(dst: string): string {
  mkdirSync(dst, {recursive: true})
  // the .d.ts files in dist/ only type the tests (npm run typecheck); the runtime never loads them
  for (const n of ['bin', 'dist']) cpSync(join(PKG_ROOT, n), join(dst, n), {recursive: true, filter: (f) => !f.endsWith('.d.ts')})
  for (const n of ['package.json', 'LICENSE']) if (existsSync(join(PKG_ROOT, n))) cpSync(join(PKG_ROOT, n), join(dst, n))
  return dst
}

// ---------------------------------------------------------------- commands
type Opts = {get: (name: string) => string | undefined; int: (name: string, def: number) => number; has: (name: string) => boolean}

export function init(o: Opts): Out {
  const repo = findRepo(o.get('repo') ?? process.cwd())
  const buildCmd = o.get('build') ?? '', fullTestCmd = o.get('test') ?? ''
  if (!buildCmd.trim() || !fullTestCmd.trim()) return {code: 1, msg: 'init needs --build "<cmd>" and --test "<cmd>"'}
  for (const [k, v] of [['--build', buildCmd], ['--test', fullTestCmd]]) {
    if (hasChain(v)) return {code: 1, msg: `${k} ${JSON.stringify(v)} has shell operators; put it in one script (e.g. an npm script) so its exit status is the gate`}
  }
  for (const f of ['cli', 'stop-gate', 'hooks', 'safe-tools']) if (o.has(f) && o.get(f) === undefined) return {code: 1, msg: `--${f} needs a value`}
  // safeTools: --safe-tools, else (with --force) the list of a readable previous config.json, else the default
  const safeOpt = o.get('safe-tools')
  let safeTools = safeOpt === undefined ? undefined : safeOpt.split(',').map((x) => x.trim()).filter(Boolean)
  let keptSafe = false
  if (safeTools === undefined && o.has('force') && existsSync(paths(repo).config)) {
    try { safeTools = readConfig(repo).safeTools; keptSafe = safeTools !== undefined } catch { /* a damaged config.json never blocks --force */ }
  }
  let cfg: Config
  try {
    cfg = makeConfig({buildCmd, fullTestCmd, profile: o.get('profile'), maxRetries: o.int('max-retries', 3), cap: o.int('cap', 500), costPerCall: o.int('cost', 1), baseRef: o.get('base-ref'),
      cliCmd: o.get('cli'), stopGate: o.get('stop-gate'), requireRun: o.has('require-run'), requireDigest: o.has('require-digest'), safeTools})
  } catch (e) { if (e instanceof ConfigError) return {code: 1, msg: e.message}; throw e }
  if (existsSync(paths(repo).config) && !o.has('force')) return {code: 1, msg: `already initialised (${paths(repo).config}); use --force to replace config and state`}
  const pin = !o.has('no-pin')
  const runtime = pin ? join(repo.stateDir, 'runtime') : PKG_ROOT
  if (cfg.cliCmd) {
    // the hint `<cli> run test` must pass self-protection with the runtime the hooks will use
    const protect = {gitDir: repo.gitDir, stateDir: repo.stateDir, codeDirs: CODE_PARTS.map((n) => join(runtime, n))}
    const why = protectedCommand(`${cfg.cliCmd} run test`, protect)
    if (why) return {code: 1, msg: `--cli ${JSON.stringify(cfg.cliCmd)}: the agent could not run \`${cfg.cliCmd} run test\` (${why}); point --cli at a Stopbar install outside the hook runtime`}
  }
  if (cfg.baseRef && !hasRefTree(repo.root, cfg.baseRef)) {
    return {code: 1, msg: `--base-ref ${JSON.stringify(cfg.baseRef)} does not resolve to a commit/tree in ${repo.root}`}
  }
  const hooksOpt = o.get('hooks')
  const named = hooksOpt === undefined ? [] : parseTargets(hooksOpt) // validated before anything is written
  if (o.has('no-git-hooks') && named.includes('git')) return {code: 1, msg: '--no-git-hooks and --hooks ...git exclude each other'}
  // the git hooks close what an agent hook cannot see (UNGATED_BY_AGENT_HOOKS: git rebase, git pull, git aliases from a
  // git config file) and every commit made outside an agent: added to every --hooks <client> unless --no-git-hooks
  const gitByDefault = named.length > 0 && !named.includes('git') && !o.has('no-git-hooks')
  const targets: Target[] = gitByDefault ? [...named, 'git'] : named
  mkdirSync(repo.stateDir, {recursive: true})
  const result = withLock(repo, () => {
    const {s, dirty} = prepareSession(repo, cfg)
    writeConfig(repo, cfg)
    writeState(repo, s)
    const command = hookCommand(runtime)
    const warns: string[] = [], gitHooksWritten: string[] = []
    let written: string[] = [], failure: {error: unknown} | undefined
    try {
      if (pin) pinRuntime(repo)
      if (targets.length) written = installHooks(repo, targets, runtime, o.has('force-hooks'), {gitByDefault, warn: (w) => warns.push(w), cli: cliOf(cfg), gitHooksWritten})
    } catch (error) { failure = {error} }
    // the log names the git hooks Stopbar wrote: `stopbar doctor` reports [FAIL] when one of them disappears later.
    // With --force on a journal that has a chain: a new chain, whose first entry names the head before it.
    appendEvent(repo, {source: 'human:init', cfg, runtime, version: VERSION, kernel: MACHINE, ...(targets.length ? {hooks: targets, gitHooksWritten} : {}),
      ...(failure ? {setupFailed: true} : {})}, {newChain: true})
    const warn = recordDirtyTests(repo, s, dirty, 'init:dirty-tests')
    if (failure) return failure // let withLock persist the journal head before propagating the setup error
    const lines = [`Stopbar ${VERSION} initialised in ${repo.stateDir}`, `  profile ${cfg.profile}; build: ${cfg.buildCmd}; full tests: ${cfg.fullTestCmd}${cfg.baseRef ? `; base ref: ${cfg.baseRef}` : ''}`,
      `  stop gate: ${cfg.stopGate ?? 'block'}; gate hints use: ${cliOf(cfg)} run build|test${cfg.requireRun ? '; requireRun: true (gates count only through stopbar run build|test)' : ''}`,
      `  hooks run: ${command}`,
      `  operator: ${pin ? PINNED_CLI : cliOf(cfg)} run build|test`]
    const safe = cfg.safeTools ?? DEFAULT_SAFE_TOOLS
    if (JSON.stringify(safe) !== JSON.stringify(DEFAULT_SAFE_TOOLS)) lines.push(`  safeTools ${keptSafe ? 'kept from the previous config.json' : 'from --safe-tools'}: ${JSON.stringify(safe)}`)
    if (targets.length) for (const l of written) lines.push(`  hooks written: ${l}`)
    else lines.push('  add these hooks to .claude/settings.local.json (or run init again with --hooks claude,cursor,codex,gemini,antigravity,git):', JSON.stringify(hooksConfig(command), null, 2))
    if (gitByDefault) lines.push('  git hooks (pre-commit, pre-push) were added to --hooks by default; pass --no-git-hooks to skip them')
    else if (named.length && o.has('no-git-hooks')) lines.push(`  WARN: --no-git-hooks: the agent hooks do not gate ${UNGATED_BY_AGENT_HOOKS}; without the git hooks their commits are not gated before a push; stopbar doctor reports it`)
    if (!cfg.requireRun) {
      if (targets.includes('codex')) lines.push(`  NOTE: Codex CLI does not pass the exit status of a shell command to its hooks, so the gates count through \`${cliOf(cfg)} run build|test\`; run init again with --require-run to count them only that way`)
      lines.push('  tip: for CI or a strict setup use --require-run (gates count only through `stopbar run build|test`) and `stopbar doctor --strict` (a warning fails)')
    }
    lines.push(...warns.map((w) => `  ${w}`), ...warn, 'Next: restart the agent in this repository and run `stopbar doctor`.')
    return {code: 0, msg: lines.join('\n')}
  })
  if ('error' in result) throw result.error
  return result
}

/** `stopbar upgrade`: re-pins the hook runtime (<git-dir>/stopbar/runtime) from this package and, with --hooks, rewrites
 *  the hook configuration. config.json and the snapshots stay as they are, and state.json keeps revision, gates, taint and
 *  budget (only its journal head moves, to the entry of the upgrade), so active sessions keep their green gates. The log
 *  entry has no `req`: it is no kernel step and attest stays consistent.
 *  A state.json of 1.2.x (kernel version 2) is converted to version 3 (migrateV2) when its tests are not tainted; with
 *  tainted tests upgrade refuses and changes nothing (a human runs `stopbar reset`). */
export function upgrade(o: Opts): Out {
  const repo = findRepo(o.get('repo') ?? process.cwd())
  const hooksOpt = o.get('hooks')
  if (o.has('hooks') && hooksOpt === undefined) return {code: 1, msg: '--hooks needs a value'}
  const targets = hooksOpt === undefined ? [] : parseTargets(hooksOpt) // validated before anything is written
  return withLock(repo, () => {
    const cfg = readConfig(repo)
    const old = readAnyState(repo) // a missing or damaged state fails closed here, with the fix
    if (old.version === 2 && old.kernel.scalars.testsTainted === 1) {
      return {code: 1, msg: ['refused: state.json of Stopbar 1.2.x (kernel version 2) has tainted tests, and its approvals named a tree revision, not a suspicious one; nothing was changed',
        '  a human reviews the changed tests and runs `stopbar reset` (kernel version 3; uncommitted test changes taint the new state again), then the build and the full test suite'].join('\n')}
    }
    const migrated = old.version === 2 ? migrateV2(old) : null
    const had = existsSync(join(repo.stateDir, 'runtime'))
    const runtime = pinRuntime(repo)
    if (migrated) writeState(repo, migrated)
    const gitHooksWritten: string[] = []
    let written: string[] = [], failed: unknown
    if (targets.length) { try { written = installHooks(repo, targets, runtime, o.has('force-hooks'), {cli: cliOf(cfg), gitHooksWritten}) } catch (e) { failed = e } }
    // a state of 1.2.x names no journal head: the entry of its conversion starts a new chain; otherwise the chain goes on
    appendEvent(repo, {source: 'human:upgrade', version: VERSION, runtime, kernel: MACHINE, ...(migrated ? {fromKernelVersion: 2} : {}), ...(targets.length ? {hooks: targets, gitHooksWritten} : {})}, {newChain: migrated !== null})
    if (failed !== undefined) throw failed
    const lines = [`Stopbar ${VERSION}: hook runtime re-pinned in ${runtime}`, migrated
      ? `  state.json converted from kernel version 2 (1.2.x) to ${KERNEL_VERSION}: revision, gates, secret gate, budget and runs kept; suspicious revision 0`
      : '  state.json keeps revision, gates, taint and budget (only its journal head moves, to the entry of this upgrade); config.json and the snapshots are unchanged']
    if (targets.length) for (const l of written) lines.push(`  hooks written: ${l}`)
    else if (!had) lines.push(`  there was no pinned runtime (init --no-pin): the hooks still run what they ran; add --hooks <targets> to point them at ${hookCommand(runtime)}`)
    const missing = DEFAULT_SAFE_TOOLS.filter((t) => !(cfg.safeTools ?? DEFAULT_SAFE_TOOLS).includes(t))
    if (missing.length) lines.push(`  hint: config.safeTools lacks the default ${missing.join(', ')}; a human adds them to config.json (stopbar doctor shows it)`)
    lines.push('Next: run `stopbar doctor`.')
    return {code: 0, msg: lines.join('\n')}
  })
}

/** Why the secret gate is on: the first secret read since the last init, reset or clear-secret, from the event log. */
export function secretReason(repo: Repo): {text: string; pattern?: string; path?: string; tool?: string; revision?: number} | null {
  const ev = readEvents(repo).events
  let start = 0
  ev.forEach((e, i) => { if (e.source === 'human:init' || e.source === 'human:reset' || (e.source === 'human:clear-secret' && e.secretTainted === false)) start = i + 1 })
  const hit = ev.slice(start).find((e) => e.req?.op === 'READ_SECRET' && e.secretTainted === true)
  if (!hit) return null
  if (!hit.secret) return {text: `${hit.source} at rev ${hit.treeRev} (pattern not recorded)`, revision: hit.treeRev}
  const {pattern, path, tool} = hit.secret
  return {text: `matched ${pattern} (${path}) in ${tool} at rev ${hit.treeRev}`, pattern, path, tool, revision: hit.treeRev}
}

/** The commit verdict for a person: with the test changes that wait for a review and are not counted yet. */
function verdictNow(repo: Repo, s: Saved, cfg: Config, now: Snap, unrecorded: Gate[]) {
  let review = reviewProblem(repo, cfg, s, now)
  if (!review && !decode(s.kernel).testsTainted) {
    try {
      const pending = pendingTests(repo, cfg, s, now)
      if (pending.length) review = `changed tests or test config (${listed(pending)}) need a human review after a gate run counts them`
    } catch { review = reviewUnavailable(cfg) }
  }
  return commitVerdict(s, cfg, now.id, [review, missingResult(unrecorded)].filter(Boolean).join('; '))
}
const commitFields = (repo: Repo, s: Saved, cfg: Config, now: Snap, unrecorded: Gate[]) => { const c = verdictNow(repo, s, cfg, now, unrecorded); return {commitAllowedNow: c.allowed, ...(c.why ? {commitBlockedBy: c.why} : {})} }

/** `now`: the working tree as it is now. A change no hook has counted yet (now.id !== s.snapshot) keeps a commit blocked
 *  at the next hook (pre:commit-sync), so status never says `allowed` then. */
function statusText(repo: Repo, cfg: Config, s: Saved, now: Snap, differs: boolean | null, torn: number, unrecorded: Gate[]): string {
  const v = decode(s.kernel)
  const open = openRuns(s)
  const yn = (b: boolean) => (b ? 'yes' : 'no')
  const uncounted = now.id !== s.snapshot
  const ok = (rev: number, g: Gate) => (open.includes(g) ? `not confirmed: the run started at revision ${v.treeRev} has no saved result`
    : unrecorded.includes(g) ? 'no recorded result in the event log; run it again'
    : rev !== v.treeRev ? 'not at the current revision'
    : uncounted ? `stale: passed at revision ${rev}, before the current changes` : `ok at revision ${rev}`)
  const verdict = verdictNow(repo, s, cfg, now, unrecorded)
  const commit = verdict.allowed ? 'allowed' : `blocked: ${verdict.why}`
  return [
    `Stopbar ${VERSION}   repo ${repo.root}`,
    `revision   ${v.treeRev}   (tree ${s.snapshot.slice(0, 12)})${cfg.baseRef ? `   base ref ${cfg.baseRef}` : ''}`,
    ...(uncounted ? [`           working tree has uncounted changes since revision ${v.treeRev}; gates will be re-checked on the next hook`] : []),
    `build      ${ok(v.buildOkRev, 'build')}      (${cfg.buildCmd})`,
    `full tests ${ok(v.testsOkRev, 'test')}      (${cfg.fullTestCmd})`,
    `tainted    ${v.testsTainted ? `yes (suspicious revision ${v.suspRev}: a human must review the changes)` : 'no'}   secret read ${v.secretTainted ? `yes (${secretReason(repo)?.text ?? 'reason not in the event log'})` : 'no'}   shell approval held ${yn(v.shellToken)}`,
    ...(differs === false ? [`note: no existing test or test-config file currently differs from ${cfg.baseRef}; if ${cfg.baseRef} advanced after the previous task, a human can run \`stopbar reset\`, or \`stopbar review-tests\` and \`stopbar approve-tests\` with \`--rev\` and \`--digest\` from that report`] : []),
    `session    ${v.halted ? 'HALTED' : 'running'}   spent ${v.spent}/${v.capNow}   test failures ${v.testFails}/${s.params.maxRetries}   build failures ${v.buildFails}/${s.params.maxRetries}`,
    `commit     ${commit}`,
    `stop gate  ${cfg.stopGate ?? 'block'}${cfg.stopGate === 'warn' ? '   (Stop only warns; git commit and git push stay blocked until the gates pass)' : ''}`,
    ...(cfg.requireRun ? ['requireRun true   (the build and full test gates count only through stopbar run build|test)'] : []),
    ...(cfg.requireDigest ? ['requireDigest true   (approve-tests needs --digest from stopbar review-tests)'] : []),
    ...(torn ? [`event log  ${torn} torn line(s) kept as they are (see stopbar doctor)`] : []),
  ].join('\n')
}

export function human(cmd: string, o: Opts): Out {
  const repo = findRepo(o.get('repo') ?? process.cwd())
  return withLock(repo, () => {
    const cfg = readConfig(repo)
    if (cmd === 'reset') {
      const {s, dirty} = prepareSession(repo, cfg)
      // a run started before the reset is no run of the fresh state: its late result must not pass it (runsAfterReset).
      // A damaged state.json has nothing to keep; a state of 1.2.x (version 2) is read for its runs and its taint.
      let old: Saved | SavedV2 | undefined
      try { old = readAnyState(repo) } catch { /* the reset repairs it */ }
      const runs = runsAfterReset(old?.runs)
      if (runs) s.runs = runs
      writeState(repo, s)
      // the log is append-only: the boundary entry names the kernel and whether the old state had tainted tests (null: unreadable).
      // It starts a new hash chain and names the head before it, so a reset also repairs a broken or headless chain.
      appendEvent(repo, {source: 'human:reset', version: VERSION, kernel: MACHINE, prevTestsTainted: old ? old.kernel.scalars.testsTainted === 1 : null,
        ...(old?.version === 2 ? {fromKernelVersion: 2} : {})}, {newChain: true})
      const warn = recordDirtyTests(repo, s, dirty, 'reset:dirty-tests')
      return {code: 0, msg: ['Stopbar state reset: run the build and the full test suite again before a commit', ...warn].join('\n')}
    }
    const s = readState(repo)
    if (cmd === 'review-tests') {
      const report = testReview(repo, cfg, snapshot(repo, {fresh: true}), s.snapshot, decode(s.kernel).suspRev)
      return {code: 0, msg: JSON.stringify(withLineCounts(repo, report), null, o.has('json') ? undefined : 2)}
    }
    if (cmd === 'status') {
      if (o.has('agent') || o.has('github-summary')) {
        const report = recovery(repo, cfg, s, snapshot(repo, {fresh: true}))
        return {code: 0, msg: o.has('github-summary') ? githubSummary(report) : JSON.stringify(report)}
      }
      const events = readEvents(repo), unrecorded = gatesWithoutResult(events.events, s)
      const hints = activePin(repo, events.events) ? {...cfg, cliCmd: PINNED_CLI} : cfg
      // the working tree now (read-only for state.json, as in attest: only the private snapshot index is refreshed)
      const now = snapshot(repo)
      // testsTainted with a baseRef: does the tree still change an existing test or test config against it? A hint for
      // the human only (e.g. baseRef absorbed the change); the taint itself stays until reset or approve-tests (L2.2).
      // Read-only; a baseRef that no longer resolves fails closed, as in the hooks.
      const differs = decode(s.kernel).testsTainted && cfg.baseRef && cfg.baseRef !== 'HEAD' ? dirtyTests(repo, cfg, now).suspicious : null
      return {code: 0, msg: o.has('json') ? JSON.stringify({version: VERSION, kernelVersion: KERNEL_VERSION, repo: repo.root, stateDir: repo.stateDir, config: cfg, stopGate: cfg.stopGate ?? 'block', ...(cfg.requireRun ? {requireRun: true} : {}), snapshot: s.snapshot, params: s.params, kernel: decode(s.kernel),
        secretRead: decode(s.kernel).secretTainted ? secretReason(repo) : null, workingTreeSnapshot: now.id, workingTreeCounted: now.id === s.snapshot, taintedDiffersFromBaseRef: differs,
        // `kernel` is the kernel state as saved; a gate listed here has a run at this revision without a saved result,
        // so its pass in `kernel` allows no commit. commitAllowedNow: the same verdict as the status text and attest.
        unconfirmed: openRuns(s).map((g) => ({gate: g, revision: s.runs![g]!.rev})), ...commitFields(repo, s, hints, now, unrecorded)}, null, 1) : statusText(repo, hints, s, now, differs, events.torn.length, unrecorded)}
    }
    let res: Out
    if (cmd === 'approve-tests') {
      // the revision is the suspicious revision (suspRev, kernel version 3): the count of suspicious test or test-config
      // edits. An approval stays valid after code edits and is void after the next suspicious edit.
      const cur = decode(s.kernel)
      const rev = o.int('rev', cur.suspRev)
      if (o.has('digest')) {
        const digest = o.get('digest')
        if (!o.get('rev') || !digest || !/^[0-9a-f]{64}$/.test(digest)) return {code: 1, msg: 'review requires --rev and --digest from review-tests'}
        const report = testReview(repo, cfg, snapshot(repo, {fresh: true}), s.snapshot, cur.suspRev)
        if (!report.counted || rev !== report.reviewRevision || report.digest !== digest) {
          return {code: 1, msg: 'review is stale or uncounted. Verify the current tree and review again.'}
        }
        return bindApproval(repo, s, report)
      }
      if (cfg.requireDigest) return {code: 1, msg: `refused: this repository requires --digest (config.requireDigest): ${approveHint(cur.suspRev)}`}
      // An approval by revision alone keeps the changes it covered, so a later move of the base cannot widen it.
      let covered: string[]
      try { covered = approvedChanges(repo, cfg, snapshot(repo, {fresh: true})) }
      catch { return {code: 1, msg: 'refused: the protected files cannot be compared with the base. Check the base ref and try again.'} }
      res = approveStep(repo, s, rev, {}, () => { s.approvedChanges = covered })
    } else if (cmd === 'clear-secret') {
      const reason = o.get('reason')?.trim()
      if (!reason) return {code: 1, msg: 'clear-secret needs --reason "<why the secret read is no secret>" (it goes to events.jsonl and attest)'}
      const after = humanStep(repo, s, {op: 'CLEAR_SECRET'}, 'human:clear-secret', {reason})
      res = after.decision === 'ALLOW' ? {code: 0, msg: `secret gate cleared (reason: ${reason}); secretTainted=${after.secretTainted}`}
        : {code: 1, msg: 'refused: the session is halted; run `stopbar resume` first'}
    } else if (cmd === 'approve-shell') {
      const after = humanStep(repo, s, {op: 'APPROVE_SHELL'}, 'human:approve-shell')
      const refused = {code: 1, msg: 'refused: the session is halted; run `stopbar resume` first'}
      res = after.shellToken ? {code: 0, msg: 'approved: one risky or outbound call'} : refused
      if (after.halted && after.shellToken) res.msg = 'an earlier shell approval is held; the session is halted and no new approval was granted'
      if (!after.halted && res.code === 0 && s.pushClaim) {
        delete s.pushClaim
        res.msg += '; replaced the previous push reservation'
      }
    } else if (cmd === 'resume') {
      const after = humanStep(repo, s, {op: 'RESUME', extra: o.int('extra', 0)}, 'human:resume')
      res = {code: 0, msg: `resumed: budget ${after.spent}/${after.capNow}, failure counters reset`}
    } else return {code: 1, msg: `unknown command ${cmd}`}
    writeState(repo, s)
    return res
  })
}

export const profiles = () => Object.keys(PROFILES)
