// Run after npm run build. Deliberately isolated from this checkout's node_modules.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const required = '0.60.0'
for (const state of ['missing', 'mismatch', 'compatible']) {
  test('verifier diagnostics: ' + state, t => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v-'))
    t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}))
    const pkg = join(dir, 'package'), repo = join(dir, 'project')
    const verifier = join(pkg, 'node_modules', 'gdp-wired')
    const marker = join(dir, 'wrong-verifier-loaded')
    mkdirSync(repo)
    for (const part of ['bin', 'dist', 'package.json', 'src/kernel.ts']) {
      cpSync(join(root, part), join(pkg, part), {recursive: true})
    }
    if (state === 'compatible') cpSync(join(root, 'node_modules', 'gdp-wired'), verifier, {recursive: true})
    if (state === 'mismatch') {
      mkdirSync(verifier, {recursive: true})
      writeFileSync(join(verifier, 'package.json'), JSON.stringify({
        name: 'gdp-wired', version: '0.59.0', type: 'module',
        exports: {'.': './fixture.js', './machine': './fixture.js', './lean': './fixture.js'},
      }))
      writeFileSync(join(verifier, 'fixture.js'),
        "import {writeFileSync} from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'executed');" +
        'export const bool=0,max=0,nat=0,no=0,oneOf=0,rule=0,when=0,yes=0;')
    }
    const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'empty')}
    for (const key of Object.keys(env)) {
      if (/^(NODE_OPTIONS|NODE_PATH|GIT_(CONFIG_COUNT|DIR|WORK_TREE|INDEX_FILE|COMMON_DIR))$/i.test(key)) delete env[key]
    }
    const run = (exe, args, expected) => {
      const r = spawnSync(exe, args, {cwd: repo, env, encoding: 'utf8', timeout: 90000})
      if (r.error) throw r.error
      assert.equal(existsSync(marker), false, 'must not evaluate mismatched verifier code')
      assert.equal(r.status, expected, args.join(' ') + '\n' + r.stdout + r.stderr)
      return expected === 0 ? r.stdout : r.stderr
    }
    const cli = (args, expected = 0) => run(process.execPath, [join(pkg, 'bin', 'stopbar.mjs'), ...args], expected)
    run('git', ['init', '-q'], 0)
    cli(['init', '--build', 'node --check app.cjs', '--test', 'node --test app.test.cjs', '--hooks', 'git', '--require-run'])
    assert.equal(JSON.parse(cli(['status', '--agent'])).action, 'run_build')
    assert.match(cli(['git-hook', 'pre-commit'], 1), /commit refused.*build/)
    const target = join(dir, 'local.mjs')
    writeFileSync(target, "export default {name:'local',description:'local probe',generate:seed=>({seed,actions:[1]}),execute:async()=>({ok:true,steps:1,cov:{}})}")
    const out = join(dir, 'reports')
    cli(['probe', '--target', target, '--runs', '1', '--jobs', '1', '--no-record', '--out', out])
    assert.equal(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).ok, true)

    const problem = state === 'missing' ? 'VERIFIER_MISSING' : 'VERIFIER_MISMATCH'
    function checkMessage(message) {
      assert.ok(message.includes(problem), message)
      assert.ok(message.includes('gdp-wired@' + required), message)
      if (state === 'mismatch') assert.match(message, /0\.59\.0/)
    }
    if (state !== 'compatible') {
      for (const cmd of ['prove', 'verify']) checkMessage(cli([cmd], 2))
      for (const args of [[], ['--target', 'wrapper']]) checkMessage(cli(['probe', ...args, '--runs', '1', '--jobs', '1', '--no-record'], 1))
    }
    for (const strict of [false, true]) {
      const expected = state === 'mismatch' || (state === 'missing' && strict) ? 1 : 0
      const report = JSON.parse(cli(['doctor', '--json', ...(strict ? ['--strict'] : [])], expected))
      assert.equal(report.ok, expected === 0)
      const link = report.checks.find(c => c.name === 'kernel link')
      assert.equal(link.status, {missing: 'WARN', mismatch: 'FAIL', compatible: 'OK'}[state])
      if (state !== 'compatible') checkMessage(link.detail)
      else assert.match(link.detail, /0 mismatches/)
    }
  })
}
