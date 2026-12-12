import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {probe, ProbeError} from '../../dist/probe/index.js'
import {defineModel} from '../../dist/probe/sdk.js'
import {removeDir, tempDir} from '../lib.ts'

const root = tempDir('probe-evidence')
after(() => removeDir(root))

function fixture(name: string, execute = 'return {ok:true, steps:run.actions.length, cov:{reads:1}}') {
  const work = join(root, name)
  mkdirSync(work)
  const target = join(work, 'model.mjs')
  writeFileSync(target, `
    let calls=0
    export default {
      name:'counter', description:'fixture', generate: seed=>({seed, actions:['generated']}),
      async execute(run) {
        calls++
        const fail = what=>({ok:false, mismatch:{step:0, action:run.actions[0],what,expected:1,actual:2}})
        ${execute}
      }
    }
  `)
  return {work, target, out:join(work,'out'), jobs:1, record:false, log:()=>{}}
}

test('a regression-only probe never reports a pass when no case was selected', async () => {
  const opts = {...fixture('empty'), regressionsOnly:true}
  await assert.rejects(probe(opts), ProbeError)
  const regressions = join(opts.work,'cases')
  mkdirSync(regressions)
  writeFileSync(join(regressions,'summary.json'), '{}')
  await assert.rejects(probe({...opts, regressions}), ProbeError)
  await assert.rejects(probe({...opts, regressionsOnly:false, runs:0}), ProbeError)
})

test('missing explicit regression directory cannot pass even with random runs', async () => {
  const opts = fixture('missing')
  await assert.rejects(probe({...opts, runs:1, regressions:join(opts.work,'missing')}), ProbeError)
})

test('a broken case cannot silently disappear among passing regressions', async () => {
  const opts = fixture('broken')
  const regressions = join(opts.work,'cases')
  mkdirSync(regressions)
  writeFileSync(join(regressions,'valid.json'), JSON.stringify({run:{seed:1,actions:['read']}}))
  for (const data of ['{', '{"run":{"seed":2}}']) {
    writeFileSync(join(regressions,'broken.json'), data)
    await assert.rejects(probe({...opts, regressions, regressionsOnly:true}), /broken\.json/)
  }
})

test('regression-only summaries count the steps and coverage of the executed cases', async () => {
  const opts = fixture('summary')
  const regressions = join(opts.work,'cases')
  mkdirSync(regressions)
  writeFileSync(join(regressions,'valid.json'), JSON.stringify({run:{seed:1,actions:['read']}}))
  const {summary} = await probe({...opts, regressions, regressionsOnly:true})
  assert.equal(summary.steps,1)
  assert.equal(summary.coverage.reads,1)
})

test('the installed package carries the default wrapper regression directory', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'))
  assert.ok(pkg.files.includes('tests/regressions/'))
})

test('an action that mutates its input cannot rewrite the recorded sequence or its mismatch', async () => {
  const t = defineModel({name:'mutating', description:'', minSteps:1, maxSteps:1, setup:()=>0,
    actions:[{name:'read', gen:()=>({nested:{n:1}}), run:(_s,args,check)=>{
      const a = args as {nested:{n:number}}
      const previous = a.nested.n++
      check.eq('value', previous, 2)
    }}]})
  const run = t.generate(1)
  const original = structuredClone(run)
  const result = await t.execute(run,root)
  assert.equal(result.ok,false)
  assert.deepEqual(run,original)
  assert.deepEqual(result.mismatch.action,original.actions[0])
  assert.deepEqual(await t.execute(run,root), result)
})

test('an unconfirmed failure cannot be saved as a minimal reproduction', async () => {
  for (const next of ["return {ok:true,steps:1,cov:{}}", "return fail('different')"]) {
    const opts = fixture(next.includes('different') ? 'changed' : 'flaky', "if(calls===1)return fail('initial'); "+next)
    const messages:string[]=[]
    const result = await probe({...opts,runs:1,log:s=>messages.push(s)})
    assert.equal(result.ok,false)
    assert.equal(result.summary.failed,1)
    assert.deepEqual(readdirSync(opts.out).filter(f=>f.startsWith('repro-')),[])
    assert.match(messages.join('\n'),/unconfirmed/i)
  }
})

test('a random run and saved regressions with the same seed keep separate evidence', async () => {
  const opts = fixture('collisions', "return fail('wrong value')")
  const regressions = join(opts.work,'cases')
  mkdirSync(regressions)
  for(const name of ['old','new']) writeFileSync(join(regressions,name+'.json'),JSON.stringify({run:{seed:1,actions:[name]}}))
  const result = await probe({...opts,runs:1,regressions})
  assert.equal(result.summary.failed,3)
  const repros = readdirSync(opts.out).filter(f=>f.startsWith('repro-'))
  assert.deepEqual(repros.map(f=>JSON.parse(readFileSync(join(opts.out,f),'utf8')).run.actions[0]).sort(),['generated','new','old'])
})
