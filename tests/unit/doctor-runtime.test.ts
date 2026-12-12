import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'

const root = tempDir('doctor-runtime')
after(()=>removeDir(root))
const cli = fileURLToPath(new URL('../../bin/stopbar.mjs',import.meta.url))
function run(repo: string, ...args: string[]) {
  const p = spawnSync(process.execPath,[cli,...args,'--repo',repo],{encoding:'utf8'})
  if (args[0] !== 'doctor') assert.equal(p.status,0,p.stderr)
  return p.stdout + p.stderr
}
type Check = {name:string; status:string; detail:string}
const checks = (repo:string):Check[]=>JSON.parse(run(repo,'doctor','--json')).checks
const init = (repo:string,...extra:string[]) => run(repo,'init','--build','node build.mjs','--test','node --test','--cli','pnpm exec stopbar',...extra)
function fixture() {
  const repo = tempDir('repo',root)
  execFileSync('git',['init','-q'],{cwd:repo})
  const hooks=join(repo,'custom-hooks')
  mkdirSync(hooks)
  execFileSync('git',['config','--local','core.hooksPath','custom-hooks'],{cwd:repo})
  writeFileSync(join(repo,'build.mjs'),'')
  init(repo)
  return {repo,hooks}
}

test('doctor verifies direct and delegated calls from the active hooks directory without executing them',()=>{
  const {repo,hooks}=fixture()
  writeFileSync(join(hooks,'pre-commit'),'#!/bin/sh\npnpm exec stopbar git-hook pre-commit\n')
  writeFileSync(join(hooks,'pre-push'),'#!/bin/sh\nexec sh ./custom-hooks/check-push.sh "$@"\n')
  writeFileSync(join(hooks,'check-push.sh'),'#!/bin/sh\nexec node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs" git-hook pre-push -- "$@"\n')
  const result=checks(repo)
  assert.equal(result.find(c=>c.name==='hooks git')?.status,'OK')
  assert.match(result.find(c=>c.name==='hooks git')!.detail,/pre-push.*check-push\.sh/)
})

test('doctor distinguishes a broken local delegate from an unresolved dynamic command',()=>{
  const {repo,hooks}=fixture()
  writeFileSync(join(hooks,'pre-commit'),'exec sh ./custom-hooks/missing.sh\n')
  writeFileSync(join(hooks,'pre-push'),'exec sh "$HOOK"\n')
  const result=checks(repo)
  assert.ok(result.some(c=>c.status==='FAIL' && /broken.*missing\.sh/i.test(c.detail)))
  assert.ok(result.some(c=>c.status==='WARN' && /unresolved.*pre-push/i.test(c.detail)))
})

test('doctor cannot infer a call from printed commands or a delegation cycle',()=>{
  const {repo,hooks}=fixture()
  writeFileSync(join(hooks,'pre-commit'),'echo stopbar git-hook pre-commit > accidental-run\n')
  writeFileSync(join(hooks,'pre-push'),'exec sh ./custom-hooks/helper.sh\n')
  writeFileSync(join(hooks,'helper.sh'),'exec sh ./custom-hooks/pre-push\n')
  const result=checks(repo)
  assert.equal(existsSync(join(repo,'accidental-run')),false)
  assert.ok(result.some(c=>c.status==='FAIL' && /cycle/i.test(c.detail)))
  assert.ok(!result.some(c=>c.name==='hooks git' && c.status==='OK'))
})

test('operator hints use the pin until reinitialization with --no-pin, even with an old copy left on disk',()=>{
  const {repo}=fixture()
  const pin = 'node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs"'
  assert.ok(run(repo,'status').includes(pin+' run test'))
  assert.ok(checks(repo).some(c=>c.name==='gate commands' && c.detail.includes(pin+' run build')))
  init(repo,'--force','--no-pin')
  assert.ok(run(repo,'status').includes('pnpm exec stopbar run test'))
  const unpinned=checks(repo)
  assert.ok(unpinned.some(c=>c.name==='gate commands' && c.detail.includes('pnpm exec stopbar run build')))
  assert.ok(!unpinned.find(c=>c.name==='hooks git')?.detail.includes(pin))
})
