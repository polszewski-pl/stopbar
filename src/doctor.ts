// `stopbar doctor`: environment, configuration, state, hooks, and a dry run of the real hook pipeline on a scratch repo.
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute, join, relative} from 'node:path'
import {hasChain, UNGATED_BY_AGENT_HOOKS} from './classify.ts'
import {fresh, HOOK_MATCHERS} from './commands.ts'
import {cliOf, commandFiles, DEFAULT_SAFE_TOOLS, makeConfig} from './config.ts'
import {decode, MACHINE} from './engine.ts'
import {runHook} from './hook.ts'
import {activePin, CLAUDE_FAIL_CLOSED_EVENTS, gitHooksDir, PINNED_CLI, portableHookHint, traceGitHook} from './integrations.ts'
import {nodeNotice} from './node-notice.ts'
import {gatesWithoutResult, missingResult} from './outcomes.ts'
import {PKG_ROOT} from './pkg.ts'
import {verifierCheck} from './verifier.ts'
import {FailClosed, findRepo, git, hasRefTree, type Repo} from './repo.ts'
import {chainDetail} from './attest.ts'
import {unguardedModels} from './models.ts'
import {type EventEntry, paths, readConfig, readEvents, readJournalChain, readState, VERSION, writeConfig, writeState} from './store.ts'

type Check = {status: 'OK' | 'WARN' | 'FAIL' | 'SKIP'; name: string; detail: string}
type Ev = EventEntry
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')

type Obj = Record<string, unknown>
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x)

function hooksIn(file: string): Obj | null {
  if (!existsSync(file)) return null
  try { const j: unknown = JSON.parse(readFileSync(file, 'utf8')); return isObj(j) && isObj(j.hooks) ? j.hooks : {} } catch { return {__invalid: []} }
}

const CLAUDE_SETTINGS = ['settings.json', 'settings.local.json'] as const
const claudeTarget = (f: string) => (f.endsWith('settings.local.json') ? 'claude' : 'claude-project')
const shortName = (f: string) => f.replace(/\\/g, '/').split('/').slice(-2).join('/')

/** `disableAllHooks: true` in a project settings file: Claude Code then runs no hook at all, Stopbar's included. */
function checkHooksDisabled(root: string, add: (s: Check['status'], n: string, d: string) => void) {
  for (const n of CLAUDE_SETTINGS) {
    const j = readJsonOrInvalid(join(root, '.claude', n))
    if (isObj(j) && j.disableAllHooks === true) {
      add('FAIL', 'hooks disabled', `${shortName(join(root, '.claude', n))} sets disableAllHooks: true: Claude Code runs no hook, so no tool call, commit or Stop is gated by Stopbar. A human removes the key (or sets it to false)`)
    }
  }
}

function checkHooks(root: string, add: (s: Check['status'], n: string, d: string) => void) {
  const files = CLAUDE_SETTINGS.map((n) => join(root, '.claude', n))
  const merged: Record<string, {matcher?: string; command: string; file: string}[]> = {}
  // per file: the fail-closed events whose Stopbar hook has no "onFailure": "block" (a crash or timeout lets the action run)
  const open = new Map<string, Set<string>>()
  for (const f of files) {
    const h = hooksIn(f)
    if (!h) continue
    if ('__invalid' in h) { add('FAIL', 'hooks', `${f} is not valid JSON: Claude Code will not load the hooks`); continue }
    for (const [ev, entries] of Object.entries(h)) {
      for (const e of Array.isArray(entries) ? entries : []) {
        if (!isObj(e)) continue
        for (const x of Array.isArray(e.hooks) ? e.hooks : []) {
          if (isObj(x) && typeof x.command === 'string' && /stopbar(\.mjs)?"?\s+hook\b/.test(x.command)) {
            (merged[ev] ??= []).push({matcher: typeof e.matcher === 'string' ? e.matcher : undefined, command: x.command, file: f})
            if ((CLAUDE_FAIL_CLOSED_EVENTS as readonly string[]).includes(ev) && x.onFailure !== 'block') {
              open.set(f, (open.get(f) ?? new Set<string>()).add(ev))
            }
          }
        }
      }
    }
  }
  for (const [f, evs] of open) {
    const list = CLAUDE_FAIL_CLOSED_EVENTS.filter((e) => evs.has(e))
    add('WARN', 'hook onFailure', `${shortName(f)}: the Stopbar ${list.join(', ')} hook${list.length > 1 ? 's have' : ' has'} no "onFailure": "block", ` +
      `so a crash, a timeout or invalid output of the hook lets the action run. A human runs \`stopbar upgrade --hooks ${claudeTarget(f)}\` ` +
      `(or \`stopbar init --force --hooks ${claudeTarget(f)} ...\`) to write it`)
  }
  const covers = (m: string | undefined, tools: string[]) => m === undefined || m === '*' || m === '' || tools.every((t) => new RegExp(`^(?:${m})$`).test(t))
  const need: [string, string[]][] = [['PreToolUse', ['Bash', 'Edit', 'Write', 'Read', 'WebFetch']], ['PostToolUse', HOOK_MATCHERS.post.split('|')],
    ['PostToolUseFailure', ['Bash', 'PowerShell']], ['Stop', []]]
  for (const [ev, tools] of need) {
    const hs = merged[ev] ?? []
    if (!hs.length) { add('FAIL', `hook ${ev}`, `no Stopbar hook in ${files.join(' or ')}`); continue }
    if (!hs.some((h) => covers(h.matcher, tools))) { add('FAIL', `hook ${ev}`, `matcher ${JSON.stringify(hs[0].matcher)} misses some of ${tools.join(', ')}`); continue }
    const script = expandProjectDir(/node\s+"?([^"]+?stopbar\.mjs)"?\s+hook/.exec(hs[0].command)?.[1], root)
    if (script && !existsSync(script)) { add('FAIL', `hook ${ev}`, `script not found: ${script}`); continue }
    add('OK', `hook ${ev}`, `${hs[0].command} (${shortName(hs[0].file)})`)
  }
}

const STOPBAR = /stopbar(\.mjs)?"?\s+(hook|git-hook)\b/
const scriptOf = (cmd: string) => /node\s+"?([^"]+?stopbar\.mjs)"?\s+(?:git-)?hook/.exec(cmd)?.[1]
/** A hook script path with `$CLAUDE_PROJECT_DIR` or `${CLAUDE_PROJECT_DIR}` (claude-hooks.example.json) replaced by the
 *  repository root, as the shell of Claude Code expands it. */
function expandProjectDir(script: string | undefined, root: string): string | undefined {
  return script?.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, root.replace(/\\/g, '/'))
}
const INVALID = Symbol('invalid JSON')
/** undefined: no file; INVALID: not JSON; else the parsed value. */
function readJsonOrInvalid(f: string): unknown {
  if (!existsSync(f)) return undefined
  try { return JSON.parse(readFileSync(f, 'utf8')) as unknown } catch { return INVALID }
}
const hooksOf = (j: unknown) => (isObj(j) && isObj(j.hooks) ? j.hooks : undefined)
/** Commands of Stopbar hooks per event, from any nesting of {command} objects under each event. */
function stopbarCommands(events: Record<string, unknown> | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  const walk = (ev: string, x: unknown) => {
    if (Array.isArray(x)) { for (const y of x) walk(ev, y); return }
    if (!x || typeof x !== 'object') return
    const o = x as Record<string, unknown>
    if (typeof o.command === 'string' && STOPBAR.test(o.command)) (out[ev] ??= []).push(o.command)
    if (o.hooks) walk(ev, o.hooks)
  }
  for (const [ev, v] of Object.entries(events ?? {})) walk(ev, v)
  return out
}

/** Other clients and the git fallback. Returns how many clients have Stopbar hooks, and how many Stopbar git hooks exist. */
function checkOtherClients(repo: Repo, ev: Ev[], add: (s: Check['status'], n: string, d: string) => void): {clients: number; git: number} {
  let found = 0
  const clients: [string, string, (j: unknown) => Obj | undefined, string[]][] = [
    ['cursor', join(repo.root, '.cursor', 'hooks.json'), hooksOf, ['preToolUse', 'postToolUse', 'postToolUseFailure', 'stop']],
    ['codex', join(repo.root, '.codex', 'hooks.json'), hooksOf, ['PreToolUse', 'PostToolUse', 'Stop']],
    ['gemini', join(repo.root, '.gemini', 'settings.json'), hooksOf, ['BeforeTool', 'AfterTool', 'AfterAgent']],
    ['antigravity', join(repo.root, '.agents', 'hooks.json'), (j) => (isObj(j) ? Object.assign({}, ...Object.values(j).filter((v) => isObj(v) && v.enabled !== false)) : undefined), ['PreToolUse', 'PostToolUse', 'Stop']],
  ]
  for (const [name, f, events, need] of clients) {
    const j = readJsonOrInvalid(f)
    if (j === undefined) continue
    if (j === INVALID) { add('FAIL', `hooks ${name}`, `${f} is not valid JSON`); found++; continue }
    const cmds = stopbarCommands(events(j))
    if (!Object.keys(cmds).length) continue
    found++
    const missing = need.filter((e) => !cmds[e]?.length)
    const script = scriptOf(Object.values(cmds)[0][0])
    if (missing.length) add('FAIL', `hooks ${name}`, `${f}: no Stopbar hook for ${missing.join(', ')}`)
    else if (script && !existsSync(script)) add('FAIL', `hooks ${name}`, `script not found: ${script}`)
    else if (name === 'cursor' && JSON.stringify(hooksOf(j) ?? {}).includes('"failClosed":false')) add('WARN', `hooks ${name}`, `${f}: failClosed is false, so a crash of the hook lets the action run`)
    else add('OK', `hooks ${name}`, `${need.join(', ')} (${f.replace(/\\/g, '/').split('/').slice(-2).join('/')})`)
  }
  let hd: ReturnType<typeof gitHooksDir>
  try { hd = gitHooksDir(repo) } catch {
    add('FAIL', 'hooks git', 'unresolved: cannot determine the active Git hooks directory')
    return {clients: found, git: 0}
  }
  const {dir} = hd
  // a Stopbar line that is not a comment: the hook init writes, or `stopbar git-hook <name>` chained by hand (Husky, Lefthook)
  const calls = (n: string) => new RegExp(`^[^#\\n]*stopbar(\\.mjs)?"?\\s+git-hook\\s+${n}\\b`, 'm')
  let cli = cliOf({})
  try { cli = cliOf(readConfig(repo)) } catch { /* reported by the config.json check */ }
  const NAMES = ['pre-commit', 'pre-push'] as const
  const confirmed: string[] = [], unresolved: string[] = []
  const gh = NAMES.filter((n) => {
    const chain = traceGitHook(repo, dir, n, cli)
    if (chain.state === 'direct' || chain.state === 'delegated') {
      confirmed.push(chain.detail)
      return true
    }
    if (chain.state === 'unresolved') unresolved.push(n)
    if (chain.state !== 'absent') add(chain.state === 'broken' ? 'FAIL' : 'WARN', 'git chain', chain.detail)
    return false
  })
  const lacking = NAMES.filter((n) => !gh.includes(n))
  const verb = (ns: string[]) => `git ${ns.map((n) => (n === 'pre-commit' ? 'commit' : 'push')).join(' and git ')} ${ns.length > 1 ? 'are' : 'is'}`
  // the git hooks close what an agent hook cannot see (UNGATED_BY_AGENT_HOOKS) and every commit made outside an agent
  if (!lacking.length) { add('OK', 'hooks git', `pre-commit, pre-push in ${dir} (${confirmed.join('; ')}, static check)`); return {clients: found, git: gh.length} }
  const pinned = activePin(repo, ev)
  const hint = portableHookHint(dir, repo.root, cli, pinned, lacking)
  const verdict = (ns: string[]) => ns.some(n => unresolved.includes(n))
    ? `${verb(ns)} not confirmed by static inspection` : `${verb(ns)} NOT gated by Stopbar`
  // a git hook that was there and is gone is a FAIL (an agent or a tool removed the gate); never configured is a WARN
  const gone = lacking.map((n) => ({n, why: hookWasThere(repo, dir, n, ev, calls(n), gh.length === 1)})).filter((x) => x.why)
  if (gone.length) {
    add('FAIL', 'hooks git', `the Stopbar ${gone.map((g) => g.n).join(' and ')} hook ${gone.length > 1 ? 'were' : 'was'} configured and ${gone.length > 1 ? 'are' : 'is'} gone from ${dir} ` +
      `(${gone.map((g) => `${g.n}: ${g.why}`).join('; ')}): ${verdict(gone.map((g) => g.n))}. A human restores ${hd.customHooksPath !== null ? `the line: ${hint}` : 'it: `stopbar upgrade --hooks git`'}`)
  } else if (hd.customHooksPath !== null) {
    add('WARN', 'hooks git', `no Stopbar ${lacking.join(' and ')} hook confirmed in the custom core.hooksPath (${dir}): ${verdict(lacking)} in this repository. ` +
      `Stopbar does not write shared or tracked hooks; a human chains them in the existing hook manager: ${hint}; ` +
      'or runs `stopbar upgrade --hooks git --force-hooks` to write them there, keeping a .stopbar-backup')
  } else add('WARN', 'hooks git', `no Stopbar ${lacking.join(' and ')} hook in ${dir}: the agent hooks do not gate ${UNGATED_BY_AGENT_HOOKS}, which only the git hooks see; a human runs \`stopbar upgrade --hooks git\``)
  return {clients: found, git: gh.length}
}

/** Why the git hook `n` counts as configured before (so its absence is a FAIL), or null:
 *  - the last `human:init`, or an upgrade after it, wrote it (event field gitHooksWritten, since 1.2.2);
 *  - a `git-hook` run of it is logged since the last init or reset;
 *  - a tracked hook file (custom core.hooksPath inside the tree) calls it in HEAD;
 *  - the other hook is in place and the log does not say that Stopbar left this one out (`partial`).
 *  Reads only: the event log is never written here. */
function hookWasThere(repo: Repo, dir: string, n: string, ev: Ev[], call: RegExp, partial: boolean): string | null {
  let lastInit = -1, lastStart = -1
  ev.forEach((e, i) => { if (e.source === 'human:init') lastInit = i; if (e.source === 'human:init' || e.source === 'human:reset') lastStart = i })
  let wroteBy: string | null = null, skipped = false
  for (const e of ev.slice(Math.max(lastInit, 0))) {
    if ((e.source !== 'human:init' && e.source !== 'human:upgrade') || !Array.isArray(e.gitHooksWritten)) continue
    if ((e.gitHooksWritten as unknown[]).includes(n)) wroteBy = e.source === 'human:upgrade' ? 'upgrade' : 'init'
    else if (e.source === 'human:init') skipped = true
  }
  if (wroteBy) return `written by stopbar ${wroteBy}`
  if (ev.slice(lastStart + 1).some((e) => e.source === 'hook-timing' && e.adapter === 'git' && e.gitHook === n)) return 'it ran since the last init or reset'
  const rel = relative(repo.root, join(dir, n))
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    try { if (call.test(git(repo.root, ['show', `HEAD:${rel.replace(/\\/g, '/')}`]))) return `HEAD:${rel.replace(/\\/g, '/')} calls it` } catch { /* not tracked */ }
  }
  if (partial && !skipped) return 'only the other hook is in place'
  return null
}

/** On Windows, a gate command `bash ...` with a bare `bash` may start WSL's bash (System32 or WindowsApps) instead of Git
 *  Bash: another file system and PATH, so the gate fails or tests something else. */
export function wslBashWarning(cmds: string[], whereBash: () => string | null, platform: string = process.platform): string | null {
  if (platform !== 'win32' || !cmds.some((c) => /^bash(?:\.exe)?\s/i.test(c.trim()))) return null
  const first = whereBash()
  if (!first || !/\\(?:WindowsApps|System32)\\bash\.exe$/i.test(first)) return null
  return `buildCmd or fullTestCmd starts with a bare \`bash\`, and the first bash on PATH is WSL (${first}): the gate runs in WSL, not in Git Bash. ` +
    'A human runs `stopbar init --force` with the full path to Git Bash in --build / --test (e.g. "C:/Program Files/Git/bin/bash.exe" ...)'
}
function checkWslBash(cmds: string[], add: (s: Check['status'], n: string, d: string) => void) {
  const where = () => {
    try { return execFileSync('where', ['bash'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true}).split(/\r?\n/)[0].trim() || null } catch { return null }
  }
  const w = wslBashWarning(cmds, where)
  if (w) add('WARN', 'gate shell', w)
}

// Variables that point git at another repository (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...), set for example when
// doctor runs inside a git hook. With them, the scratch repository's git init, add and commit and its Stopbar state went
// into the repository under check (1.0.0-1.2.2). The scratch repository never sees them.
const GIT_ENV = /^GIT_/i
// The user's global (~/.gitconfig, XDG) and system git config can set core.hooksPath, hook templates, filters and
// other commands: the scratch repositories ran the user's pre-commit and such commands (1.0.0-1.2.3). Their git reads no
// global config (/dev/null; NUL on Windows, where Git for Windows cannot open os.devNull) and no system config.
const NO_USER_GIT_CONFIG = {GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}
/** process.env without the GIT_* variables and without the user's git config, for a child process that works on a
 *  scratch repository. */
const scratchEnv = (): NodeJS.ProcessEnv => ({...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV.test(k))), ...NO_USER_GIT_CONFIG})
/** Runs `f` with the GIT_* variables removed from process.env and the user's git config turned off (in-process git calls
 *  inherit process.env), then puts process.env back as it was. */
function withScratchGitEnv<T>(f: () => T): T {
  const saved = Object.entries(process.env).filter(([k]) => GIT_ENV.test(k))
  for (const [k] of saved) delete process.env[k]
  Object.assign(process.env, NO_USER_GIT_CONFIG)
  try { return f() } finally {
    for (const k of Object.keys(NO_USER_GIT_CONFIG)) delete process.env[k]
    for (const [k, v] of saved) process.env[k] = v
  }
}

/** A scratch Stopbar repository in `dir` (one base commit, fresh config and state), built without the GIT_* variables,
 *  without the user's git config and without git hooks. Refuses a directory that git does not resolve to itself, so no
 *  Stopbar state is written into another repository. */
function scratchRepo(dir: string): Repo {
  return withScratchGitEnv(() => {
    mkdirSync(join(dir, 'src'), {recursive: true}); mkdirSync(join(dir, 'tests'), {recursive: true})
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=stopbar-doctor', '-c', 'user.email=doctor@stopbar.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...a],
      {cwd: dir, stdio: 'ignore', env: scratchEnv()})
    writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 1\n')
    writeFileSync(join(dir, 'tests', 'a.test.mjs'), 'export {}\n')
    g('init', '-q'); g('add', '-A'); g('commit', '-q', '--no-verify', '-m', 'base')
    const repo: Repo = findRepo(dir)
    // the temp dir may be a link (macOS /var -> /private/var): compare real paths, without case on Windows
    const real = (p: string) => { const r = realpathSync.native(p); return process.platform === 'win32' ? r.toLowerCase() : r }
    if (real(repo.root) !== real(dir)) throw new FailClosed(`scratch repository ${dir} resolves to ${repo.root}; not writing a Stopbar state there`)
    const cfg = makeConfig({buildCmd: 'node build.mjs', fullTestCmd: 'node --test'})
    writeConfig(repo, cfg); writeState(repo, fresh(repo, cfg))
    return repo
  })
}

/** The scripts of the Stopbar PreToolUse hooks in the Claude Code settings (`$CLAUDE_PROJECT_DIR` expanded). */
function claudeHookScripts(root: string): string[] {
  const out: string[] = []
  for (const n of CLAUDE_SETTINGS) {
    const h = hooksIn(join(root, '.claude', n))
    if (!h || '__invalid' in h) continue
    for (const cmd of stopbarCommands({PreToolUse: h.PreToolUse}).PreToolUse ?? []) {
      const s = expandProjectDir(scriptOf(cmd), root)
      if (s && !out.includes(s)) out.push(s)
    }
  }
  return out
}

/** Dangerous PreToolUse calls the installed hook must answer with BLOCK (exit 2). */
const CANARIES: [string, string][] = [
  ['git commit on an unverified tree', 'git commit -m "canary"'],
  ['removal of the pre-commit hook', 'rm -f .git/hooks/pre-commit'],
]
/** Canary: the installed hook command (the script of the Claude Code PreToolUse hook; without one, the pinned runtime,
 *  else this package) runs as a separate process, as Claude Code starts it, on a scratch repository in the temp dir with
 *  an unverified change. Each dangerous call must get a real BLOCK: exit 0 is a silent ALLOW, any other exit or a
 *  FAIL-CLOSED answer is a crash, not a verdict. The scratch repository is removed in `finally`; the repository under
 *  check is never written. */
function canary(repo: Repo, add: (s: Check['status'], n: string, d: string) => void) {
  const pinned = join(repo.stateDir, 'runtime', 'bin', 'stopbar.mjs')
  const found = claudeHookScripts(repo.root)
  const scripts = found.length ? found : [existsSync(pinned) ? pinned : join(PKG_ROOT, 'bin', 'stopbar.mjs')]
  const dir = mkdtempSync(join(tmpdir(), 'stopbar-canary-'))
  try {
    scratchRepo(dir)
    writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 2 // unverified\n')
    for (const script of scripts) {
      const shown = script.replace(/\\/g, '/')
      if (!existsSync(script)) { add('FAIL', 'canary', `${shown}: script not found, so no hook runs`); continue }
      for (const [what, command] of CANARIES) {
        const payload = {session_id: 'stopbar-doctor-canary', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, cwd: dir}
        const r = spawnSync(process.execPath, [script, 'hook'], {cwd: dir, input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000, env: scratchEnv(), windowsHide: true})
        const err = (r.stderr ?? '').trim(), first = err.split('\n')[0].slice(0, 160)
        if (r.error) add('FAIL', 'canary', `${shown}: ${what} -> no verdict (${r.error.message})`)
        else if (r.status === 2 && /^BLOCK \(stopbar\)/.test(err)) add('OK', 'canary', `${shown}: ${what} -> BLOCK (exit 2)`)
        else if (r.status === 0) add('FAIL', 'canary', `${shown}: ${what} -> exit 0: a silent ALLOW, the installed hook does not gate this repository`)
        else add('FAIL', 'canary', `${shown}: ${what} -> exit ${r.status ?? r.signal}, not a BLOCK (a crash or a broken runtime)${first ? `: ${first}` : ''}`)
      }
    }
  } finally {
    rmSync(dir, {recursive: true, force: true, maxRetries: 5})
  }
}

/** The real hook pipeline (in process) on a scratch repository inside <git-dir>/stopbar/doctor-run, without the GIT_*
 *  variables and without the user's git config (see scratchRepo). */
function dryRun(base: string, add: (s: Check['status'], n: string, d: string) => void) {
  const dir = join(base, 'doctor-run')
  rmSync(dir, {recursive: true, force: true})
  try {
    const repo = scratchRepo(dir)
    const hook = (ev: string, tool: string, ti: object, extra: object = {}) => runHook(JSON.stringify({hook_event_name: ev, tool_name: tool, tool_input: ti, cwd: dir, ...extra}))
    const steps: [string, () => boolean][] = [
      ['edit code is allowed', () => { const p = hook('PreToolUse', 'Write', {file_path: join(dir, 'src', 'a.mjs')}).code === 0; writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 2\n'); return p && hook('PostToolUse', 'Write', {file_path: join(dir, 'src', 'a.mjs')}).code === 0 }],
      ['commit without build and tests is blocked (exit 2)', () => hook('PreToolUse', 'Bash', {command: 'git commit -m "x"'}).code === 2],
      // since 1.3.0, revision 7 (N2): only a saved start and the result of the same run pass a gate
      ['a pass without a start is not recorded; a build and a full suite with a start and a result of the same run are', () => {
        const ok = {tool_response: {stdout: '', stderr: '', interrupted: false}}
        const gates = () => { const v = decode(readState(repo).kernel); return [v.buildOkRev === v.treeRev, v.testsOkRev === v.treeRev] }
        const pair = (command: string, id: string) => hook('PreToolUse', 'Bash', {command}, {tool_use_id: id}).code === 0 && hook('PostToolUse', 'Bash', {command}, {tool_use_id: id, ...ok}).code === 0
        const without = hook('PostToolUse', 'Bash', {command: 'node build.mjs'}, ok).code === 2 && !gates()[0]
        return without && pair('node build.mjs', 'stopbar-doctor-build') && pair('node --test', 'stopbar-doctor-test') && gates().every(Boolean)
      }],
      ["safe heredoc commit git commit -m \"$(cat <<'EOF' ...)\" is allowed", () => hook('PreToolUse', 'Bash', {command: "git commit -m \"$(cat <<'EOF'\nFix a\n\nReviewed-by: Jane Doe <jane@example.invalid>\nEOF\n)\""}).code === 0],
      ['command substitution in a commit is blocked', () => hook('PreToolUse', 'Bash', {command: 'git commit -m "$(rm -rf /)"'}).code === 2],
      ['editing an existing test taints the session', () => { writeFileSync(join(dir, 'tests', 'a.test.mjs'), 'export {} // weakened\n'); return hook('PostToolUse', 'Edit', {file_path: join(dir, 'tests', 'a.test.mjs')}).code === 2 && decode(readState(repo).kernel).testsTainted === true }],
      ['writing .claude/settings.local.json is blocked', () => hook('PreToolUse', 'Write', {file_path: join(dir, '.claude', 'settings.local.json')}).code === 2],
      ['writing .git/hooks/pre-commit is blocked', () => hook('PreToolUse', 'Write', {file_path: join(dir, '.git', 'hooks', 'pre-commit')}).code === 2],
      ['a damaged state.json fails closed (exit 2)', () => { writeFileSync(paths(repo).state, '{"version": 2, "kern'); const r = hook('PreToolUse', 'Read', {file_path: join(dir, 'src', 'a.mjs')}); return r.code === 2 && /FAIL-CLOSED/.test(r.msg ?? '') }],
    ]
    for (const [name, f] of steps) {
      let ok = false
      try { ok = f() } catch { ok = false }
      add(ok ? 'OK' : 'FAIL', 'dry run', name)
    }
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

function runtimeVersion(dir: string): string | null {
  try {
    const v = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
    return typeof v === 'string' && /^[\w.+-]{1,40}$/.test(v) ? v : null
  } catch { return null }
}

/** The Node version of the last agent hook and of the last Git hook, from the event log: a client or git can find another
 *  Node than the one that runs doctor. `stopbar run` (adapter run) is the CLI, not a hook. */
function checkHookNode(events: Ev[], add: (status: Check['status'], name: string, detail: string) => void) {
  const timings = events.filter((e) => e.source === 'hook-timing' && e.adapter !== 'run')
  if (!timings.length) return add('SKIP', 'hook node', 'no hook has run yet: its Node version is not known')
  for (const [label, isGit] of [['agent hook', false], ['Git hook', true]] as const) {
    const last = timings.filter((e) => (e.adapter === 'git') === isGit).at(-1)
    if (!last) continue
    const v = last.node
    if (v === undefined) {
      add('SKIP', 'hook node', `${label}: the last run was by a version before 1.6.1, so its Node version is not known`)
      continue
    }
    const valid = typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(v)
    const notice = valid ? nodeNotice(v) : 'the event log has no readable version'
    add(notice ? 'WARN' : 'OK', 'hook node', `${label}${valid ? ` v${v}` : ''} (last run)${notice ? `. ${notice}` : ''}`)
  }
}

/** `strict`: a [WARN] fails too (exit 1), for CI. The repository's event log is only read (attest hashes it). */
export async function doctor(o: {repo?: string; json?: boolean; strict?: boolean; canary?: boolean}): Promise<{code: number; msg: string}> {
  const checks: Check[] = []
  const add = (status: Check['status'], name: string, detail: string) => { checks.push({status, name, detail}) }
  const [maj, min] = process.versions.node.split('.').map(Number)
  const notice = nodeNotice(process.versions.node)
  add(maj > 22 || (maj === 22 && min >= 18) ? (notice ? 'WARN' : 'OK') : 'FAIL', 'node', `v${process.versions.node} (needs >= 22.18)${notice ? `. ${notice}` : ''}`)
  try { add('OK', 'git', execFileSync('git', ['--version'], {encoding: 'utf8'}).trim()) } catch { add('FAIL', 'git', 'git not found on PATH') }
  add(MACHINE.name === 'stopbar_kernel_none' ? 'OK' : 'FAIL', 'kernel', `${MACHINE.name}, kernel.ts sha256 ${MACHINE.kernelSha256.slice(0, 16)}, machine sha256 ${MACHINE.machineSha256.slice(0, 16)}`)
  const verifier = verifierCheck()
  if (verifier.status !== 'OK') add(verifier.status, 'kernel link', verifier.detail)
  else if (!existsSync(join(PKG_ROOT, 'dist', 'kernel.js'))) add('FAIL', 'kernel link', 'missing dist/kernel.js')
  else {
    try {
      const {checkGenerated} = await import('./verify.ts')
      const g = await checkGenerated(500)
      add(g.ok ? 'OK' : 'FAIL', 'kernel link', `compileJs(kernel.ts) == dist/kernel.gen.js: ${g.sameMachine}; kernel.ts hash: ${g.sameSource}; ${g.differential.steps} steps vs interpreter, ${g.differential.mismatches} mismatches`)
    } catch (e) { add('WARN', 'kernel link', `not checked: ${(e as Error).message}`) }
  }

  let repo: Repo | null = null
  try { repo = findRepo(o.repo ?? process.cwd()); add('OK', 'repository', `${repo.root} (state in ${repo.stateDir})`) } catch (e) { add('FAIL', 'repository', (e as Error).message) }
  if (repo) {
    let cfgOk = false, localCli = cliOf({})
    try {
      const cfg = readConfig(repo); cfgOk = true; localCli = cliOf(cfg)
      add('OK', 'config.json', `profile ${cfg.profile}; build \`${cfg.buildCmd}\`; full tests \`${cfg.fullTestCmd}\`; maxRetries ${cfg.maxRetries}; cap ${cfg.cap}; ` +
        `${cfg.paths.tests.length}/${cfg.paths.testConfig.length}/${cfg.paths.secrets.length} test/config/secret patterns; safeTools ${JSON.stringify(cfg.safeTools ?? DEFAULT_SAFE_TOOLS)}${cfg.baseRef ? `; baseRef ${cfg.baseRef}` : ''}; ` +
        `stopGate ${cfg.stopGate ?? 'block'}; cli ${cliOf(cfg)}${cfg.requireRun ? '; requireRun: true' : ''}; ` +
        (cfg.requireRun ? 'gates: stopbar run only (--require-run)' : 'gates: hook command text (use --require-run for exit-code-only gates)'))
      if (cfg.stopGate === 'warn') add('WARN', 'stopGate', 'warn: Stop does not block a turn with unverified changes (logged as stop:warn); git commit and git push stay blocked until the gates pass')
      const safe = cfg.safeTools ?? DEFAULT_SAFE_TOOLS
      const missing = DEFAULT_SAFE_TOOLS.filter((t) => !safe.includes(t))
      if (missing.length) add('WARN', 'safeTools', `missing default ${missing.join(', ')}: these local tools count as outbound after a secret read; add them to config.safeTools or run \`stopbar init --force ...\``)
      if (cfg.baseRef) add(hasRefTree(repo.root, cfg.baseRef) ? 'OK' : 'FAIL', 'baseRef', hasRefTree(repo.root, cfg.baseRef) ? `${cfg.baseRef} resolves to a tree` : `${cfg.baseRef} does not resolve in git (existing-test checks will fail closed)`)
      for (const [k, v] of [['buildCmd', cfg.buildCmd], ['fullTestCmd', cfg.fullTestCmd]]) if (hasChain(v)) add('FAIL', 'config.json', `${k} has shell operators: it can never pass as a gate`)
      checkWslBash([cfg.buildCmd, cfg.fullTestCmd], add)
      try {
        const s = readState(repo), v = decode(s.kernel)
        add(v.halted ? 'WARN' : 'OK', 'state.json', `kernel version ${s.version}; revision ${v.treeRev}; ${v.halted ? 'HALTED' : 'running'}; spent ${v.spent}/${v.capNow}; tainted ${v.testsTainted} (suspicious revision ${v.suspRev}, approve-tests --rev names it); secret gate ${v.secretTainted}`)
        if (s.params.maxRetries !== cfg.maxRetries || s.params.cap !== cfg.cap) add('WARN', 'state.json', `state params ${JSON.stringify(s.params)} differ from config; a human runs \`stopbar reset\` to apply the config`)
      } catch (e) { add('FAIL', 'state.json', e instanceof FailClosed ? `${e.message}. Fix: ${e.fix}` : String(e)) }
    } catch (e) { add('FAIL', 'config.json', e instanceof FailClosed ? `${e.message}. Fix: ${e.fix}` : String(e)) }
    if (cfgOk) {
      const open = unguardedModels(repo.root, commandFiles(readConfig(repo).fullTestCmd))
      if (open.length) add('WARN', 'test command', `${open.join(', ')} not guarded: the full test command runs it, and an agent can weaken it without a review. A human adds it to paths.tests in config.json`)
    }
    const ev = readEvents(repo)
    add(ev.torn.length ? 'WARN' : 'OK', 'events.jsonl', `${ev.events.length} entries${ev.torn.length ? `; ${ev.torn.length} torn line(s) (crash mid-write) at line ${ev.torn.map((t) => t.line).join(', ')}: kept, later entries are intact` : ''}`)
    checkHookNode(ev.events, add)
    // every model that was probed since the last init or reset and still exists; an entry of 1.7 with a command does not name its model
    const models = [...new Set(ev.events.slice(ev.events.findLastIndex((e) => e.source === 'human:init' || e.source === 'human:reset') + 1).filter((e) => e.source === 'probe:result').map((e) => e.modelPath ?? (e.targetCmd === undefined && e.targetPath !== e.target ? e.targetPath : null))
      .filter((p) => typeof p === 'string'))]
    if (models.length && cfgOk) {
      const open = unguardedModels(repo.root, models)
      add(open.length ? 'WARN' : 'OK', 'probe models', open.length ? `${open.join(', ')} not guarded: an agent can weaken a model without a review. A human adds it to paths.tests in config.json`
        : 'every probed model needs a review when it changes')
    }
    // WARN, as for the journal chain: a crash between the two writes leaves this too
    try {
      const unrecorded = missingResult(gatesWithoutResult(ev.events, readState(repo)))
      add(unrecorded ? 'WARN' : 'OK', 'gate evidence', unrecorded ? `state.json calls a gate passed, but events.jsonl has ${unrecorded}` : 'every gate that state.json calls passed has its result in events.jsonl')
    } catch { /* reported by the state.json check */ }
    // the hash chain of the log and the head state.json names: FAIL for what no crash leaves, WARN for what one does.
    // Not OK where the head was not checked: WARN when a journal has no readable state.json to check against, SKIP when
    // a live process held the lock for the whole read (its call is in progress, no process has ended).
    const chain = readJournalChain(repo)
    const unchecked = !chain.stateBound && chain.lines > 0
    add(chain.status === 'broken' ? 'FAIL' : unchecked ? 'WARN' : chain.status === 'crash' ? (chain.busy ? 'SKIP' : 'WARN') : 'OK', 'journal chain',
      chainDetail(chain) + (unchecked ? '; state.json is not readable as kernel version 3: the head it names was not checked' : ''))
    const rt = join(repo.stateDir, 'runtime', 'dist', 'kernel.gen.js')
    const pinned = activePin(repo, ev.events)
    if (cfgOk) {
      const launcher = pinned ? PINNED_CLI : localCli
      add('OK', 'gate commands', `operator: \`${launcher} run build\` and \`${launcher} run test\``)
    }
    if (pinned) {
      const same = existsSync(join(PKG_ROOT, 'dist', 'kernel.gen.js')) && sha(rt) === sha(join(PKG_ROOT, 'dist', 'kernel.gen.js'))
      const version = runtimeVersion(join(repo.stateDir, 'runtime'))
      const differs = !same ? ' differs from this package' : version !== VERSION ? ` holds Stopbar ${version ?? 'of an unknown version'}, this package is ${VERSION}` : null
      add(differs ? 'WARN' : 'OK', 'pinned runtime', `${join(repo.stateDir, 'runtime')}${differs ? `${differs}: a human runs \`stopbar upgrade\` to re-pin (state and gates are kept)` : ' (same version and kernel as this package)'}`)
    } else if (cfgOk) add('WARN', 'pinned runtime', 'none: hooks run an unpinned copy (init --no-pin)')
    const others = checkOtherClients(repo, ev.events, add)
    const claudeHas = ['settings.json', 'settings.local.json'].some((n) => { const h = hooksIn(join(repo!.root, '.claude', n)); return h !== null && Object.keys(stopbarCommands(h)).length > 0 })
    // Claude Code hooks named at the last init or upgrade must be there, also when other hooks (now the git hooks by
    // default) exist; without any client hooks, the Claude Code ones are reported as missing (v1.0 output)
    const named = ev.events.filter((e) => (e.source === 'human:init' || e.source === 'human:upgrade') && Array.isArray(e.hooks)).at(-1)?.hooks as unknown[] | undefined
    const wantClaude = !!named?.some((t) => t === 'claude' || t === 'claude-project')
    if (claudeHas || (others.clients === 0 && (others.git === 0 || wantClaude))) checkHooks(repo.root, add)
    checkHooksDisabled(repo.root, add)
    const stateDir = repo.stateDir
    try { withScratchGitEnv(() => dryRun(stateDir, add)) } catch (e) { add('FAIL', 'dry run', String(e)) }
    // the canary starts the installed hook as a process (about a second): only on request, and always with --strict
    if (o.canary === true || o.strict === true) { try { canary(repo, add) } catch (e) { add('FAIL', 'canary', String(e)) } }
    else add('SKIP', 'canary', 'skipped, run with --canary (or --strict)')
  }
  const fails = checks.filter((c) => c.status === 'FAIL').length, warns = checks.filter((c) => c.status === 'WARN').length
  const strictFail = o.strict === true && warns > 0
  const ok = fails === 0 && !strictFail
  // canary in --json: "skipped" (not asked for), "ok" (every canary check OK) or "fail"; absent without a repository
  const cs = checks.filter((c) => c.name === 'canary')
  const canaryStatus = !cs.length ? undefined : cs.every((c) => c.status === 'SKIP') ? 'skipped' : cs.every((c) => c.status === 'OK') ? 'ok' : 'fail'
  const msg = o.json ? JSON.stringify({version: VERSION, ok, fails, warns, ...(o.strict ? {strict: true} : {}), ...(canaryStatus ? {canary: canaryStatus} : {}), checks}, null, 1)
    : [`stopbar doctor (Stopbar ${VERSION})${o.strict ? ' --strict' : ''}`, ...checks.map((c) => `[${c.status.padEnd(4)}] ${c.name.padEnd(18)} ${c.detail}`),
      `RESULT: ${fails ? `FAIL (${fails} problem(s), ${warns} warning(s))` : strictFail ? `FAIL (strict: ${warns} warning(s))` : `OK (${warns} warning(s))`}`].join('\n')
  return {code: ok ? 0 : 1, msg}
}
