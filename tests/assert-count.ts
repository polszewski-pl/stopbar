// Counts calls to node:assert/strict methods from the unit tests. tests/run-all.ts
// loads it into each unit test file process (`node --import ./tests/assert-count.ts --test ...`); at exit the count goes
// to an attempt-specific directory. PIDs may be reused within one run. Never overwrite another report.
import strict from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync, writeFileSync} from 'node:fs'
import {basename, join, relative} from 'node:path'

const dir = process.env.ASSERT_COUNT_DIR
if (dir) {
  const file = process.argv[1] ? relative(process.cwd(), process.argv[1]).replaceAll('\\', '/') : ''
  const run = process.env.TEST_RUN_ID, attempt = process.env.ASSERT_COUNT_ATTEMPT
  const id = randomUUID()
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
    writeFileSync(join(dir, `${basename(file)}-${id}.json`),
      JSON.stringify({run, attempt, file, id, pid: process.pid, asserts: n, byName}) + '\n', {flag: 'wx'})
  })
}
