// Counts the assertions a test process runs: every call of a node:assert method from the test code. tests/run-all.ts
// loads it into each unit test file process (`node --import ./tests/assert-count.ts --test ...`); at exit the count goes
// to ASSERT_COUNT_DIR/<pid>.json. Without ASSERT_COUNT_DIR it counts nothing. The product code uses no node:assert.
import assert from 'node:assert'
import strict from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const dir = process.env.ASSERT_COUNT_DIR
if (dir) {
  let n = 0
  const byName: Record<string, number> = {}
  for (const obj of [assert, strict] as unknown as Record<string, unknown>[]) {
    for (const k of Object.keys(obj)) {
      const f = obj[k]
      if (typeof f !== 'function' || /^[A-Z]/.test(k) || k === 'strict' || (f as {counted?: true}).counted) continue
      const w = function (this: unknown, ...a: unknown[]) { n++; byName[k] = (byName[k] ?? 0) + 1; return (f as (...x: unknown[]) => unknown).apply(this, a) }
      ;(w as {counted?: true}).counted = true
      obj[k] = w
    }
  }
  process.on('exit', () => {
    mkdirSync(dir, {recursive: true})
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({file: process.argv[1] ?? '', asserts: n, byName}) + '\n')
  })
}
