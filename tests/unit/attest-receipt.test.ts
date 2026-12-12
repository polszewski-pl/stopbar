import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'

const cwd = tempDir('receipt')
after(() => removeDir(cwd))
const cli = fileURLToPath(new URL('../../bin/stopbar.mjs',import.meta.url))
function run(...args: string[]) {
  const p = spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8'})
  if (args[1] !== 'test') assert.equal(p.status,0,p.stderr)
  return p.stdout
}
test('attest binds PASS, FAIL and UNKNOWN to the actual counted snapshot',()=>{
  execFileSync('git',['init','-q'],{cwd})
  writeFileSync(join(cwd,'build.mjs'),'')
  writeFileSync(join(cwd,'suite.mjs'),'process.exitCode=1')
  run('init','--no-pin','--build','node build.mjs','--test','node suite.mjs')
  const read = () => JSON.parse(run('attest'))
  assert.equal(read().evidence?.outcome,'UNKNOWN')
  run('run','build')
  run('run','test')
  const a=read()
  assert.equal(a.evidence.version,1)
  assert.equal(a.evidence.outcome,'FAIL')
  assert.equal(a.evidence.scope.build,'PASS')
  assert.equal(a.evidence.scope.fullTests,'FAIL')
  assert.equal(a.evidence.inputHash,a.repository.workingTreeSnapshot)
  assert.match(run('attest','--format','md'),/fullTests=FAIL/)
  writeFileSync(join(cwd,'suite.mjs'),'process.exitCode=0')
  assert.equal(read().evidence.outcome,'UNKNOWN')
  run('run','build')
  run('run','test')
  const b=read()
  assert.equal(b.evidence.outcome,'PASS')
  assert.notEqual(a.evidence.operationId,b.evidence.operationId)
  assert.equal(b.evidence.evidenceDigest,b.log.sha256)
})
