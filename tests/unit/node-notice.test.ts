// Node 26 before 26.15.1 has a memory corruption in JSON.parse (CVE-2026-143945). Every hook parses client input.
// Synthetic versions only: no affected runtime is started here.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {nodeNotice} from '../../dist/node-notice.js'
import {doctor} from '../../dist/doctor.js'
import {init} from '../../dist/commands.js'
import {runEvent} from '../../dist/hook.js'
import {findRepo} from '../../dist/repo.js'
import {appendEvent, readEvents} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'

test('only Node 26 below 26.15.1 gets a notice', () => {
  for (const v of ['26.0.0', '26.9.9', '26.14.9', '26.15.0', '26.15.1-rc.1', '26.15.1-nightly20261216']) assert.match(nodeNotice(v) ?? '', /26\.15\.1/, v)
  for (const v of ['26.15.1', '26.15.2', '26.16.0', '26.100.0', '26.16.0-rc.1', '27.0.0', '25.9.0', '24.0.0', '24.24.0', '22.18.0', '22.24.0', '2.26.0']) assert.equal(nodeNotice(v), null, v)
})

const opts = (values: Record<string, string>, flags: string[] = []) => ({get: (n: string) => values[n], has: (n: string) => n in values || flags.includes(n), int: (_: string, d: number) => d})
type Check = {status: string; name: string; detail: string}

test('doctor names the Node version of the agent hook and of the Git hook apart from its own', async t => {
  const dir = tempDir('unit-node-notice')
  t.after(() => removeDir(dir))
  execFileSync('git', ['init', '-q'], {cwd: dir})
  writeFileSync(join(dir, 'a.js'), '1\n')
  assert.equal(init(opts({build: 'node --check a.js', test: 'node --version', repo: dir}, ['no-pin', 'no-git-hooks']) as never).code, 0)
  const repo = findRepo(dir)
  const read = async () => (JSON.parse((await doctor({repo: dir, json: true})).msg).checks as Check[]).filter(c => c.name === 'hook node')

  const none = await read()
  assert.deepEqual(none.map(c => c.status), ['SKIP'], 'no hook ran: the version is not known')

  runEvent({hook_event_name: 'PreToolUse', cwd: dir, tool_name: 'Read', tool_input: {file_path: join(dir, 'a.js')}})
  assert.equal(readEvents(repo).events.at(-1)?.node, process.versions.node)
  const own = await read()
  assert.deepEqual(own.map(c => c.status), ['OK'])
  assert.match(own[0].detail, new RegExp('agent hook v' + process.versions.node.replaceAll('.', '\\.')))

  // a journal of a machine where Git finds another Node; `stopbar run` is the CLI, not a hook
  appendEvent(repo, {source: 'hook-timing', event: 'PreToolUse', adapter: 'git', gitHook: 'pre-commit', node: '26.15.0', exit: 0})
  appendEvent(repo, {source: 'hook-timing', event: 'PostToolUse', adapter: 'run', node: '26.1.0', exit: 0})
  const mixed = await read()
  assert.deepEqual(mixed.map(c => c.status), ['OK', 'WARN'])
  assert.match(mixed[1].detail, /Git hook v26\.15\.0.*26\.15\.1/)
  assert.doesNotMatch(JSON.stringify(mixed), /26\.1\.0/)

  // a later hook on a fixed version replaces the warning; text from the journal is not echoed unchecked
  appendEvent(repo, {source: 'hook-timing', event: 'PreToolUse', adapter: 'git', gitHook: 'pre-commit', node: '26.15.1', exit: 0})
  assert.deepEqual((await read()).map(c => c.status), ['OK', 'OK'])
  appendEvent(repo, {source: 'hook-timing', event: 'PreToolUse', adapter: 'git', gitHook: 'pre-commit', node: '<private>\n', exit: 0})
  const odd = await read()
  assert.deepEqual(odd.map(c => c.status), ['OK', 'WARN'])
  assert.doesNotMatch(JSON.stringify(odd), /private/)

  // a later hook of an older Stopbar logs no version: an earlier entry must not stand for it, and the line must stay
  appendEvent(repo, {source: 'hook-timing', event: 'PreToolUse', adapter: 'git', gitHook: 'pre-commit', exit: 0})
  const older = await read()
  assert.deepEqual(older.map(c => c.status), ['OK', 'SKIP'])
  assert.match(older[1].detail, /Git hook.*not known/)
})

test('doctor warns about a pinned runtime of another version, also when the kernel is the same', async t => {
  const dir = tempDir('unit-pinned-version')
  t.after(() => removeDir(dir))
  execFileSync('git', ['init', '-q'], {cwd: dir})
  writeFileSync(join(dir, 'a.js'), '1\n')
  assert.equal(init(opts({build: 'node --check a.js', test: 'node --version', repo: dir, hooks: 'git'}) as never).code, 0)
  const read = async () => (JSON.parse((await doctor({repo: dir, json: true})).msg).checks as Check[]).filter(c => c.name === 'pinned runtime')
  assert.deepEqual((await read()).map(c => c.status), ['OK'])
  const file = join(findRepo(dir).stateDir, 'runtime', 'package.json')
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')), version: '1.6.0'}))
  const old = await read()
  assert.deepEqual(old.map(c => c.status), ['WARN'])
  assert.match(old[0].detail, /1\.6\.0.*stopbar upgrade/)
})
