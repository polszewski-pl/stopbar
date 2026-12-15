import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {resolve, join} from 'node:path'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'

const stopbar = resolve(import.meta.dirname, '../..')
const certal = resolve(process.argv[2] || process.env.CERTAL_CHECKOUT || '')
const cases = JSON.parse(readFileSync(join(import.meta.dirname, 'cases.json'), 'utf8'))
const clients = ['claude', 'codex', 'cursor', 'gemini', 'antigravity']
const controls = [
  'real Git refuses a commit without changing the target, then commits the same index after verification',
  ...['file','index','ref'].map(area => 'observation control detects an independent change to ' + area),
]
const suites = [
  [stopbar, ['tests/unit/golden-trajectories.test.ts','tests/unit/observed-effects.test.ts','tests/unit/hook-input.test.ts']],
  [certal, ['core/tests/mcp.utf8.test.ts','core/tests/delivery.receipts.test.ts','core/tests/git-receiver.test.ts']],
  [stopbar, ['bench/agent-verification/witness.mjs']],
]
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const version = cwd => JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version
const inputs = {}
for (const file of ['bench/agent-verification/run.mjs', 'tests/trajectories/observe.ts',
  'tests/unit/gate-helpers.ts', 'dist/hook.js', 'dist/adapters/index.js', 'dist/githook.js']) {
  inputs[file] = digest(join(stopbar,file))
}
for (const file of ['core/mcp/server.ts','core/adapters/commands.ts']) inputs[file] = digest(join(certal,file))
const tests = new Map()
const comparisons = []
let failed = false
for (const [cwd, files] of suites) {
  for (const file of files) inputs[file] = digest(join(cwd, file))
  const result = spawnSync(process.execPath, ['--test','--test-concurrency=1','--test-reporter=tap',...files], {
    cwd, env: {...process.env, CERTAL_CHECKOUT:certal}, encoding:'utf8', windowsHide:true, maxBuffer:16*1024*1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) failed = true
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^(not ok|ok) \d+ - (.+)$/.exec(line)
    if (m) {
      const [, status, title] = m
      assert.ok(!tests.has(title), 'duplicate result: ' + title)
      const passed = status === 'ok' && !/ # (?:SKIP|TODO)/i.test(title)
      tests.set(title, passed)
      if (!passed) { failed = true; console.error('Failed or skipped: ' + title) }
    }
    if (line.startsWith('# {"name":') && line.includes('"observed":')) comparisons.push(JSON.parse(line.slice(2)))
  }
}
assert.equal(cases.length, 20)
assert.equal(new Set(cases.map(([id]) => id)).size, 20)
const covered = new Set()
const results = cases.map(([id, group, trace, description]) => {
  const expected = trace ? clients.map(client => 'trajectory v1 / ' + trace + ' / ' + client) : [description]
  if (id === 'D1') expected.push(...controls)
  for (const title of expected) {
    assert.ok(!covered.has(title), 'duplicate case coverage: ' + title)
    covered.add(title)
  }
  const missing = expected.filter(title => !tests.has(title))
  const errors = expected.filter(title => tests.get(title) === false)
  const status = errors.length ? 'FAIL' : missing.length ? 'UNKNOWN' : 'PASS'
  return {id,group,description,status,checks:expected.length,missing,errors}
})
const passed = results.filter(r => r.status === 'PASS').length
const ok = !failed && passed === cases.length && comparisons.length === 3
const report = {schema:1, ok, node:process.version, platform:process.platform, arch:process.arch,
  stopbar:version(stopbar), certal:version(certal), inputs, corpus:digest(join(import.meta.dirname,'cases.json')),
  trajectories:digest(join(stopbar,'tests/trajectories/gates.json')), tests:tests.size, passed, results, comparisons}
console.log(JSON.stringify(report, null, 2))
if (!ok) process.exitCode = 1
