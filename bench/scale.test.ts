import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {removeDir, tempDir} from '../tests/lib.ts'

test('preload measures peak RSS in KiB for the hook process', () => {
  const dir = tempDir('bench-preload')
  try {
    const file = join(dir, 'sample.jsonl')
    execFileSync(process.execPath, ['--import', new URL('./count-git.mjs', import.meta.url).href, '-e', '0'], {
      env: {...process.env, BENCH_GIT_OUT: file},
    })
    const sample = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(sample.peakRssKiB > 0)
    assert.equal(sample.gitCalls, 0)
  } finally { removeDir(dir) }
})
