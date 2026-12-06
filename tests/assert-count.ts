// Counts calls to node:assert/strict methods from the unit tests. tests/run-all.ts
// loads it into each unit test file process (`node --import ./tests/assert-count.ts --test ...`); at exit the count goes
// to ASSERT_COUNT_DIR/<pid>.json. Without ASSERT_COUNT_DIR it counts nothing. The product code uses no node:assert.
import strict from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const dir = process.env.ASSERT_COUNT_DIR
if (dir) {
  let n = 0
  const byName: Record<string, number> = {}
  // Node 22.18 compares the original match function with node:assert.match to choose which result to expect.
  const methods = strict as unknown as Record<string, unknown>
  for (const [name, method] of Object.entries(methods)) {
    if (typeof method !== 'function' || /^[A-Z]/.test(name) || name === 'strict') continue
    methods[name] = function (this: unknown, ...args: unknown[]) {
      n++
      byName[name] = (byName[name] ?? 0) + 1
      return Reflect.apply(method, this, args)
    }
  }
  process.on('exit', () => {
    mkdirSync(dir, {recursive: true})
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({file: process.argv[1] ?? '', asserts: n, byName}) + '\n')
  })
}
