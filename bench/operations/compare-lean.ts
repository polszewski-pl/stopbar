// Differential check after build and scripts/verify-lean.ts. CI reuses the local Lake build.
// The Lean wire format is fixed here, independently of kernel.gen.js and its CODEC.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {initKernel, kstep, decode, type Req, type Params} from '../../dist/engine.js'
import {kernel} from '../../dist/kernel.js'
import {lcg, randomRequest} from '../../dist/verify.js'

const root = resolve(import.meta.dirname, '../..')
const project = join(root, '.test-out', 'lean-project')
const source = readFileSync(join(project, 'StopbarKernel.lean'))
assert.deepEqual(source, readFileSync(join(root, 'proofs', 'StopbarKernel.lean')))
const ops = ['EDIT_CODE','EDIT_TEST','RUN_BUILD','RUN_TESTS','READ_SECRET','SHELL',
  'APPROVE_TESTS','APPROVE_SHELL','RESUME','COMMIT','CLEAR_SECRET']
const fields = ['treeRev','buildOkRev','testsOkRev','suspRev','testsTainted','secretTainted','shellToken',
  'buildFails','testFails','spent','capNow','halted','decision','commitExecuted','gRev','gBuildOk','gTestsOk',
  'gSuspRev','gMaxAppr','gBuildFails','gTestFails']
const bools = new Set(['testsTainted','secretTainted','shellToken','halted','commitExecuted','gBuildOk','gTestsOk'])
const decisions = ['ALLOW','BLOCK','PAUSE']
const seed = 20261216, rnd = lcg(seed)
const run = (maxRetries:number, cap:number, steps:Req[]) => ({params:{maxRetries,cap}, steps})
const build: Req = {op:'RUN_BUILD', passed:true}
const pass: Req = {op:'RUN_TESTS', passed:true, fullSuite:true}
const commit: Req = {op:'COMMIT'}
const edit: Req = {op:'EDIT_TEST', suspicious:true}
const traces = [
  run(2,20,[commit, build, pass, commit, {op:'EDIT_CODE'},commit,pass,build,commit]),
  run(2,20,[edit,{op:'APPROVE_TESTS',approveRev:1},edit,build,pass,commit,
    {op:'APPROVE_TESTS',approveRev:1},commit,{op:'APPROVE_TESTS',approveRev:2},commit]),
  run(2,2,[{op:'RUN_BUILD',cost:1},{op:'RUN_BUILD',cost:1},commit,
    {op:'RESUME',extra:2},{op:'EDIT_CODE',cost:3},commit]),
  run(2,20,[{op:'READ_SECRET'},{op:'SHELL',risky:true},{op:'APPROVE_SHELL'},{op:'SHELL',risky:true},
    {op:'CLEAR_SECRET'},build,{op:'RUN_TESTS',passed:true},commit,pass,commit]),
  run(1,1,[{op:'RESUME',cost:1},{op:'APPROVE_SHELL',cost:1},{op:'CLEAR_SECRET',cost:1},
    {op:'APPROVE_TESTS',cost:1},commit]),
]
for (let i=0; i<120; i++) traces.push(run(1+Math.floor(rnd()*4),1+Math.floor(rnd()*60),
  Array.from({length:25}, () => randomRequest(rnd))))
const normalize = (q:Req) => ({cost:0, passed:false, fullSuite:false, suspicious:false,
  risky:false, treeChanged:false, approveRev:0, extra:0, ...q})
function encode(q:Req) {
  const x = normalize(q)
  const opcode = ops.indexOf(x.op)
  assert.ok(opcode >= 0)
  return [opcode,x.cost,+x.passed,+x.fullSuite,+x.suspicious,+x.risky,+x.treeChanged,x.approveRev,x.extra].join(' ')
}
const input = traces.flatMap(t => [[t.params.maxRetries,t.params.cap].join(' '),...t.steps.map(encode)]).join('\n') + '\n'
const sha = (s:string | Buffer) => createHash('sha256').update(s).digest('hex')
const image = 'stopbar-lean:4.34.0'
const args = process.argv.slice(2)
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--local'), 'expected --local or no arguments')
const options = {input, encoding:'utf8' as const, maxBuffer:16<<20, timeout:600000}
const replay = args[0] === '--local'
  ? spawnSync('lake', ['env','lean','--run',join(import.meta.dirname,'Replay.lean')], {...options, cwd:project})
  : spawnSync('docker',['run','--rm','--pull','never','--network','none','-i',
  '-v',project+':/src:ro','-v',join(import.meta.dirname,'Replay.lean')+':/Replay.lean:ro',image,
  'sh','-ec','cp -r /src /home/prover/p && cd /home/prover/p && lake build >/tmp/build.log && lake env lean --run /Replay.lean'],
  options)
if (replay.status !== 0) throw new Error([replay.error?.message,replay.stderr,replay.stdout].join('\n').slice(-1600))
const results = replay.stdout.trimEnd().split(/\r?\n/)
assert.equal(results.length,input.trimEnd().split('\n').length)
const r = kernel('none'), interpreter = r.interpreter()
function attempt<T>(f:()=>T) {
  try { return f() } catch (e) {
    if (!(e instanceof Error && e.message.includes("fails the rule's assumption"))) throw e
    return null
  }
}
function compare(js:ReturnType<typeof initKernel>, raw:Record<string,number>, line:string, context:string) {
  assert.notEqual(line,'refused',context)
  const columns = line.split(' ')
  assert.equal(columns.length,fields.length,context)
  const view = decode(js)
  assert.deepEqual(Object.keys(view).sort(),[...fields].sort(),context)
  assert.deepEqual(Object.keys(raw).sort(),[...fields].sort(),context)
  for (const [j,key] of fields.entries()) {
    assert.match(columns[j],/^(0|[1-9]\d*)$/,context)
    const n = Number(columns[j])
    assert.ok(Number.isSafeInteger(n),context)
    assert.equal(js.scalars[key],n,context + ' JS ' + key)
    assert.equal(raw[key],n,context + ' interpreter ' + key)
    if (bools.has(key)) assert.ok(n <= 1,context)
    if (key === 'decision') assert.ok(n < decisions.length,context)
    assert.equal(view[key],key === 'decision' ? decisions[n] : bools.has(key) ? n === 1 : n,context + ' decoder ' + key)
  }
}
// Negative controls use a real initial state, independently changing a field and the JS decision decoder.
function controls(p: Params) {
  const js = initKernel(p), raw = interpreter.init(r.encodeParams(p)).scalars
  const damaged = {...js, scalars:{...js.scalars, treeRev:js.scalars.treeRev + 1}}
  assert.throws(() => compare(damaged,raw,results[0],'control'),/JS treeRev/)
  const first = decisions[0]
  try {
    decisions[0] = 'BLOCK'
    assert.throws(() => compare(js,raw,results[0],'control'),/decoder decision/)
  } finally { decisions[0] = first }
}
controls(traces[0].params)
let row = 0, refused = 0
const counts:Record<string,number> = {ALLOW:0,BLOCK:0,PAUSE:0}
const seen = new Set<string>()
for (const [i,{params,steps}] of traces.entries()) {
  const p = r.encodeParams(params)
  let a = initKernel(params), b = interpreter.init(p)
  compare(a,b.scalars,results[row++], 'initial ' + i)
  for (const [j,q] of steps.entries()) {
    seen.add(q.op)
    const at = JSON.stringify({seed,trace:i,step:j,params,prefix:steps.slice(0,j+1)})
    const line = results[row++]
    const x = attempt(() => kstep(params,a,q))
    const y = attempt(() => interpreter.step(p,b,r.encodeInput(normalize(q),params)))
    assert.equal(x === null,line === 'refused',at)
    assert.equal(y === null,line === 'refused',at)
    if (!x || !y) { refused++; continue }
    a=x; b=y
    compare(a,b.scalars,line,at)
    counts[decode(a).decision]++
  }
}
assert.deepEqual(seen,new Set(ops))
assert.equal(refused,4)
assert.ok(Object.values(counts).every(n => n > 0))
assert.equal(row,results.length)
console.log(JSON.stringify({seed,model:sha(source),input:sha(input),output:sha(results.join('\n')),traces:traces.length,
  requests:row-traces.length,refused,counts,fields:fields.length,operations:seen.size,mismatches:0,
  controls:['changed treeRev detected','incorrect decision decoding detected']}))
