// Model 3M: the interrupt of `stopbar run` as a terminal makes it (POSIX). `RUN:<g>:int` runs `bin/stopbar.mjs run <g>`
// in a process group of its own, and the gate command sends SIGINT to the whole group (Ctrl-C). N5: no pass, no count.
//   node --test tests/model/int-check.ts      (build dist/ first)
// On Windows the test is skipped: there `RUN:int` is the Ctrl-C exit status 0xC000013A of the gate command, which the
// enumeration covers. Not part of `npm test`.
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {WT} from './harness.ts'
import {replay} from './replay.ts'

const skip = process.platform === 'win32' ? 'POSIX only: on Windows RUN:int is the Ctrl-C exit status 0xC000013A of the gate command' : false
for (const events of [['RUN:build:int'], ['RUN:build:fail', 'RUN:build:int']]) {
  test(`RUN:int through SIGINT to the process group: ${events.join(' ')}`, {skip}, async () => {
    const work = mkdtempSync(join(tmpdir(), 'stopbar-int-'))
    const lines: string[] = []
    try {
      const r = await replay({gates: ['build'], root: 'fresh', events}, {dist: join(WT, 'dist'), work, log: (s) => lines.push(s)})
      assert.deepEqual(r.viol, [], lines.join('\n'))
      // the step went through the process group: the CLI process saw the interrupt (exit 130 or ended by SIGINT)
      const step = lines.find((l) => l.includes('RUN:build:int'))
      assert.ok(step && /exit 130\b/.test(step), lines.join('\n'))
    } finally { rmSync(work, {recursive: true, force: true}) }
  })
}
