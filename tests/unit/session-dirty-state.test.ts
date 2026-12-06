import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {test, type TestContext} from 'node:test'
import {attestation} from '../../dist/attest.js'
import {human, init} from '../../dist/commands.js'
import {kstep} from '../../dist/engine.js'
import {makePushClaim} from '../../dist/push-claim.js'
import {findRepo} from '../../dist/repo.js'
import {paths, readEvents, readState, withLock, writeState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'

function fixture(t: TestContext, flags: Record<string, string> = {}) {
  const root = tempDir('session-dirty-state')
  t.after(() => removeDir(root))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {cwd: root})
  git('init', '-q')
  fs.mkdirSync(join(root, 'tests'))
  const file = join(root, 'tests', 'example.test.js')
  fs.writeFileSync(file, '// initial fixture\n')
  git('add', 'tests')
  git('commit', '-qm', 'fixture')
  const values: Record<string, string> = {repo: root, build: 'node -v', test: 'npm -v', ...flags}
  const options = {get: (key: string) => values[key], has: (key: string) => key in values, int: (_: string, value: number) => value}
  return {root, file, options}
}

for (const command of ['init', 'reset']) {
  test(`${command} persists the changed-test revision in every state it publishes`, (t) => {
    const {root, file, options} = fixture(t, {force: '', 'no-pin': ''})
    assert.equal(init(options).code, 0)
    fs.appendFileSync(file, '// new test case\n')

    const repo = findRepo(root)
    const published: {testsTainted: number; suspRev: number}[] = []
    const rename = fs.renameSync
    const observer = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to)
      if (to === paths(repo).state) {
        const {testsTainted, suspRev} = readState(repo).kernel.scalars
        published.push({testsTainted, suspRev})
      }
    })
    syncBuiltinESMExports()
    try {
      const result = command === 'init' ? init(options) : human('reset', options)
      assert.equal(result.code, 0, result.msg)
    } finally {
      observer.mock.restore()
      syncBuiltinESMExports()
    }

    assert.ok(published.length > 0)
    for (const state of published) assert.deepEqual(state, {testsTainted: 1, suspRev: 1})
    const events = readEvents(repo).events
    assert.deepEqual(events.slice(-2).map((event) => event.source), [`human:${command}`, `${command}:dirty-tests`])
    assert.equal(events.at(-1)?.suspRev, 1)
    const report = attestation(root)
    assert.equal(report.consistent, true)
    assert.equal(report.log.chain.status, 'ok')
  })
}

test('a runtime copy error is returned with the new session recorded and its journal head saved', (t) => {
  const {root, options} = fixture(t)
  const failure = new Error('test runtime copy unavailable')
  const copy = t.mock.method(fs, 'cpSync', () => { throw failure })
  syncBuiltinESMExports()
  try {
    assert.throws(() => init(options), (error) => error === failure)
  } finally {
    copy.mock.restore()
    syncBuiltinESMExports()
  }
  const repo = findRepo(root)
  const events = readEvents(repo).events
  assert.deepEqual(events.map((event) => event.source), ['human:init'])
  assert.equal(events[0].setupFailed, true)
  assert.equal(attestation(root).log.chain.status, 'ok')
})

for (const halted of [false, true]) {
  test(halted ? 'a halted session reports the existing approval and preserves its reservation'
    : 'a new shell approval replaces both pending and confirmed push reservations', (t) => {
    const {root, options} = fixture(t, {'no-pin': ''})
    assert.equal(init(options).code, 0)
    const repo = findRepo(root)
    const initial = readState(repo)
    for (const confirmed of [false, true]) {
      const state = structuredClone(initial)
      state.kernel = kstep(state.params, state.kernel, {op: 'APPROVE_SHELL'})
      if (halted) state.kernel = kstep(state.params, state.kernel, {op: 'SHELL', cost: state.params.cap})
      assert.equal(state.kernel.scalars.shellToken, 1)
      assert.equal(state.kernel.scalars.halted, Number(halted))
      const claim = makePushClaim({remote: 'origin', locationHash: 'a'.repeat(64), target: 'refs/heads/topic', oid: 'b'.repeat(40)},
        randomBytes(32).toString('hex'), state.snapshot, state.kernel.scalars.treeRev)
      if (confirmed) claim.confirmed = true
      state.pushClaim = claim
      withLock(repo, () => writeState(repo, state))

      const result = human('approve-shell', options)
      assert.equal(result.code, 0)
      const after = readState(repo)
      assert.deepEqual(after.pushClaim, halted ? claim : undefined)
      assert.deepEqual(after.kernel, kstep(state.params, state.kernel, {op: 'APPROVE_SHELL'}))
      assert.match(result.msg ?? '', halted ? /earlier shell approval is held.*halted.*no new approval/ : /replaced.*push reservation/)
    }
  })
}
