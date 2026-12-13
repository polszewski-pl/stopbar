import {removeDir} from '../lib.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {renameSync, mkdtempSync, writeFileSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

test('a human review binds a counted protected diff across production edits in a synthetic repository', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'stopbar-unit-agent-status-'))
  t.after(() => removeDir(cwd))
  const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(cwd,'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const run = (binary: string, args: string[]) => execFileSync(binary, args, {cwd, env, windowsHide: true, encoding: 'utf8'}).trim()
  const git = (...args: string[]) => run('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args])
  const sb = (...args: string[]) => run(process.execPath, [cli,...args])
  git('init','--template=','--initial-branch=main')
  writeFileSync(join(cwd,'add.mjs'), 'export const x = 1\n')
  writeFileSync(join(cwd,'add.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1,1)\n')
  git('add','--','add.mjs','add.test.mjs')
  git('commit','-m','synthetic baseline')
  sb('init','--build','node --check add.mjs','--test','node --test add.test.mjs','--no-pin','--no-git-hooks','--require-run')
  const journal = join(cwd,'.git','stopbar','events.jsonl')
  const state = join(cwd,'.git','stopbar','state.json')
  const review = () => {
    const before = readFileSync(state,'utf8')
    const report = JSON.parse(sb('review-tests','--json'))
    assert.equal(readFileSync(state,'utf8'),before)
    assert.match(report.digest,/^[0-9a-f]{64}$/)
    return report
  }
  const compile = () => sb('run','build')
  writeFileSync(join(cwd,'add.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(2,2)\n')
  compile()
  const a = review()
  assert.equal(a.counted,true)
  assert.deepEqual(a.changes.map((c: {path:string}) => c.path), ['add.test.mjs'])
  assert.ok(a.reviewRevision > 0)
  assert.equal(JSON.stringify(a).includes('assert.equal'),false)
  const approve = (digest: string) => sb('approve-tests','--rev',String(a.reviewRevision),'--digest',digest)
  const before = readFileSync(state,'utf8')
  assert.throws(() => approve('0'.repeat(64)))
  assert.throws(() => sb('approve-tests','--digest',a.digest))
  assert.equal(readFileSync(state,'utf8'),before)
  writeFileSync(join(cwd,'add.mjs'), 'export const x = 3\n')
  assert.equal(review().counted,false)
  assert.throws(() => approve(a.digest))
  compile()
  const b = review()
  assert.equal(a.digest,b.digest)
  assert.equal(a.reviewRevision,b.reviewRevision)
  assert.match(approve(b.digest),/tainted=false/)
  assert.ok(readFileSync(journal,'utf8').includes(b.digest))
  renameSync(join(cwd,'add.test.mjs'),join(cwd,'rename.test.mjs'))
  const c = review()
  assert.notEqual(c.digest,b.digest)
  assert.deepEqual(c.changes.map((row: {status:string}) => row.status), ['D','A'])
  assert.throws(() => approve(b.digest))
  compile()
  assert.throws(() => approve(b.digest))
  assert.equal(JSON.parse(sb('status','--agent')).blockers.includes('review'),true)
})
