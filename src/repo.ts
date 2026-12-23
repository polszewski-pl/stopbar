// Repository discovery without spawning git, the git runner, and the content hash of the working tree.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync, type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, isAbsolute, join, resolve} from 'node:path'

export class FailClosed extends Error {
  fix: string
  constructor(message: string, fix = '') { super(message); this.fix = fix }
}

export type Repo = {root: string; gitDir: string; stateDir: string}

/** A Git Bash style path /c/x on Windows means C:/x; any other path is returned as it is. */
export const nativePath = (p: string) => (process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/') : p)

/** Is `dir` the working tree root `root`? Both sides go through the same function: a Git Bash path read as a Windows
 *  path, symbolic links and Windows short names resolved (realpathSync.native), case ignored on Windows. A directory
 *  that does not exist is not the root. No git process (since 1.3.0). */
export function isRepoRoot(root: string, dir: string): boolean {
  const real = (p: string) => { const r = realpathSync.native(resolve(nativePath(p))); return process.platform === 'win32' ? r.toLowerCase() : r }
  try { return real(root) === real(dir) } catch { return false }
}

/** Does `dir` write the root `root` the same way, or the way the file system spells it? Text only, so that no other name of
 *  the directory counts: Node and Git Bash disagree about `repo.`, `repo::$INDEX_ALLOCATION` and letters that differ only
 *  outside ASCII. On Windows the separator and the case of ASCII letters are free (since 1.8.1). */
export function namesRoot(root: string, dir: string): boolean {
  const win = process.platform === 'win32'
  const text = (p: string) => {
    const s = win ? nativePath(p).replace(/\\/g, '/').replace(/[A-Z]/g, (c) => c.toLowerCase()) : p
    return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s
  }
  try { return [root, realpathSync.native(root)].some((r) => text(r) === text(dir)) } catch { return false }
}

/** Walks up from `cwd` to the first directory with `.git` (a directory, or a file `gitdir: ...` for worktrees and
 *  submodules). Pure file system: no git process in PreToolUse. */
export function findRepo(cwd: string): Repo {
  cwd = nativePath(cwd)
  let dir = resolve(cwd)
  for (;;) {
    const dotGit = join(dir, '.git')
    let st
    try { st = statSync(dotGit) } catch { st = undefined }
    if (st?.isDirectory()) return {root: dir, gitDir: dotGit, stateDir: join(dotGit, 'stopbar')}
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))
      if (!m) throw new FailClosed(`${dotGit} is not a valid gitdir file`)
      const gd = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1])
      return {root: dir, gitDir: gd, stateDir: join(gd, 'stopbar')}
    }
    const up = dirname(dir)
    if (up === dir) throw new FailClosed(`not inside a git repository: ${cwd}`, 'run Claude Code inside a git repository, or run `git init` and `stopbar init`')
    dir = up
  }
}

// ---------------------------------------------------------------- core.hooksPath without a git process
/** The git common dir: `<gitDir>/commondir` (a worktree) names it, relative to gitDir; else gitDir itself. */
function commonDirOf(r: Repo): string {
  try {
    const rel = readFileSync(join(r.gitDir, 'commondir'), 'utf8').trim()
    if (rel) return isAbsolute(rel) ? rel : resolve(r.gitDir, rel)
  } catch { /* no commondir: not a linked worktree */ }
  return r.gitDir
}

/** The value of one line `key = value` of a git config file: quotes removed, the escapes \" \\ \t \n \b read, an
 *  inline comment (# or ; outside quotes) dropped, spaces around the value trimmed. A key with no `=` is boolean true. */
function configLineValue(rest: string): string {
  let out = '', q = false, pend = ''
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]
    if (c === '\\' && i + 1 < rest.length) { const n = rest[++i]; out += pend + ({t: '\t', n: '\n', b: '\b'}[n] ?? n); pend = ''; continue }
    if (c === '"') { q = !q; out += pend; pend = ''; continue }
    if (!q && (c === '#' || c === ';')) break
    if (!q && (c === ' ' || c === '\t')) { if (out) pend += c; continue }
    out += pend + c; pend = ''
  }
  return out
}

/** The last `[core] hooksPath` value of a git config file, or undefined. Section and key names are case-insensitive;
 *  `[core "x"]` is another section. Include files are not followed (a known limit, SECURITY.md). */
export function configHooksPath(text: string): string | undefined {
  return configValues(text, 'core', 'hookspath').at(-1)
}

/** Every value of `key` in section `section` (no subsection) of a git config text, in file order. */
function configValues(text: string, section: string, key: string): string[] {
  const out: string[] = []
  let inSec = false
  for (let line of text.split(/\r?\n/)) {
    line = line.trim()
    const sec = /^\[\s*([A-Za-z0-9.-]+)(\s+"(?:[^"\\]|\\.)*")?\s*\]\s*/.exec(line)
    if (sec) { inSec = sec[1].toLowerCase() === section && !sec[2]; line = line.slice(sec[0].length) }
    if (!inSec || !line || line.startsWith('#') || line.startsWith(';')) continue
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/.exec(line)
    if (kv && kv[1].toLowerCase() === key) out.push(kv[2] === undefined ? 'true' : configLineValue(kv[2]))
  }
  return out
}

export type HooksPath = {raw: string; dir: string}
/** `core.hooksPath` read from the files: `<common-dir>/config`, then `<gitDir>/config.worktree` (wins when set). A
 *  relative value is relative to the working tree root (as git runs the hooks), `~/` is the home directory. Null when
 *  unset, empty, or when it names the default <common-dir>/hooks. Pure file system: no git process in PreToolUse. */
export function readHooksPath(r: Repo): HooksPath | null {
  const common = commonDirOf(r)
  let raw: string | undefined
  for (const f of [join(common, 'config'), join(r.gitDir, 'config.worktree')]) {
    let text: string
    try { text = readFileSync(f, 'utf8') } catch { continue }
    const v = configHooksPath(text)
    if (v !== undefined) raw = v
  }
  if (!raw) return null
  const expanded = raw === '~' || raw.startsWith('~/') ? join(homedir(), raw.slice(1)) : raw
  const dir = isAbsolute(expanded) ? resolve(expanded) : resolve(r.root, expanded)
  const def = resolve(common, 'hooks')
  const same = process.platform === 'win32' ? dir.toLowerCase() === def.toLowerCase() : dir === def
  return same ? null : {raw, dir}
}

export let gitCalls = 0
export function git(cwd: string, args: string[], env?: Record<string, string>, input?: string): string {
  gitCalls++
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', input, maxBuffer: 256 << 20, windowsHide: true,
    env: env ? {...process.env, ...env} : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  }).replace(/\r?\n$/, '')
}

export function headTree(root: string): string | null {
  try { return git(root, ['rev-parse', '-q', '--verify', 'HEAD^{tree}']) } catch { return null }
}

// ---------------------------------------------------------------- working-tree snapshot
// A private index in the state dir, refreshed by one `git add -A` (it re-hashes only files whose stat data changed, sees
// edits, deletions and untracked non-ignored files, and ignores the user's staging area). The snapshot id is a sha256 over
// the index entries (mode, object id, path): equal ids = equal tree content. Comparing and diffing happen here, by reading
// the index file, so a hook needs one git process instead of three (on Windows each costs 50-70 ms).
// Since 1.3.0 a snapshot with no change needs no git process at all: see the fast path below `snapshot`.
export type Entries = Map<string, string> // path -> "<mode> <oid>"
export type Snap = {id: string; entries: Entries}
const GIT_FLAGS = ['-c', 'core.splitIndex=false', '-c', 'index.sparse=false', '-c', 'index.version=2', '-c', 'core.fsmonitor=false']
const idx = (r: Repo) => ({live: join(r.stateDir, 'snapshot.index'), counted: join(r.stateDir, 'snapshot.counted.index'), watch: join(r.stateDir, 'snapshot.watch.json')})

/** The stat data git stored for an index entry (32-bit fields as in the file), and whether the entry carries a flag that
 *  changes how `git add -A` treats it (assume-unchanged, skip-worktree, intent-to-add). */
export type IndexStat = {ctS: number; ctN: number; mtS: number; mtN: number; dev: number; ino: number; mode: number; uid: number; gid: number; size: number; special: boolean}

/** Parses a git index file (versions 2, 3, 4; SHA-1 or SHA-256 object ids). Throws on anything it does not understand,
 *  including a checksum mismatch, so a damaged or unusual index is rebuilt instead of misread. With `stats`, also
 *  collects the stat data of every entry. */
export function parseIndex(buf: Buffer, stats?: Map<string, IndexStat>): Entries {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'DIRC') throw new Error('not a git index')
  const version = buf.readUInt32BE(4), count = buf.readUInt32BE(8)
  if (version < 2 || version > 4) throw new Error(`index version ${version}`)
  let hashLen = 0
  for (const [len, algo] of [[20, 'sha1'], [32, 'sha256']] as const) {
    if (buf.length > 12 + len && createHash(algo).update(buf.subarray(0, buf.length - len)).digest().equals(buf.subarray(buf.length - len))) { hashLen = len; break }
  }
  if (!hashLen) throw new Error('index checksum mismatch')
  const out: Entries = new Map()
  let pos = 12, prev = ''
  for (let i = 0; i < count; i++) {
    const start = pos
    const mode = buf.readUInt32BE(pos + 24)
    const oid = buf.toString('hex', pos + 40, pos + 40 + hashLen)
    const flags = buf.readUInt16BE(pos + 40 + hashLen)
    pos += 40 + hashLen + 2
    if (flags & 0x4000) { if (version < 3) throw new Error('extended flag in index v2'); pos += 2 }
    if ((flags >> 12) & 3) throw new Error('unmerged entry in the private index')
    let path: string
    if (version === 4) {
      let n = 0, b
      do { b = buf[pos++]; n = (n << 7) | (b & 0x7f); if (b & 0x80) n++ } while (b & 0x80)
      const end = buf.indexOf(0, pos)
      if (end < 0 || n > Buffer.byteLength(prev)) throw new Error('bad v4 path')
      const pb = Buffer.from(prev)
      path = Buffer.concat([pb.subarray(0, pb.length - n), buf.subarray(pos, end)]).toString('utf8')
      pos = end + 1
    } else {
      const end = buf.indexOf(0, pos)
      if (end < 0) throw new Error('bad path')
      path = buf.toString('utf8', pos, end)
      pos = start + ((end - start + 8) & ~7)
    }
    if (pos > buf.length - hashLen) throw new Error('index truncated')
    out.set(path, `${mode.toString(8)} ${oid}`)
    if (stats) {
      const u = (o: number) => buf.readUInt32BE(start + o)
      const special = (flags & 0x8000) !== 0 || ((flags & 0x4000) !== 0 && buf.readUInt16BE(start + 40 + hashLen + 2) !== 0)
      stats.set(path, {ctS: u(0), ctN: u(4), mtS: u(8), mtN: u(12), dev: u(16), ino: u(20), mode, uid: u(28), gid: u(32), size: u(36), special})
    }
    prev = path
  }
  return out
}

export function digest(e: Entries): string {
  const h = createHash('sha256')
  for (const [p, v] of e) h.update(`${v} ${p}\0`)
  return h.digest('hex')
}

/** Refreshes the private index and returns the snapshot. No git process when the watch file proves that nothing
 *  changed since the last refresh (`checkWatch`); else one git process (two the first time, three the first time
 *  with a new environment: `git var GIT_CONFIG_SYSTEM`). `fresh`: always the refresh by git, whatever the watch file
 *  says (the COMMIT decision); the watch is then rewritten for the snapshots after it. */
export function snapshot(r: Repo, opts: {fresh?: boolean} = {}): Snap {
  const {live, watch} = idx(r)
  const env = envKey(r)
  const prev = env === null ? null : readWatch(watch, env)
  if (prev && !opts.fresh) { const s = checkWatch(r, prev); if (s) return s }
  let sys = prev?.sys
  const mark = env === null ? null : startWatch(watch, env, sys)
  // what the watch would record, read before git reads the tree; saveWatch reads it again after git and records it
  // only if nothing changed in between (a change git may or may not have seen)
  let before: Observed | null = null
  if (mark !== null && env !== null) {
    if (sys === undefined) sys = systemConfig(r, watch, env)
    if (sys !== '?') before = observe(r, sys)
  }
  const gitEnv = {GIT_INDEX_FILE: live}
  const fill = () => {
    if (!existsSync(live)) {
      try { git(r.root, [...GIT_FLAGS, 'read-tree', 'HEAD'], gitEnv) } catch { git(r.root, [...GIT_FLAGS, 'read-tree', '--empty'], gitEnv) }
    }
    git(r.root, [...GIT_FLAGS, 'add', '-A'], gitEnv)
    const buf = readFileSync(live), stats = new Map<string, IndexStat>()
    const entries = parseIndex(buf, stats)
    return {id: digest(entries), entries, buf, stats}
  }
  let res
  try { res = fill() } catch {
    // damaged or unusual private index (torn write, other version): rebuild it once, then fail closed
    rmSync(live, {force: true})
    res = fill()
  }
  if (mark !== null && env !== null && sys !== undefined && before) saveWatch(r, env, mark, sys, before, res.buf, res.stats)
  return {id: res.id, entries: res.entries}
}

// ---------------------------------------------------------------- fast path: the watch file
// `git add -A` on the private index changes nothing when (1) every entry's stat data equals what git stored and git
// would not re-read the file, (2) no directory git reads gained, lost, renamed or retyped a name, and (3) the ignore
// rules, the config and the environment are the same. After each refresh, `snapshot.watch.json` records for (2) the
// mtime, ctime and a hash of the sorted names with their types (directory, link, file, other) of every directory of the
// working tree (but the repository's own `.git` and the top-level directories the root .gitignore ignores by a plain
// name) and of every directory on the path of an entry, and for (3) the stat data and a hash of the content of every
// config, exclude and .gitignore file git may read (any case of the name; absent files too), the environment, and the
// index file it belongs to. A later snapshot that finds all of it unchanged reads the index file without a git process
// (it reads every watched directory and file). Names and contents are compared, not only times, because times can be
// set back (on Windows a user process sets both LastWriteTime and ChangeTime, the ctime Node reports). For (1) the
// entries' stat data is all there is, as for git itself. A `.git` below the root (a nested repository, or one that may
// become one) gives no watch.
//
// Changes during the refresh: before `git add -A` runs, the watch file is rewritten as a marker; its mtime M comes from
// the same file-system clock as the working tree. The directories and files of (2) and (3) are read before git and again
// after it; the watch is written only if both reads are equal, so a change git may or may not have seen (a file removed
// or written while git ran) gives no watch. An entry whose mtime is earlier than M was last changed before git read it,
// so an equal stat later means no change since. Anything with a time >= M, an entry with a special flag, a submodule, an
// unknown file type, an include that cannot be read, a watched file over WATCH_MAX_FILE bytes, more than WATCH_MAX_DIRS
// directories or WATCH_MAX_ENTRIES entries, or a state dir on another device than the working tree: no watch, the next
// snapshot runs git. When in doubt, the full refresh.
const IS_WIN = process.platform === 'win32'
const NS = 1_000_000_000n
const WATCH_MAX_DIRS = 1000, WATCH_MAX_ENTRIES = 5000
type Watch = {v: 2; env: string; sys?: string; pending?: true; mark: string; index: {size: string; mtime: string; sum: string}; dirs: [string, string][]; files: [string, string][]}
const WATCH_MAX_FILE = 1 << 20 // a watched file larger than this (bytes): no watch
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 32)
/** Key of a directory: mtime, ctime and a hash of its sorted names, each with its type (a directory replaced by a file of
 *  the same name changes it). */
function dirKey(abs: string, s: {mtimeNs: bigint; ctimeNs: bigint}, ents: Dirent[]): string {
  const type = (d: Dirent) => d.isDirectory() ? 'd' : d.isSymbolicLink() ? 'l' : d.isFile() ? 'f' : lstatSync(join(abs, d.name)).isDirectory() ? 'd' : 'o'
  return `${s.mtimeNs} ${s.ctimeNs} ${hash(ents.map((d) => `${type(d)}${d.name}`).sort().join('\0'))}`
}
/** The entries of a directory with their types. */
const listDir = (abs: string) => readdirSync(abs, {withFileTypes: true})
/** Is a directory key from before the marker (both times earlier than M)? */
const dirBefore = (k: string, mark: bigint) => k.split(' ').slice(0, 2).every((t) => BigInt(t) < mark)

/** The environment that decides what git reads: GIT_* (but the index file, which we set, and the identity), the home and
 *  config locations, PATH (which git, so which system config). Null when a variable points git at another repository,
 *  work tree or extra config: then always the full refresh. */
function envKey(r: Repo): string | null {
  const keep = new Set(['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME', 'PATH', 'PROGRAMDATA'])
  const vals: string[] = []
  for (const [k0, v] of Object.entries(process.env)) {
    const k = IS_WIN ? k0.toUpperCase() : k0
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG)$/.test(k)) return null
    if (k.startsWith('GIT_') ? !/^GIT_(INDEX_FILE$|AUTHOR_|COMMITTER_)/.test(k) : keep.has(k)) vals.push(`${k}=${v}`)
  }
  return createHash('sha256').update(JSON.stringify([process.platform, r.root, r.gitDir, r.stateDir, vals.sort()])).digest('hex')
}

function readWatch(file: string, env: string): Watch | null {
  try {
    const w = JSON.parse(readFileSync(file, 'utf8')) as Watch
    return w && w.v === 2 && w.env === env ? w : null
  } catch { return null }
}

/** Rewrites the watch file as a pending marker (keeping the cached system config path) and returns its mtime, M. */
function startWatch(file: string, env: string, sys: string | undefined): bigint | null {
  try {
    writeFileSync(file, JSON.stringify({v: 2, env, sys, pending: true}))
    return statSync(file, {bigint: true}).mtimeNs
  } catch { return null }
}

/** Key of a file git may read (followed through links): type, size, mtime, ctime, inode and, for a regular file, a hash
 *  of its content; '-' when absent; null when it cannot be told or the file is larger than WATCH_MAX_FILE. */
function fileKey(p: string): string | null {
  try {
    const s = statSync(p, {bigint: true})
    if (s.isFile() && s.size > BigInt(WATCH_MAX_FILE)) return null
    return `${s.isFile() ? 'f' : s.isDirectory() ? 'd' : 'o'} ${s.size} ${s.mtimeNs} ${s.ctimeNs} ${s.ino}${s.isFile() ? ` ${hash(readFileSync(p))}` : ''}`
  } catch (e) {
    const c = (e as {code?: string}).code
    return c === 'ENOENT' || c === 'ENOTDIR' ? '-' : null
  }
}
/** Is a file key from before the marker (mtime and ctime earlier than M)? */
const fileBefore = (k: string, mark: bigint) => { const p = k.split(' '); return BigInt(p[2]) < mark && BigInt(p[3]) < mark }

/** Top-level directory names the root .gitignore ignores by a plain pattern (`name`, `/name`, `name/`, `/name/`). git
 *  never reads below an ignored directory, so the watch skips them. Any negation, or a .gitignore that is not a regular
 *  file (git does not follow a symlinked one), gives no names. */
function topIgnoredDirs(root: string): Set<string> {
  const out = new Set<string>()
  try {
    const p = join(root, '.gitignore')
    if (!lstatSync(p).isFile()) return out
    for (const raw of readFileSync(p, 'utf8').split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.startsWith('!')) return new Set()
      const m = /^\/?([A-Za-z0-9._-]+)\/?$/.exec(line)
      if (m && !/^\.+$/.test(m[1])) out.add(m[1])
    }
  } catch { return new Set() }
  return out
}

/** Every directory of the working tree with its key ('' = the root), and every non-directory named .gitignore in any case
 *  (a file system that ignores case opens `.GitIgnore` for git's `.gitignore`). Skips the repository's own `.git` and the
 *  top-level ignored directories. Null for a `.git` (any case, file or directory) below the root: git decides from its
 *  content whether that is a nested repository (a gitlink), and the watch does not follow it. Null above
 *  WATCH_MAX_DIRS or on anything unexpected. */
function walkTree(root: string): {dirs: [string, string][]; gitignores: string[]} | null {
  const skip = topIgnoredDirs(root)
  const dirs: [string, string][] = [], gitignores: string[] = []
  const stack = ['']
  while (stack.length) {
    const rel = stack.pop()!, abs = rel ? join(root, rel) : root
    const st = lstatSync(abs, {bigint: true})
    if (!st.isDirectory()) return null
    const ents = listDir(abs)
    if (dirs.push([rel, dirKey(abs, st, ents)]) > WATCH_MAX_DIRS) return null
    for (const d of ents) {
      const lower = d.name.toLowerCase()
      if (lower === '.git') { if (rel === '' && d.name === '.git') continue; return null }
      const sub = rel ? `${rel}/${d.name}` : d.name
      // an unknown entry type (some file systems): ask lstat
      const isDir = d.isDirectory() || (!d.isFile() && !d.isSymbolicLink() && lstatSync(join(abs, d.name)).isDirectory())
      if (isDir) { if (!(rel === '' && skip.has(d.name))) stack.push(sub) } else if (lower === '.gitignore') gitignores.push(join(abs, d.name))
    }
  }
  return {dirs, gitignores}
}

/** A config path value as git reads it, for every home candidate (git for Windows picks one of them); null for forms
 *  this does not follow (`~user/`, `%(prefix)/`). */
function configPaths(v: string, base: string, homes: string[]): string[] | null {
  if (v.startsWith('%(') || (v.startsWith('~') && v !== '~' && !v.startsWith('~/'))) return null
  if (v === '~' || v.startsWith('~/')) return homes.map((h) => join(h, v.slice(1)))
  return [resolve(base, v)]
}

/** The files git may read for `git add -A` besides the working tree: config files (system, global, repository,
 *  worktree, and what they include), the exclude files (info/exclude, core.excludesFile, the default
 *  ~/.config/git/ignore), info/sparse-checkout and the .gitignore files. Null when the system config path is unknown,
 *  an include cannot be followed, or a value is too unusual to follow. */
function watchedFiles(r: Repo, gitignores: string[], sys: string): string[] | null {
  const e = process.env, common = commonDirOf(r)
  const homes = [...new Set([e.HOME, e.USERPROFILE, e.HOMEDRIVE && e.HOMEPATH ? e.HOMEDRIVE + e.HOMEPATH : undefined, homedir()].filter((h): h is string => !!h))]
  const cfgHomes = [...(e.XDG_CONFIG_HOME ? [e.XDG_CONFIG_HOME] : []), ...homes.map((h) => join(h, '.config'))]
  const configs = [join(common, 'config'), join(r.gitDir, 'config.worktree')]
  if (e.GIT_CONFIG_GLOBAL !== undefined) { if (e.GIT_CONFIG_GLOBAL) configs.push(e.GIT_CONFIG_GLOBAL) } else configs.push(...homes.map((h) => join(h, '.gitconfig')), ...cfgHomes.map((d) => join(d, 'git', 'config')))
  if (!e.GIT_CONFIG_NOSYSTEM) {
    if (sys) configs.push(sys)
    if (IS_WIN && e.PROGRAMDATA) configs.push(join(e.PROGRAMDATA, 'Git', 'config'))
  }
  const files = [join(common, 'info', 'exclude'), join(r.gitDir, 'info', 'sparse-checkout'), join(common, 'info', 'sparse-checkout'), ...cfgHomes.map((d) => join(d, 'git', 'ignore')), ...gitignores]
  const seen = new Set<string>()
  for (let i = 0; i < configs.length; i++) {
    const f = resolve(configs[i])
    if (seen.has(f)) continue
    seen.add(f)
    if (seen.size > 50) return null
    let text: string
    try { text = readFileSync(f, 'utf8') } catch (err) { if ((err as {code?: string}).code === 'ENOENT') continue; return null }
    if (/\\\r?$/m.test(text)) return null // a value continued on the next line: not parsed here
    for (const v of configValues(text, 'core', 'excludesfile')) { const ps = configPaths(v, r.root, homes); if (!ps) return null; files.push(...ps) }
    // [include] path and [includeIf "..."] path: followed whatever the condition; onbranch: depends on HEAD
    if (/^\s*\[\s*includeif\s+"onbranch:/im.test(text)) files.push(join(r.gitDir, 'HEAD'))
    for (const m of text.matchAll(/^\s*\[\s*include(?:if\s+"(?:[^"\\]|\\.)*")?\s*\]/gim)) {
      const rest = text.slice(m.index! + m[0].length).split(/^\s*\[/m)[0]
      for (const pv of configValues(`[x]\n${rest}`, 'x', 'path')) { const ps = configPaths(pv, dirname(f), homes); if (!ps) return null; configs.push(...ps) }
    }
  }
  return [...seen, ...files]
}

/** The system config path, once per environment, kept in the pending marker ('?' = git cannot tell: no fast path, and
 *  no second attempt). */
function systemConfig(r: Repo, watch: string, env: string): string {
  let sys: string
  if (process.env.GIT_CONFIG_SYSTEM !== undefined) sys = process.env.GIT_CONFIG_SYSTEM
  else if (process.env.GIT_CONFIG_NOSYSTEM) sys = ''
  else { try { sys = git(r.root, ['var', 'GIT_CONFIG_SYSTEM']).split('\n')[0].trim() || '?' } catch { sys = '?' } }
  try { writeFileSync(watch, JSON.stringify({v: 2, env, sys, pending: true})) } catch { /* asked again next time */ }
  return sys
}

/** What the watch records for (2) and (3): the directories of the working tree and the files git may read, each with its
 *  key. Null when the watch cannot be made. */
type Observed = {dirs: [string, string][]; files: [string, string][]}
function observe(r: Repo, sys: string): Observed | null {
  try {
    const walk = walkTree(r.root)
    if (!walk) return null
    const list = watchedFiles(r, walk.gitignores, sys)
    if (!list) return null
    const files: [string, string][] = []
    for (const f of list) { const k = fileKey(f); if (k === null) return null; files.push([f, k]) }
    return {dirs: walk.dirs, files}
  } catch { return null }
}

/** Records the watch for the index just written (see above) if what it records is what `before` read before git ran;
 *  leaves the pending marker (no fast path) when anything changed or is uncertain. */
function saveWatch(r: Repo, env: string, mark: bigint, sys: string, before: Observed, buf: Buffer, stats: Map<string, IndexStat>) {
  try {
    if (stats.size > WATCH_MAX_ENTRIES) return
    for (const s of stats.values()) if (s.special || (s.mode >>> 12 !== 0o10 && s.mode >>> 12 !== 0o12)) return
    if (statSync(r.stateDir).dev !== statSync(r.root).dev) return
    const ist = statSync(idx(r).live, {bigint: true})
    if (ist.size !== BigInt(buf.length)) return
    const after = observe(r, sys)
    if (!after || JSON.stringify(after) !== JSON.stringify(before)) return
    // every directory on the path of an entry that the walk skipped (under an ignored top-level directory): it must be
    // a plain directory (git drops an entry behind a link) without a `.git`, and is watched like the others
    const dirs = [...after.dirs], known = new Set(dirs.map(([d]) => d))
    for (const p of stats.keys()) {
      for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) {
        const d = p.slice(0, i), abs = join(r.root, d)
        if (known.has(d)) break
        known.add(d)
        const st = lstatSync(abs, {bigint: true})
        if (!st.isDirectory() || existsSync(join(abs, '.git')) || dirs.push([d, dirKey(abs, st, listDir(abs))]) > WATCH_MAX_DIRS) return
      }
    }
    if (dirs.some(([, k]) => !dirBefore(k, mark))) return
    if (after.files.some(([, k]) => k !== '-' && !fileBefore(k, mark))) return
    const w: Watch = {v: 2, env, sys, mark: String(mark), index: {size: String(ist.size), mtime: String(ist.mtimeNs), sum: buf.subarray(Math.max(0, buf.length - 32)).toString('hex')}, dirs, files: after.files}
    writeFileSync(idx(r).watch, JSON.stringify(w))
  } catch { /* the pending marker stays: the next snapshot runs git */ }
}

/** Is the entry unchanged in a way `git add -A` would also see as unchanged? Its stat data equals what git stored
 *  (mtime, ctime (Windows: creation time, as git for Windows stores it), size; elsewhere also inode, device, owner
 *  and the executable bit) and its mtime is earlier than the marker M. */
function entryClean(root: string, p: string, s: IndexStat, mark: bigint): boolean {
  const type = s.mode >>> 12
  if (s.special || (type !== 0o10 && type !== 0o12)) return false
  let st
  try { st = lstatSync(join(root, p), {bigint: true}) } catch { return false }
  if (type === 0o10 ? !st.isFile() : !st.isSymbolicLink()) return false
  const mt = BigInt(s.mtS) * NS + BigInt(s.mtN)
  if (st.mtimeNs !== mt || mt >= mark) return false
  if ((IS_WIN ? st.birthtimeNs : st.ctimeNs) !== BigInt(s.ctS) * NS + BigInt(s.ctN)) return false
  const lo = (v: bigint) => Number(v & 0xffffffffn)
  if (lo(st.size) !== s.size) return false
  if (!IS_WIN && (lo(st.ino) !== s.ino || lo(st.dev) !== s.dev || lo(st.uid) !== s.uid || lo(st.gid) !== s.gid ||
    (type === 0o10 && ((Number(st.mode) ^ s.mode) & 0o100) !== 0))) return false
  return true
}

/** The snapshot read from the index file, if the watch proves `git add -A` would leave it as it is; else null. */
function checkWatch(r: Repo, w: Watch): Snap | null {
  if (w.pending) return null
  try {
    const live = idx(r).live
    const ist = statSync(live, {bigint: true})
    if (String(ist.size) !== w.index.size || String(ist.mtimeNs) !== w.index.mtime) return null
    for (const [f, k] of w.files) if (fileKey(f) !== k) return null
    for (const [rel, mt] of w.dirs) {
      const abs = rel ? join(r.root, rel) : r.root, s = lstatSync(abs, {bigint: true})
      if (!s.isDirectory() || dirKey(abs, s, listDir(abs)) !== mt) return null
    }
    const buf = readFileSync(live)
    if (buf.subarray(Math.max(0, buf.length - 32)).toString('hex') !== w.index.sum) return null
    const stats = new Map<string, IndexStat>(), entries = parseIndex(buf, stats)
    const mark = BigInt(w.mark)
    for (const [p, s] of stats) if (!entryClean(r.root, p, s, mark)) return null
    return {id: digest(entries), entries}
  } catch { return null }
}

/** The entries of the last snapshot the kernel counted, if the saved copy still matches its id. */
export function countedEntries(r: Repo, id: string): Entries | null {
  try {
    const e = parseIndex(readFileSync(idx(r).counted))
    return digest(e) === id ? e : null
  } catch { return null }
}
export function markCounted(r: Repo) { copyFileSync(idx(r).live, idx(r).counted) }
export function forgetSnapshots(r: Repo) { for (const f of Object.values(idx(r))) rmSync(f, {force: true}) }

export function diffEntries(a: Entries, b: Entries): {status: string; path: string}[] {
  const out: {status: string; path: string}[] = []
  for (const [p, v] of b) { const old = a.get(p); if (old === undefined) out.push({status: 'A', path: p}); else if (old !== v) out.push({status: 'M', path: p}) }
  for (const p of a.keys()) if (!b.has(p)) out.push({status: 'D', path: p})
  return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
}

const refFailed = (ref: string) => new FailClosed(`baseRef ${JSON.stringify(ref)} could not be resolved in git`,
  'a human restores the ref or runs `stopbar init --force ... --base-ref <ref>`')

/** The entries of a reference tree. `headWithoutCommit` (since 1.3.0): HEAD did not resolve although the repository has
 *  a commit (a branch from `git checkout --orphan`), so the empty listing does not mean that a path is new. */
export type RefEntries = Entries & {headWithoutCommit?: true}

/** Does the repository have any commit, on a ref, in a reflog or as the HEAD of another worktree? One git process; an
 *  error counts as yes. */
function hasCommit(root: string): boolean {
  try { return git(root, ['rev-list', '-n', '1', '--all', '--reflog']).trim() !== '' } catch { return true }
}

/** `git ls-tree -r` of `ref` as entries (path -> "<mode> <oid>", leading zeros of the mode dropped as in the index).
 *  `paths` limits the listing (literal pathspecs); null lists the whole tree. One git process.
 *  A ref that does not resolve: HEAD in a repository without a commit = empty tree; HEAD without a commit in a repository
 *  with one = empty tree marked headWithoutCommit (a second git process, on this path only); any other ref fails closed. */
export function lsTree(root: string, ref: string, paths: string[] | null): RefEntries {
  const out: RefEntries = new Map()
  let raw: string
  try {
    raw = git(root, ['--literal-pathspecs', '-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', '--full-tree', ref, ...(paths ? ['--', ...paths] : [])])
  } catch {
    if (ref !== 'HEAD') throw refFailed(ref)
    if (hasCommit(root)) out.headWithoutCommit = true
    return out
  }
  for (const rec of raw.split('\0')) {
    const m = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(rec)
    if (m) out.set(m[3], `${m[1].replace(/^0+/, '')} ${m[2]}`)
  }
  return out
}

/** The entries of `paths` in `ref` (path -> "<mode> <oid>"; a path missing from the map is not in `ref`).
 *  One git process, called only when test files or test config changed. Non-HEAD ref that does not resolve: FailClosed. */
export function refEntries(root: string, ref: string, paths: string[]): RefEntries {
  return paths.length ? lsTree(root, ref, paths) : new Map()
}

/** The blob id of an entry "<mode> <oid>" (the mode is ignored: on Windows the file mode is not reliable). */
export const oidOf = (v: string | undefined) => v?.split(' ')[1]

/** The current snapshot against `ref` (one git process). Non-HEAD ref that does not resolve: FailClosed. */
export function changesSinceRef(r: Repo, ref: string, now: Entries): {status: string; path: string}[] {
  return diffEntries(lsTree(r.root, ref, null), now)
}

/** Fallback diff when the counted copy is gone: the current snapshot against HEAD (one git process). */
export const changesSinceHead = (r: Repo, now: Entries) => changesSinceRef(r, 'HEAD', now)

/** Does the current private index differ from HEAD? (one git process; no HEAD = differs unless empty) */
export function differsFromHead(r: Repo, now: Entries): boolean {
  try {
    git(r.root, ['diff-index', '--cached', '--quiet', 'HEAD', '--'], {GIT_INDEX_FILE: idx(r).live})
    return false
  } catch (e) {
    if ((e as {status?: number}).status === 1) return true
    return now.size > 0 || headTree(r.root) !== null
  }
}

/** Does `ref` resolve to a git tree? */
export function hasRefTree(root: string, ref: string): boolean {
  try { git(root, ['rev-parse', '-q', '--verify', `${ref}^{tree}`]); return true } catch { return false }
}

/** Which of `paths` exist in `ref` (one git process, only when test files changed).
 *  For an explicit non-HEAD ref, fails closed if the ref cannot be resolved so existing tests are never treated as new. */
export function inRef(root: string, ref: string, paths: string[]): Set<string> {
  if (!paths.length) return new Set()
  try {
    const out = git(root, ['--literal-pathspecs', '-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', ref, '--', ...paths])
    return new Set(out.split('\0').filter(Boolean))
  } catch {
    if (ref === 'HEAD') return new Set()
    throw refFailed(ref)
  }
}

/** Which of `paths` exist in HEAD (one git process, only when test files changed). */
export const inHead = (root: string, paths: string[]) => inRef(root, 'HEAD', paths)
