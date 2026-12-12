import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs, {existsSync, readFileSync, utimesSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {JOURNAL_IO, readJournalChain, withLock} from '../../dist/store.js'
import {tempDir, removeDir} from '../lib.ts'

const root = tempDir('lock-owner')
after(()=>removeDir(root))
const repo = (name:string) => ({root, gitDir:root, stateDir:tempDir(name,root)})

test('withLock and the journal reader agree that a live owner after 61 seconds is still busy', () => {
  const r = repo('older')
  const lock = join(r.stateDir,'lock')
  const before = {...JOURNAL_IO}
  try {
    Object.assign(JOURNAL_IO,{pairTries:1})
    withLock(r,()=>{
      const old = new Date(Date.now()-61_000)
      utimesSync(lock,old,old)
      assert.equal(readJournalChain(r).busy,true)
      assert.throws(()=>withLock(r,()=>{},5),/busy/)
      assert.ok(existsSync(lock))
    })
    assert.equal(existsSync(lock),false)
  } finally { Object.assign(JOURNAL_IO,before) }
})

test('a replaced owner record is never released by the previous writer', () => {
  const r = repo('changed')
  const lock = join(r.stateDir,'lock')
  assert.throws(()=>withLock(r,()=>writeFileSync(lock,'1')),/owner/i)
  assert.equal(readFileSync(lock,'utf8'),'1')
})

test('a brief Windows sharing violation retries acquisition, a lasting one never runs the callback', () => {
  const r = repo('retry')
  const lock = join(r.stateDir,'lock')
  const io = fs as unknown as Record<'openSync', (...a:any[])=>number>
  const open = io.openSync
  let failures = 2, calls = 0
  try {
    io.openSync = (...a)=>{
      if (a[0]===lock && a[1]==='wx' && failures-- > 0) throw Object.assign(new Error('sharing violation'),{code:'EPERM'})
      return open(...a)
    }
    syncBuiltinESMExports()
    withLock(r,()=>calls++)
    assert.equal(calls,1)
    assert.ok(failures < 0)
    failures = Infinity
    assert.throws(()=>withLock(r,()=>calls++,200),{code:'EPERM'})
    assert.equal(calls,1)
  } finally {
    io.openSync=open
    syncBuiltinESMExports()
  }
})

test('several processes recover an interrupted writer without overlapping their critical sections', () => {
  const r = repo('interrupted')
  const store = new URL('../../dist/store.js',import.meta.url).href
  const prelude = `import {withLock} from ${JSON.stringify(store)}; const r = ${JSON.stringify(r)};`
  const crashed = spawnSync(process.execPath,['--input-type=module','-e',prelude+'withLock(r,()=>process.exit(17))'])
  assert.equal(crashed.status,17)
  const f = join(r.stateDir,'lock')
  assert.ok(existsSync(f))
  const runner = join(r.stateDir,'writers.mjs')
  const entry = join(r.stateDir,'entered')
  writeFileSync(runner, prelude+`
    import {spawn} from 'node:child_process'
    import {writeFileSync, unlinkSync} from 'node:fs'
    if(process.argv[2]) {
      withLock(r,()=>{
        writeFileSync(${JSON.stringify(entry)}, 'inside', {flag:'wx'})
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)
        unlinkSync(${JSON.stringify(entry)})
      })
    } else await Promise.all(Array.from({length:6},()=>new Promise((resolve,reject)=>{
      const ch=spawn(process.execPath,[process.argv[1],'child'],{stdio:'inherit'})
      ch.on('close',code=>code===0?resolve():reject(new Error('writer '+code)))
    })))
  `)
  const result = spawnSync(process.execPath,[runner],{encoding:'utf8',timeout:30_000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(existsSync(f),false)
})

test('a process interrupted after exclusive open but before PID write leaves a recoverable lock', () => {
  const r = repo('interrupted-open')
  const lock = join(r.stateDir,'lock')
  const store = new URL('../../dist/store.js',import.meta.url).href
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'
    import {syncBuiltinESMExports} from 'node:module'
    import {withLock} from ${JSON.stringify(store)}
    const open=fs.openSync
    fs.openSync=(file,flags,...rest)=>{
      const fd=open(file,flags,...rest)
      if(file===${JSON.stringify(lock)} && flags==='wx')process.exit(17)
      return fd
    }
    syncBuiltinESMExports()
    withLock(${JSON.stringify(r)},()=>{})
  `])
  assert.equal(child.status,17)
  assert.equal(readFileSync(lock,'utf8'),'')
  assert.equal(withLock(r,()=>42,500),42)
  assert.equal(existsSync(lock),false)
})
