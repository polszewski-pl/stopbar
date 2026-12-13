import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {removeDir} from '../lib.ts'

test('a shifted base cannot carry a bound approval through Git', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'stopbar-unit-review-'))
  t.after(() => removeDir(cwd))
  const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(cwd,'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const options = {cwd, env, windowsHide: true, encoding: 'utf8' as const}
  const git = (...args: string[]) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],options)
  const sb = (...args: string[]) => execFileSync(process.execPath, [cli,...args],options)
  const refuse = (...args: string[]) => assert.ok([1,2].includes(spawnSync(process.execPath,[cli,...args],options).status ?? -1))
  const review = () => JSON.parse(sb('review-tests','--json'))
  git('init','--template=','--initial-branch=main')
  const binary = join(cwd, 'private-name.test.js')
  writeFileSync(binary, Buffer.from([0,1,2,255]))
  git('add','.')
  git('commit','-m','first')
  git('branch','baseline')
  writeFileSync(join(cwd,'app.js'),'')
  git('add','.')
  git('commit','-m','production')
  sb('init','--build','node --check app.js','--test','node --version','--base-ref','baseline','--no-pin','--no-git-hooks','--require-run')
  writeFileSync(binary, Buffer.from([0,255,1,2]))
  writeFileSync(join(cwd,'jest.config.js'),'// <private-marker>')
  sb('run','build')
  sb('run','test')
  const a = review()
  assert.deepEqual(a.changes.map((c: {kind:string}) => c.kind), ['config','test'])
  assert.notEqual(a.changes[1].before, a.changes[1].after)
  const args = ['approve-tests','--rev',String(a.reviewRevision),'--digest',a.digest]
  git('branch','-f','baseline','HEAD')
  assert.notEqual(review().digest,a.digest)
  refuse(...args)
  git('branch','-f','baseline','HEAD~1')
  sb(...args)
  git('branch','-f','baseline','HEAD')
  refuse('git-hook','pre-commit')
})
