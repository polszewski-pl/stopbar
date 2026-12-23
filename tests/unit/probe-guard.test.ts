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
