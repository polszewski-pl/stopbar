import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'

test('the assertion counter preserves passing and failing matches and counts both', (t) => {
  const counts = tempDir('unit-assert-count')
  t.after(() => removeDir(counts))
  const program = `
    import assert from 'node:assert/strict'
    const outcomes = []
    for (const method of ['match', 'doesNotMatch']) {
      for (const input of ['yes', 'no']) {
        try {
          assert[method](input, /^yes$/)
          outcomes.push('pass')
        } catch (error) {
          if (error.code !== 'ERR_ASSERTION') throw error
          outcomes.push(error.code)
        }
      }
    }
    console.log(JSON.stringify(outcomes))
  `
  const preload = new URL('../assert-count.ts', import.meta.url).href
  const output = execFileSync(process.execPath, ['--import', preload, '--input-type=module', '--eval', program], {
    encoding: 'utf8', env: {...process.env, ASSERT_COUNT_DIR: counts},
  })
  assert.deepEqual(JSON.parse(output), ['pass', 'ERR_ASSERTION', 'ERR_ASSERTION', 'pass'])
  const files = readdirSync(counts)
  assert.equal(files.length, 1)
  const report = JSON.parse(readFileSync(join(counts, files[0]), 'utf8'))
  assert.equal(report.asserts, 4)
  assert.deepEqual(report.byName, {match: 2, doesNotMatch: 2})
})
