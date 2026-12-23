import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {withLock} from '../../dist/store.js'
import {removeDir, tempDir} from '../lib.ts'

const root = tempDir('lock-sharing')
after(() => removeDir(root))
const repo = () => ({root, gitDir: root, stateDir: tempDir('case', root)})
const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
assert.equal(child.status, 0)

type Method = 'readFileSync' | 'rmSync' | 'unlinkSync' | 'rmdirSync' | 'statSync'
function interrupt(method: Method, match: (path: string) => boolean, code: string, count: number, run: () => void, change?: () => void) {
  const io = fs as unknown as Record<Method, (...args: any[]) => any>
  const original = io[method]
  let failures = 0
  try {
    io[method] = (...args) => {
      if (match(args[0]) && failures < count) {
        failures++
        change?.()
        throw Object.assign(new Error('sharing violation'), {code})
      }
      return original(...args)
    }
    syncBuiltinESMExports()
    run()
    if (Number.isFinite(count)) assert.equal(failures, count)
    else assert.ok(failures > 0 && failures < 100)
  } finally {
    io[method] = original
    syncBuiltinESMExports()
  }
}

function crashedWriter(lock: string) {
  fs.mkdirSync(lock + '.owner')
  fs.writeFileSync(join(lock + '.owner', child.pid + '-' + randomUUID()), '')
  fs.writeFileSync(lock, String(child.pid))
}

test('a stale marker never grants access without winning a fresh directory claim', () => {
  const r = repo(), lock = join(r.stateDir, 'lock'), dir = lock + '.owner'
  crashedWriter(lock)
  const original = fs.renameSync
  let published = false
  try {
    fs.renameSync = (from, to) => {
      original(from, to)
      if (to === dir) published = true
    }
    syncBuiltinESMExports()
    withLock(r, () => {
      assert.equal(published, true, 'recovery also needs exclusive publication')
      assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
    })
  } finally {
    fs.renameSync = original
    syncBuiltinESMExports()
  }
})

test('an unclaimed empty PID cannot be reclaimed without evidence of a crash', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  fs.writeFileSync(lock, '')
  let calls = 0
  assert.throws(() => withLock(r, () => calls++, 100), /busy/)
  assert.equal(calls, 0)
  assert.equal(fs.readFileSync(lock, 'utf8'), '')
})

test('a different empty PID file is preserved if it appears during recovery', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  crashedWriter(lock)
  fs.writeFileSync(lock, '')
  const original = fs.unlinkSync
  let replaced = false, calls = 0
  try {
    fs.unlinkSync = path => {
      original(path)
      if (!replaced && String(path).startsWith(lock + '.owner')) {
        replaced = true
        fs.renameSync(lock, lock + '.old')
        fs.writeFileSync(lock, '')
      }
    }
    syncBuiltinESMExports()
    assert.throws(() => withLock(r, () => calls++, 300), /busy/)
  } finally {
    fs.unlinkSync = original
    syncBuiltinESMExports()
  }
  assert.equal(replaced, true)
  assert.equal(calls, 0)
  assert.equal(fs.readFileSync(lock, 'utf8'), '')
})

for (const method of ['readFileSync', 'rmSync'] as const) {
  test('recovery retries a transient ' + method + ' without rerunning the writer', () => {
    const r = repo(), lock = join(r.stateDir, 'lock')
    crashedWriter(lock)
    let calls = 0
    interrupt(method, p => p === lock, 'EPERM', 2, () => withLock(r, () => calls++))
    assert.equal(calls, 1)
    assert.equal(fs.existsSync(lock), false)
    assert.equal(fs.existsSync(lock + '.owner'), false)
  })
}

for (const method of ['statSync', 'readFileSync', 'rmSync', 'unlinkSync', 'rmdirSync'] as const) {
  test('release retries a transient ' + method + ' without rerunning the writer', () => {
    const r = repo(), lock = join(r.stateDir, 'lock')
    let calls = 0
    interrupt(method, p => p === lock || p.startsWith(lock + '.owner'), 'EACCES', 2, () => withLock(r, () => ++calls))
    assert.equal(calls, 1)
    assert.equal(fs.existsSync(lock), false)
    assert.equal(fs.existsSync(lock + '.owner'), false)
  })
}

test('recovery never unlinks a live replacement after a failed removal', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  crashedWriter(lock)
  let calls = 0
  interrupt('rmSync', p => p === lock, 'EBUSY', 1,
    // long enough for a slow disk: a call that ends before the removal does not test it
    () => assert.throws(() => withLock(r, () => calls++, 2000), /busy/),
    () => fs.writeFileSync(lock, String(process.pid)))
  assert.equal(calls, 0)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
})

test('release rechecks ownership after a failed removal', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  let calls = 0
  interrupt('rmSync', p => p === lock, 'EPERM', 1,
    () => assert.throws(() => withLock(r, () => calls++), /owner changed/),
    () => fs.writeFileSync(lock, '1'))
  assert.equal(calls, 1)
  assert.equal(fs.readFileSync(lock, 'utf8'), '1')
})

test('lasting sharing violations keep the interrupted lock and never call the writer', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  crashedWriter(lock)
  let calls = 0
  interrupt('rmSync', p => p === lock, 'EPERM', Infinity,
    () => assert.throws(() => withLock(r, () => calls++, 500), {code: 'EPERM'}))
  assert.equal(calls, 0)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(child.pid))
})

test('a lasting failure to remove the owner directory is reported after one callback', () => {
  const r = repo(), lock = join(r.stateDir, 'lock')
  let calls = 0
  interrupt('rmdirSync', p => p === lock + '.owner', 'EPERM', Infinity,
    () => assert.throws(() => withLock(r, () => calls++), {code: 'EPERM'}))
  assert.equal(calls, 1)
  assert.equal(withLock(r, () => 'next'), 'next')
})
