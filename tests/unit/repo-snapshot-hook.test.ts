// The COMMIT path of PreToolUse refreshes the tree snapshot with git (snapshot(r, {fresh: true})) before the commit
// decision. The other hook events may take the fast path of the snapshot watch, which trusts file and directory metadata
// (mtime and ctime). A file written under a directory whose mtime is set back to the recorded value must be seen by both;
// the commit decision must count it and refuse the commit with green gates of the older tree.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, utimesSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {init} from '../../dist/commands.js'
import {decode} from '../../dist/engine.js'
import {commitVerdict, runEvent} from '../../dist/hook.js'
import {findRepo, gitCalls, snapshot} from '../../dist/repo.js'
import {runGate} from '../../dist/run.js'
import {readConfig, readState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'

const DIR = tempDir('unit-repo-snapshot-hook')
after(() => removeDir(DIR))

const BUILD = 'node gate.mjs build', TEST = 'node gate.mjs test'
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const opts = (o: Record<string, string>) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
// the next file-system timestamp is later than the last one (a watch marker and a write never share one tick)
const settle = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)

function repo(name: string) {
  const d = join(DIR, name)
  mkdirSync(join(d, 'src'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n')
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const r = init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': ''}))
  assert.equal(r.code, 0, r.msg)
  writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')
  runEvent({session_id: 'unit', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: {file_path: join(d, 'src', 'a.mjs')}, tool_response: {success: true}, cwd: d})
  for (const which of ['build', 'test']) assert.equal(runGate(which, opts({repo: d})).code, 0, `${which} passes`)
  return d
}
const commit = (d: string) => runEvent({session_id: 'unit', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'git commit -q -m x'}, cwd: d})
const saved = (d: string) => { const r = findRepo(d), s = readState(r); return {s, k: decode(s.kernel), cfg: readConfig(r)} }

test('the COMMIT path sees a new file under a directory whose mtime was set back to the watched value', () => {
  const d = repo('forged'), r = findRepo(d)
  // green gates on the counted tree; the commit decision on it starts exactly one git process (git add -A)
  settle()
  const c0 = gitCalls, ok = commit(d)
  assert.equal(ok.code, 0, `commit allowed on the green tree: ${ok.msg ?? ''}`)
  assert.equal(gitCalls - c0, 1, 'the COMMIT path: exactly 1 git call')
  const before = saved(d)
  // the watch records the src directory with a past mtime
  const dir = join(d, 'src'), past = new Date(Math.floor(Date.now() / 1000) * 1000 - 7200_000)
  utimesSync(dir, past, past)
  settle(); snapshot(r); snapshot(r)
  // a file nobody reported, then the directory mtime set back: the watch still matches
  writeFileSync(join(dir, 'forged.mjs'), 'export const f = 1\n'); utimesSync(dir, past, past)
  settle()
  assert.ok(snapshot(r).entries.has('src/forged.mjs'), 'the default snapshot sees the file too (the directory ctime changed)')
  const out = commit(d)
  const now = saved(d)
  assert.equal(out.code, 2, 'commit refused: the new file is counted and the gates are of the older tree')
  assert.match(out.msg ?? '', /commit refused/)
  assert.ok(now.k.treeRev > before.k.treeRev, 'the tree revision grew')
  const real = snapshot(r, {fresh: true})
  assert.ok(real.entries.has('src/forged.mjs'))
  assert.equal(now.s.snapshot, real.id, 'the counted snapshot is the tree git sees')
  assert.equal(commitVerdict(now.s, now.cfg, real.id).allowed, false)
})

// since 1.3.0: when `git ls-tree HEAD` fails (HEAD names a branch without a commit) and the repository has a commit, no
// changed test is new: each one is suspicious. A repository without any commit keeps its new tests new.
const log = (d: string) => readFileSync(join(findRepo(d).stateDir, 'events.jsonl'), 'utf8')
const wrote = (d: string, f: string) => runEvent({session_id: 'unit', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: {file_path: join(d, f)}, tool_response: {success: true}, cwd: d})
test('a test weakened while HEAD has no commit but the repository has one taints; in a repository without a commit a test file stays new', () => {
  const d = join(DIR, 'orphan')
  mkdirSync(join(d, 'tests'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), 'process.exit(Number(process.env.GATE_EXIT ?? 0))\n')
  writeFileSync(join(d, 'tests', 't.test.mjs'), 'assert(1)\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  assert.equal(init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': ''})).code, 0)
  const main = g(d, 'symbolic-ref', '--short', 'HEAD').trim()
  g(d, 'checkout', '-q', '--orphan', 'tmp')
  writeFileSync(join(d, 'tests', 't.test.mjs'), '// weakened\n')
  wrote(d, 'tests/t.test.mjs')
  assert.equal(saved(d).k.testsTainted, true, 'the weakened test is suspicious')
  assert.doesNotMatch(log(d), /new test M tests\/t\.test\.mjs/)
  g(d, 'checkout', '-q', main)
  for (const which of ['build', 'test']) assert.equal(runGate(which, opts({repo: d})).code, 0, `${which} passes`)
  assert.equal(commit(d).code, 2, 'the commit is refused')
  // control: a repository without any commit
  const e = join(DIR, 'unborn')
  mkdirSync(join(e, 'tests'), {recursive: true})
  writeFileSync(join(e, 'gate.mjs'), 'process.exit(0)\n')
  g(e, 'init', '-q')
  assert.equal(init(opts({repo: e, build: BUILD, test: TEST, 'no-pin': ''})).code, 0)
  writeFileSync(join(e, 'tests', 'n.test.mjs'), 'assert(1)\n')
  wrote(e, 'tests/n.test.mjs')
  assert.equal(saved(e).k.testsTainted, false, 'a new test in a new repository')
  assert.match(log(e), /new test A tests\/n\.test\.mjs/)
})
/** A repository with tests/t.test.mjs in its first commit, Stopbar initialised (with these extra options). */
function testRepo(name: string, extra: Record<string, string> = {}) {
  const d = join(DIR, name)
  mkdirSync(join(d, 'tests'), {recursive: true})
  writeFileSync(join(d, 'gate.mjs'), 'process.exit(0)\n')
  writeFileSync(join(d, 'tests', 't.test.mjs'), 'assert(1)\n')
  g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
  const opt = Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, v.replace('<HEAD>', g(d, 'rev-parse', 'HEAD').trim())]))
  assert.equal(init(opts({repo: d, build: BUILD, test: TEST, 'no-pin': '', ...opt})).code, 0)
  return d
}
test('HEAD without a commit after every branch is deleted: the history in the reflog still makes a weakened test suspicious', () => {
  const d = testRepo('orphan-reflog')
  const main = g(d, 'symbolic-ref', '--short', 'HEAD').trim()
  g(d, 'checkout', '-q', '--orphan', 'tmp'); g(d, 'branch', '-D', main)
  assert.equal(g(d, 'for-each-ref').trim(), '', 'no ref is left')
  writeFileSync(join(d, 'tests', 't.test.mjs'), '// weakened\n')
  wrote(d, 'tests/t.test.mjs')
  assert.equal(saved(d).k.testsTainted, true, 'suspicious: the reflog holds a commit')
})
test('HEAD without a commit and a baseRef: the baseRef decides, so a new test file stays new and a changed test of baseRef is suspicious', () => {
  const d = testRepo('orphan-baseref', {'base-ref': '<HEAD>'})
  g(d, 'checkout', '-q', '--orphan', 'tmp')
  writeFileSync(join(d, 'tests', 'n.test.mjs'), 'assert(2)\n')
  wrote(d, 'tests/n.test.mjs')
  assert.equal(saved(d).k.testsTainted, false, 'a test file that baseRef does not have is new')
  assert.match(log(d), /new test A tests\/n\.test\.mjs/)
  writeFileSync(join(d, 'tests', 't.test.mjs'), '// weakened\n')
  wrote(d, 'tests/t.test.mjs')
  assert.equal(saved(d).k.testsTainted, true, 'a test of baseRef with other content is suspicious')
})
test('HEAD without a commit and a failing `git rev-list` (a broken ref): the history counts as existing, so a new test file is suspicious', () => {
  const e = join(DIR, 'unborn-broken-ref')
  mkdirSync(join(e, 'tests'), {recursive: true})
  writeFileSync(join(e, 'gate.mjs'), 'process.exit(0)\n')
  g(e, 'init', '-q')
  assert.equal(init(opts({repo: e, build: BUILD, test: TEST, 'no-pin': ''})).code, 0)
  // a branch ref that names a missing object: `git rev-list --all` fails with exit 128
  mkdirSync(join(findRepo(e).gitDir, 'refs', 'heads'), {recursive: true})
  writeFileSync(join(findRepo(e).gitDir, 'refs', 'heads', 'broken'), 'f'.repeat(40) + '\n')
  assert.throws(() => g(e, 'rev-list', '-n', '1', '--all', '--reflog'))
  writeFileSync(join(e, 'tests', 'n.test.mjs'), 'assert(1)\n')
  wrote(e, 'tests/n.test.mjs')
  assert.equal(saved(e).k.testsTainted, true, 'fail closed: a git error counts as a history')
})
