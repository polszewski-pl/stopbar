// Exercise a trusted, locally packed tarball. Never run this on an unreviewed archive.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const [input, flag, ...rest] = process.argv.slice(2)
if (!input || (flag && flag !== '--require-minimal') || rest.length) {
  throw Error('usage: node tests/packed-runtime.mjs <trusted npm pack .tgz> [--require-minimal]')
}
const archive = resolve(input)
const source = fileURLToPath(new URL('../', import.meta.url))
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const expected = json(join(source, 'package.json'))
const prover = join(source, 'node_modules', 'gdp-wired')
const cli = 'bin/stopbar.mjs'

function unpack(t) {
  const root = mkdtempSync(join(tmpdir(), 'sb-pkg-'))
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}))
  const pkg = join(root, 'package')
  const project = join(root, 'consumer')
  mkdirSync(project)
  // Keep the scratch Git repository independent of the caller's Git settings and Node preload flags.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|lang|lc_all)$/i.test(key)))
  Object.assign(env, {HOME: root, USERPROFILE: root, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1'})
  function run(cwd, file, args, code = 0) {
    const r = spawnSync(file, args, {cwd, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 8 * 1024 * 1024})
    if (r.error) throw r.error
    const output = (r.stdout + r.stderr).trim()
    assert.equal(r.status, code, file + ' ' + args.join(' ') + ' (signal ' + r.signal + ')\n' + output.slice(-2500))
    return output
  }
  run(root, 'tar', ['-xzf', archive])
  const meta = json(join(pkg, 'package.json'))
  assert.equal(meta.name, 'stopbar')
  assert.equal(meta.version, expected.version)
  const sb = (args, code) => run(project, process.execPath, [join(pkg, cli), ...args], code)
  const git = (args, code) => run(project, 'git', args, code)
  assert.equal(sb(['--version']), expected.version)
  git(['init', '-q'])
  git(['config', 'user.name', 'Stopbar consumer'])
  git(['config', 'user.email', 'consumer@example.invalid'])
  const write = data => writeFileSync(join(project, 'sum.cjs'), data + '\n')
  write('module.exports = (a, b) => a + b')
  writeFileSync(join(project, 'sum.test.cjs'), "require('node:assert/strict').equal(require('./sum.cjs')(2, 3), 5)\n")
  git(['add', 'sum.cjs', 'sum.test.cjs'])
  git(['commit', '-qm', 'fixture'])
  const init = () => sb(['init', '--build', 'node --check sum.cjs', '--test', 'node --test sum.test.cjs',
    '--require-run', '--hooks', 'git'])
  return {root, pkg, project, meta, git, write, init, sb, run}
}

test('packed runtime: no prover, real Git commit and refusal of stale results', t => {
  const {pkg, project, meta, git, write, init, sb, run} = unpack(t)
  // Test resolution in the actual package directory, not in this checkout.
  const resolution = run(pkg, process.execPath, ['--input-type=module', '-e',
    "try { console.log(import.meta.resolve('gdp-wired/machine')) } catch (e) { console.log(e.code) }"])
  assert.equal(resolution, 'ERR_MODULE_NOT_FOUND')
  init()
  const status = () => JSON.parse(sb(['status', '--agent']))
  const gates = () => {
    assert.equal(status().action, 'run_build')
    sb(['run', 'build'])
    assert.equal(status().action, 'run_test')
    sb(['run', 'test'])
    const s = status()
    assert.equal(s.action, 'ready')
    assert.equal(s.commitAllowedNow, true)
  }
  write('module.exports = (a, b) => b + a')
  git(['add', 'sum.cjs'])
  gates()
  const before = git(['rev-parse', 'HEAD'])
  write('module.exports = (a, b) => Number(a) + b')
  git(['add', 'sum.cjs'])
  const refused = git(['commit', '-m', 'stale'], 1)
  assert.match(refused, /stopbar pre-commit: BLOCK.*commit refused.*build/i)
  assert.equal(git(['rev-parse', 'HEAD']), before)
  assert.equal(status().commitAllowedNow, false)
  gates()
  git(['commit', '-qm', 'verified'])
  assert.notEqual(git(['rev-parse', 'HEAD']), before)
  assert.equal(git(['show', 'HEAD:sum.cjs']), 'module.exports = (a, b) => Number(a) + b')
  const pinned = join(project, '.git', 'stopbar', 'runtime', 'dist', 'kernel.gen.js')
  assert.deepEqual(readFileSync(pinned), readFileSync(join(pkg, 'dist', 'kernel.gen.js')))
  for (const command of ['prove', 'verify']) assert.match(sb([command], 2), /gdp-wired/)
  const doctor = JSON.parse(sb(['doctor', '--strict', '--json'], 1))
  assert.equal(doctor.ok, false)
  assert.equal(doctor.fails, 0)
  assert.ok(doctor.checks.some(c => c.name === 'kernel link' && c.status === 'WARN' && /gdp-wired/.test(c.detail)))
  t.diagnostic('packaged dependency: ' + (meta.dependencies?.['gdp-wired'] ?? 'absent'))
})

test('packed runtime: bundled regressions, strict diagnostics and both proof commands with local prover', t => {
  const {pkg, project, init, sb} = unpack(t)
  const version = expected.dependencies?.['gdp-wired'] ?? expected.devDependencies?.['gdp-wired']
  assert.equal(json(join(prover, 'package.json')).version, version)
  cpSync(prover, join(pkg, 'node_modules', 'gdp-wired'), {recursive: true, errorOnExist: true, force: false})
  init()
  const d = JSON.parse(sb(['doctor', '--strict', '--json']))
  assert.ok(d.ok && d.strict && d.fails === 0 && d.warns === 0)
  assert.ok(d.checks.some(c => c.name === 'kernel link' && c.status === 'OK'))
  sb(['probe', '--target', 'wrapper', '--regressions-only', '--jobs', '1', '--out', 'results', '--no-record'])
  const summary = json(join(project, 'results', 'summary.json'))
  assert.ok(summary.ok && summary.regressions >= 2 && summary.regressions === summary.passed)
  t.diagnostic('bundled regressions passed: ' + summary.passed)
  for (const command of ['prove', 'verify']) {
    const report = join(project, command + '.json')
    const lean = join(project, command + '.lean')
    sb([command, '--out', report, '--lean', lean])
    const r = json(report)
    assert.ok(r.ok && r.original.checked && r.original.proven && r.generated.ok && r.proofs.ok)
    assert.ok(r.generated.differential.steps > 0)
    assert.equal(r.generated.differential.mismatches, 0)
    assert.equal(Object.keys(r.mutants).length, 13)
    assert.ok(Object.values(r.mutants).every(m => m.killed))
    assert.ok(r.lean.theorems > 0 && r.lean.sorry === 0)
    assert.equal(readFileSync(lean, 'utf8').trim(), readFileSync(join(pkg, 'proofs', 'StopbarKernel.lean'), 'utf8').trim())
    t.diagnostic(command + ': ' + r.summary)
  }
})

// Deliberately red on 1.5.1. Require this check when changing the default installation contract.
if (flag === '--require-minimal') test('future contract: the packed manifest must not force-install the verifier', t => {
  const {meta} = unpack(t)
  assert.equal(meta.dependencies?.['gdp-wired'], undefined)
  assert.equal(meta.optionalDependencies?.['gdp-wired'], undefined)
  if (meta.peerDependencies?.['gdp-wired']) assert.equal(meta.peerDependenciesMeta?.['gdp-wired']?.optional, true)
})
