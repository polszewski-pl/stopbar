// The model of a probe decides what the probe can find, so a change to it needs the review that a changed test needs.
import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {repository} from './review-helpers.ts'

const MODEL = `
import {defineModel} from 'stopbar/probe'
export default defineModel({name: 'm', description: 'fixture', setup: () => ({}), actions: [{name: 'a', gen: () => ({}), run: () => {}}]})`

test('probe and doctor name a model that the gates do not guard, until a human adds it', t => {
  const repo = repository(t).worktree('one', 'main')
  repo.init()
  mkdirSync(join(repo.cwd, 'models'))
  writeFileSync(join(repo.cwd, 'models', 'queue.mjs'), MODEL)
  writeFileSync(join(repo.cwd, 'models', 'queue.probe.mjs'), MODEL)
  const probe = (file: string) => repo.ok('probe', '--target', `models/${file}`, '--runs', '1', '--jobs', '1')
  const doctor = () => { const r = repo.sb('doctor'); return r.stdout + r.stderr }
  assert.doesNotMatch(probe('queue.probe.mjs'), /not guarded/)
  assert.match(doctor(), /\[OK +\] probe models +/)
  assert.match(probe('queue.mjs'), /note: models\/queue\.mjs is not guarded.*paths\.tests/)
  assert.match(doctor(), /\[WARN\] probe models +models\/queue\.mjs .*paths\.tests/)
  const file = join(repo.stateDir(), 'config.json'), cfg = JSON.parse(readFileSync(file, 'utf8'))
  cfg.paths.tests.push('models/**')
  writeFileSync(file, JSON.stringify(cfg))
  assert.doesNotMatch(probe('queue.mjs'), /not guarded/)
  assert.match(doctor(), /\[OK +\] probe models +/)
})

test('with --target-file, the model is the program of --cmd and not the hashed file', t => {
  const repo = repository(t).worktree('one', 'main')
  repo.init()
  mkdirSync(join(repo.cwd, 'models'))
  repo.write('models/server.probe.mjs', `import {createInterface} from 'node:readline'
createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l)
  console.log(JSON.stringify(m.op === 'info' ? {name: 's', description: 'd'} : m.op === 'generate' ? {seed: m.seed, actions: ['a']} : {ok: true, steps: 1, cov: {}}))
})`)
  const probe = (cmd: string) => repo.ok('probe', '--cmd', cmd, '--target-file', 'app.js', '--runs', '1', '--jobs', '1')
  const doctor = () => { const r = repo.sb('doctor'); return r.stdout + r.stderr }
  assert.doesNotMatch(probe('node models/server.probe.mjs'), /not guarded/)
  assert.match(doctor(), /\[OK +\] probe models/)
  assert.doesNotMatch(repo.ok('probe', '--cmd', 'node --import=./models/server.probe.mjs -e 0', '--target-file', 'app.js', '--runs', '1', '--jobs', '1'), /not guarded/)
  repo.write('models/server.mjs', readFileSync(join(repo.cwd, 'models', 'server.probe.mjs')))
  assert.match(probe('node models/server.mjs'), /note: models\/server\.mjs is not guarded/)
  assert.match(doctor(), /\[WARN\] probe models +models\/server\.mjs/)
})

test('attest calls a probe that the time limit cut short incomplete', t => {
  const repo = repository(t).worktree('one', 'main')
  repo.init()
  repo.write('slow.probe.mjs', MODEL.replace('run: () => {}', 'run: () => new Promise(r => setTimeout(r, 30))'))
  assert.equal(repo.sb('probe', '--target', 'slow.probe.mjs', '--runs', '2000', '--jobs', '1', '--max-time', '2').status, 1)
  const entry = repo.journal().at(-1)!
  assert.deepEqual([entry.source, entry.ok, entry.complete], ['probe:result', false, false])
  assert.ok(entry.runs > 0 && entry.runs < 2000)
  const r = repo.sb('attest', '--format', 'md')
  assert.match(r.stdout + r.stderr, /- m: INCOMPLETE, \d+ runs/)
})

test('doctor names the model of a plain --cmd, also when another model of the same name is guarded', t => {
  const repo = repository(t).worktree('one', 'main')
  repo.init()
  const server = `import {createInterface} from 'node:readline'
createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l)
  console.log(JSON.stringify(m.op === 'info' ? {name: 's', description: 'd'} : m.op === 'generate' ? {seed: m.seed, actions: ['a']} : {ok: true, steps: 1, cov: {}}))
})`
  for (const file of ['server.mjs', 'server.probe.mjs']) {
    repo.write(file, server)
    repo.ok('probe', '--cmd', `node ${file}`, '--runs', '1', '--jobs', '1')
  }
  const r = repo.sb('doctor')
  assert.match(r.stdout + r.stderr, /\[WARN\] probe models +server\.mjs not guarded/)  // a human who moved the model and looked at the setup is not warned about the old path for ever
  repo.ok('reset')
  repo.ok('probe', '--cmd', 'node server.probe.mjs', '--runs', '1', '--jobs', '1')
  const later = repo.sb('doctor')
  assert.match(later.stdout + later.stderr, /\[OK +\] probe models/)
})
