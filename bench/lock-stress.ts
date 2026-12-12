// After npm run build: node bench/lock-stress.ts --rounds 100
// Each line is a separate observation. Never retry a failed round.
import assert from 'node:assert/strict'
import {execFile, spawnSync} from 'node:child_process'
import fs, {existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {dirname, join} from 'node:path'
import {promisify} from 'node:util'
import {appendEvent, readEvents, readJournalChain, withLock} from '../dist/store.js'
import {removeDir, tempDir} from '../tests/lib.ts'
import {checkRound, type Observation} from './lock-round.ts'

const script = process.argv[1]
const repo = (root: string) => ({root, gitDir: root, stateDir: root})
const micros = () => Number(process.hrtime.bigint() / 1000n)
const exec = promisify(execFile)

function child(root: string, role: string) {
  const r = repo(root), lock = join(root, 'lock'), inside = join(root, 'inside')
  // A separate control exercises loss of the only evidence for an empty lock.
  if (role === 'empty') {
    const open = fs.openSync
    fs.openSync = (path, flags, mode) => {
      const fd = open(path, flags, mode)
      if (path === lock && flags === 'wx') process.exit(17)
      return fd
    }
    syncBuiltinESMExports()
  } else if (role === 'retire') {
    const unlink = fs.unlinkSync
    fs.unlinkSync = path => {
      unlink(path)
      if (dirname(String(path)) === lock + '.owner') process.exit(17)
    }
    syncBuiltinESMExports()
  }
  const rows: Observation[] = []
  withLock(r, () => {
    const enter = micros()
    const pid = process.pid
    const owner = readdirSync(lock + '.owner')[0]
    const check = () => {
      assert.equal(readFileSync(lock, 'utf8'), String(pid))
      assert.deepEqual(readdirSync(lock + '.owner'), [owner])
      assert.ok(owner.startsWith(pid + '-'))
    }
    check()
    const actor = Number(role)
    if (actor < 0) {
      appendEvent(r, {actor})
      process.exit(17)
    }
    writeFileSync(inside, role, {flag: 'wx'})
    appendEvent(r, {actor})
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    check()
    unlinkSync(inside)
    rows.push({actor, pid, owner, enter, leave: micros()})
  })
  console.log(JSON.stringify(rows))
}

function crash(root: string, role: string) {
  const ch = spawnSync(process.execPath, [script, '--child', root, role], {encoding: 'utf8', timeout: 30_000})
  assert.equal(ch.status, 17, ch.error?.message ?? ch.stderr)
  assert.equal(readFileSync(join(root, 'lock'), 'utf8'), role === 'empty' || role === 'retire' ? '' : String(ch.pid))
}

function unresolvedControl() {
  const root = tempDir('lock-control')
  try {
    crash(root, 'empty')
    crash(root, 'retire')
    let calls = 0
    assert.throws(() => withLock(repo(root), () => calls++, 100), /busy/)
    assert.equal(calls, 0)
    assert.equal(readFileSync(join(root, 'lock'), 'utf8'), '')
    console.log(JSON.stringify({control: 'empty lock after two interruptions', status: 'unresolved', calls}))
  } finally { removeDir(root) }
}

async function stress(rounds: number) {
  unresolvedControl()
  let failed = 0, unresolved = 0
  for (let round = 1; round <= rounds; round++) {
    const root = tempDir('lock-stress')
    const records: Observation[] = []
    try {
      crash(root, '-2')
      crash(root, '-1')
      const results = await Promise.allSettled(Array.from({length: 6}, async (_, i) => {
        const ch = await exec(process.execPath, [script, '--child', root, String(i)], {timeout: 30_000})
        records.push(...JSON.parse(ch.stdout))
      }))
      const errors = results.flatMap(v => v.status === 'rejected' ? [String(v.reason)] : [])
      assert.deepEqual(errors, [])
      const log = readEvents(repo(root))
      assert.deepEqual(log.torn, [])
      const writes = log.events.map(e => e.actor)
      assert.deepEqual(writes.slice(0, 2), [-2, -1])
      checkRound(records, writes.slice(2))
      assert.equal(readJournalChain(repo(root)).problemCount, 0)
      assert.equal(existsSync(join(root, 'lock')), false)
      assert.equal(existsSync(join(root, 'lock.owner')), false)
      console.log(JSON.stringify({round, records, writes, ok: true}))
    } catch (e) {
      failed++
      const blocked = existsSync(join(root, 'lock')) || existsSync(join(root, 'lock.owner'))
      if (blocked) unresolved++
      console.log(JSON.stringify({round, records, ok: false, unresolved: blocked, error: String(e).replaceAll(root, '<fixture>')}))
    } finally { removeDir(root) }
  }
  console.log(JSON.stringify({rounds, passed: rounds - failed, failed, unresolved}))
  if (failed) process.exitCode = 1
}

if (process.argv[2] === '--child') child(process.argv[3], process.argv[4])
else {
  const rounds = Number(process.argv[3])
  if (process.argv[2] !== '--rounds' || !Number.isSafeInteger(rounds) || rounds < 1) throw new Error('expected --rounds N')
  await stress(rounds)
}
