// Separate acceptance cases for operator policy, skipped installs and read-only inventory.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {protectedCommand} from '../../dist/classify.js'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const hash = (dir: string) => {
  const sha = createHash('sha256')
  for (const name of readdirSync(dir, {recursive: true, encoding: 'utf8'}).sort()) {
    const file = join(dir, name)
    sha.update(name + '\0')
    if (lstatSync(file).isFile()) sha.update(readFileSync(file))
  }
  return sha.digest('hex')
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'stopbar-check-'))
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}))
  const gitDir = join(root, '.git'), stateDir = join(gitDir, 'stopbar')
  const env = {...process.env}
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'absent'), GIT_TEMPLATE_DIR: join(root, 'templates')})
  mkdirSync(join(root, 'templates'))
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 30000})
  const git = (...args: string[]) => run('git', ...args)
  const bar = (...args: string[]) => run(process.execPath, cli, ...args)
  git('init', '-q', '-b', 'main')
  const file = join(root, 'item.test.js')
  writeFileSync(file, '// initial\n')
  git('add', 'item.test.js')
  git('-c', 'user.name=Tester', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'initial')
  const init = (...args: string[]) => bar('init', '--build', 'node --version', '--test', 'node --test', ...args)
  const inspect = (...args: string[]) => JSON.parse(bar('worktrees', '--json', ...args)).worktrees[0]
  const skip = (reason: string, ...args: string[]) => {
    const before = hash(stateDir)
    for (const mode of ['--dry-run', '--apply']) {
      const row = inspect('upgrade', mode, '--require-run', ...args)
      assert.equal(row.reason, reason)
      assert.equal(row.status, 'skipped')
      assert.equal(hash(stateDir), before)
    }
  }
  return {root, gitDir, stateDir, git, init, inspect, skip, file}
}

test('the repository requirement and static hook discovery are independent in inventory', t => {
  const {root, git, inspect} = setup(t)
  const hooks = join(root, 'shared')
  mkdirSync(hooks)
  git('config', 'core.hooksPath', hooks)
  git('config', 'stopbar.required', 'true')
  assert.deepEqual(inspect().gitHooks, {preCommit: 'absent', prePush: 'absent'})
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexec stopbar shared-hook pre-commit\n', {mode: 0o755})
  writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\nexec stopbar shared-hook pre-push -- "$@"\n', {mode: 0o755})
  assert.deepEqual(inspect().gitHooks, {preCommit: 'shared-hook', prePush: 'shared-hook'})
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\nstopbar shared-hook pre-commit\n')
  assert.equal(inspect().gitHooks.preCommit, 'unresolved')
  assert.equal(inspect().reason, 'not-initialised')
})

test('inventory and migration reject an inactive pin left by a later init --no-pin', t => {
  const {init, skip, stateDir} = setup(t)
  init()
  init('--force', '--no-pin')
  assert.equal(existsSync(join(stateDir, 'runtime', 'package.json')), true)
  skip('inactive-runtime')
})

test('inventory does not invoke a configured clean filter even for a touched file', t => {
  const {root, gitDir, git, init, file, skip} = setup(t)
  init()
  const marker = join(root, 'filter-ran')
  mkdirSync(join(gitDir, 'info'), {recursive: true})
  writeFileSync(join(gitDir, 'info', 'attributes'), 'item.test.js filter=probe\n')
  git('config', 'filter.probe.clean', 'echo called >filter-ran && cat')
  utimesSync(file, 1000000000, 1000000000)
  skip('filtered-checkout')
  assert.equal(existsSync(marker), false)
})

test('a shared journal must not receive an event through another checkout', t => {
  const {gitDir, init, stateDir, skip} = setup(t)
  init()
  linkSync(join(stateDir, 'events.jsonl'), join(gitDir, 'shared.jsonl'))
  skip('shared-state-file')
})

test('staged-only test edits, active locks and conflicting bases are left unchanged', t => {
  const {init, file, git, skip, stateDir} = setup(t)
  init('--base-ref', 'main')
  git('branch', 'different')
  skip('base-ref-conflict', '--base-ref', 'different')
  const original = readFileSync(file)
  writeFileSync(file, '// staged\n')
  git('add', 'item.test.js')
  writeFileSync(file, original)
  skip('uncounted-tests')
  writeFileSync(join(stateDir, 'lock'), 'busy')
  skip('busy')
})

test('the agent may inspect and preview worktrees, but applying is operator-only', t => {
  const {gitDir, stateDir} = setup(t)
  const policy = {gitDir, stateDir, codeDirs: []}
  for (const shell of ['bash', 'powershell'] as const) {
    assert.equal(protectedCommand('stopbar worktrees --json', policy, shell), null)
    assert.equal(protectedCommand('stopbar worktrees upgrade --dry-run', policy, shell), null)
    assert.match(protectedCommand('stopbar worktrees upgrade "--apply"', policy, shell) ?? '', /human-only/)
  }
})
