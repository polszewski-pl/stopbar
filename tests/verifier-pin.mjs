// A pinned CLI is a copy under .git/stopbar/runtime. It has no project source or verifier of its own.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
test('pinned Git runtime checks the verifier it resolves, including incomplete entry points', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'sb-pin-'))
  t.after(() => rmSync(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 50}))
  const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd,'empty')}
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|NODE_PATH|GIT_(CONFIG_COUNT|DIR|WORK_TREE|INDEX_FILE|COMMON_DIR))$/i.test(key)) delete env[key]
  }
  const opts = {cwd, env, encoding: 'utf8', timeout: 90000}
  execFileSync('git', ['init', '-q'], opts)
  execFileSync(process.execPath, [join(root,'bin','stopbar.mjs'), 'init', '--build', 'node --check app.cjs',
    '--test', 'node --test app.test.cjs', '--require-run', '--hooks', 'git'], opts)
  const pin = join(cwd, '.git', 'stopbar', 'runtime')
  assert.ok(existsSync(join(pin, 'dist', 'build-info.json')))
  assert.equal(existsSync(join(pin, 'src')), false)
  const cli = (args, code) => {
    const r = spawnSync(process.execPath, [join(pin,'bin','stopbar.mjs'), ...args], opts)
    if (r.error) throw r.error
    assert.equal(r.status, code, r.stdout + r.stderr)
    return code === 0 ? r.stdout : r.stderr
  }
  const checkLink = (status, code, expected, strict = false) => {
    const report = JSON.parse(cli(['doctor','--json', ...(strict ? ['--strict'] : [])], code))
    const link = report.checks.find(c => c.name === 'kernel link')
    assert.equal(link.status, status)
    assert.match(link.detail, expected)
    assert.equal(JSON.parse(cli(['status','--agent'], 0)).action, 'run_build')
  }
  checkLink('WARN', 0, /VERIFIER_MISSING/)
  assert.match(cli(['prove'], 2), /VERIFIER_MISSING/)
  const dep = join(cwd, 'node_modules', 'gdp-wired')
  mkdirSync(dep, {recursive:true})
  const src = join(root, 'node_modules', 'gdp-wired')
  const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  // Valid metadata, no entry files. import.meta.resolve alone can still return their URLs.
  writeFileSync(join(dep, 'package.json'), JSON.stringify(manifest))
  checkLink('FAIL', 1, /VERIFIER_INVALID/)
  assert.match(cli(['verify'], 2), /VERIFIER_INVALID/)
  assert.match(cli(['probe','--target','wrapper','--no-record','--runs','1'], 1), /VERIFIER_INVALID/)
  cpSync(src, dep, {recursive: true})
  checkLink('OK', 0, /0 mismatches/, true)
})
