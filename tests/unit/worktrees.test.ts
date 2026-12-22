// Real local repositories. The shared hook lives outside the worktrees, as it would under core.hooksPath.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {protectedCommand} from '../../dist/classify.js'
import {findRepo} from '../../dist/repo.js'
import {readJournalChain} from '../../dist/store.js'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const fingerprint = (dir: string) => readdirSync(dir, {recursive: true, encoding: 'utf8'}).sort().map(p => {
  const f = join(dir, p)
  return [p, lstatSync(f).isFile() ? hash(f) : 'directory']
})
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'stopbar-unit-worktrees-'))
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}))
  const root = join(dir, 'primary'), hooks = join(dir, 'shared')
  mkdirSync(root); mkdirSync(hooks)
  const env = {...process.env, GIT_CONFIG_GLOBAL: join(dir, 'no-global'), GIT_CONFIG_NOSYSTEM: '1', GIT_TEMPLATE_DIR: join(dir, 'template')}
  mkdirSync(env.GIT_TEMPLATE_DIR)
  for (const k of Object.keys(env)) if (/^GIT_(?:CONFIG_(?:COUNT|KEY_|VALUE_)|WORK_TREE|DIR|INDEX_FILE|COMMON_DIR)/.test(k)) delete (env as NodeJS.ProcessEnv)[k]
  function run(cwd: string, cmd: string, args: string[], input = '') {
    const p = spawnSync(cmd, args, {cwd, env, input, encoding: 'utf8', windowsHide: true, timeout: 30000})
    assert.ifError(p.error)
    return {code: p.status, out: p.stdout.trim(), err: p.stderr.trim()}
  }
  function ok(p: ReturnType<typeof run>) { assert.equal(p.code, 0, p.err || p.out); return p.out }
  const git = (cwd: string, ...args: string[]) => ok(run(cwd, 'git', args))
  const bar = (cwd: string, ...args: string[]) => run(cwd, process.execPath, [cli, ...args])
  const state = (cwd: string) => findRepo(cwd).stateDir
  const read = (cwd: string, f: string) => JSON.parse(readFileSync(join(state(cwd), f), 'utf8'))
  const init = (cwd: string, ...args: string[]) => ok(bar(cwd, 'init', '--build', 'node --version', '--test', 'node --test', ...args))
  const wt = (name: string) => {
    const path = join(dir, name)
    git(root, 'worktree', 'add', '-q', '--detach', path)
    return path
  }
  const report = (cwd: string, ...args: string[]) => JSON.parse(ok(bar(cwd, 'worktrees', '--json', ...args)))
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Test')
  git(root, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(root, 'check.test.js'), '// original\n')
  git(root, 'add', 'check.test.js'); git(root, 'commit', '-qm', 'seed')
  return {root, hooks, bar, git, wt, init, report, read, run, state, ok}
}

test('shared hook honors only the common repository policy and leaves unrelated repos alone', t => {
  const {root, hooks, bar, git, run, wt, state, init, ok} = fixture(t)
  const path = wt('linked copy')
  const hook = join(hooks, 'pre-commit')
  const quote = (s: string) => "'" + s.replace(/\\/g, '/').replaceAll("'", "'\\''") + "'"
  writeFileSync(hook, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(cli) + ' shared-hook pre-commit\n', {mode: 0o755})
  const original = hash(hook)
  git(root, 'config', 'core.hooksPath', hooks)
  const start = git(path, 'rev-parse', 'HEAD')
  git(path, 'commit', '-qm', 'unmanaged', '--allow-empty')
  const allowed = git(path, 'rev-parse', 'HEAD')
  assert.notEqual(allowed, start)
  git(root, 'config', '--local', 'stopbar.required', 'true')
  git(root, 'config', 'extensions.worktreeConfig', 'true')
  git(path, 'config', '--worktree', 'stopbar.required', 'false')
  writeFileSync(join(path, 'item'), 'new')
  git(path, 'add', 'item')
  const denied = run(path, 'git', ['commit', '-qm', 'must be blocked'])
  assert.equal(denied.code, 1)
  assert.match(denied.err, /stopbar init/i)
  assert.equal(git(path, 'rev-parse', 'HEAD'), allowed)
  assert.equal(existsSync(state(path)), false)
  const push = bar(path, 'shared-hook', 'pre-push', '--', 'origin', 'unused')
  assert.equal(push.code, 1)
  assert.match(push.err, /stopbar init/i)
  init(path, '--require-run')
  assert.equal(run(path, 'git', ['commit', '-qm', 'before gates']).code, 1)
  ok(bar(path, 'run', 'build')); ok(bar(path, 'run', 'test'))
  git(path, 'commit', '-qm', 'after gates')
  assert.notEqual(git(path, 'rev-parse', 'HEAD'), allowed)
  assert.equal(hash(hook), original)
})

test('shared hook fails on malformed or conflicting policy and incomplete state, stock git-hook stays strict', t => {
  const {root, git, bar, state} = fixture(t)
  git(root, 'config', '--local', 'stopbar.required', 'invalid')
  assert.match(bar(root, 'shared-hook', 'pre-commit').err, /stopbar\.required/i)
  git(root, 'config', '--local', 'stopbar.required', 'true')
  git(root, 'config', '--local', '--add', 'stopbar.required', 'false')
  assert.notEqual(bar(root, 'shared-hook', 'pre-commit').code, 0)
  git(root, 'config', '--local', '--unset-all', 'stopbar.required')
  assert.equal(bar(root, 'shared-hook', 'pre-commit').code, 0)
  assert.equal(bar(root, 'git-hook', 'pre-commit').code, 1)
  mkdirSync(state(root), {recursive: true})
  writeFileSync(join(state(root), 'state.json'), '{}')
  assert.notEqual(bar(root, 'shared-hook', 'pre-commit').code, 0)
  assert.notEqual(bar(root, 'shared-hook', 'pre-commit', '--repo', root).code, 0)
})

test('fleet preview is read-only, strict options do not reset sessions or upgrade unreviewed copies', t => {
  const {root, bar, wt, state, init, read, ok, report, git} = fixture(t)
  const eligible = wt('linked ż'), tainted = wt('review'), missing = wt('no setup'), edited = wt('not counted')
  for (const p of [root, eligible, tainted, edited]) init(p)
  ok(bar(root, 'run', 'build')); ok(bar(root, 'run', 'test'))
  writeFileSync(join(tainted, 'check.test.js'), '// pending\n')
  assert.equal(bar(tainted, 'git-hook', 'pre-commit').code, 1)
  assert.equal(read(tainted, 'state.json').kernel.scalars.testsTainted, 1)
  writeFileSync(join(edited, 'check.test.js'), '// changed before any hook\n')
  const before = fingerprint(join(root, '.git'))
  const opts = ['--base-ref', 'main', '--require-run']
  const inventory = report(eligible)
  assert.equal(inventory.worktrees.length, 5)
  assert.equal(inventory.required, false)
  assert.equal(inventory.worktrees[0].gates.build, 'PASS')
  assert.equal(inventory.worktrees[0].gates.test, 'PASS')
  assert.equal(inventory.worktrees[0].baseRef, null)
  assert.equal(inventory.worktrees[0].requireRun, false)
  assert.equal(inventory.worktrees[0].runtimeVersion, ok(bar(root, '--version')))
  assert.equal(inventory.worktrees[0].kernelVersion, 3)
  const preview = report(root, 'upgrade', '--dry-run', ...opts)
  assert.equal(preview.mode, 'dry-run')
  const row = (doc: typeof preview, p: string) => doc.worktrees.find((item: {path: string}) => resolve(item.path) === p)
  assert.equal(row(preview, tainted).reason, 'unapproved-tests')
  assert.equal(row(preview, tainted).testsTainted, true)
  assert.equal(row(preview, edited).reason, 'uncounted-tests')
  assert.equal(row(preview, missing).reason, 'not-initialised')
  assert.equal(row(preview, eligible).status, 'ready')
  assert.deepEqual(fingerprint(join(root, '.git')), before)
  const protectedBefore = [tainted, edited].map(p => fingerprint(state(p)))
  const old = read(root, 'state.json').kernel.scalars
  const result = report(root, 'upgrade', '--apply', ...opts)
  assert.equal(result.mode, 'apply')
  for (const p of [root, eligible]) {
    assert.equal(row(result, p).status, 'upgraded')
    assert.equal(read(p, 'config.json').baseRef, 'main')
    assert.equal(read(p, 'config.json').requireRun, true)
    assert.equal(readJournalChain(findRepo(p)).status, 'ok')
  }
  const updated = read(root, 'state.json').kernel.scalars
  assert.ok(updated.buildOkRev < updated.treeRev && updated.testsOkRev < updated.treeRev)
  for (const field of ['spent', 'capNow', 'secretTainted', 'testFails', 'buildFails']) assert.equal(updated[field], old[field])
  assert.equal(row(result, tainted).reason, 'unapproved-tests')
  assert.equal(row(result, edited).reason, 'uncounted-tests')
  assert.deepEqual([tainted, edited].map(p => fingerprint(state(p))), protectedBefore)
  assert.equal(existsSync(state(missing)), false)
  const applied = fingerprint(join(root, '.git'))
  assert.equal(row(report(root, 'upgrade', '--apply', ...opts), root).status, 'current')
  assert.deepEqual(fingerprint(join(root, '.git')), applied)
  assert.equal(bar(root, 'git-hook', 'pre-commit').code, 1)
  assert.equal(git(root, 'status', '--porcelain'), '')
})

test('no misspelled or ambiguous worktree command can turn a preview into a single upgrade', t => {
  const {root, bar, init, state} = fixture(t)
  init(root)
  const before = fingerprint(state(root))
  for (const args of [
    ['upgrade', '--all', '--dry-run'], ['upgrade', '--dry-run'], ['upgrade', '--require-run'],
    ['worktrees', 'upgrade'], ['worktrees', 'upgrade', '--apply', '--dry-run'],
    ['worktrees', 'upgrade', '--apply', '--base-ref', '-bad'], ['worktrees', 'upgrade', '--apply', '--repo'],
    ['worktrees', 'upgrade', '--apply', '--apply'], ['worktrees', 'upgrade', '--apply', '--base-reff', 'main'],
    ['worktrees', 'upgrade', '--apply', '--force'], ['worktrees', '--apply'],
  ]) assert.notEqual(bar(root, ...args).code, 0, args.join(' '))
  assert.deepEqual(fingerprint(state(root)), before)
  const {gitDir, stateDir} = findRepo(root)
  assert.ok(protectedCommand('stopbar worktrees upgrade --apply', {gitDir, stateDir, codeDirs: []}))
})
