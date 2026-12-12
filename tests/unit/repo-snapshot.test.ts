// The working-tree snapshot (src/repo.ts) since 1.3.0: a snapshot with no change since the last refresh starts no git
// process (the watch file), and every snapshot equals what the implementation before 1.3.0 (commit 4545dff, reproduced
// below as `oldSnapshot`) returns for the same tree. Edge cases: a change no hook reported, deletion, mode change,
// ignored files and .gitignore / info/exclude / core.excludesFile changes, a new HEAD after commit and checkout, a
// missing or damaged private index or watch file, a repository without a commit, and racy changes (same size and mtime).
import assert from 'node:assert/strict'
import cp, {execFileSync} from 'node:child_process'
import fs, {chmodSync, type Dirent, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, join, relative, resolve, sep} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'
import {createHash} from 'node:crypto'
import {changesSinceRef, differsFromHead, digest, type Entries, findRepo, forgetSnapshots, gitCalls, parseIndex, type Repo, snapshot} from '../../dist/repo.js'

// A parent process can inject git config with GIT_CONFIG_COUNT. envKey() in src/repo.ts then
// refuses the watch and every later snapshot runs git, so the fast-path assertions below would fail
// for a reason that is not a tree change. Drop those variables for this file. The test that injects
// core.quotePath sets them itself.
for (const key of Object.keys(process.env)) {
  if (key === 'GIT_CONFIG' || key === 'GIT_CONFIG_COUNT' || key === 'GIT_CONFIG_PARAMETERS' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key]
}

const TMP = tempDir('unit-repo-snapshot')
after(() => removeDir(TMP))
const ID = ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false']
const g = (cwd: string, ...a: string[]) => execFileSync('git', [...ID, ...a], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})

// ---------------------------------------------------------------- the implementation before 1.3.0 (4545dff)
const GIT_FLAGS = ['-c', 'core.splitIndex=false', '-c', 'index.sparse=false', '-c', 'index.version=2', '-c', 'core.fsmonitor=false']
/** Entries of an index file (parseIndex is unchanged since 4545dff and checked against git ls-files in core.test.ts). */
const indexEntries = (index: string): Entries => parseIndex(readFileSync(index))
/** Blob id of a file as git hashes it (the tests write LF-only text, which no conversion changes). */
const blobId = (file: string) => { const b = readFileSync(file); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex') }
/** Waits until the file-system clock has moved on, as it has when a hook process starts after a tool wrote a file. */
const settle = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
/** `snapshot` of 4545dff with its own private index in `stateDir`: `read-tree HEAD` (or `--empty`) the first time, then
 *  `git add -A`; a damaged index is removed and rebuilt once. */
function oldSnapshot(root: string, stateDir: string): {id: string; entries: Entries} {
  const live = join(stateDir, 'snapshot.index')
  const run = (...a: string[]) => execFileSync('git', [...GIT_FLAGS, ...a], {cwd: root, env: {...process.env, GIT_INDEX_FILE: live}, stdio: ['ignore', 'pipe', 'pipe']})
  const fill = () => {
    if (!existsSync(live)) { try { run('read-tree', 'HEAD') } catch { run('read-tree', '--empty') } }
    run('add', '-A')
    const entries = indexEntries(live)
    return {id: digest(entries), entries}
  }
  try { return fill() } catch { rmSync(live, {force: true}); return fill() }
}
/** `differsFromHead` of 4545dff on the old private index. */
function oldDiffers(root: string, stateDir: string, now: Entries): boolean {
  try {
    execFileSync('git', ['diff-index', '--cached', '--quiet', 'HEAD', '--'], {cwd: root, env: {...process.env, GIT_INDEX_FILE: join(stateDir, 'snapshot.index')}, stdio: 'ignore'})
    return false
  } catch (e) {
    if ((e as {status?: number}).status === 1) return true
    let head = true
    try { execFileSync('git', ['rev-parse', '-q', '--verify', 'HEAD^{tree}'], {cwd: root, stdio: 'ignore'}) } catch { head = false }
    return now.size > 0 || head
  }
}

// ---------------------------------------------------------------- harness
type CheckOptions = {fast?: boolean; head?: boolean; sameIndex?: boolean}
type H = {d: string; r: Repo; old: string; snap: () => {id: string; entries: Entries; calls: number}; check: (what: string, opts?: CheckOptions) => {id: string; entries: Entries; calls: number}}
/** Git uses the index file's mtime to decide whether to re-read a file. A hard link preserves its exact time and bytes.
 *  Each Git invocation locks and replaces its own pathname, so updating the reference index leaves the live index alone. */
function linkIndexInput(live: string, reference: string): bigint {
  rmSync(reference, {force: true})
  linkSync(live, reference)
  const mtime = statSync(live, {bigint: true}).mtimeNs
  assert.equal(statSync(reference, {bigint: true}).mtimeNs, mtime, 'both input indexes have the same timestamp')
  return mtime
}
/** A repository with `files`, optionally committed. `check(what)` compares the new snapshot with the old
 *  implementation (own private index, starting at the live input for `sameIndex`); after a fast-path snapshot also with `git add -A` run on a copy of the new
 *  private index (the fast path must not skip a change git would record); with `head` also `differsFromHead` with
 *  the old one. Then a second snapshot without a change must start no git process (unless `fast: false`) and give the
 *  same result. */
function harness(name: string, files: Record<string, string>, commit = true): H {
  const d = join(TMP, name)
  mkdirSync(d, {recursive: true})
  g(d, 'init', '-q', '-b', 'main')
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(d, p, '..'), {recursive: true}); writeFileSync(join(d, p), c) }
  if (commit) { g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base') }
  const r = findRepo(d)
  mkdirSync(r.stateDir, {recursive: true})
  const old = join(r.gitDir, 'old-snapshot')
  mkdirSync(old, {recursive: true})
  const snap = () => { const c0 = gitCalls; const s = snapshot(r); return {...s, calls: gitCalls - c0} }
  const check = (what: string, opts: CheckOptions = {}) => {
    settle()
    const inputMtime = opts.sameIndex ? linkIndexInput(join(r.stateDir, 'snapshot.index'), join(old, 'snapshot.index')) : undefined
    const n = snap()
    const o = oldSnapshot(d, old)
    const comparison = inputMtime === undefined ? what : `${what} (index mtimeNs=${inputMtime}, Git calls=${n.calls}, snapshot=${n.id}, reference=${o.id})`
    assert.deepEqual([...n.entries], [...o.entries], `${comparison}: entries equal the old implementation`)
    assert.equal(n.id, o.id, `${what}: id equals the old implementation`)
    if (n.calls === 0) assertNoGitChange(d, r, n.entries, what)
    if (opts.head) assert.equal(differsFromHead(r, n.entries), oldDiffers(d, old, o.entries), `${what}: differsFromHead equals the old implementation`)
    const again = snap()
    assert.equal(again.id, n.id, `${what}: a second snapshot without a change gives the same id`)
    assert.deepEqual([...again.entries], [...n.entries], `${what}: and the same entries`)
    if (opts.fast !== false) assert.equal(again.calls, 0, `${what}: the second snapshot starts no git process`)
    return n
  }
  return {d, r, old, snap, check}
}
/** `git add -A` on a copy of the private index changes no entry. */
function assertNoGitChange(d: string, r: Repo, entries: Entries, what: string) {
  const copy = join(r.gitDir, 'copy.index')
  linkIndexInput(join(r.stateDir, 'snapshot.index'), copy)
  execFileSync('git', [...GIT_FLAGS, 'add', '-A'], {cwd: d, env: {...process.env, GIT_INDEX_FILE: copy}, stdio: 'ignore'})
  assert.deepEqual([...indexEntries(copy)], [...entries], `${what}: git add -A on the private index changes nothing`)
}
const W = (h: H, p: string, c: string) => { mkdirSync(join(h.d, p, '..'), {recursive: true}); writeFileSync(join(h.d, p), c) }
const BASE = {'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 2\n', 'src/deep/er/c ü.ts': 'c\n', 'tests/a.test.ts': 't\n', 'README.md': 'r\n', '.gitignore': '*.log\nbuild/\n'}

// ---------------------------------------------------------------- tests
test('a snapshot without a change since the last one starts no git process and returns the same snapshot', () => {
  const h = harness('nochange', BASE)
  const first = h.snap()
  assert.ok(first.calls >= 1, 'the first snapshot runs git')
  const second = h.snap()
  assert.equal(second.calls, 0, 'no git process for an unchanged tree')
  assert.equal(second.id, first.id)
  assert.deepEqual([...second.entries], [...first.entries])
  assert.ok(existsSync(join(h.r.stateDir, 'snapshot.watch.json')), 'the watch file is in the state dir')
})

test('snapshot(r, {fresh: true}) always refreshes with git and does not rely on the watch file', () => {
  const h = harness('fresh', BASE)
  h.snap()
  const c0 = gitCalls, f = snapshot(h.r, {fresh: true}), calls = gitCalls - c0
  assert.equal(calls, 1, 'one git process (git add -A) for an unchanged tree')
  const o = oldSnapshot(h.d, h.old)
  assert.equal(f.id, o.id, 'equal to the old implementation')
  // a watch that no longer tells the truth: a new file in a directory whose mtime is set back to the recorded value
  const dir = join(h.d, 'src'), past = new Date(Math.floor(Date.now() / 1000) * 1000 - 7200_000)
  utimesSync(dir, past, past)
  settle(); h.snap(); h.snap() // the watch now records the directory with the past mtime
  W(h, 'src/forged.ts', 'f\n'); utimesSync(dir, past, past)
  settle()
  const c1 = gitCalls, g2 = snapshot(h.r, {fresh: true})
  assert.equal(gitCalls - c1, 1, 'fresh runs git even when the watch matches')
  assert.ok(g2.entries.has('src/forged.ts'), 'and sees the file git sees')
  assert.equal(g2.id, oldSnapshot(h.d, h.old).id, 'equal to the old implementation')
  settle(); assert.equal(h.snap().calls, 0, 'after a fresh snapshot the default snapshot is fast again')
})

test('changes no hook reported: edit, new file, new directory, deletion, rename, file replaced by a directory', () => {
  const h = harness('changes', BASE)
  h.check('initial')
  W(h, 'src/a.ts', 'export const a = 10 // longer\n'); h.check('edit with a new size')
  W(h, 'src/new.ts', 'n\n'); h.check('new file in an existing directory')
  W(h, 'src/x/y/z/new.ts', 'deep\n'); h.check('new file in new directories')
  mkdirSync(join(h.d, 'empty', 'dir'), {recursive: true}); h.check('new empty directories')
  W(h, 'empty/dir/late.ts', 'late\n'); h.check('new file in a directory that was empty')
  rmSync(join(h.d, 'src', 'b.ts')); h.check('deleted file')
  renameSync(join(h.d, 'src', 'new.ts'), join(h.d, 'src', 'renamed.ts')); h.check('renamed file')
  rmSync(join(h.d, 'README.md')); W(h, 'README.md/inner.md', 'i\n'); h.check('file replaced by a directory of the same name')
  rmSync(join(h.d, 'src', 'x'), {recursive: true}); h.check('deleted directory tree')
  W(h, 'src/a.ts', ''); h.check('emptied file')
})

test('a case-only rename matches Git and uses the cache only when the index still matches the file', (t) => {
  const h = harness('case-only', {'README.md': 'base\n'})
  const before = 'src/renamed.ts', after = 'src/Renamed.ts', file = join(h.d, after)
  W(h, before, 'n\n')
  h.check('original spelling')
  renameSync(join(h.d, before), file)
  settle()
  const first = h.snap(), reference = oldSnapshot(h.d, h.old)
  assert.equal(first.calls, 1, 'changed directory spelling requires a full refresh')
  assert.deepEqual([...first.entries], [...reference.entries])
  assert.equal(first.id, reference.id)

  // On a case-insensitive volume Git can retain the original spelling and ctime in its index.
  // Read the reference index after git add -A, independently of the snapshot and its watch.
  const indexInfo = execFileSync('git', ['ls-files', '--debug', '-z', '--', ':(icase,literal)' + before], {
    cwd: h.d, env: {...process.env, GIT_INDEX_FILE: join(h.old, 'snapshot.index')}, encoding: 'utf8',
  }).split('\0')
  assert.equal(indexInfo.length, 2, 'Git reports exactly one index entry for both spellings')
  const [storedPath, fields] = indexInfo
  assert.ok(storedPath === before || storedPath === after)
  const ctime = /^  ctime: (\d+):(\d+)\r?$/m.exec(fields)
  assert.ok(ctime, 'git ls-files --debug reports the ctime of the reference entry')
  assert.deepEqual(readdirSync(join(h.d, 'src')), ['Renamed.ts'])
  const ignoreCase = g(h.d, 'config', '--type=bool', '--default=false', '--get', 'core.ignoreCase').trim() === 'true'
  const st = lstatSync(file, {bigint: true})
  const fileCtime = process.platform === 'win32' ? st.birthtimeNs : st.ctimeNs
  const indexCtime = BigInt(ctime[1]) * 1_000_000_000n + BigInt(ctime[2])
  const alias = existsSync(join(h.d, before))
  const staleCtime = ignoreCase && alias && storedPath === before && indexCtime !== fileCtime
  const watch = JSON.parse(readFileSync(join(h.r.stateDir, 'snapshot.watch.json'), 'utf8'))
  const second = h.snap()
  assert.deepEqual([...second.entries], [...reference.entries])
  assert.equal(second.id, reference.id)
  const detail = `calls=${second.calls}, ignoreCase=${ignoreCase}, alias=${alias}, index=${storedPath}, disk=${after}, ctime(index/file)=${indexCtime}/${fileCtime}, watch=${watch.pending ? 'pending' : watch.mark}`
  assert.equal(second.calls, staleCtime ? 1 : 0, detail)
  t.diagnostic(detail)
  if (second.calls === 0) assertNoGitChange(h.d, h.r, second.entries, 'case-only rename')

  W(h, after, 'different content\n')
  const edited = h.check('content edited after case-only rename')
  const editedPath = edited.entries.has(after) ? after : before
  assert.equal(edited.entries.get(editedPath)?.split(' ')[1], blobId(file))
  assert.notEqual(edited.id, first.id)
})

test('same size and same mtime: the result equals git add -A of the old implementation (racy git)', () => {
  const h = harness('racy', BASE)
  h.check('initial')
  // Metadata-only changes (utimes here, chmod below): the result must equal git add -A everywhere; whether the next
  // snapshot is fast depends on the platform. git keeps the stat data of an entry whose content did not change only if
  // its git version rewrites it (git for Windows 2.56 does), and ctime means the inode change time on Linux and macOS
  // (changed by utimes, chmod and every write) but the creation time in git for Windows. So no count assertion here.
  const META = {fast: process.platform === 'win32' ? undefined : false}
  // an mtime one hour back, exact to the nanosecond (whole milliseconds), so no index sees it as racy
  const f = join(h.d, 'src', 'a.ts'), past = new Date(Math.floor(Date.now() / 1000) * 1000 - 3600_000)
  utimesSync(f, past, past)
  h.check('mtime set one hour back', META)
  writeFileSync(f, 'export const a = 9\n') // same length
  utimesSync(f, past, past)
  h.check('same size, the same mtime', META)
  // git for Windows compares the creation time, which a write does not change: the stat-clean entry stays (stale); on
  // Linux and macOS the write changed ctime, so git reads the file again
  if (process.platform === 'win32') assert.notEqual(h.snap().entries.get('src/a.ts')!.split(' ')[1], blobId(f), 'stale as git add -A leaves it')
  // Restoring a Date loses sub-millisecond precision. Git for Windows can decide whether to re-read this entry
  // using the whole second of the index's mtime. Two separately written indexes can straddle that boundary.
  const g2 = join(h.d, 'src', 'b.ts'), st = statSync(g2)
  writeFileSync(g2, 'export const b = 8\n'); utimesSync(g2, st.atime, st.mtime)
  h.check('same size, mtime set back to the millisecond', {fast: false, sameIndex: true})
  // an mtime in the future (later than the marker): never trusted, git re-reads the file
  const future = new Date(Date.now() + 3600_000)
  writeFileSync(f, 'export const a = 7\n'); utimesSync(f, future, future)
  h.check('mtime in the future', {fast: false})
  writeFileSync(f, 'export const a = 6\n'); utimesSync(f, future, future)
  const n = h.check('same size and the same future mtime', {fast: false})
  assert.equal(n.entries.get('src/a.ts')!.split(' ')[1], blobId(f), 'the new content is in the snapshot')
  // a directory with an mtime in the future: no watch, every snapshot runs git
  const dd = join(h.d, 'src', 'deep'); utimesSync(dd, future, future)
  W(h, 'src/deep/n.ts', 'n\n'); utimesSync(dd, future, future)
  h.check('directory mtime in the future', {fast: false})
  W(h, 'src/deep/m.ts', 'm\n'); utimesSync(dd, future, future)
  h.check('new file in a directory whose mtime stays the same future value', {fast: false})
})

test('a file written right after a snapshot, with the same size, is seen (no stale result from the watch)', () => {
  const h = harness('racy-quick', BASE)
  const f = join(h.d, 'src', 'b.ts')
  for (let i = 0; i < 6; i++) {
    writeFileSync(f, `export const b = ${i % 10}\n`) // same size every time
    const n = h.snap(), o = oldSnapshot(h.d, h.old)
    assert.equal(n.id, o.id, `round ${i}: equals the old implementation`)
    assert.equal(n.entries.get('src/b.ts')!.split(' ')[1], blobId(f), `round ${i}: the current content`)
  }
})

test('mode change (chmod +x): equal to the old implementation', () => {
  const h = harness('mode', BASE)
  h.check('initial')
  const META = {fast: process.platform === 'win32' ? undefined : false} // metadata only: see the racy-git test
  chmodSync(join(h.d, 'src', 'a.ts'), 0o755); h.check('chmod +x', META)
  chmodSync(join(h.d, 'src', 'a.ts'), 0o644); h.check('chmod -x', META)
  chmodSync(join(h.d, 'src', 'b.ts'), 0o444); h.check('read-only', META)
  chmodSync(join(h.d, 'src', 'b.ts'), 0o644)
})

test('ignored files and changed ignore rules: .gitignore, a nested .gitignore, info/exclude, core.excludesFile', () => {
  const h = harness('ignore', {...BASE, 'node_modules/pkg/index.js': 'x\n', '.gitignore': '*.log\nbuild/\nnode_modules\n'})
  h.check('initial')
  W(h, 'debug.log', 'l\n'); h.check('new ignored file')
  W(h, 'build/out/x.js', 'b\n'); h.check('new file in an ignored directory')
  W(h, 'node_modules/pkg/new.js', 'n\n'); h.check('new file in an ignored top-level directory')
  W(h, 'node_modules/other/index.js', 'o\n'); h.check('new directory in an ignored top-level directory')
  W(h, '.gitignore', 'build/\nnode_modules\n'); h.check('.gitignore no longer ignores *.log')
  W(h, '.gitignore', '*.log\n'); h.check('.gitignore no longer ignores build/ and node_modules')
  W(h, '.gitignore', '*.log\nbuild/\nnode_modules\n!node_modules/keep\n'); h.check('.gitignore with a negation')
  W(h, 'src/.gitignore', '*.tmp\n'); W(h, 'src/x.tmp', 't\n'); h.check('nested .gitignore')
  W(h, 'src/.gitignore', ''); h.check('nested .gitignore emptied')
  // a .gitignore that ignores itself: not in the index, still read by git
  W(h, 'tests/.gitignore', '.gitignore\n*.snap\n'); W(h, 'tests/a.snap', 's\n'); h.check('self-ignored nested .gitignore')
  W(h, 'tests/.gitignore', '.gitignore\n'); h.check('self-ignored .gitignore changed')
  const ex = join(h.r.gitDir, 'info', 'exclude')
  mkdirSync(join(ex, '..'), {recursive: true})
  writeFileSync(ex, 'src/a.ts\nsrc/deep/\n'); h.check('info/exclude (a tracked file stays, new files under src/deep/ are ignored)')
  W(h, 'src/deep/new.ts', 'n\n'); h.check('new file under a directory info/exclude ignores')
  writeFileSync(ex, ''); h.check('info/exclude emptied')
  const xf = join(TMP, 'excludes-ignore')
  writeFileSync(xf, '*.md\n'); g(h.d, 'config', 'core.excludesFile', xf); W(h, 'notes.md', 'n\n')
  h.check('core.excludesFile set in the repository config')
  writeFileSync(xf, '*.txt\n'); h.check('core.excludesFile content changed')
  g(h.d, 'config', '--unset', 'core.excludesFile'); h.check('core.excludesFile unset')
})

test('a config include that sets core.excludesFile is followed', () => {
  const h = harness('include', BASE)
  const inc = join(TMP, 'include.cfg'), xf = join(TMP, 'include-ignore')
  writeFileSync(xf, '*.md\n'); writeFileSync(inc, `[core]\n\texcludesFile = ${xf.replace(/\\/g, '/')}\n`)
  g(h.d, 'config', 'include.path', inc)
  h.check('include with core.excludesFile')
  writeFileSync(xf, '*.ts\n'); W(h, 'src/n.ts', 'n\n'); h.check('the included exclude file changed')
  writeFileSync(inc, ''); h.check('the include file emptied')
})

test('new HEAD after commit, checkout and reset: equal to the old implementation', () => {
  const h = harness('head', BASE)
  h.check('initial', {head: true})
  W(h, 'src/c.ts', 'c\n'); h.check('new file', {head: true})
  g(h.d, 'add', '-A'); g(h.d, 'commit', '-qm', 'second'); h.check('after commit', {head: true})
  g(h.d, 'checkout', '-q', '-b', 'side'); W(h, 'src/side.ts', 's\n'); rmSync(join(h.d, 'src', 'a.ts'))
  g(h.d, 'add', '-A'); g(h.d, 'commit', '-qm', 'side'); h.check('commit on a side branch', {head: true})
  g(h.d, 'checkout', '-q', 'main'); h.check('checkout back (files written and removed by git)', {head: true})
  g(h.d, 'reset', '-q', '--hard', 'HEAD~1'); h.check('reset --hard to the parent', {head: true})
  g(h.d, 'checkout', '-q', '--detach', 'side'); h.check('detached HEAD', {head: true})
})

test('missing, damaged or foreign private index and watch file: rebuilt, equal to the old implementation', () => {
  const h = harness('damaged', BASE)
  const sd = h.r.stateDir, live = join(sd, 'snapshot.index'), watch = join(sd, 'snapshot.watch.json')
  h.check('initial')
  rmSync(live); h.check('private index removed')
  writeFileSync(live, 'garbage'); h.check('private index replaced by garbage')
  const b = readFileSync(live); b[b.length - 1] ^= 0xff; writeFileSync(live, b); h.check('private index checksum damaged')
  writeFileSync(watch, '{"v":1,'); h.check('watch file torn')
  rmSync(watch); h.check('watch file removed')
  const w = JSON.parse(readFileSync(watch, 'utf8')); w.mark = String(BigInt(w.mark) + 3_600_000_000_000n); writeFileSync(watch, JSON.stringify(w))
  W(h, 'src/a.ts', 'export const a = 3\n'); h.check('watch file edited (a later marker) and a file changed')
  // the index file from another snapshot state: the watch does not belong to it
  const before = readFileSync(live)
  W(h, 'src/n.ts', 'n\n'); h.snap(); writeFileSync(live, before); h.check('index file put back to an earlier state')
  forgetSnapshots(h.r)
  assert.ok(!existsSync(watch) && !existsSync(live), 'forgetSnapshots removes the private index and the watch file')
  h.check('after forgetSnapshots')
})

test('a repository without a commit: equal to the old implementation, no git process without a change', () => {
  const h = harness('nocommit', BASE, false)
  h.check('no commit yet', {head: true})
  W(h, 'src/n.ts', 'n\n'); h.check('new file, no commit yet', {head: true})
  g(h.d, 'add', '-A'); g(h.d, 'commit', '-qm', 'first'); h.check('first commit', {head: true})
  const e = harness('empty', {}, false)
  e.check('empty repository without a commit', {head: true})
  W(e, 'a.txt', 'a\n'); e.check('first file', {head: true})
})

test('the environment decides: GIT_DIR or GIT_WORK_TREE set means always git; another GIT_CONFIG_GLOBAL is a new watch', () => {
  const h = harness('env', BASE)
  h.check('initial')
  const keep = {...process.env}
  try {
    process.env.GIT_WORK_TREE = h.d
    h.check('GIT_WORK_TREE set', {fast: false})
    assert.ok(h.snap().calls >= 1, 'no fast path with GIT_WORK_TREE')
    delete process.env.GIT_WORK_TREE
    const gc = join(TMP, 'global.cfg'), xf = join(TMP, 'global-ignore')
    writeFileSync(xf, '*.md\n'); writeFileSync(gc, `[core]\n\texcludesFile = ${xf.replace(/\\/g, '/')}\n`)
    process.env.GIT_CONFIG_GLOBAL = gc
    W(h, 'more.md', 'm\n'); h.check('GIT_CONFIG_GLOBAL with core.excludesFile')
    writeFileSync(xf, ''); h.check('the global exclude file emptied')
    writeFileSync(gc, ''); h.check('the global config emptied')
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]
    Object.assign(process.env, keep)
  }
})

test('GIT_CONFIG_COUNT disables the watch even for a display-only key', () => {
  const h = harness('git-config-count', BASE)
  h.check('initial')
  // core.quotePath does not change the index. The watch still must not run: the same channel can
  // inject core.excludesFile, and envKey() does not try to tell those keys apart.
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = 'core.quotePath'
  process.env.GIT_CONFIG_VALUE_0 = 'false'
  try {
    const n = h.snap()
    assert.ok(n.calls >= 1, 'injected git config must not trust the watch file')
    const o = oldSnapshot(h.d, h.old)
    assert.equal(n.id, o.id)
    assert.deepEqual([...n.entries], [...o.entries])
  } finally {
    delete process.env.GIT_CONFIG_COUNT
    delete process.env.GIT_CONFIG_KEY_0
    delete process.env.GIT_CONFIG_VALUE_0
  }
})

test('a .git below the root that git did not take for a repository becomes one: a gitlink, as git add -A gives', () => {
  const h = harness('nested-git', BASE)
  h.check('initial')
  // a directory that holds only an empty .git directory: not a repository yet, so no entry
  mkdirSync(join(h.d, 'sub', '.git'), {recursive: true})
  h.check('an empty .git directory below the root', {fast: false})
  assert.ok(h.snap().calls >= 1, 'the .git directory below the root turns the fast path off')
  // it becomes a repository with a commit (made through --work-tree elsewhere): only sub/.git changes, no directory of
  // the outer tree
  const inner = join(TMP, 'nested-git-inner'); mkdirSync(inner, {recursive: true}); writeFileSync(join(inner, 'f.txt'), 'f\n')
  const sub = (...a: string[]) => g(h.d, `--git-dir=${join(h.d, 'sub', '.git')}`, `--work-tree=${inner}`, ...a)
  sub('init', '-q'); sub('add', '-A'); sub('commit', '-qm', 'inner')
  const n = h.check('the empty .git became a repository', {fast: false})
  assert.match(n.entries.get('sub') ?? '', /^160000 /, 'the outer snapshot holds a gitlink, as git add -A gives it')
})

test('a .git file below the root that points to nowhere, and then to a repository: as git add -A gives', () => {
  // its own repository: no .git directory below the root, so only the .git file can turn the fast path off
  const h = harness('nested-git-file', BASE)
  h.check('initial')
  const target = join(TMP, 'nested-git-target')
  writeFileSync(join(h.d, 'src', '.git'), `gitdir: ${join(target, '.git').replace(/\\/g, '/')}\n`)
  h.check('a gitdir file to nowhere', {fast: false})
  assert.ok(h.snap().calls >= 1, 'the .git file below the root turns the fast path off')
  mkdirSync(target, {recursive: true}); writeFileSync(join(target, 't.txt'), 't\n')
  g(target, 'init', '-q'); g(target, 'add', '-A'); g(target, 'commit', '-qm', 'target')
  h.check('the gitdir file now points to a repository', {fast: false})
})

test('a self-ignored ignore file whose name differs from .gitignore only by case, rewritten in place', () => {
  // git reads src/.gitignore through the file system: on Windows and macOS that opens src/.GitIgnore
  const h = harness('ignore-case', BASE)
  h.check('initial')
  W(h, 'src/.GitIgnore', '.GitIgnore\nnote.txt\n'); W(h, 'src/note.txt', 'n\n')
  h.check('src/.GitIgnore ignores itself and note.txt')
  W(h, 'src/.GitIgnore', '.GitIgnore\n') // rewritten in place: the directory keeps its mtime
  h.check('src/.GitIgnore no longer ignores note.txt')
  W(h, 'src/.GitIgnore', '.GitIgnore\nnote.txt\n')
  h.check('src/.GitIgnore ignores note.txt again')
})

test('a new file in a directory whose mtime is set back to the recorded value is seen', () => {
  const h = harness('dir-mtime', BASE)
  const dir = join(h.d, 'src', 'deep'), past = new Date(Math.floor(Date.now() / 1000) * 1000 - 7200_000)
  utimesSync(dir, past, past)
  h.check('directory mtime set back')
  W(h, 'src/deep/forged.ts', 'f\n'); utimesSync(dir, past, past)
  const n = h.check('new file, directory mtime set back to the recorded value')
  assert.ok(n.entries.has('src/deep/forged.ts'))
  rmSync(join(dir, 'forged.ts')); utimesSync(dir, past, past)
  h.check('the file removed, directory mtime set back again')
})

/** Time stamps set back after a change: Windows lets a user process set a file's LastWriteTime and ChangeTime (the
 *  ctime Node reports). Simulated by writing the current times (and size and inode of a file) from disk into the watch
 *  file, in place of setting the disk back to the recorded ones: then only what the watch records besides the stat data
 *  can tell the change. Returns how many records it rewrote. */
function forgeWatchTimes(h: H, dirs: string[], files: string[]): number {
  const wf = join(h.r.stateDir, 'snapshot.watch.json'), w = JSON.parse(readFileSync(wf, 'utf8'))
  assert.ok(!w.pending && Array.isArray(w.dirs), 'a complete watch to forge')
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
  const want = new Set(files.map(norm))
  let n = 0
  for (const e of w.dirs as [string, string][]) {
    if (!dirs.includes(e[0])) continue
    const s = lstatSync(e[0] ? join(h.d, e[0]) : h.d, {bigint: true}), p = e[1].split(' ')
    p[0] = String(s.mtimeNs); p[1] = String(s.ctimeNs); e[1] = p.join(' '); n++
  }
  for (const e of w.files as [string, string][]) {
    if (!want.has(norm(e[0]))) continue
    const s = statSync(e[0], {bigint: true}), p = e[1].split(' ')
    p[1] = String(s.size); p[2] = String(s.mtimeNs); p[3] = String(s.ctimeNs); p[4] = String(s.ino); e[1] = p.join(' '); n++
  }
  writeFileSync(wf, JSON.stringify(w))
  return n
}

test('a new, removed or renamed name in a directory whose recorded times match again: seen from the names', () => {
  const h = harness('dir-names', BASE)
  h.check('initial')
  W(h, 'src/deep/forged.ts', 'f\n')
  assert.equal(forgeWatchTimes(h, ['src/deep'], []), 1)
  assert.ok(h.check('new file, the times of its directory as recorded').entries.has('src/deep/forged.ts'))
  rmSync(join(h.d, 'src', 'deep', 'forged.ts'))
  assert.equal(forgeWatchTimes(h, ['src/deep'], []), 1)
  assert.ok(!h.check('file removed, the times of its directory as recorded').entries.has('src/deep/forged.ts'))
  renameSync(join(h.d, 'src', 'b.ts'), join(h.d, 'src', 'c.ts'))
  assert.equal(forgeWatchTimes(h, ['src'], []), 1)
  assert.ok(h.check('file renamed, the times of its directory as recorded').entries.has('src/c.ts'))
})

// A watched file rewritten in place with the same size, its recorded stat data matching again: seen from the content.
// aaa.txt is ignored first, then the rewrite no longer ignores it (bbb.txt, now ignored, stays: git keeps an entry it
// already has).
test('content of a watched file, info/exclude: rewritten with the same size and stat data as recorded, seen', () => {
  const h = harness('content-exclude', BASE)
  h.check('initial')
  const ex = join(h.r.gitDir, 'info', 'exclude')
  mkdirSync(join(ex, '..'), {recursive: true}); writeFileSync(ex, 'aaa.txt\n'); W(h, 'aaa.txt', 'a\n'); W(h, 'bbb.txt', 'b\n')
  assert.ok(!h.check('info/exclude ignores aaa.txt').entries.has('aaa.txt'))
  writeFileSync(ex, 'bbb.txt\n')
  assert.equal(forgeWatchTimes(h, [], [ex]), 1)
  assert.ok(h.check('info/exclude rewritten, its stat data as recorded').entries.has('aaa.txt'))
})

test('content of a watched file, a self-ignored .gitignore: rewritten with the same size and stat data as recorded, seen', () => {
  const h = harness('content-gitignore', BASE)
  h.check('initial')
  const gi = join(h.d, 'tests', '.gitignore')
  W(h, 'tests/.gitignore', '.gitignore\naaa\n'); W(h, 'tests/aaa', '1\n'); W(h, 'tests/bbb', '2\n')
  assert.ok(!h.check('tests/.gitignore ignores aaa').entries.has('tests/aaa'))
  writeFileSync(gi, '.gitignore\nbbb\n')
  assert.equal(forgeWatchTimes(h, [], [gi]), 1)
  assert.ok(h.check('tests/.gitignore rewritten, its stat data as recorded').entries.has('tests/aaa'))
})

test('content of a watched file, the repository config: rewritten with the same size and stat data as recorded, seen', () => {
  const h = harness('content-config', BASE)
  h.check('initial')
  // core.excludesFile names another file whose name has the same length
  const xa = join(TMP, 'content-config-ex-a'), xb = join(TMP, 'content-config-ex-b'), cfg = join(h.r.gitDir, 'config')
  writeFileSync(xa, 'aaa.txt\n'); writeFileSync(xb, 'bbb.txt\n')
  g(h.d, 'config', 'core.excludesFile', xa.replace(/\\/g, '/')); W(h, 'aaa.txt', 'a\n'); W(h, 'bbb.txt', 'b\n')
  assert.ok(!h.check('core.excludesFile ignores aaa.txt').entries.has('aaa.txt'))
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('content-config-ex-a', 'content-config-ex-b'))
  assert.equal(forgeWatchTimes(h, [], [cfg]), 1)
  assert.ok(h.check('the config rewritten, its stat data as recorded').entries.has('aaa.txt'))
})

test('a directory replaced by a file of the same name, the times of the parent as recorded: seen from the types', () => {
  // `build/` in .gitignore ignores the directory, not a file named build
  const h = harness('type-dir-file', BASE)
  W(h, 'build/x.js', 'x\n')
  assert.ok(!h.check('build/ is an ignored directory').entries.has('build/x.js'))
  rmSync(join(h.d, 'build'), {recursive: true}); W(h, 'build', 'b\n')
  assert.equal(forgeWatchTimes(h, [''], []), 1)
  assert.ok(h.check('build is a file, the times of the root as recorded').entries.has('build'))
})

test('an ignored file replaced by a directory of the same name that a negation keeps: seen from the types', () => {
  const h = harness('type-file-dir', {'.gitignore': '/*\n!/.gitignore\n!/foo/\n'})
  W(h, 'foo', 'f\n')
  assert.ok(!h.check('foo is an ignored file').entries.has('foo'))
  rmSync(join(h.d, 'foo')); W(h, 'foo/x.ts', 'x\n')
  assert.equal(forgeWatchTimes(h, [''], []), 1)
  assert.ok(h.check('foo is a directory, the times of the root as recorded').entries.has('foo/x.ts'))
})

type Fn = (...a: unknown[]) => unknown
/** Runs f; `act` runs once, right after the first `git add -A` returns (git has read the tree, the watch is not written
 *  yet). With `early`, the marker M is set an hour ahead, as if every time written during the refresh had been set back
 *  before M. Injected through the builtin modules, as tests/unit/gate-helpers.ts does. */
function duringRefresh<T>(act: () => void, f: () => T, early = false): T {
  const CP = cp as unknown as Record<'execFileSync', Fn>, FS = fs as unknown as Record<'writeFileSync', Fn>
  const ox = CP.execFileSync, ow = FS.writeFileSync
  let done = false
  CP.execFileSync = (...a) => {
    const out = ox(...a), args = Array.isArray(a[1]) ? a[1] as unknown[] : []
    if (!done && a[0] === 'git' && args.includes('add') && args.includes('-A')) { done = true; act() }
    return out
  }
  if (early) {
    FS.writeFileSync = (...a) => {
      const out = ow(...a)
      if (basename(String(a[0])) === 'snapshot.watch.json' && String(a[1]).includes('"pending"')) { const t = new Date(Date.now() + 3600_000); utimesSync(String(a[0]), t, t) }
      return out
    }
  }
  syncBuiltinESMExports()
  let out: T
  try { out = f() } finally { CP.execFileSync = ox; FS.writeFileSync = ow; syncBuiltinESMExports() }
  assert.ok(done, 'the change ran during the refresh')
  return out
}

test('a watched file removed while git ran, after git read it: no watch from that refresh', () => {
  const h = harness('race-remove', BASE)
  const ex = join(h.r.gitDir, 'info', 'exclude')
  mkdirSync(join(ex, '..'), {recursive: true}); writeFileSync(ex, '*.txt\n'); W(h, 'n.txt', 'n\n')
  assert.ok(!h.check('info/exclude ignores *.txt').entries.has('n.txt'))
  W(h, 'src/a.ts', 'export const a = 11\n'); settle()
  const n = duringRefresh(() => rmSync(ex), () => h.snap())
  assert.ok(n.calls >= 1 && !n.entries.has('n.txt'), 'git ran and read the exclude file before it was removed')
  assert.ok(h.check('the snapshot after it').entries.has('n.txt'))
})

test('a new name in a directory while git ran, with times before the marker: no watch from that refresh', () => {
  const h = harness('race-name', BASE)
  h.check('initial')
  W(h, 'src/a.ts', 'export const a = 12\n'); settle()
  const n = duringRefresh(() => W(h, 'src/late.ts', 'l\n'), () => h.snap(), true)
  assert.ok(n.calls >= 1 && !n.entries.has('src/late.ts'), 'git ran before the file was written')
  assert.ok(h.check('the snapshot after it').entries.has('src/late.ts'))
})

test('a watched file rewritten with the same size while git ran, with times before the marker: no watch from that refresh', () => {
  const h = harness('race-content', BASE)
  const ex = join(h.r.gitDir, 'info', 'exclude')
  mkdirSync(join(ex, '..'), {recursive: true}); writeFileSync(ex, 'aaa.txt\n'); W(h, 'aaa.txt', 'a\n'); W(h, 'bbb.txt', 'b\n')
  assert.ok(!h.check('info/exclude ignores aaa.txt').entries.has('aaa.txt'))
  W(h, 'src/a.ts', 'export const a = 13\n'); settle()
  const n = duringRefresh(() => writeFileSync(ex, 'bbb.txt\n'), () => h.snap(), true)
  assert.ok(n.calls >= 1 && !n.entries.has('aaa.txt'), 'git read the exclude file before it was rewritten')
  assert.ok(h.check('the snapshot after it').entries.has('aaa.txt'))
})

test('a watched file over WATCH_MAX_FILE bytes: no watch, equal to the old implementation', () => {
  const h = harness('max-file', BASE)
  h.check('initial')
  const ex = join(h.r.gitDir, 'info', 'exclude')
  mkdirSync(join(ex, '..'), {recursive: true}); writeFileSync(ex, `#${'x'.repeat(1 << 20)}\n*.txt\n`); W(h, 'n.txt', 'n\n')
  assert.ok(!h.check('info/exclude over the limit', {fast: false}).entries.has('n.txt'))
  assert.ok(h.snap().calls >= 1, 'over WATCH_MAX_FILE: every snapshot runs git')
  writeFileSync(ex, '*.txt\n')
  h.check('info/exclude back under the limit')
})

test('the order in which readdir lists the names does not matter: still the fast path', () => {
  const h = harness('readdir-order', {...BASE, 'src/B.ts': 'B\n', 'src/c.ts': 'c\n', 'src/A.ts': 'A\n'})
  const first = h.check('initial')
  const FS = fs as unknown as Record<'readdirSync', Fn>, orig = FS.readdirSync
  FS.readdirSync = (...a) => { const out = orig(...a); return Array.isArray(out) ? [...out].reverse() : out }
  syncBuiltinESMExports()
  const n = (() => { try { return h.snap() } finally { FS.readdirSync = orig; syncBuiltinESMExports() } })()
  assert.equal(n.calls, 0, 'names listed in reverse order: no git process')
  assert.equal(n.id, first.id)
})

test('a directory on the path of a tracked file under an ignored top-level directory becomes a link', () => {
  const h = harness('link-parent', {...BASE, '.gitignore': '*.log\nvendor\n'})
  W(h, 'vendor/lib/x.js', 'x\n'); g(h.d, 'add', '-f', 'vendor/lib/x.js'); g(h.d, 'commit', '-qm', 'vendor')
  h.check('initial, a tracked file in an ignored top-level directory')
  // the same file, reached through a link (a junction on Windows, which needs no privilege; a symlink elsewhere)
  renameSync(join(h.d, 'vendor', 'lib'), join(h.d, 'vendor', 'real'))
  symlinkSync(join(h.d, 'vendor', 'real'), join(h.d, 'vendor', 'lib'), 'junction')
  const n = h.check('vendor/lib is a link to the directory that holds x.js', {fast: false})
  assert.equal(n.entries.has('vendor/lib/x.js'), oldSnapshot(h.d, h.old).entries.has('vendor/lib/x.js'))
})

test('the watch file cannot be written: the snapshot runs git and equals the old implementation', () => {
  const h = harness('watch-write', BASE)
  h.check('initial')
  const FS = fs as unknown as Record<'writeFileSync', (...a: unknown[]) => unknown>
  const orig = FS.writeFileSync
  for (const which of ['every write', 'the final write'] as const) {
    FS.writeFileSync = (...a) => {
      if (basename(String(a[0])) === 'snapshot.watch.json' && (which === 'every write' || !String(a[1]).includes('"pending"'))) throw Object.assign(new Error('injected fault: write the snapshot watch'), {code: 'EIO'})
      return orig(...a)
    }
    syncBuiltinESMExports()
    try {
      W(h, 'src/a.ts', `export const a = '${which}'\n`); settle()
      const n = h.snap(), o = oldSnapshot(h.d, h.old)
      assert.equal(n.id, o.id, `${which} fails: equal to the old implementation`)
      assert.deepEqual([...n.entries], [...o.entries])
      assert.ok(n.calls >= 1, `${which} fails: git runs`)
      settle()
      const again = h.snap()
      assert.equal(again.id, o.id, `${which} fails: the next snapshot gives the same result`)
      assert.ok(again.calls >= 1, `${which} fails: no fast path without a complete watch`)
    } finally { FS.writeFileSync = orig; syncBuiltinESMExports() }
    h.check(`${which} works again`)
  }
})

test('more directories or entries than the watch keeps: the full path, equal to the old implementation', () => {
  const h = harness('limits', BASE)
  h.check('initial')
  for (let i = 0; i <= 1000; i++) mkdirSync(join(h.d, 'many', `d${i}`), {recursive: true})
  h.check('over WATCH_MAX_DIRS directories', {fast: false})
  assert.ok(h.snap().calls >= 1, 'over WATCH_MAX_DIRS: every snapshot runs git')
  rmSync(join(h.d, 'many'), {recursive: true})
  h.check('back under the directory limit')
  for (let i = 0; i <= 5000; i++) writeFileSync(join(h.d, 'src', `f${i}.ts`), `${i}\n`)
  h.check('over WATCH_MAX_ENTRIES entries', {fast: false})
  assert.ok(h.snap().calls >= 1, 'over WATCH_MAX_ENTRIES: every snapshot runs git')
})

test('the results feed changesSinceRef as before', () => {
  const h = harness('since-ref', BASE)
  h.snap()
  W(h, 'src/a.ts', 'changed\n'); rmSync(join(h.d, 'src', 'b.ts')); W(h, 'src/z.ts', 'z\n')
  const n = h.check('three changes')
  assert.deepEqual(changesSinceRef(h.r, 'HEAD', n.entries), [{status: 'M', path: 'src/a.ts'}, {status: 'D', path: 'src/b.ts'}, {status: 'A', path: 'src/z.ts'}])
})

// ---------------------------------------------------------------- differential: random sequences, old against new
/** mulberry32: a small seeded generator, so a failing sequence can be replayed by its seed. */
function rng(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 }
}
const SEEDS = (process.env.SNAPSHOT_SEEDS ?? '1,2').split(',').map(Number), STEPS = Number(process.env.SNAPSHOT_STEPS ?? 25)
for (const seed of SEEDS) {
  test(`random sequence (seed ${seed}, ${STEPS} steps): every snapshot equals the old implementation`, () => {
    const h = harness(`random-${seed}`, BASE)
    const rnd = rng(seed), pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    const dirs = ['', 'src', 'src/a', 'src/a/b', 'tests', 'build', 'empty', 'node_modules/p']
    const names = ['x.ts', 'y.ts', 'z.log', 'w.md', '.gitignore']
    const ignores = ['*.log\nbuild/\n', '*.md\n', '', 'src/a/\n', '*.log\n!keep.log\n', 'node_modules\n']
    const files = (): string[] => (readdirSync(h.d, {recursive: true, withFileTypes: true}) as Dirent[])
      .filter((e) => e.isFile() && e.name !== '.gitignore' && !relative(h.d, join(e.parentPath, e.name)).split(sep).includes('.git'))
      .map((e) => relative(h.d, join(e.parentPath, e.name)).split(sep).join('/')).sort()
    const body = () => 'v'.repeat(1 + Math.floor(rnd() * 3)) + '\n'
    let fast = 0
    for (let i = 0; i < STEPS; i++) {
      const op = Math.floor(rnd() * 13), fs = files(), f = fs.length ? join(h.d, pick(fs)) : ''
      let what = `step ${i} op ${op}`
      try {
        switch (op) {
          case 0: { const p = [pick(dirs), pick(names)].filter(Boolean).join('/'); W(h, p, body()); what += ` write ${p}`; break }
          case 1: if (f) { writeFileSync(f, body()); what += ` rewrite ${f}` } break
          case 2: if (f) { // same size, mtime one hour back (exact): stat-clean for git only if it was already that value
            const past = new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - 3600_000)
            writeFileSync(f, readFileSync(f, 'utf8').replace(/[vu]/, (c) => (c === 'v' ? 'u' : 'v'))); utimesSync(f, past, past); what += ` same size, mtime back ${f}` } break
          case 3: if (f) { rmSync(f); what += ` delete ${f}` } break
          case 4: if (f) { const to = join(h.d, pick(dirs.slice(0, 5)), `r${i}.ts`); mkdirSync(join(to, '..'), {recursive: true}); renameSync(f, to); what += ` rename ${f}` } break
          case 5: { const p = join(h.d, pick(dirs), `d${i}`); mkdirSync(p, {recursive: true}); what += ` mkdir ${p}`; break }
          case 6: { const p = pick(dirs.slice(1)); rmSync(join(h.d, p), {recursive: true, force: true}); what += ` rm -r ${p}`; break }
          case 7: { W(h, '.gitignore', pick(ignores)); what += ' .gitignore'; break }
          case 8: { g(h.d, 'add', '-A'); g(h.d, 'commit', '-qm', `c${i}`, '--allow-empty'); what += ' commit'; break }
          case 9: if (f) { chmodSync(f, rnd() < 0.5 ? 0o755 : 0o644); what += ` chmod ${f}` } break
          case 10: { // both implementations lose their private index (the same history for both)
            const lose = rnd() < 0.5 ? (p: string) => rmSync(p, {force: true}) : (p: string) => writeFileSync(p, 'x')
            lose(join(h.r.stateDir, 'snapshot.index')); lose(join(h.old, 'snapshot.index')); what += ' private index lost'; break }
          case 11: if (f) { const t = new Date(); utimesSync(f, t, t); what += ` touch ${f}` } break
          default: what += ' no change'
        }
      } catch (e) { what += ` (op failed: ${(e as Error).message.split('\n')[0]})` }
      if (rnd() < 0.7) settle() // mostly with a hook's delay, sometimes right after the change
      const n = h.snap(), o = oldSnapshot(h.d, h.old)
      assert.deepEqual([...n.entries], [...o.entries], `seed ${seed} ${what}: entries`)
      assert.equal(n.id, o.id, `seed ${seed} ${what}: id`)
      if (n.calls === 0) { fast++; assertNoGitChange(h.d, h.r, n.entries, `seed ${seed} ${what}`) }
    }
    assert.ok(fast > 0, `seed ${seed}: some snapshots took the fast path (${fast})`)
  })
}
