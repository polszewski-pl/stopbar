import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {removeDir} from '../lib.ts'

test('ambiguous approval options cannot fall back to revision-only consent', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'stopbar-unit-review-args-'))
  t.after(() => removeDir(cwd))
  const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(cwd,'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const options = {cwd, env, windowsHide: true, encoding: 'utf8' as const}
  execFileSync('git',['init','--template=','--initial-branch=main'],options)
  writeFileSync(join(cwd,'jest.config.js'),'// new config')
  execFileSync(process.execPath,[cli,'init','--no-pin','--no-git-hooks','--build','node --check jest.config.js','--test','node --version'],options)
  const {digest,reviewRevision} = JSON.parse(execFileSync(process.execPath,[cli,'review-tests','--json'],options))
  assert.ok(reviewRevision > 0)
  const rev = ['--rev',String(reviewRevision)]
  const state = () => readFileSync(join(cwd,'.git','stopbar','state.json'),'utf8')
  const before = state()
  for (const args of [[...rev,'--digest='+'a'.repeat(64)], [...rev,'--digest',digest,'--digest','bad'],
      [...rev,...rev,'--digest',digest], ['--digset',digest], ['--rev']]) {
    const child = spawnSync(process.execPath,[cli,'approve-tests',...args],options)
    assert.equal(child.status,1)
    assert.equal(state(),before)
  }
})
