import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test, type TestContext} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'

// An isolated runner fixture. Only the tiny subprocesses inside this directory
// manufacture bad reports. The enclosing suite's reports are never touched.
function fixture(t: TestContext, body: string) {
  const cwd = tempDir('report-fixture')
  t.after(() => removeDir(cwd))
  const dir = join(cwd, 'tests')
  mkdirSync(join(dir, 'unit'), {recursive: true})
  for (const name of ['run-all.ts', 'lib.ts', 'assert-count.ts']) {
    copyFileSync(new URL('../' + name, import.meta.url), join(dir, name))
  }
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}')
  writeFileSync(join(dir, 'unit', 'sample.test.ts'), `
    import {test} from 'node:test'
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import {join} from 'node:path'
    test('sample', () => { assert.equal(2 + 2, 4); ${body} })
  `)
  // Keep the other two runner inputs constant while exercising the unit report.
  writeFileSync(join(dir, 'e2e.ts'), "console.log('RESULT: ALL PASS (1 passed, 0 failed, 0 skipped)')")
  writeFileSync(join(dir, 'stateful-wrapper.ts'), "console.log('PROBE PASS: 1/1 sequences, 1 steps')")
  return () => {
    const r = spawnSync(process.execPath, ['tests/run-all.ts', '--jobs', '1'], {
      // The fixture is a fresh top-level runner. Node refuses recursive --test invocations.
      cwd, encoding: 'utf8', env: {...process.env, TEST_RUN_ID: 'same-run', ASSERT_COUNT_DIR: '', NODE_TEST_CONTEXT: undefined},
    })
    assert.ifError(r.error)
    const summary = JSON.parse(readFileSync(join(cwd, '.test-out', 'test-summary.json'), 'utf8'))
    return {code: r.status, out: r.stdout + r.stderr, summary, unit: summary.suites[0]}
  }
}

test('new attempts under one run have distinct IDs and count only their own files', t => {
  const run = fixture(t, '')
  const a = run(), b = run()
  for (const r of [a, b]) {
    assert.equal(r.code, 0, r.out)
    assert.equal(r.unit.assertions, 1)
    assert.equal(r.summary.run, 'same-run')
    assert.ok(r.summary.attempt)
    assert.deepEqual(r.unit.reportIssues, [])
  }
  assert.notEqual(a.summary.attempt, b.summary.attempt)
})

for (const issue of ['missing', 'duplicate', 'unexpected', 'invalid', 'stale']) {
  test('runner rejects bad assertion reports despite a successful exit: ' + issue, t => {
    const run = fixture(t, `
      process.on('exit', () => {
        const dir = process.env.ASSERT_COUNT_DIR
        const path = join(dir, fs.readdirSync(dir).find(x => x.endsWith('.json')))
        const data = JSON.parse(fs.readFileSync(path, 'utf8'))
        switch ('${issue}') {
          case 'missing': fs.renameSync(path, path + '.lost'); break
          case 'duplicate': fs.copyFileSync(path, join(dir, 'another.json')); break
          case 'unexpected': fs.writeFileSync(join(dir, 'another.json'), JSON.stringify({...data, file:'tests/unit/other.test.ts'})); break
          case 'invalid': fs.writeFileSync(path, '{'); break
          case 'stale': fs.writeFileSync(path, JSON.stringify({...data, attempt:'previous'})); break
        }
      })
    `)
    const r = run()
    assert.equal(r.code, 1, r.out)
    assert.equal(r.summary.ok, false)
    assert.equal(r.unit.ok, false)
    assert.ok(r.unit.reportIssues.some((s: string) => s.startsWith(issue + ':')), r.out)
    assert.match(r.out, new RegExp(issue + ':'))
    if (issue === 'missing') assert.match(r.out, /missing: tests\/unit\/sample.test.ts/)
  })
}

test('copy errors keep the code, operation and fixture suffix without a local path', t => {
  const r = fixture(t, `
    throw Object.assign(new Error('fixture copy failed'), {
      code: 'EACCES', path: '/private/var/folders/hidden-user/stopbar-unit-journal-chain-crash-AbcD12/r0/.git/objects', syscall:'cp'
    })
  `)()
  assert.equal(r.code, 1)
  assert.match(r.unit.tail, /EACCES/)
  assert.match(r.unit.tail, /\bcp\b/)
  assert.match(r.unit.tail, /r0\/\.git\/objects/)
  assert.doesNotMatch(r.out + r.unit.tail, /hidden-user/)
})

test('a native cpSync error preserves the failing operation and relative path', t => {
  const r = fixture(t, `
    const root = join(process.cwd(), 'hidden-user', 'stopbar-unit-journal-chain-AbcD12')
    fs.cpSync(join(root, 'r2', 'missing.txt'), join(root, 'r3'), {recursive: true})
  `)()
  assert.equal(r.code, 1)
  assert.match(r.unit.tail, /ENOENT/)
  assert.match(r.unit.tail, /syscall: .*(?:stat|copy|cp)/)
  assert.match(r.unit.tail, /<fixture>\/r2\/missing\.txt/)
  assert.doesNotMatch(r.out + r.unit.tail, /hidden-user/)
})
