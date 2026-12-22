import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {removeDir} from '../lib.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const before = 'export const limit = 1\n', approved = 'export const limit = 2\n', moved = 'export const limit = 3\n'

/** A repository whose reviewed change edits one existing test. `baseline` is the reference branch. */
function fixture(t: {after(f: () => void): void}, withBase: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), 'stopbar-unit-revision-'))
  t.after(() => removeDir(cwd))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(cwd, 'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const options = {cwd, env, windowsHide: true, encoding: 'utf8' as const}
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], options).trim()
  const sb = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], options)
  const commitGate = () => spawnSync(process.execPath, [cli, 'git-hook', 'pre-commit'], options)
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text)
  const gates = () => { sb('run', 'build'); sb('run', 'test') }
  git('init', '--template=', '--initial-branch=main')
  write('app.js', '')
  write('a.test.js', before)
  write('b.test.js', before)
  git('add', '.')
  git('commit', '-m', 'first')
  git('branch', 'baseline')
  sb('init', '--build', 'node --check app.js', '--test', 'node --version', ...(withBase ? ['--base-ref', 'baseline'] : []), '--no-pin', '--no-git-hooks', '--require-run')
  write('a.test.js', approved)
  gates()
  const agent = () => JSON.parse(sb('status', '--agent'))
  const state = join(cwd, '.git', 'stopbar', 'state.json')
  /** Moves baseline to a commit that changes `file`, without touching the working tree or HEAD. */
  const moveBase = (file: string, text: string) => {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {...options, input: text}).trim()
    const index = {...options, env: {...env, GIT_INDEX_FILE: join(cwd, '.git', 'fixture.index')}}
    execFileSync('git', ['read-tree', 'baseline'], index)
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], index)
    const tree = execFileSync('git', ['write-tree'], index).trim()
    git('branch', '-f', 'baseline', git('commit-tree', tree, '-p', 'baseline', '-m', 'base moved'))
  }
  return {git, sb, commitGate, write, gates, agent, state, moveBase}
}

test('a revision-only approval does not survive a protected change of the base', t => {
  const f = fixture(t, true)
  assert.equal(f.agent().action, 'request_review')
  f.sb('approve-tests')
  assert.equal(f.agent().action, 'ready')
  assert.equal(f.commitGate().status, 0)
  f.moveBase('a.test.js', moved)
  assert.equal(f.agent().action, 'request_review')
  assert.equal(JSON.parse(f.sb('status', '--json')).commitAllowedNow, false)
  const refused = f.commitGate()
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /review changed/)
  f.sb('approve-tests')
  assert.equal(f.agent().action, 'ready')
  assert.equal(f.commitGate().status, 0)
})

test('a base change of another existing test also needs a new review', t => {
  const f = fixture(t, true)
  f.sb('approve-tests')
  f.moveBase('b.test.js', moved)
  assert.equal(f.agent().action, 'request_review')
  assert.equal(f.commitGate().status, 1)
})

test('a revision-only approval keeps code edits, new tests, a code-only base move and the commit itself', t => {
  const f = fixture(t, true)
  f.sb('approve-tests')
  f.write('app.js', '// edited\n')
  f.write('new.test.js', before)
  f.gates()
  assert.equal(f.agent().action, 'ready')
  f.moveBase('server.js', '// base code\n')
  assert.equal(f.agent().action, 'ready')
  assert.equal(f.commitGate().status, 0)

  const head = fixture(t, false)
  head.sb('approve-tests')
  assert.equal(head.commitGate().status, 0)
  head.git('commit', '-am', 'approved change')
  head.write('new.test.js', before)
  head.gates()
  assert.equal(head.agent().action, 'ready')
  assert.equal(head.commitGate().status, 0)
})

test('an unreadable base refuses the approval and blocks an approved commit', t => {
  const f = fixture(t, true)
  f.sb('approve-tests')
  f.git('branch', '-D', 'baseline')
  assert.equal(f.agent().commitAllowedNow, false)
  assert.equal(f.commitGate().status, 1)
  assert.throws(() => f.sb('approve-tests'))
})

test('an approval saved without its reviewed changes needs a new review until the change is committed', t => {
  const f = fixture(t, false)
  f.sb('approve-tests')
  // what Stopbar 1.5.2 saves for a revision-only approval: the cleared taint and nothing about the review
  const old = JSON.parse(readFileSync(f.state, 'utf8'))
  assert.equal(old.kernel.scalars.testsTainted, 0)
  assert.equal(old.kernel.scalars.suspRev, 1)
  writeFileSync(f.state, JSON.stringify({version: old.version, kernel: old.kernel, snapshot: old.snapshot, params: old.params, runs: old.runs, journalHead: old.journalHead}))
  assert.equal(f.agent().action, 'request_review')
  assert.equal(f.commitGate().status, 1)
  f.git('commit', '-am', 'made outside the gate')
  assert.equal(f.agent().action, 'ready')
  assert.equal(f.commitGate().status, 0)
})
