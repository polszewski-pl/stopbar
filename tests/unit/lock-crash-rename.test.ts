// The state store with real processes:
// - withLock: a lock file whose owner process has ended is taken over at once; a live owner keeps it until the wait ends;
// - a hook process killed after the state write of a gate result and before its event log entry: the result is on disk,
//   the next call takes over the lock the dead process left, and the same result delivered again is not counted twice;
// - atomicWrite: a rename of state.json refused for a moment (on Windows another process holds the file open without
//   delete sharing; elsewhere an injected EPERM) is retried, a lasting refusal throws and leaves the old state.json.
import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import fs, {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {findRepo} from '../../dist/repo.js'
import {readState, withLock, writeState} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'
import {kitRunId} from './gate-helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const DIR = tempDir('unit-lock-crash-rename')
after(() => removeDir(DIR))
const {repo, event, pre, fail, client, withId, kernelOf, okRevOf, decide, refused, BUILD, TEST} = kitRunId(join(DIR, 'repos'))
const stateDir = (d: string) => join(d, '.git', 'stopbar')
const entries = (d: string) => readFileSync(join(stateDir(d), 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

test('withLock: the lock of an ended process is taken over at once; a live owner keeps it until the wait ends', async () => {
  const d = repo(), r = findRepo(d), lock = join(stateDir(d), 'lock')
  const ended = spawnSync(process.execPath, ['-e', '0'])
  assert.equal(ended.status, 0)
  writeFileSync(lock, String(ended.pid))
  const t0 = Date.now()
  assert.equal(withLock(r, () => 'ran', 10_000), 'ran')
  assert.ok(Date.now() - t0 < 10_000, `taken over at once, not after the wait (${Date.now() - t0} ms)`)
  assert.equal(existsSync(lock), false, 'the lock is released after the call')
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'})
  try {
    writeFileSync(lock, String(live.pid))
    assert.throws(() => withLock(r, () => 'ran', 300), /busy/, 'a live owner keeps the lock')
    assert.equal(readFileSync(lock, 'utf8'), String(live.pid), 'the lock of a live owner is not taken over')
  } finally { live.kill() }
  await once(live, 'exit')
  assert.equal(withLock(r, () => 'ran', 10_000), 'ran', 'free once the owner has ended')
})

test('a hook process killed between the state write of a failed run and its log entry: the failure is on disk and counted once', () => {
  const d = repo()
  client(d, BUILD, withId()); client(d, TEST, withId())
  const k0 = kernelOf(d)
  assert.equal(okRevOf(d, 'test'), k0.treeRev)
  // the process ends itself the moment it would append the log entry of the gate result (after the state write)
  const killer = join(DIR, 'kill-before-log.mjs')
  writeFileSync(killer, [
    "import fs from 'node:fs'", "import {syncBuiltinESMExports} from 'node:module'",
    'const orig = fs.writeSync',
    "fs.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes('\"source\":\"post:fulltest')) process.kill(process.pid, 'SIGKILL'); return orig(...a) }",
    'syncBuiltinESMExports()', ''].join('\n'))
  const id = withId()
  assert.equal(pre(d, TEST, id).code, 0)
  const failure = event(d, 'PostToolUseFailure', 'Bash', {command: TEST}, {error: 'Command failed with exit code 1', is_interrupt: false, ...id})
  const n0 = entries(d).length
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(killer).href, CLI, 'hook'], {input: JSON.stringify(failure), encoding: 'utf8'})
  assert.ok(p.signal === 'SIGKILL' || (process.platform === 'win32' && p.status === 1), `killed: status ${p.status} signal ${p.signal}`)
  assert.equal(p.stdout + p.stderr, '', 'the killed process printed nothing')
  const k1 = kernelOf(d)
  assert.equal(k1.testFails, k0.testFails + 1, 'the failure is in state.json')
  assert.notEqual(okRevOf(d, 'test'), k1.treeRev, 'the gate is red on disk')
  assert.equal(entries(d).slice(n0).some((e) => String(e.source).startsWith('post:fulltest')), false, 'no log entry of the result: killed before it')
  assert.equal(existsSync(join(stateDir(d), 'lock')), true, 'the dead process left its lock')
  // the next calls take over the lock and read the failure; the same event delivered again is not counted twice
  const v = decide(d)
  refused(v, 'after the kill', [])
  const again = fail(d, TEST, 'Command failed with exit code 1', id)
  assert.equal(kernelOf(d).testFails, k1.testFails, `delivered again: not counted (stopbar ${again.code})`)
  assert.equal(existsSync(join(stateDir(d), 'lock')), false, 'the lock is released by the next call')
})

type FsRec = Record<'renameSync', (...a: unknown[]) => unknown>
/** Counts the renames onto state.json; with `refuse(n)` the n-th rename onto it throws EPERM (injected, off Windows);
 *  `before(n)` runs before the n-th rename. */
function renames<T>(refuse: (n: number) => boolean, f: () => T, before: (n: number) => void = () => {}): {result?: T; error?: NodeJS.ErrnoException; calls: number} {
  const FS = fs as unknown as FsRec, orig = FS.renameSync
  let calls = 0
  FS.renameSync = (...a) => {
    if (basename(String(a[1])) === 'state.json') { before(++calls); if (refuse(calls)) throw Object.assign(new Error('EPERM: operation not permitted, rename (injected)'), {code: 'EPERM'}) }
    return orig(...a)
  }
  syncBuiltinESMExports()
  try { return {result: f(), calls} } catch (e) { return {error: e as NodeJS.ErrnoException, calls} } finally { FS.renameSync = orig; syncBuiltinESMExports() }
}
/** Windows: another process opens `file` without delete sharing (a rename onto it is refused) until it ends; resolves
 *  once the file is held. */
async function holder(file: string) {
  const wait = 'Start-Sleep -Seconds 60'
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = [System.IO.File]::Open('${file}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); ${wait}; $f.Close()`], {stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true})
  let out = ''
  await new Promise<void>((ok, bad) => { ps.stdout.on('data', (b) => { out += b; if (out.includes('held')) ok() }); ps.on('exit', (c) => bad(new Error(`holder ended (${c}) before it held ${file}`))) })
  return ps
}

test('atomicWrite: a rename of state.json refused for a moment is retried; a lasting refusal throws and keeps the old state.json', async () => {
  const d = repo(), r = findRepo(d), file = join(stateDir(d), 'state.json')
  const s0 = readState(r)
  const s1 = {...s0, runs: {...s0.runs, done: ['rename-retry-1']}}
  const win = process.platform === 'win32'
  // refused for a moment: on Windows the holder process ends before the second try (its handle closes with it), so the
  // first try met the real refusal; elsewhere the first two tries are refused (injected)
  const hold = win ? await holder(file) : null
  const a = renames(win ? () => false : (n) => n <= 2, () => writeState(r, s1), (n) => { if (hold && n === 2) hold.kill() })
  if (hold) await once(hold, 'exit')
  assert.equal(a.error, undefined, `retried until the rename went through: ${a.error?.message}`)
  assert.ok(a.calls >= 2, `at least one refused rename before the one that went through (${a.calls} calls)`)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), s1, 'state.json holds the new state')
  // a lasting refusal: the write throws after its retries, state.json keeps the previous state, no temp file is left
  const before = readFileSync(file, 'utf8')
  const hold2 = win ? await holder(file) : null
  try {
    const b = renames(win ? () => false : () => true, () => writeState(r, {...s1, runs: {...s1.runs, done: ['rename-retry-2']}}))
    assert.ok(b.error && ['EPERM', 'EACCES', 'EBUSY'].includes(b.error.code ?? ''), `throws the refusal: ${b.error?.code}`)
    assert.ok(b.calls > 2, `retried before it gave up (${b.calls} calls)`)
  } finally { hold2?.kill() }
  if (hold2) await once(hold2, 'exit')
  assert.equal(readFileSync(file, 'utf8'), before, 'state.json unchanged')
  assert.deepEqual(readdirSync(stateDir(d)).filter((f) => f.endsWith('.tmp')), [], 'no temp file left')
})
