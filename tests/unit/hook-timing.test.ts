import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, join} from 'node:path'
import {after, test} from 'node:test'
import {runEvent} from '../../dist/hook.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitFaults} from './gate-helpers.ts'

const dir = tempDir('unit-hook-timing')
after(() => removeDir(dir))
const {repo, FS} = kitFaults(dir)
const phases = ['lockWaitMs', 'snapshotMs', 'decisionMs', 'persistenceMs'] as const
function timings(d: string) {
  return readFileSync(join(d, '.git', 'stopbar', 'events.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(e => e.source === 'hook-timing')
}

test('one timing per call, with fresh counters and the original handler interval', () => {
  const d = repo(), n = timings(d).length
  for (const [i, input] of [
    {hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {command: ':'}, tool_response: {exitCode: 0}},
    {hook_event_name: 'Stop'},
    {hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd_turn__summary'},
  ].entries()) {
    const result = runEvent({...input, cwd: d})
    assert.equal(result.code, i === 1 ? 2 : 0, result.msg)
    const rows = timings(d), row = rows.at(-1)
    assert.equal(rows.length, n + i + 1)
    assert.equal(row.event, input.hook_event_name)
    assert.equal(row.exit, result.code)
    for (const key of phases) assert.ok(Number.isFinite(row[key]) && row[key] >= 0, key)
    const sum = phases.reduce((total, key) => total + row[key], 0)
    assert.ok(Math.abs(sum - row.handlerMs) <= 0.503)
    if (i === 2) { assert.equal(row.snapshotMs, 0); assert.equal(row.persistenceMs, 0) }
    else assert.ok(row.snapshotMs > 0)
  }
})

test('a changed post attributes lock acquisition, reads, snapshot and writes separately', () => {
  const d = repo(), file = join(d, 'src', 'a.mjs')
  writeFileSync(file, 'export const a = 300\n')
  // The initial state read must not consume the delay for the later atomic state save.
  const pending = new Set(['rename:lock.owner', 'read:config.json', 'read:snapshot.index', 'rename:state.json', 'write:journal'])
  function delay(name: string) {
    if (pending.delete(name)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
  }
  const {renameSync, readFileSync, writeSync} = FS
  try {
    FS.renameSync = (...a) => { delay('rename:' + basename(String(a[1]))); return renameSync(...a) }
    FS.readFileSync = (...a) => { delay('read:' + basename(String(a[0]))); return readFileSync(...a) }
    FS.writeSync = (...a) => {
      if (typeof a[1] === 'string' && a[1].includes('"source":"post:')) delay('write:journal')
      return writeSync(...a)
    }
    syncBuiltinESMExports()
    const result = runEvent({cwd: d, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: {file_path: file}, tool_response: {success: true}})
    assert.equal(result.code, 0, result.msg)
  } finally { Object.assign(FS, {renameSync, readFileSync, writeSync}); syncBuiltinESMExports() }
  assert.deepEqual([...pending], [])
  const row = timings(d).at(-1)
  for (const key of phases) assert.ok(row[key] >= (key === 'persistenceMs' ? 26 : 13), key)
})
