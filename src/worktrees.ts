// Operator inventory and batch migration. Never run a worktree's own CLI or gate commands.
import {createHash} from 'node:crypto'
import {lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync} from 'node:fs'
import {dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {isTestConfigPath, isTestPath} from './classify.ts'
import {copyRuntime, migrateV2, type Out} from './commands.ts'
import {cliOf, type Config, DEFAULT_CLI, isSafeRef, validateConfig} from './config.ts'
import {decode, kstep, MACHINE, type Req} from './engine.ts'
import {activePin, matchesRuntime, traceGitHook} from './integrations.ts'
import {classifyChanges} from './hook.ts'
import {PKG_ROOT} from './pkg.ts'
import {changesSinceRef, countedEntries, type Entries, FailClosed, findRepo, git, hasRefTree, isRepoRoot, type Repo} from './repo.ts'
import {commonDirectory, repositoryRequired} from './repository-policy.ts'
import {reviewIssue} from './review-tests.ts'
import {appendEvent, paths, readAnyState, readConfig, readEvents, type Saved, verifyJournal, VERSION, withLock, writeConfig, writeState} from './store.ts'

type Mode = 'inventory' | 'dry-run' | 'apply'
type Options = {mode: Mode; json: boolean; repo: string; baseRef?: string; requireRun: boolean}
type Entry = {path: string; omit?: string}
type Row = {
  path: string; status: 'ready' | 'current' | 'skipped' | 'upgraded' | 'error'; reason?: string
  runtimeVersion?: string; kernelVersion?: number; profile?: string; baseRef?: string | null; requireRun?: boolean
  configSha256?: string; revision?: number; testsTainted?: boolean; halted?: boolean
  gitHooks?: {preCommit: string; prePush: string}
  gates?: {build: string; test: string}; changes?: string[]
}
type Plan = {repo: Repo; cfg: Config; state: Saved; repin: boolean; migrate: boolean; policy: boolean}
const usage = 'usage: stopbar worktrees [upgrade (--dry-run | --apply) [--base-ref <ref>] [--require-run]] [--json] [--repo <dir>]'
const stat = (p: string) => lstatSync(p, {throwIfNoEntry: false})
const fingerprint = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')

function parse(argv: string[]): Options | undefined {
  const values = new Map<string, string>()
  let upgrade = false
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (key === 'upgrade' && !upgrade) { upgrade = true; continue }
    if (values.has(key)) return
    if (key === '--repo' || key === '--base-ref') {
      const arg = argv[++i]
      if (!arg || arg.startsWith('-')) return
      values.set(key, arg)
    } else if (['--json', '--require-run', '--dry-run', '--apply'].includes(key)) values.set(key, '')
    else return
  }
  const apply = values.has('--apply'), preview = values.has('--dry-run')
  const baseRef = values.get('--base-ref'), requireRun = values.has('--require-run')
  if (upgrade ? apply === preview : apply || preview || baseRef || requireRun) return
  if (baseRef && (!isSafeRef(baseRef) || baseRef === 'HEAD')) return
  return {mode: apply ? 'apply' : preview ? 'dry-run' : 'inventory', json: values.has('--json'),
    repo: values.get('--repo') ?? process.cwd(), baseRef, requireRun}
}

export function enumerate(repo: Repo): Entry[] {
  const raw = git(repo.root, ['worktree', 'list', '--porcelain', '-z'])
  if (!raw.endsWith('\0\0') || raw.includes('\uFFFD')) throw new FailClosed('invalid Git worktree list')
  return raw.slice(0, -2).split('\0\0').map(block => {
    const [header, ...fields] = block.split('\0')
    const path = header.slice('worktree '.length)
    if (!header.startsWith('worktree ') || !isAbsolute(path)) throw new FailClosed('invalid worktree path')
    const omit = fields.map(f => f.split(' ')[0]).find(f => ['bare', 'prunable', 'locked'].includes(f))
    return {path: resolve(path), omit}
  })
}

/** Only a direct child of the common worktrees directory may own linked state.
 * A missing checkout must not fall through to a different repository in its parent. */
export function resolveEntry(path: string, common: string): Repo {
  const repo = findRepo(path)
  if (!isRepoRoot(repo.root, path) || !isRepoRoot(common, commonDirectory(repo))) throw new Error('foreign worktree')
  const gd = realpathSync.native(repo.gitDir)
  if (relative(gd, common)) {
    if (relative(dirname(gd), join(common, 'worktrees')) || !stat(repo.gitDir)?.isDirectory()) throw new Error('invalid gitdir')
    const backlink = readFileSync(join(gd, 'gitdir'), 'utf8').replace(/\r?\n$/, '')
    if (!isRepoRoot(join(path, '.git'), resolve(gd, backlink))) throw new Error('wrong worktree owner')
  } else if (!isRepoRoot(join(path, '.git'), common)) throw new Error('wrong primary')
  return repo
}

// A setting in the common config does not prove that the effective hook calls Stopbar.
// Only report literal chains. Never execute one to find out.
function staticHooks(repo: Repo, cli: string) {
  const dir = resolve(repo.root, git(repo.root, ['rev-parse', '--git-path', 'hooks']))
  const inspect = (name: 'pre-commit' | 'pre-push') => {
    const chain = traceGitHook(repo, dir, name, cli)
    if (chain.entrypoint && process.platform !== 'win32' && !(stat(join(dir, name))!.mode & 0o111)) return 'not-executable'
    return chain.entrypoint ?? chain.state
  }
  return {preCommit: inspect('pre-commit'), prePush: inspect('pre-push')}
}

function watchedChanges(repo: Repo, cfg: Config, entries: Entries): 'tests' | 'other' | 'none' | 'filter' {
  const watched = (p: string) => isTestConfigPath(p, cfg.paths) || isTestPath(p, cfg.paths)
  const flags = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false']
  const counted = {GIT_INDEX_FILE: join(repo.stateDir, 'snapshot.counted.index')}
  // Even ls-files --modified may run a clean filter to compare a touched file.
  // Keep the preview inert. Never silently compare filtered files as raw bytes.
  if (entries.size) {
    const attrs = git(repo.root, [...flags, 'check-attr', '-z', '--stdin', 'filter'], counted, [...entries.keys()].join('\0') + '\0').split('\0')
    if (attrs.length !== entries.size * 3 + 1) throw new Error('incomplete attributes')
    for (let i = 2; i < attrs.length; i += 3) if (attrs[i] !== 'unspecified' && attrs[i] !== 'unset') return 'filter'
  }
  // Read the counted index directly. snapshot() and status() can write index/watch files even on a preview.
  const dirty = git(repo.root, [...flags, 'ls-files', '-z', '--modified', '--deleted', '--others', '--exclude-standard'], counted)
  if (dirty.includes('\uFFFD') || dirty.split('\0').some(p => p && watched(p))) return 'tests'
  // A staged test can differ even after the working copy was restored. Compare staged blobs separately.
  const staged = git(repo.root, [...flags, 'diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--']).split('\0')
  for (let i = 0; i < staged.length - 1; i += 2) {
    const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]$/.exec(staged[i])
    const file = staged[i + 1]
    if (!m || !file || file.includes('\uFFFD')) throw new Error('invalid staged change')
    if (watched(file) && entries.get(file) !== (m[1] === '000000' ? undefined : m[1] + ' ' + m[2])) return 'tests'
  }
  return dirty ? 'other' : 'none'
}

function versionAhead(version: string): boolean {
  const current = VERSION.split('.').map(Number)
  for (const [i, n] of version.split('.').map(Number).entries()) if (n !== current[i]) return n > current[i]
  return false
}

function assess(repo: Repo, row: Row, opts: Options, locked = false): Plan | undefined {
  const skip = (reason: string) => { row.status = 'skipped'; row.reason = reason; return undefined }
  const dir = repo.stateDir, files = paths(repo), runtime = join(dir, 'runtime')
  if (!locked) {
    let cli = DEFAULT_CLI
    if (stat(dir)?.isDirectory() && stat(files.config)?.isFile()) cli = cliOf(readConfig(repo))
    row.gitHooks = staticHooks(repo, cli)
  }
  if (!stat(dir)) return skip('not-initialised')
  if (!stat(dir)?.isDirectory() || !stat(files.config)?.isFile() || !stat(files.state)?.isFile()) return skip('incomplete-installation')
  if (!locked && (stat(files.lock) || stat(files.lock + '.owner'))) return skip('busy')
  const cfg = readConfig(repo), old = readAnyState(repo)
  const v = old.kernel.scalars
  const gate = (key: 'build' | 'test', rev: number) => old.runs?.[key] ? 'OPEN' : v.treeRev === rev ? 'PASS' : 'NOT-PASSING'
  Object.assign(row, {kernelVersion: old.version, profile: cfg.profile, baseRef: cfg.baseRef ?? null, requireRun: cfg.requireRun ?? false,
    configSha256: fingerprint(files.config), revision: v.treeRev, testsTainted: !!v.testsTainted, halted: !!v.halted,
    gates: {build: gate('build', v.buildOkRev), test: gate('test', v.testsOkRev)}})
  if (stat(runtime)?.isDirectory() && stat(join(runtime, 'package.json'))?.isFile()) {
    const pkg = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8'))
    if (pkg.name === 'stopbar' && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+$/.test(pkg.version)) row.runtimeVersion = pkg.version
  }
  if (v.testsTainted) return skip('unapproved-tests')
  if (!row.runtimeVersion) return skip('unverified-runtime')
  if (versionAhead(row.runtimeVersion)) return skip('newer-runtime')
  if (v.halted || old.runs?.build || old.runs?.test || old.pushClaim) return skip('session-active-or-halted')
  if (!stat(files.events)?.isFile() || !stat(join(dir, 'snapshot.counted.index'))?.isFile()) return skip('incomplete-evidence')
  if ([files.events, files.config, files.state].some(file => stat(file)?.nlink !== 1)) return skip('shared-state-file')
  const chain = verifyJournal(readFileSync(files.events), old.journalHead)
  if (old.version === 2 ? chain.status !== 'none' : chain.status !== 'ok' || !chain.stateBound) return skip('journal-not-verified')
  const log = readEvents(repo)
  if (log.torn.length) return skip('journal-not-verified')
  if (!activePin(repo, log.events)) return skip('inactive-runtime')
  const state = old.version === 2 ? migrateV2(old) : old
  const entries = countedEntries(repo, state.snapshot)
  if (!entries) return skip('invalid-counted-snapshot')
  const modified = watchedChanges(repo, cfg, entries)
  if (modified === 'filter') return skip('filtered-checkout')
  if (modified !== 'none') row.gates = {build: 'STALE', test: 'STALE'}
  if (modified === 'tests') return skip('uncounted-tests')
  if (cfg.baseRef && opts.baseRef && cfg.baseRef !== opts.baseRef) return skip('base-ref-conflict')
  const next = validateConfig({...cfg, ...(opts.baseRef ? {baseRef: opts.baseRef} : {}), ...(opts.requireRun ? {requireRun: true} : {})})
  if (next.baseRef && !hasRefTree(repo.root, next.baseRef)) return skip('missing-base-ref')
  if (reviewIssue(repo, next, state, {entries, id: state.snapshot})) return skip('review-changed')
  if (next.baseRef && !cfg.baseRef && classifyChanges(repo, next, changesSinceRef(repo, next.baseRef, entries), entries).suspicious) {
    return skip('new-base-needs-review')
  }
  const repin = row.runtimeVersion !== VERSION || !matchesRuntime(runtime)
  if (repin && isRepoRoot(PKG_ROOT, runtime)) return skip('active-runtime')
  const migrate = old.version === 2, policy = next.baseRef !== cfg.baseRef || next.requireRun !== cfg.requireRun
  row.changes = [...(repin ? ['runtime'] : []), ...(migrate ? ['kernel'] : []),
    ...(next.baseRef !== cfg.baseRef ? ['baseRef'] : []), ...(next.requireRun !== cfg.requireRun ? ['requireRun'] : []),
    ...(policy ? ['expire-gates'] : [])]
  row.status = row.changes.length ? 'ready' : 'current'
  return {repo, cfg: next, state, repin, migrate, policy}
}

// Stage the complete runtime next to the destination. If the second rename fails, keep the old pin available.
function replacePin(dir: string): void {
  const temp = mkdtempSync(join(dir, '.upgrade-'))
  const next = join(temp, 'next'), old = join(temp, 'old'), dst = join(dir, 'runtime')
  let keep = false
  try {
    copyRuntime(next)
    if (!matchesRuntime(next)) throw new Error('incomplete staged runtime')
    renameSync(dst, old)
    try { renameSync(next, dst) } catch (error) {
      try { renameSync(old, dst) } catch { keep = true }
      throw error
    }
  } finally {
    if (!keep) rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
  }
}

function applyPlan(plan: Plan, row: Row): void {
  const {repo, state, cfg, repin, policy, migrate} = plan
  if (repin) replacePin(repo.stateDir)
  if (migrate) writeState(repo, state)
  appendEvent(repo, {source: 'human:upgrade', version: VERSION, runtime: join(repo.stateDir, 'runtime'), kernel: MACHINE,
    ...(migrate ? {fromKernelVersion: 2} : {}), worktreeChanges: row.changes}, {newChain: migrate})
  if (policy) {
    // Invalidate passes through the proven edit transition before publishing stricter settings.
    // No implicit test approval, reset, budget grant or secret clearance.
    const req: Req = {op: 'EDIT_CODE', cost: 0}
    const prior = decode(state.kernel)
    state.kernel = kstep(state.params, state.kernel, req)
    const v = decode(state.kernel)
    if (v.treeRev !== prior.treeRev + 1 || v.buildOkRev >= v.treeRev || v.testsOkRev >= v.treeRev) throw new Error('could not expire gates')
    writeState(repo, state)
    appendEvent(repo, {source: 'human:upgrade-policy', req, decision: v.decision, treeRev: v.treeRev, suspRev: v.suspRev,
      halted: v.halted, testsTainted: v.testsTainted, secretTainted: v.secretTainted, shellToken: v.shellToken,
      buildOkRev: v.buildOkRev, testsOkRev: v.testsOkRev, spent: v.spent, capNow: v.capNow, buildFails: v.buildFails,
      testFails: v.testFails, baseRef: cfg.baseRef ?? null, requireRun: cfg.requireRun ?? false})
    writeConfig(repo, cfg)
  }
  row.status = 'upgraded'
}

function inspect(entry: Entry, common: string, opts: Options): Row {
  const row: Row = {path: entry.path, status: 'skipped'}
  if (entry.omit) return {...row, reason: entry.omit}
  let writing = false
  try {
    const repo = resolveEntry(entry.path, common)
    const plan = assess(repo, row, opts)
    if (!plan || row.status !== 'ready' || opts.mode !== 'apply') return row
    // Re-evaluate the entire decision under the individual worktree's normal lock.
    withLock(repo, () => {
      const current = resolveEntry(entry.path, common)
      if (relative(current.stateDir, repo.stateDir)) throw new Error('worktree moved')
      const checked = assess(current, row, opts, true)
      if (checked && row.status === 'ready') {
        writing = true
        applyPlan(checked, row)
      }
    }, 1000)
  } catch {
    row.status = writing ? 'error' : 'skipped'
    row.reason = writing ? 'upgrade-failed-check-installation' : 'unavailable-or-invalid'
  }
  return row
}

export function worktrees(args: string[]): Out {
  const opts = parse(args)
  if (!opts) return {code: 1, msg: usage}
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some(k => process.env[k] !== undefined)) {
    throw new FailClosed('worktree inventory requires a shell without repository path overrides')
  }
  const repo = findRepo(opts.repo), common = commonDirectory(repo)
  const required = repositoryRequired(common)
  const rows = enumerate(repo).map(entry => inspect(entry, common, opts))
  const report = {schemaVersion: 1, mode: opts.mode, required, targetVersion: VERSION, worktrees: rows}
  const code = rows.some(r => r.status === 'error') ? 2 : 0
  if (opts.json) return {code, msg: JSON.stringify(report)}
  const lines = rows.map(r => [r.status, JSON.stringify(r.path), r.reason,
    ...(r.gitHooks ? ['pre-commit=' + r.gitHooks.preCommit, 'pre-push=' + r.gitHooks.prePush] : []),
    ...(r.kernelVersion ? ['runtime=' + (r.runtimeVersion ?? '?'), 'kernel=' + r.kernelVersion, 'baseRef=' + (r.baseRef ?? 'HEAD'),
      'requireRun=' + r.requireRun, 'build=' + r.gates?.build, 'test=' + r.gates?.test, 'testsTainted=' + r.testsTainted] : []),
    r.changes?.length ? 'changes=' + r.changes.join(',') : ''].filter(Boolean).join(' '))
  return {code, msg: ['Stopbar ' + VERSION + ' ' + opts.mode + ' (settings before changes) · required=' + required,
    ...lines, 'Worktrees: ' + rows.length + ', skipped: ' + rows.filter(r => r.status === 'skipped').length].join('\n')}
}
