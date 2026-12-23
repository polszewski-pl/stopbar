// What a probe run tells a person: one report per kind of failure, open cases that stay until they pass, why a mutant
// survived, and a run that a time limit cut short.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {probe, ProbeError} from '../../dist/probe/index.js'
import {removeDir, tempDir} from '../lib.ts'

const root = tempDir('probe-reports'), CLI = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
after(() => removeDir(root))

/** A model with switches: `late` loses the third `c` in a row, `wrong` breaks `b` after `a`. */
const model = (o: {late?: boolean; wrong?: boolean; mutants?: string; slow?: number; name?: string} = {}) => `
import {defineModel} from 'stopbar/probe'
export default defineModel({
  name: '${o.name ?? 'counter'}', description: 'fixture', minSteps: 10, maxSteps: 20,
  setup: () => ({a: false, c: 0}),
  actions: [
    {name: 'a', gen: r => ({n: r.int(0, 999)}), run: s => { s.a = true; s.c = 0 }},
    {name: 'b', gen: r => ({n: r.int(0, 999)}), run: (s, {n}) => { s.c = 0; ${o.wrong ? "if (s.a) throw Error('count is wrong: ' + n)" : ''} }},
    {name: 'c', gen: r => ({n: r.int(0, 999)}), run: async s => { ${o.slow ? `await new Promise(r => setTimeout(r, ${o.slow}))` : ''}; s.changed?.(); s.c++; ${o.late ? "if (s.c === 3) throw Error('entry lost')" : ''} }},
  ],
  mutants: {${o.mutants ?? ''}},
})`
function fixture(name: string) {
  const work = join(root, name), target = join(work, 'model.probe.mjs'), lines: string[] = []
  mkdirSync(work)
  const opts = {target, work: join(work, 'work'), out: join(work, 'out'), jobs: 4, record: false, log: (s: string) => { lines.push(s) }}
  return {
    ...opts,
    write: (text: string) => writeFileSync(target, text),
    run: async (o: Record<string, unknown> = {}) => { lines.length = 0; const r = await probe({...opts, ...o}); return {...r, text: lines.join('\n')} },
    cases: () => existsSync(opts.out) ? readdirSync(opts.out).filter(f => f.startsWith('repro-')).sort() : [],
    read: (file: string) => JSON.parse(readFileSync(join(opts.out, file), 'utf8')),
  }
}
type MutantDetail = {name: string; reached: number | null; steps: {min: number; median: number; max: number}; missingPairs: string[]}
const kinds = (run: {actions: {t: string}[]}) => run.actions.map(a => a.t).join('>')

test('two bugs in many sequences give two reports, with counts and seeds, and neither hides the other', async () => {
  const f = fixture('groups')
  f.write(model({late: true, wrong: true}))
  const {ok, summary, text} = await f.run({runs: 30})
  assert.equal(ok, false)
  assert.equal(text.match(/^FAIL /gm)?.length, 2, text)
  assert.deepEqual(f.cases().map(c => kinds(f.read(c).run)).sort(), ['a>b', 'c>c>c'])
  assert.equal(summary.failures.length, 2)
  assert.equal(summary.failures.reduce((n: number, x: {count: number}) => n + x.count, 0), summary.failed)
  assert.ok(summary.failed > 20)
  for (const x of summary.failures) {
    assert.equal(x.seeds.length, x.count)
    assert.ok(f.cases().includes(x.repro!))
    assert.match(text, new RegExp(`${x.count} sequence`))
  }
})

test('a report uses the shortest failing sequence and names the other error texts of a merged group', async () => {
  const f = fixture('merge')
  // the same two steps fail with one of two texts, depending on the argument
  f.write(model().replace("run: (s, {n}) => { s.c = 0;", "run: (s, {n}) => { s.c = 0; if (s.a) throw Error(n % 2 ? 'odd entry' : 'even entry')"))
  const {summary, text} = await f.run({runs: 30})
  assert.equal(summary.failures.length, 1, text)
  assert.equal(summary.failures[0].steps, 2)
  assert.match(text, /odd entry/)
  assert.match(text, /even entry/)
})

test('an open case is replayed first and stays until it passes', async () => {
  const f = fixture('open')
  f.write(model({late: true}))
  await f.run({runs: 30})
  const [saved] = f.cases()
  assert.equal(f.cases().length, 1)
  const before = readFileSync(join(f.out, saved), 'utf8')
  const again = await f.run({runs: 1, seed: 90000})
  assert.equal(again.ok, false)
  assert.equal(again.summary.open?.failing, 1)
  assert.match(again.text, new RegExp(`FAIL .*open case ${saved.replace('.', '\\.')}`))
  assert.equal(readFileSync(join(f.out, saved), 'utf8'), before)
  // more sequences with the known bug add no second report
  assert.equal((await f.run({runs: 30, seed: 200})).summary.failures.length, 1)
  assert.deepEqual(f.cases(), [saved])
  f.write(model())
  const fixed = await f.run({runs: 1})
  assert.equal(fixed.ok, true)
  assert.deepEqual(fixed.summary.open, {replayed: 1, failing: 0, fixed: 1})
  assert.match(fixed.text, new RegExp(`${saved}.*passes`))
  assert.deepEqual(f.cases(), [])
})

test('cases of another target and unreadable files stay untouched and do not fail the run', async () => {
  const f = fixture('foreign')
  // a file of its own: this process keeps the first module it loaded from a path
  const target = join(f.out, '..', 'other.probe.mjs')
  writeFileSync(target, model({wrong: true, name: 'other'}))
  await f.run({runs: 5, target})
  const [other] = f.cases()
  writeFileSync(join(f.out, 'repro-7777.json'), '{')
  f.write(model())
  const {ok, text} = await f.run({runs: 3})
  assert.equal(ok, true)
  assert.match(text, /repro-7777\.json/)
  assert.deepEqual(f.cases(), [other, 'repro-7777.json'].sort())
  // a new case never overwrites a case of another target
  f.write(model({late: true, wrong: true}))
  const before = readFileSync(join(f.out, other), 'utf8')
  await f.run({runs: 30})
  assert.equal(readFileSync(join(f.out, other), 'utf8'), before)
})

test('probe keep moves a case to the regressions and never overwrites one', async () => {
  const f = fixture('keep')
  f.write(model({late: true}))
  await f.run({runs: 30})
  const [saved] = f.cases(), dir = join(f.work, '..', 'regressions'), text = readFileSync(join(f.out, saved), 'utf8')
  mkdirSync(dir)
  writeFileSync(join(dir, saved), '{"run":{"seed":1,"actions":[]}}')
  const keep = (...args: string[]) => spawnSync(process.execPath, [CLI, 'probe', 'keep', ...args], {encoding: 'utf8', windowsHide: true})
  assert.equal(keep(join(f.out, saved)).status, 1)
  assert.equal(keep(join(f.out, 'missing.json'), '--regressions', dir).status, 1)
  const r = keep(join(f.out, saved), '--regressions', dir)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(f.cases(), [])
  assert.equal(readdirSync(dir).length, 2)
  assert.ok(readdirSync(dir).some(x => readFileSync(join(dir, x), 'utf8') === text))
  assert.equal((await f.run({regressionsOnly: true, regressions: dir})).summary.failed, 1)
})

test('a surviving mutant says whether its changed code ran', async () => {
  const f = fixture('mutants')
  f.write(model({mutants: `
    unnoticed: ({reached}) => ({a: false, c: 0, changed: reached}),
    unreached: ({reached}) => ({a: false, c: 0, never: reached}),
    silent: () => ({a: false, c: 0})`}))
  const {ok, summary, text} = await f.run({runs: 2, checkMutants: true, mutantRuns: 5})
  assert.equal(ok, false)
  const by = Object.fromEntries((summary.mutants!.details as MutantDetail[]).map(d => [d.name, d]))
  assert.deepEqual([by.unnoticed.reached, by.unreached.reached, by.silent.reached], [5, 0, null])
  assert.match(text, /mutant unnoticed: SURVIVED 5 runs.*ran in 5 of 5 .*no check/)
  assert.match(text, /mutant unreached: SURVIVED 5 runs.*never ran/)
  assert.match(text, /mutant silent: SURVIVED 5 runs.*does not report/)
  assert.deepEqual(Object.keys(by.silent.steps), ['min', 'median', 'max'])
  assert.ok(by.silent.steps.min >= 10 && by.silent.steps.max <= 20)
  assert.ok(Array.isArray(by.silent.missingPairs))
})

test('--max-time ends the run after the current sequence, and the result is no pass', async () => {
  const f = fixture('time')
  f.write(model({slow: 20}))
  const t0 = Date.now()
  const {ok, summary, text} = await f.run({runs: 2000, jobs: 2, maxTime: 2})
  assert.ok(Date.now() - t0 < 15000)
  assert.equal(ok, false)
  assert.equal(summary.complete, false)
  assert.ok(summary.passed > 0 && summary.passed < 2000)
  assert.equal(summary.failed, 0)
  assert.match(text, /^PROBE INCOMPLETE: /m)
  assert.doesNotMatch(text, /PROBE PASS/)
  // a run that ends in time is complete
  const short = await f.run({runs: 2, maxTime: 60})
  assert.deepEqual([short.ok, short.summary.complete], [true, true])
  await assert.rejects(f.run({maxTime: 0}), ProbeError)
})

test('a failure that does not repeat for one sequence is shortened from the next one of its group', async () => {
  const f = fixture('flaky')
  // the first try of every sequence fails after `a`; only sequences with an even seed fail again
  f.write(`import {existsSync, writeFileSync} from 'node:fs'\n` + model()
    .replace('setup: () => ({a: false, c: 0})', `setup: ({seed}) => ({a: false, c: 0, seed})`)
    .replace("run: (s, {n}) => { s.c = 0;", `run: (s, {n}) => {
      const mark = ${JSON.stringify(join(f.out, '..', 'mark-'))} + s.seed
      if (s.seed % 2 && existsSync(mark)) return
      writeFileSync(mark, '')
      throw Error('lost')`))
  const {summary, text} = await f.run({runs: 12})
  assert.equal(summary.failures.length, 1, text)
  assert.equal(summary.failures[0].unconfirmed, undefined, text)
  assert.equal(f.cases().length, 1)
  assert.equal(f.read(f.cases()[0]).run.seed % 2, 0)
  f.write(model())
})
