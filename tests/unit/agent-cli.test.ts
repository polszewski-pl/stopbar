import {removeDir} from '../lib.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, writeFileSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

test('status --agent is a read-only projection of the real gate in a Git repository', t => {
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
  function status(action: string) {
    const prev = JSON.parse(sb('status','--json'))
    const saved = () => readFileSync(join(prev.stateDir,'state.json'),'utf8')
    const before = saved()
    const out = sb('status','--agent')
    assert.ok(out.startsWith('{'), 'status --agent must return an object')
    const projection = JSON.parse(out)
    assert.equal(projection.action, action)
    assert.equal(projection.commitAllowedNow, prev.commitAllowedNow)
    assert.equal(projection.counted, prev.workingTreeCounted)
    assert.equal(out.includes('add.test.mjs'), false)
    assert.equal(out.includes('stateDir'), false)
    assert.equal(sb('status','--agent'),out)
    assert.equal(saved(),before)
    return projection
  }
  status('run_build')
  sb('run','build')
  status('run_test')
  sb('run','test')
  status('ready')
  writeFileSync(join(cwd,'add.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(2,2)\n')
  status('run_build')
  sb('run','build')
  sb('run','test')
  const request = status('request_review')
  assert.equal(request.actor,'human')
  assert.ok(request.reviewRevision > 0)
  assert.deepEqual(request.blockers,['review'])
})
