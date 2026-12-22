import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {removeDir} from '../lib.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')

function fixture(t: {after(f: () => void): void}) {
  const cwd = mkdtempSync(join(tmpdir(), 'stopbar-unit-evidence-'))
  t.after(() => removeDir(cwd))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(cwd, 'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  const options = {cwd, env, windowsHide: true, encoding: 'utf8' as const}
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], options)
  const sb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], options)
  /** A command that ends with a finding prints its report to stderr. */
  const json = (...args: string[]) => { const r = sb(...args); return JSON.parse(r.stdout || r.stderr) }
  git('init', '--template=', '--initial-branch=main')
  writeFileSync(join(cwd, 'app.js'), '')
  git('add', '.')
  git('commit', '-m', 'first')
  sb('init', '--build', 'node --check app.js', '--test', 'node --version', '--no-pin', '--no-git-hooks', '--require-run')
  writeFileSync(join(cwd, 'app.js'), '// edited\n')
  const state = join(cwd, '.git', 'stopbar', 'state.json')
  /** Claims a pass of these gates at the current revision in state.json only. */
  const claim = (...fields: string[]) => {
    const s = JSON.parse(readFileSync(state, 'utf8'))
    for (const field of fields) s.kernel.scalars[field] = s.kernel.scalars.treeRev
    writeFileSync(state, JSON.stringify(s))
  }
  const doctor = () => json('doctor', '--json').checks.find((c: {name: string}) => c.name === 'gate evidence')
  const edit = (text: string) => writeFileSync(join(cwd, 'app.js'), text)
  return {sb, json, claim, doctor, edit}
}

test('gates that passed through a run have evidence on every surface', t => {
  const f = fixture(t)
  f.sb('run', 'build')
  f.sb('run', 'test')
  assert.equal(f.json('status', '--agent').action, 'ready')
  assert.equal(f.json('status', '--json').commitAllowedNow, true)
  assert.equal(f.json('attest').evidence.decision, 'ALLOW')
  assert.equal(f.doctor().status, 'OK')
})

test('a pass that only state.json claims is reported as missing until the gate runs', t => {
  const f = fixture(t)
  f.sb('run', 'build')
  assert.equal(f.json('status', '--agent').action, 'run_test')
  f.claim('testsOkRev')
  // a later kernel step copies the claim into the log, so the last entry alone cannot tell it apart
  assert.equal(f.sb('git-hook', 'pre-commit').status, 0)
  const status = f.json('status', '--agent')
  assert.equal(status.action, 'run_test')
  assert.equal(status.commitAllowedNow, false)
  assert.equal(status.freshness.build, 'current')
  assert.equal(status.freshness.fullTests, 'missing')
  assert.match(f.json('status', '--json').commitBlockedBy, /no recorded result for test/)
  assert.match(f.sb('status').stdout, /full tests no recorded result/)
  const attested = f.sb('attest')
  assert.equal(attested.status, 1)
  const report = JSON.parse(attested.stdout || attested.stderr)
  assert.equal(report.evidence.decision, 'BLOCK')
  assert.equal(report.consistent, false)
  assert.equal(report.gateOutcomes.build.outcome, 'PASS')
  assert.deepEqual([report.gates.build, report.gates.fullTests], [true, false])
  assert.equal(f.doctor().status, 'WARN')
  assert.match(f.doctor().detail, /test/)
  f.sb('run', 'test')
  assert.equal(f.json('status', '--agent').action, 'ready')
  assert.equal(f.json('attest').evidence.decision, 'ALLOW')
  assert.equal(f.doctor().status, 'OK')
})

test('a result from before a reset is no evidence for the same revision number after it', t => {
  const f = fixture(t)
  f.sb('run', 'build')
  f.sb('run', 'test')
  const {revision} = f.json('status', '--agent')
  f.sb('reset')
  f.edit('// edited again\n')
  f.sb('run', 'build')
  assert.equal(f.json('status', '--agent').revision, revision)
  f.claim('testsOkRev')
  const status = f.json('status', '--agent')
  assert.equal(status.action, 'run_test')
  assert.deepEqual(status.blockers, ['test'])
})

test('a result of an earlier revision is no evidence', t => {
  const f = fixture(t)
  f.sb('run', 'build')
  f.sb('run', 'test')
  f.edit('// edited again\n')
  f.sb('run', 'build')
  f.claim('testsOkRev')
  assert.equal(f.json('status', '--agent').action, 'run_test')
})
