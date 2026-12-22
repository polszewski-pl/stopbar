// `stopbar init --hooks <targets>`: writes the hook configuration of each client, merging into existing files (other keys
// and other hooks stay; earlier Stopbar entries are replaced). Targets: claude (alias local), claude-project (alias
// project), cursor, codex, gemini, antigravity (alias agy), git; several at once, comma separated.
import {accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {DEFAULT_CLI} from './config.ts'
import {PKG_ROOT} from './pkg.ts'
import {FailClosed, git, type Repo} from './repo.ts'

export const TARGETS = ['claude', 'claude-project', 'cursor', 'codex', 'gemini', 'antigravity', 'git'] as const
export type Target = (typeof TARGETS)[number]
const ALIAS: Record<string, Target> = {local: 'claude', project: 'claude-project', agy: 'antigravity'}

export function parseTargets(s: string): Target[] {
  const out: Target[] = []
  for (const raw of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const t = (ALIAS[raw] ?? raw) as Target
    if (!TARGETS.includes(t)) throw new FailClosed(`unknown --hooks target ${JSON.stringify(raw)}; known: ${TARGETS.join(', ')} (aliases: local, project, agy)`)
    if (!out.includes(t)) out.push(t)
  }
  if (!out.length) throw new FailClosed('--hooks needs at least one target')
  return out
}

export const STOPBAR_HOOK = /stopbar(\.mjs)?\\?"?\s+(hook|git-hook)\b/
export const hookCommand = (runtimeRoot: string, adapter?: string) =>
  `node "${join(runtimeRoot, 'bin', 'stopbar.mjs').replace(/\\/g, '/')}" hook${adapter ? ` --adapter ${adapter}` : ''}`

export const CLAUDE_POST_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell'
/** Claude Code events whose Stopbar hook fails closed: a hook that cannot start, times out, exits with a code other
 *  than 0 and 2 or prints invalid JSON counts as exit 2 (`"onFailure": "block"` of a command hook). Claude Code ignores
 *  the field on Stop, so the Stop hook does not carry it. */
export const CLAUDE_FAIL_CLOSED_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const
type ClaudeHook = {type: 'command'; command: string; timeout: number; onFailure?: 'block'}
export function claudeHooks(command: string) {
  const h = (timeout: number, block = true): ClaudeHook[] => [{type: 'command', command, timeout, ...(block ? {onFailure: 'block' as const} : {})}]
  return {
    PreToolUse: [{matcher: '*', hooks: h(30)}],
    PostToolUse: [{matcher: CLAUDE_POST_MATCHER, hooks: h(60)}],
    PostToolUseFailure: [{matcher: CLAUDE_POST_MATCHER, hooks: h(60)}],
    Stop: [{hooks: h(30, false)}],
  }
}

type Json = Record<string, unknown>
const isJson = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x)
/** A JSON file as an object ({} when missing or empty). Not JSON: fails closed and the file is not overwritten. */
function readJson(f: string): Json {
  if (!existsSync(f)) return {}
  const raw = readFileSync(f, 'utf8')
  let v: unknown
  try { v = raw.trim() ? JSON.parse(raw) : {} } catch (e) {
    throw new FailClosed(`${f} is not valid JSON (${(e as Error).message}); not overwriting it`, 'fix the file by hand, then run init again')
  }
  return isJson(v) ? v : {}
}
/** The object under `key` of `o`; a missing value or one that is not an object is replaced by {}. */
function objAt(o: Json, key: string): Json {
  const v = o[key]
  if (isJson(v)) return v
  const fresh: Json = {}
  o[key] = fresh
  return fresh
}
function writeJson(f: string, o: unknown) { mkdirSync(dirname(f), {recursive: true}); writeFileSync(f, JSON.stringify(o, null, 2) + '\n') }
const mentions = (x: unknown) => STOPBAR_HOOK.test(JSON.stringify(x ?? ''))
/** Event arrays: drop earlier Stopbar entries, append ours. */
function mergeEvents(hooks: Json, want: Record<string, unknown[]>) {
  for (const [ev, entries] of Object.entries(want)) {
    const cur = hooks[ev]
    const kept = Array.isArray(cur) ? (cur as unknown[]).filter((x) => !mentions(x)) : []
    hooks[ev] = [...kept, ...entries]
  }
}

function claudeFile(root: string, file: string, command: string) {
  const f = join(root, '.claude', file)
  const cur = readJson(f)
  mergeEvents(objAt(cur, 'hooks'), claudeHooks(command))
  writeJson(f, cur)
  return f
}

function cursorFile(root: string, command: string) {
  const f = join(root, '.cursor', 'hooks.json')
  const cur = readJson(f)
  cur.version = cur.version ?? 1
  const e = (timeout: number) => [{command, timeout, failClosed: true}]
  mergeEvents(objAt(cur, 'hooks'), {preToolUse: e(30), postToolUse: e(60), postToolUseFailure: e(60), stop: e(30)})
  writeJson(f, cur)
  return f
}

function codexFile(root: string, command: string) {
  const f = join(root, '.codex', 'hooks.json')
  const cur = readJson(f)
  const h = (timeout: number) => [{hooks: [{type: 'command', command, timeout}]}]
  mergeEvents(objAt(cur, 'hooks'), {PreToolUse: h(30), PostToolUse: h(60), Stop: h(30)})
  writeJson(f, cur)
  return f
}

function geminiFile(root: string, command: string) {
  const f = join(root, '.gemini', 'settings.json')
  const cur = readJson(f)
  const h = (timeout: number) => [{matcher: '*', hooks: [{name: 'stopbar', type: 'command', command, timeout}]}]
  mergeEvents(objAt(cur, 'hooks'), {BeforeTool: h(30000), AfterTool: h(60000), AfterAgent: h(30000)})
  writeJson(f, cur)
  return f
}

function antigravityFile(root: string, command: string) {
  const f = join(root, '.agents', 'hooks.json')
  const cur = readJson(f)
  cur.stopbar = {
    PreToolUse: [{matcher: '*', hooks: [{type: 'command', command, timeout: 30}]}],
    PostToolUse: [{matcher: '*', hooks: [{type: 'command', command, timeout: 60}]}],
    Stop: [{type: 'command', command, timeout: 30}],
  }
  writeJson(f, cur)
  return f
}

/** Where git runs the hooks of this repository (`git rev-parse --git-path hooks`). `customHooksPath`: the
 *  `core.hooksPath` value when it points outside the default <git-common-dir>/hooks (Husky, Lefthook, a shared or tracked
 *  hooks directory), else null. No core.hooksPath entry is no error; any other git config error fails closed. */
export function gitHooksDir(repo: Repo): {dir: string; customHooksPath: string | null} {
  let configured: string | null = null
  try { configured = git(repo.root, ['config', '--get', 'core.hooksPath']) || null } catch (e) {
    if ((e as {status?: number}).status !== 1) throw new FailClosed(`git config --get core.hooksPath failed in ${repo.root}: ${(e as Error).message.split('\n')[0]}`)
  }
  const rel = git(repo.root, ['rev-parse', '--git-path', 'hooks'])
  const dir = isAbsolute(rel) ? rel : resolve(repo.root, rel)
  if (configured === null) return {dir, customHooksPath: null}
  const common = git(repo.root, ['rev-parse', '--git-common-dir'])
  const def = resolve(isAbsolute(common) ? common : resolve(repo.root, common), 'hooks')
  const same = process.platform === 'win32' ? resolve(dir).toLowerCase() === def.toLowerCase() : resolve(dir) === def
  return {dir, customHooksPath: same ? null : configured}
}
type HooksDir = ReturnType<typeof gitHooksDir>

const GIT_HOOK_NAMES = ['pre-commit', 'pre-push'] as const
type GitHookName = (typeof GIT_HOOK_NAMES)[number]

function gitHookBody(runtimeRoot: string, name: GitHookName, legacy = false): string {
  const path = join(runtimeRoot, 'bin', 'stopbar.mjs')
  const bin = legacy || process.platform === 'win32' ? path.replace(/\\/g, '/') : path
  const quoted = legacy ? bin : bin.replace(/[\\"$`]/g, '\\$&')
  const args = name === 'pre-push' && !legacy ? ' -- "$@"' : ''
  return `#!/bin/sh\n# Stopbar fallback gate, written by \`stopbar init --hooks git\`.\nexec node "${quoted}" git-hook ${name}${args}\n`
}

/** Match only the effective, executable shim generated for this package or this worktree's pinned runtime. */
function installedPushRuntime(repo: Repo, allowLegacy: boolean): string | undefined {
  const dir = git(repo.root, ['rev-parse', '--git-path', 'hooks'])
  const file = resolve(repo.root, dir, 'pre-push')
  if (!lstatSync(file).isFile()) return
  accessSync(file, constants.X_OK)
  const body = readFileSync(file, 'utf8')
  return [PKG_ROOT, join(repo.stateDir, 'runtime')].find((runtime) =>
    body === gitHookBody(runtime, 'pre-push') || (allowLegacy && body === gitHookBody(runtime, 'pre-push', true)))
}

/** Ordinary pushes must account for the original shim too. It cannot confirm a scoped push. */
export function hasInstalledPushHook(repo: Repo): boolean {
  try { return installedPushRuntime(repo, true) !== undefined } catch { return false }
}

function sameRuntimeFile(current: string, pinned: string): boolean {
  const expected = lstatSync(current)
  const candidate = lstatSync(pinned)
  if (expected.isFile()) return candidate.isFile() && expected.size === candidate.size &&
    readFileSync(current).equals(readFileSync(pinned))
  if (!expected.isDirectory() || !candidate.isDirectory()) return false
  // pinRuntime intentionally omits declaration files. Check all other names, including nested package.json files.
  const names = (dir: string) => readdirSync(dir).filter((name) => !name.endsWith('.d.ts')).sort()
  const left = names(current), right = names(pinned)
  return left.length === right.length && left.every((name, i) => name === right[i] && sameRuntimeFile(join(current, name), join(pinned, name)))
}

/** Compare bytes without loading or running code from a worktree. */
export function matchesRuntime(runtime: string): boolean {
  return lstatSync(runtime).isDirectory() &&
    ['bin', 'dist', 'package.json'].every((name) => sameRuntimeFile(join(PKG_ROOT, name), join(runtime, name)))
}

/** A scoped push requires the argument-forwarding shim and the exact code that implements its claim protocol. */
export function hasManagedPushHook(repo: Repo): boolean {
  try {
    const runtime = installedPushRuntime(repo, false)
    if (!runtime) return false
    if (runtime === PKG_ROOT) return true
    return matchesRuntime(runtime)
  } catch { return false }
}

export const PINNED_CLI = 'node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs"'

/** Operator hints only. Agent commands must use cliOf(cfg) outside the protected runtime.
 *  A previous pin can still be on disk after init --force --no-pin. */
export function activePin(repo: Repo, events: readonly {source?: string; runtime?: unknown}[]): boolean {
  const dir = join(repo.stateDir, 'runtime')
  const last = events.findLast((e) => e.source === 'human:init' || e.source === 'human:upgrade')
  if (typeof last?.runtime === 'string' && resolve(last.runtime) !== resolve(dir)) return false
  return existsSync(join(dir, 'bin', 'stopbar.mjs')) && existsSync(join(dir, 'dist', 'kernel.gen.js'))
}

type HookChain = {state: 'direct' | 'delegated' | 'unresolved' | 'broken' | 'absent'; detail: string; entrypoint?: 'git-hook' | 'shared-hook'}

/** Read the active Git hook, never run it. Follow only literal local shell delegation, with
 *  a bounded depth and no shell evaluation. A reference in a string or a comment is not a call. */
export function traceGitHook(repo: Repo, dir: string, name: GitHookName, cli: string): HookChain {
  const chain: string[] = []
  const result = (state: HookChain['state'], why = ''): HookChain =>
    ({state, detail: `${state}: ${chain.join(' -> ')}${why ? ' (' + why + ')' : ''}`})
  const known = [cli, 'stopbar', DEFAULT_CLI, PINNED_CLI]
  const pin = join(repo.stateDir, 'runtime')
  let file = join(dir, name)
  for (;;) {
    const rel = relative(dir, file).replace(/\\/g, '/')
    if (chain.includes(rel)) return result('broken', 'delegation cycle')
    chain.push(rel)
    if (chain.length > 8) return result('unresolved', 'delegation depth')
    if (rel.startsWith('..') || isAbsolute(rel) || !/^(?:[\w-]+\/)*[\w-]+(?:\.sh)?$/.test(rel)) return result('unresolved', 'unsupported delegate')
    let lines: string[]
    try {
      const st = lstatSync(file)
      if (!st.isFile() || st.size > 65536 || realpathSync(file) !== join(realpathSync(dir), rel)) return result('unresolved', 'not a local shell script')
      lines = readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#') && s !== 'set -e')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return result(chain.length === 1 ? 'absent' : 'broken', 'file missing')
      return result('unresolved', 'cannot read script')
    }
    if (!lines.length) return result(chain.length === 1 ? 'absent' : 'broken', 'no command')
    if (lines.length !== 1) return result('unresolved', 'multiple commands')
    const line = lines[0].replace(/^exec\s+/, '')
    const command = line.replace(/\s+(?:--\s+)?"\$@"$/, '')
    // The operator's shared hook is a different entry point. Do not equate it with
    // the managed push shim or count a command followed by an early-return wrapper.
    const shared = known.some(c => line === c + ' shared-hook ' + name + (name === 'pre-push' ? ' -- "$@"' : ''))
    const shim = [pin, PKG_ROOT].find((runtime) => [false,true].some((legacy) => gitHookBody(runtime,name,legacy).trim().split('\n').at(-1) === lines[0]))
    if (shared || shim || known.some((c) => command === `${c} git-hook ${name}`)) {
      const runtime = shim ?? (command.startsWith(PINNED_CLI) ? pin : undefined)
      if (runtime && !existsSync(join(runtime, 'bin', 'stopbar.mjs'))) return result('broken', 'launcher missing')
      return {...result(chain.length === 1 ? 'direct' : 'delegated'), entrypoint: shared ? 'shared-hook' : 'git-hook'}
    }
    const forward = /^(?:sh|bash|\.)\s+(?:"([\w./ -]+)"|'([\w./ -]+)'|([\w./-]+))$/.exec(command)
    if (!forward) return result('unresolved', 'unsupported command')
    const path = forward[1] ?? forward[2] ?? forward[3]
    if (!path.includes('/') || isAbsolute(path) || path.split('/').includes('..')) return result('unresolved', 'unsupported path')
    file = resolve(repo.root, path)
  }
}

/** The lines a human adds to a shared or tracked hook (Husky, Lefthook, a custom core.hooksPath): `<cli> git-hook
 *  <name>` (works on every machine with Stopbar in node_modules) and, when available, the pinned runtime
 *  named relative to the repository's git dir (the state dir is <git-dir>/stopbar, also in a linked worktree), never an
 *  absolute path into .git. `pinned`: the hooks run the pinned runtime (init without --no-pin). */
export function portableHookLines(cli: string, pinned: boolean): {primary: (n: string) => string; alt: ((n: string) => string) | null} {
  return {
    primary: (n) => `${cli} git-hook ${n}`,
    alt: pinned ? (n) => `${PINNED_CLI} git-hook ${n}` : null,
  }
}
/** One sentence: which line goes into which hook file. `names`: the hooks that lack it. */
export function portableHookHint(dir: string, root: string, cli: string, pinned: boolean, names: readonly string[] = GIT_HOOK_NAMES): string {
  const l = portableHookLines(cli, pinned)
  const rel = (n: string) => { const p = relative(root, join(dir, n)); return (p && !p.startsWith('..') && !isAbsolute(p) ? p : join(dir, n)).replace(/\\/g, '/') }
  const lines = (launcher: (n: string) => string) => names.map((n) => `\`${launcher(n)}\` to ${rel(n)}`).join(' and ')
  return l.alt ? `for a pinned installation add ${lines(l.alt)}; for a local installation add ${lines(l.primary)}` : `add ${lines(l.primary)}`
}
type HookOpts = {cli: string; root: string; pinned: boolean}
const manualHooks = (hd: HooksDir, o: HookOpts) => portableHookHint(hd.dir, o.root, o.cli, o.pinned)
function customHooksRefusal(hd: HooksDir, o: HookOpts) {
  return new FailClosed(`core.hooksPath (${hd.customHooksPath}) points git hooks outside .git/hooks, to ${hd.dir}; not writing shared or tracked hooks there`,
    `chain them by hand: ${manualHooks(hd, o)}; or run again with --force-hooks to write them there (a foreign hook is kept as <name>.stopbar-backup)`)
}

/** A foreign pre-commit or pre-push hook: 'fail' (git named in --hooks), 'backup' (--force-hooks: kept as
 *  <name>.stopbar-backup, then replaced) or 'keep' (git added by default: the foreign hook stays, with a warning).
 *  A custom core.hooksPath (shared or tracked hooks) is written only with 'backup'; 'keep' writes nothing there and
 *  warns, 'fail' refuses. */
type Foreign = 'fail' | 'backup' | 'keep'
function gitHooks(repo: Repo, runtimeRoot: string, foreign: Foreign, warn: (s: string) => void, hd: HooksDir, ho: HookOpts, written: string[]): string[] {
  const {dir} = hd
  if (hd.customHooksPath !== null && foreign !== 'backup') {
    if (foreign === 'fail') throw customHooksRefusal(hd, ho)
    warn(`WARN: this repository uses a custom core.hooksPath (${hd.customHooksPath} -> ${dir}); Stopbar did not touch those shared or tracked hooks, so git commit and git push are not gated by Stopbar here. To chain them by hand, ${manualHooks(hd, ho)}; to write them there directly (a foreign hook is kept as <name>.stopbar-backup): stopbar upgrade --hooks git --force-hooks`)
    return []
  }
  mkdirSync(dir, {recursive: true})
  const out: string[] = []
  for (const name of GIT_HOOK_NAMES) {
    const f = join(dir, name)
    const body = gitHookBody(runtimeRoot, name)
    if (existsSync(f) && !readFileSync(f, 'utf8').includes('stopbar.mjs" git-hook')) {
      if (foreign === 'keep') {
        warn(`WARN: ${f} exists and is not a Stopbar hook; kept it, so git ${name === 'pre-commit' ? 'commit' : 'push'} is not gated by Stopbar here. To replace it (the old hook is kept as ${name}.stopbar-backup): stopbar upgrade --hooks git --force-hooks`)
        continue
      }
      if (foreign === 'fail') throw new FailClosed(`${f} exists and is not a Stopbar hook; not overwriting it`, 'remove it, chain it by hand, or run init again with --force-hooks (the old hook is kept as <name>.stopbar-backup)')
      renameSync(f, `${f}.stopbar-backup`)
    }
    writeFileSync(f, body)
    chmodSync(f, 0o755)
    out.push(f)
    written.push(name)
  }
  return out
}

/** Installs every target; returns one line per written file. `gitByDefault`: git was not named in --hooks but added by
 *  init, so a foreign git hook is kept with a warning (`warn`) instead of failing; --force-hooks still replaces it.
 *  `cli`: the command in the hint for shared or tracked hooks (config.cliCmd). `gitHooksWritten` receives the name of
 *  each git hook as it is written, also when a later target fails (the event log of init and upgrade keeps it, so
 *  `stopbar doctor` knows which git hooks Stopbar wrote). */
export function installHooks(repo: Repo, targets: Target[], runtimeRoot: string, force: boolean,
  o: {gitByDefault?: boolean; warn?: (s: string) => void; cli?: string; gitHooksWritten?: string[]} = {}): string[] {
  const lines: string[] = []
  const foreign: Foreign = force ? 'backup' : o.gitByDefault ? 'keep' : 'fail'
  const hd = targets.includes('git') ? gitHooksDir(repo) : null
  const ho: HookOpts = {cli: o.cli ?? DEFAULT_CLI, root: repo.root, pinned: resolve(runtimeRoot) === resolve(repo.stateDir, 'runtime')}
  const written = o.gitHooksWritten ?? []
  // a refusal (explicit --hooks git into a custom core.hooksPath) comes before any client file is written
  if (hd && foreign === 'fail' && hd.customHooksPath !== null) throw customHooksRefusal(hd, ho)
  for (const t of targets) {
    if (t === 'claude') lines.push(`claude: ${claudeFile(repo.root, 'settings.local.json', hookCommand(runtimeRoot))}`)
    else if (t === 'claude-project') lines.push(`claude: ${claudeFile(repo.root, 'settings.json', hookCommand(runtimeRoot))}`)
    else if (t === 'cursor') lines.push(`cursor: ${cursorFile(repo.root, hookCommand(runtimeRoot, 'cursor'))}`)
    else if (t === 'codex') lines.push(`codex: ${codexFile(repo.root, hookCommand(runtimeRoot, 'codex'))}`)
    else if (t === 'gemini') lines.push(`gemini: ${geminiFile(repo.root, hookCommand(runtimeRoot, 'gemini'))}`)
    else if (t === 'antigravity') lines.push(`antigravity: ${antigravityFile(repo.root, hookCommand(runtimeRoot, 'antigravity'))}`)
    else if (t === 'git' && hd) for (const f of gitHooks(repo, runtimeRoot, foreign, o.warn ?? (() => {}), hd, ho, written)) lines.push(`git: ${f}`)
  }
  return lines
}
