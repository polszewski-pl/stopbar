// Full test suite: unit tests, the E2E test and the stateful fuzzer (200 sequences), all three at once.
// Usage: node tests/run-all.ts [--jobs N]   (run `node scripts/build.ts` first; `npm test` does both). Exit 0 only if all pass.
// --jobs N (default min(4, CPUs - 1)): the unit test files and the E2E scenario groups run N at a time; with N = 1 the
// three suites run one after another, each file and group alone. The same files run either way, and the summary lists
// them. Report: .test-out/<run id>/test-summary.json (also written to .test-out/test-summary.json): per suite its result,
// time, files and assertion count (unit: node:assert calls, counted by tests/assert-count.ts; E2E: checks; fuzz:
// sequences and steps).
import {spawn} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {availableParallelism} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {reportDir, runId} from './lib.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const t0 = Date.now()
const argv = process.argv.slice(2)
const ji = argv.indexOf('--jobs')
const JOBS = Math.max(1, ji >= 0 ? Number(argv[ji + 1]) : Math.min(4, availableParallelism() - 1))
const RUN = runId() // TEST_RUN_ID for every suite: one report directory per run
const OUT = reportDir(ROOT, '')
const COUNTS = join(OUT, 'assert-count')

type Result = {name: string; code: number; ms: number; tail: string; out: string; files: string[]}
function run(name: string, args: string[], files: string[], env: Record<string, string> = {}): Promise<Result> {
  return new Promise((ok) => {
    const t = Date.now()
    const ch = spawn(process.execPath, args, {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, ...env}})
    let out = ''
    ch.stdout.on('data', (d) => { out += d }); ch.stderr.on('data', (d) => { out += d })
    ch.on('exit', (code) => ok({name, code: code ?? 1, ms: Date.now() - t, tail: tailOf(out, code ?? 1), out, files}))
  })
}

// A failed check names itself at the start of its line: `  [FAIL] <check>` (E2E; doctor output quoted in the log is
// indented deeper and a `[PASS] ... :: [FAIL] ...` detail does not start so), `✖ <test>` / `not ok` (node:test),
// `FAIL seed`, `PROBE FAIL`, `MUTANTS FAIL` (probe), and an assertion message.
const FAIL_LINE = /^ {0,2}\[FAIL\] |^\s*✖ |^\s*not ok\b|^FAIL seed |^(?:PROBE|MUTANTS) FAIL|AssertionError/
/** The last 3 lines; for a failed suite also up to 20 lines that name a failure, so a CI log shows which checks failed. */
function tailOf(out: string, code: number): string {
  const ls = out.trim().split('\n')
  const last = ls.slice(-3)
  if (code === 0) return last.join('\n')
  const fails = ls.slice(0, -3).filter((l) => FAIL_LINE.test(l)).slice(0, 20).map((l) => l.trimEnd().slice(0, 300))
  return [...(fails.length ? ['failures:', ...fails, '...'] : []), ...last].join('\n')
}
/** The assertions of a suite: unit, the node:assert calls of all file processes; E2E, its checks; fuzz, sequences and steps. */
function assertionsOf(r: Result): {count: number; what: string} {
  if (r.name === 'unit') {
    const files = existsSync(COUNTS) ? readdirSync(COUNTS).filter((f) => f.endsWith('.json')) : []
    const count = files.reduce((s, f) => s + (JSON.parse(readFileSync(join(COUNTS, f), 'utf8')).asserts as number), 0)
    return {count, what: `node:assert calls in ${files.length} file processes`}
  }
  if (r.name === 'e2e') {
    const m = /RESULT: .*\((\d+) passed, (\d+) failed, (\d+) skipped\)/.exec(r.out)
    return m ? {count: Number(m[1]) + Number(m[2]), what: `checks (${m[1]} passed, ${m[2]} failed, ${m[3]} skipped)`} : {count: 0, what: 'no RESULT line'}
  }
  const m = /PROBE (?:PASS|FAIL): (\d+)\/(\d+) sequences.*?, (\d+) steps/.exec(r.out)
  return m ? {count: Number(m[2]), what: `sequences (${m[1]} passed of ${m[2]}), ${m[3]} steps`} : {count: 0, what: 'no PROBE line'}
}

const units = readdirSync(join(ROOT, 'tests', 'unit')).filter((f) => f.endsWith('.test.ts')).sort().map((f) => join('tests', 'unit', f))
const suites: [string, string[], string[], Record<string, string>][] = [
  ['unit', ['--import', './tests/assert-count.ts', '--test', '--test-reporter=dot', `--test-concurrency=${JOBS}`, ...units], units, {ASSERT_COUNT_DIR: COUNTS}],
  ['e2e', ['tests/e2e.ts', '--jobs', String(JOBS)], ['tests/e2e.ts'], {}],
  ['fuzz', ['tests/stateful-wrapper.ts', '--runs', '200'], ['tests/stateful-wrapper.ts'], {}],
]
const all: Result[] = []
if (JOBS === 1) for (const s of suites) all.push(await run(...s))
else all.push(...await Promise.all(suites.map((s) => run(...s))))
const rows = all.map((r) => ({r, a: assertionsOf(r)}))
for (const {r, a} of rows) console.log(`${r.code === 0 ? 'PASS' : 'FAIL'} ${r.name.padEnd(5)} ${(r.ms / 1000).toFixed(1).padStart(6)} s  ${String(a.count).padStart(6)} ${a.what}\n  ${r.tail.replace(/\n/g, '\n  ')}`)
console.log(`files (${all.reduce((s, r) => s + r.files.length, 0)}): ${all.flatMap((r) => r.files).join(' ').replace(/\\/g, '/')}`)
const ok = all.every((r) => r.code === 0)
const summary = JSON.stringify({date: new Date().toISOString(), run: RUN, jobs: JOBS, ok, seconds: Math.round((Date.now() - t0) / 1000),
  suites: rows.map(({r, a}) => ({name: r.name, ok: r.code === 0, seconds: Math.round(r.ms / 1000), assertions: a.count, assertionsWhat: a.what, files: r.files.map((f) => f.replace(/\\/g, '/')), tail: r.tail}))}, null, 1) + '\n'
writeFileSync(join(OUT, 'test-summary.json'), summary)
mkdirSync(join(ROOT, '.test-out'), {recursive: true})
writeFileSync(join(ROOT, '.test-out', 'test-summary.json'), summary)
console.log(`TESTS ${ok ? 'PASS' : 'FAIL'} in ${((Date.now() - t0) / 1000).toFixed(0)} s (jobs ${JOBS}, report .test-out/${RUN}/test-summary.json)`)
process.exitCode = ok ? 0 : 1
