// What a probe run tells a person: one report per kind of failure, open cases that stay until they pass, why a mutant
// survived, and a run that a time limit cut short.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {probe, ProbeError} from '../../dist/probe/index.js'
import {actionName, groupFailures, variantsOf, Walk} from '../../dist/probe/failures.js'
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

test('a failing regression is reported once, also when its copy is in --out', async () => {
  const f = fixture('copy'), dir = join(f.out, '..', 'regressions')
  f.write(model({late: true}))
  mkdirSync(dir)
  writeFileSync(join(dir, 'lost.json'), JSON.stringify({run: {seed: 1, actions: ['c', 'c', 'c'].map(t => ({t, args: {n: 0}}))}}))
  for (let i = 0; i < 2; i++) {
    const {summary, text} = await f.run({runs: 1, regressions: dir})
    assert.equal(summary.failures.length, 1, text)
    assert.equal(f.cases().length, 1)
  }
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
  const f = fixture('flaky'), mark = JSON.stringify(join(f.out, '..', 'mark-'))
  // seeds 1 and 3 fail first, but only once; seed 2 fails later and every time
  f.write(`import {existsSync, writeFileSync} from 'node:fs'
import {defineModel} from 'stopbar/probe'
export default defineModel({name: 'flaky', description: 'fixture', minSteps: 10, maxSteps: 10, setup: ({seed}) => ({seed, n: 0}),
  actions: [{name: 'a', gen: () => ({}), run: s => {
    if (++s.n < (s.seed % 2 ? 1 : 4) || (s.seed % 2 && existsSync(${mark} + s.seed))) return
    writeFileSync(${mark} + s.seed, '')
    throw Error('lost')
  }}]})`)
  const {summary, text} = await f.run({runs: 3})
  assert.equal(summary.failures.length, 1, text)
  assert.deepEqual([summary.failures[0].count, summary.failures[0].unconfirmed, summary.failures[0].steps], [3, undefined, 4], text)
  assert.deepEqual(f.cases(), ['repro-2.json'])
})

test('two errors of one action are two reports, and shortening does not turn one into the other', async () => {
  const f = fixture('texts')
  // `c` after `a` fails at once; `b` after `a` clears that, and only then the third `c` fails: without `b` it is the other error
  f.write(model().replace("s.c = 0;  }", "s.c = 0; s.armed ||= s.a; s.a = false }").replace("s.c++; ", "if (s.a) throw Error('after a'); if (++s.c === 3 && s.armed) throw Error('entry lost') "))
  const {summary, text} = await f.run({runs: 40})
  assert.deepEqual(f.cases().map(c => [f.read(c).mismatch.actual, kinds(f.read(c).run)]).sort(), [['Error: after a', 'a>c'], ['Error: entry lost', 'a>b>c>c>c']], text)
  assert.equal(summary.failures.length, 2)
})

test('groups ignore numbers in an error text and start with the shortest sequence', () => {
  const failure = (seed: number, step: number, actual: string, what = 'exception') => ({seed, mismatch: {step, what, action: {t: 'a'}, expected: '', actual}})
  const groups = groupFailures([failure(1, 9, 'Error: row 12\n at x'), failure(2, 3, 'Error: row 7\n at y'), failure(3, 5, 'Error: no row'), failure(4, 1, '3', 'size'), failure(5, 1, 'x', 'size')])
  assert.deepEqual(groups.map(g => [g.first.seed, g.members.map(m => m.seed)]), [[2, [1, 2]], [3, [3]], [4, [4, 5]]])
})

test('the walk of a surviving mutant names only pairs that never occurred', () => {
  const walk = new Walk()
  walk.add({seed: 1, actions: ['a', 'b', 'a']}, undefined)
  walk.add({seed: 2, actions: ['b', 'b', 'b', 'b', 'b']}, undefined)
  walk.add({seed: 3, actions: ['a']}, undefined)
  assert.deepEqual(walk.report(), {reached: null, steps: {min: 1, median: 3, max: 5}, neverRan: [], missingPairs: ['a>a'], missingPairCount: 1})
})

test('a case belongs to a target by name and path, and a new case takes another name when its own is taken', async () => {
  const f = fixture('names'), copy = join(f.out, '..', 'out2')
  f.write(model({late: true}))
  const work = join(f.out, '..')
  await f.run({runs: 5, repo: work})
  const [name] = f.cases(), own = f.read(name)
  mkdirSync(copy)
  const foreign = JSON.stringify({...own, target: 'other'}), elsewhere = JSON.stringify({...own, targetPath: 'elsewhere/model.probe.mjs'})
  writeFileSync(join(copy, name), foreign)
  writeFileSync(join(copy, 'repro-4242.json'), elsewhere)
  mkdirSync(join(work, 'elsewhere'))
  writeFileSync(join(work, 'elsewhere', 'model.probe.mjs'), model())
  const {summary, text} = await f.run({runs: 5, out: copy, repo: work})
  assert.equal(summary.open, undefined)
  assert.match(text, /repro-4242\.json belongs to elsewhere\/model\.probe\.mjs/)
  assert.match(text, /belongs to the target other/)
  assert.equal(readFileSync(join(copy, name), 'utf8'), foreign)
  assert.equal(readFileSync(join(copy, 'repro-4242.json'), 'utf8'), elsewhere)
  assert.equal(readdirSync(copy).filter(x => x.startsWith('repro-')).length, 3)
})

/** A target without defineModel: `fail(run)` gives the mismatch of a run, or nothing. */
const plain = (actions: string, fail: string, name = 'plain') => `
import {existsSync, writeFileSync} from 'node:fs'
const once = key => { const f = new URL('./mark-' + key, import.meta.url); if (existsSync(f)) return false; writeFileSync(f, ''); return true }
export default {name: '${name}', description: 'fixture', generate: seed => ({seed, actions: ${actions}}),
  execute: async run => { const m = (${fail})(run); return m ? {ok: false, mismatch: {step: 0, action: run.actions[0], what: 'size', expected: 'ok', actual: 'bad', ...m}} : {ok: true, steps: run.actions.length, cov: {}} }}`

test('a second wrong value behind the same check is named, also behind a saved case', async () => {
  const f = fixture('variants'), dir = join(f.out, '..', 'regressions')
  f.write(plain("[{t: 'get'}]", "run => ({actual: run.seed % 5 ? 'stale' : 'CORRUPT'})"))
  mkdirSync(dir)
  writeFileSync(join(dir, 'known.json'), JSON.stringify({run: {seed: 1, actions: [{t: 'get'}]}}))
  for (const regressions of [undefined, dir]) {
    const {summary, text} = await f.run({runs: 20, regressions})
    assert.equal(summary.failures.length, 1, text)
    const other = summary.failures[0].variants.find(v => v.text.includes('CORRUPT'))
    assert.deepEqual([other?.count, other?.seed], [4, 5])
    assert.equal(summary.failures[0].variants.length, 2)
    assert.match(text, /CORRUPT.*4 sequences.*seed 5/)
  }
})

test('every text of a merged group is in the summary, and the output counts those it leaves out', async () => {
  const f = fixture('many')
  const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']
  f.write(plain("[{t: 'get'}]", `run => ({what: 'exception', actual: ${JSON.stringify(names)}[run.seed % 8]})`))
  const {summary, text} = await f.run({runs: 16})
  assert.equal(summary.failures.length, 1)
  for (const name of names) assert.ok(summary.failures[0].variants.some(v => v.text.includes(name)), name)
  assert.match(text, /and 2 more in summary\.json/)
})

test('shortening keeps the action of the failure, and the report shows the values of the saved sequence', async () => {
  const f = fixture('switch')
  // `pop` is wrong after 6 pushes in total, the 6th `push` in a row is wrong as well, and both use the check `size`
  f.write(`import {defineModel} from 'stopbar/probe'
export default defineModel({name: 'two', description: 'fixture', minSteps: 30, maxSteps: 30, setup: () => ({total: 0, row: 0}), actions: [
  {name: 'push', gen: () => ({}), run: (s, _, check) => { s.total++; s.row++; check.eq('size', s.row >= 6 ? 'lost on push' : 'ok', 'ok') }},
  {name: 'pop', gen: () => ({}), run: (s, _, check) => { s.row = 0; check.eq('size', s.total >= 6 ? 'lost on pop' : 'ok', 'ok') }}]})`)
  const {summary, text} = await f.run({runs: 100})
  assert.equal(summary.failures.length, 2, text)
  assert.deepEqual(f.cases().map(c => [f.read(c).mismatch.actual, f.read(c).run.actions.at(-1).t]).sort(), [['lost on pop', 'pop'], ['lost on push', 'push']])
  for (const c of f.cases()) assert.match(text, new RegExp(`at step ${f.read(c).run.actions.length - 1} `))
})

test('a sequence that fails every time is saved also when no shorter one repeats', async () => {
  const f = fixture('unshortened')
  // seed 1 fails once; seed 2 fails every time at full length, and only once at any other length
  f.write(plain("Array.from({length: seed === 1 ? 3 : 10}, () => ({t: 'a'}))", `run => {
    const n = run.actions.length
    return (run.seed === 1 ? once('one') : n === 10 || once('len' + n)) && {step: run.seed === 1 ? 1 : Math.min(n, 5) - 1}
  }`))
  const {summary, text} = await f.run({runs: 2, jobs: 1})
  assert.equal(summary.unconfirmed, 0, text)
  assert.equal(f.read(summary.failures[0].repro!).run.actions.length, 10)
  assert.match(text, /not shortened/)
})

test('probe keep recognizes the same directory under another name', async () => {
  const f = fixture('alias'), dir = join(f.out, '..', 'regressions'), alias = join(f.out, '..', 'alias')
  f.write(model({late: true}))
  await f.run({runs: 30})
  mkdirSync(dir)
  const file = join(dir, f.cases()[0])
  renameSync(join(f.out, f.cases()[0]), file)
  symlinkSync(dir, alias, 'junction')
  const r = spawnSync(process.execPath, [CLI, 'probe', 'keep', file, '--regressions', alias], {encoding: 'utf8', windowsHide: true})
  assert.equal(r.status, 1, r.stdout)
  assert.ok(existsSync(file))
  const {summary} = await f.run({runs: 1, regressions: dir, out: alias})
  assert.equal(summary.failed, 1)
  assert.ok(existsSync(file))
})

test('a renamed model still replays its open cases, and a passing case stays in fixed', async () => {
  const f = fixture('renamed'), target = join(f.out, '..', 'moved.probe.mjs')
  f.write(model({late: true}))
  await f.run({runs: 30})
  const [saved] = f.cases()
  renameSync(f.target, target)
  assert.equal((await f.run({runs: 1, seed: 90000, target})).summary.open?.failing, 1)
  writeFileSync(target, model())
  await f.run({runs: 1, target})
  assert.deepEqual([f.cases(), existsSync(join(f.out, 'fixed', saved))], [[], true])
})

test('a case that the target cannot run fails by name, and the other sequences still run', async () => {
  const f = fixture('stale')
  const server = join(f.out, '..', 'server.mjs')
  writeFileSync(server, `import {createInterface} from 'node:readline'
createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l)
  if (m.run?.actions[0].t === 'crash') process.exit(3)
  const r = m.op === 'info' ? {name: 'st', description: 'd'} : m.op === 'generate' ? {seed: m.seed, actions: [{t: 'push'}]}
    : m.run.actions.every(a => a.t === 'push') ? {ok: true, steps: 1, cov: {}} : {error: 'unknown action'}
  process.stdout.write(JSON.stringify(r) + '\\n')
})`)
  mkdirSync(f.out)
  writeFileSync(join(f.out, 'repro-7.json'), JSON.stringify({target: 'st', run: {seed: 7, actions: [{t: 'old'}]}}))
  writeFileSync(join(f.out, 'repro-8.json'), JSON.stringify({target: 'st', run: {seed: 8, actions: [{t: 'old'}]}}))
  writeFileSync(join(f.out, 'repro-9.json'), JSON.stringify({target: 'st', run: {seed: 9, actions: [{t: 'crash'}]}}))
  const {ok, summary, text} = await f.run({target: undefined, cmd: `"${process.execPath}" "${server}"`, runs: 5})
  assert.deepEqual([ok, summary.passed, summary.failed], [false, 5, 3])
  assert.match(text, /repro-8\.json\): cannot replay/)
  // a crash can be the bug itself, so nothing advises to delete that case
  assert.match(text, /repro-9\.json\): the program failed: .*exited with code 3[^\n]*\n(?!.*delete the file)/)
  assert.match(text, /repro-7\.json\): cannot replay: .*unknown action[\s\S]*delete the file/)
})

test('--max-time also ends the shortening, and counts only sequences that ran', async () => {
  const f = fixture('time-shorten')
  f.write(plain("Array.from({length: 40}, (_, i) => ({t: 'a' + seed, i}))", "run => ({what: 'check ' + run.seed, step: 39, action: run.actions.at(-1)})")
    .replace('execute: async run => {', 'execute: async run => { await new Promise(r => setTimeout(r, 300));'))
  const t0 = Date.now(), {summary, text} = await f.run({runs: 400, jobs: 2, maxTime: 2})
  assert.ok(Date.now() - t0 < 12000, text)
  assert.equal(summary.complete, false)
  assert.equal(summary.runs, summary.passed + summary.failed)
  assert.ok(summary.runs < 40)
  assert.equal(f.cases().length, summary.failures.length)
  assert.match(text, /not shortened/)
  assert.match(text, /^PROBE FAIL: /m)
})

test('a mutant that the time limit cut short is unfinished, and a full survivor still fails the run', async () => {
  const f = fixture('time-mutants')
  f.write(model({mutants: 'same: () => ({a: false, c: 0}), slow: () => ({a: false, c: 0, changed: () => { const t = Date.now(); while (Date.now() - t < 60); }})'}))
  const {ok, summary, text} = await f.run({runs: 1, jobs: 2, checkMutants: true, mutantRuns: 60, maxTime: 6})
  assert.deepEqual([ok, summary.complete, summary.mutants!.survived, summary.mutants!.unfinished], [false, false, ['same'], ['slow']], text)
  assert.match(text, /mutant slow: UNFINISHED after \d+ of 60 runs/)
  assert.match(text, /^PROBE FAIL: /m)
})

test('actions without a name field are grouped by their kind, never by their whole content', () => {
  assert.deepEqual([{t: 'a', name: 'x'}, {op: 'create', name: 'x'}, {kind: 'push', value: 1}, {method: 'GET', name: 'x'}, 'pop 7', ['pop', 7], {value: 1}, null].map(actionName), ['a', 'create', 'push', 'GET', 'pop', 'pop', 'action', 'none'])
  const at = (action: unknown) => groupFailures([1, 2].map(n => ({seed: n, mismatch: {step: 0, what: 'w', action: typeof action === 'function' ? action(n) : action, expected: 0, actual: 0}}))).length
  for (const make of [(n: number) => ({kind: 'push', value: n}), (n: number) => `push ${n}`, (n: number) => ['push', n], (n: number) => ({value: n}), (n: number) => ({op: 'create', name: `user${n}`})]) assert.equal(at(make), 1, make.toString())
})

test('many different actions do not blow up the report of a survivor, and actions that never ran are named', () => {
  const walk = new Walk(['x0', 'never'])
  walk.add({seed: 1, actions: Array.from({length: 20000}, (_, i) => ({t: `x${i}`}))}, undefined)
  const r = walk.report()
  assert.equal(r.missingPairCount, 20000 ** 2 - 19999)
  assert.ok(r.missingPairs.length <= 20)
  assert.deepEqual(r.neverRan, ['never'])
})

test('values that differ in a number or at the end of a long text are separate variants, and new shapes come first', async () => {
  const f = fixture('exact')
  const long = "'x'.repeat(900)"
  f.write(plain("[{t: 'get'}]", `run => run.seed <= 20 ? {actual: run.seed === 7 ? 404 : 500} : run.seed <= 25 ? {what: 'list', actual: ${long} + (run.seed === 23 ? 'CORRUPT' : 'STALE')} : {what: 'many', actual: run.seed === 60 ? 'odd one' : 1000 + run.seed}`))
  const {summary, text} = await f.run({runs: 60})
  const texts = (what: string) => summary.failures.find(x => x.what === what)!.variants.map(v => [v.text, v.count] as const)
  assert.deepEqual(texts('size').map(([t, n]) => [/get: (\d+)/.exec(t)?.[1], n]), [['500', 19], ['404', 1]])
  assert.ok(texts('list').some(([t]) => t.includes('CORRUPT')) && texts('list').some(([t]) => t.includes('STALE')))
  assert.ok(texts('list').every(([t]) => t.length < 500))
  assert.match(text, /odd one/)
})

test('a failing teardown is one report, whatever the last action was', async () => {
  const f = fixture('teardown')
  f.write(`import {defineModel} from 'stopbar/probe'
export default defineModel({name: 'td', description: 'fixture', minSteps: 1, maxSteps: 3, setup: () => ({}), teardown: () => { throw Error('leak') },
  actions: ['a', 'b', 'c', 'd'].map(name => ({name, gen: () => ({}), run: () => {}}))})`)
  const {summary} = await f.run({runs: 30})
  assert.deepEqual([summary.failures.length, f.cases().length], [1, 1])
})

test('a target with a field of its own called actions still gets its mutant report', async () => {
  const f = fixture('own-field')
  f.write(plain("[{t: 'get'}]", 'run => null').replace("description: 'fixture',", "description: 'fixture', actions: {get() {}}, mutants: ['M1'],"))
  const {summary} = await f.run({runs: 1, checkMutants: true, mutantRuns: 2})
  assert.deepEqual(summary.mutants!.survived, ['M1'])
})

test('fixed keeps both cases when two of them had the same name', async () => {
  const f = fixture('fixed-twice')
  for (const kind of ['one', 'two']) {
    f.write(plain("[{t: 'get'}]", 'run => null'))
    mkdirSync(f.out, {recursive: true})
    writeFileSync(join(f.out, 'repro-4.json'), JSON.stringify({target: 'plain', run: {seed: 4, actions: [{t: kind}]}}))
    assert.equal((await f.run({runs: 1})).summary.open?.fixed, 1)
  }
  assert.equal(readdirSync(join(f.out, 'fixed')).length, 2)
})

test('an open case of a --cmd target survives another --target-file', async () => {
  const f = fixture('cmd-owner'), server = join(f.out, '..', 'server.mjs'), code = join(f.out, '..', 'code.mjs')
  writeFileSync(code, '')
  writeFileSync(server, `import {createInterface} from 'node:readline'
createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l)
  const r = m.op === 'info' ? {name: 'srv', description: 'd'} : m.op === 'generate' ? {seed: m.seed, actions: [{t: m.seed < 10 ? 'bad' : 'good'}]}
    : m.run.actions[0].t === 'good' ? {ok: true, steps: 1, cov: {}} : {ok: false, mismatch: {step: 0, action: m.run.actions[0], what: 'w', expected: 0, actual: 1}}
  process.stdout.write(JSON.stringify(r) + '\\n')
})`)
  const base = {target: undefined, cmd: `"${process.execPath}" "${server}"`}
  await f.run({...base, runs: 1})
  const {ok, summary} = await f.run({...base, runs: 1, seed: 50, targetFile: code})
  assert.deepEqual([ok, summary.open?.failing], [false, 1])
})

test('a pass of another implementation behind the same --cmd does not close an open case', async () => {
  const f = fixture('two-suts'), dir = join(f.out, '..'), server = join(dir, 'adapter.mjs')
  for (const name of ['a', 'b']) writeFileSync(join(dir, `${name}.mjs`), `// ${name}`)
  writeFileSync(server, `import {createInterface} from 'node:readline'
createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l)
  const r = m.op === 'info' ? {name: 'srv', description: 'd'} : m.op === 'generate' ? {seed: m.seed, actions: [{t: 'x'}]}
    : process.argv[2] === 'b' || m.run.seed > 9 ? {ok: true, steps: 1, cov: {}} : {ok: false, mismatch: {step: 0, action: m.run.actions[0], what: 'w', expected: 0, actual: 1}}
  process.stdout.write(JSON.stringify(r) + '\\n')
})`)
  const run = (name: string, seed: number, named = true) => f.run({target: undefined, cmd: `"${process.execPath}" "${server}" ${name}`, targetFile: named ? join(dir, `${name}.mjs`) : undefined, runs: 1, seed})
  assert.equal((await run('a', 1)).ok, false)
  for (const named of [true, false]) {
    const other = await run('b', 50, named)
    assert.deepEqual([other.ok, other.summary.open], [true, {replayed: 1, failing: 0, fixed: 0}])
    assert.match(other.text, /repro-1\.json passes here, but it is a case of .*a\.mjs.*stays/)
  }
  const again = await run('a', 50)
  assert.deepEqual([again.ok, again.summary.open?.failing], [false, 1])
})

test('long values are cut where the nearest other value differs, and equal values look equal', () => {
  const x = 'x'.repeat(900), m = (seed: number, actual: string) => ({seed, mismatch: {step: 0, action: 'get', what: 'v', expected: x, actual}})
  const texts = variantsOf([m(1, x + 'TOP'), m(2, x + 'TOP'), m(3, x + 'b' + x + 'ONE'), m(4, x + 'b' + x + 'TWO')]).map(v => v.text)
  assert.ok(texts[0].includes('TOP') && texts.some(t => t.includes('ONE')) && texts.some(t => t.includes('TWO')))
  assert.equal(new Set(texts.map(t => t.slice(t.indexOf('(expected')))).size, 1)
  const many = Array.from({length: 130_000}, (_, i) => m(i, x.slice(0, 200) + i))
  assert.equal(variantsOf(many).length, many.length)
})

test('a saved case that makes the target throw fails alone, and an aborted run leaves no old summary', async () => {
  const f = fixture('throws')
  f.write(plain("[{t: 'get'}]", "run => { if (run.seed > 90) throw Error('broken target'); return null }"))
  assert.equal((await f.run({runs: 1})).ok, true)
  writeFileSync(join(f.out, 'repro-99.json'), JSON.stringify({target: 'plain', run: {seed: 99, actions: [{t: 'old'}]}}))
  const {summary, text} = await f.run({runs: 3})
  assert.deepEqual([summary.passed, summary.failed], [3, 1])
  assert.match(text, /repro-99\.json\): the program failed: broken target/)
  await assert.rejects(f.run({runs: 1, seed: 95}))
  assert.equal(existsSync(join(f.out, 'summary.json')), false)
  writeFileSync(join(f.out, 'summary.json'), '{"ok": true}')
  const broken = join(f.out, '..', 'broken.mjs') // a new path: Node keeps the module of the old one
  writeFileSync(broken, 'export default {')
  await assert.rejects(f.run({runs: 1, target: broken}))
  assert.equal(existsSync(join(f.out, 'summary.json')), false)
})
