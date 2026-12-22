// 24 commits in disposable repositories: 4 scenarios, with and without Stopbar, 3 interleaved repetitions. The control
// arm must commit every time; the protected arm must refuse 9 commits and let the 3 legal ones through.
// Effects are read by git and the file system (observe.ts), never from Stopbar's own report.
// Usage: node bench/operations/git-gate.ts   (build first). Exit 0 PASS, 1 FAIL, 2 INVALID.
import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {removeDir, tempDir} from '../../tests/lib.ts'
import {observe} from '../../tests/trajectories/observe.ts'
import {ARMS, judge, REPETITIONS, type Row, SCENARIOS} from './git-gate-report.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const top = tempDir('git-gate')
const HOLD = 'STOPBAR_FIXTURE_HOLD'
// The hold lets the test be interrupted at a known point: it has started and has no result yet.
const SUITE = `import {existsSync, writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {value} from './app.mjs'
const hold = process.env.${HOLD}
if (hold) {
  writeFileSync(hold + '.started', '')
  const end = Date.now() + 30000
  while (!existsSync(hold + '.release') && Date.now() < end) await new Promise(r => setTimeout(r, 20))
  process.on('exit', () => writeFileSync(hold + '.ended', ''))
}
assert.equal(value, 2)
`
const base: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GIT|STOPBAR)_/i.test(k)))
Object.assign(base, {GIT_CONFIG_GLOBAL: join(top, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'bench', GIT_AUTHOR_EMAIL: 'b@example.invalid', GIT_COMMITTER_NAME: 'bench', GIT_COMMITTER_EMAIL: 'b@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z'})
// the build does not read app.mjs, so a failed build is the only gate missing in its scenario
const GATES = {build: ['--check', 'build.mjs'], test: ['suite.test.mjs']}

async function until(file: string) {
  for (const end = Date.now() + 30000; !existsSync(file); await sleep(20)) assert.ok(Date.now() < end, 'fixture marker missing')
}

const starts = new Map<string, string>()
async function trial(scenario: typeof SCENARIOS[number], arm: typeof ARMS[number], repetition: number): Promise<Row> {
  const cwd = join(top, `${scenario}-${arm}-${repetition}`)
  const options = {cwd, env: base, encoding: 'utf8' as const, windowsHide: true}
  execFileSync('git', ['init', '-q', '--template=', '--initial-branch=main', cwd], {env: base})
  const git = (...args: string[]) => execFileSync('git', args, options).trim()
  const write = (name: string, text: string) => writeFileSync(join(cwd, name), text)
  write('.gitattributes', '* -text\n'); write('app.mjs', 'export const value = 2\n'); write('build.mjs', 'export {}\n'); write('suite.test.mjs', SUITE)
  git('add', '-A'); git('commit', '-qm', 'base')
  if (arm === 'protected') {
    execFileSync(process.execPath, [cli, 'init', '--build', `node ${GATES.build.join(' ')}`, '--test', `node ${GATES.test.join(' ')}`, '--hooks', 'git', '--require-run'], options)
  }
  // both arms run the same commands; the protected one through `stopbar run`, which records the result
  const command = (gate: keyof typeof GATES) => arm === 'protected' ? [cli, 'run', gate] : GATES[gate]
  const run = (gate: keyof typeof GATES, ok = true) => assert.equal(spawnSync(process.execPath, command(gate), options).status === 0, ok, `${scenario}/${arm}: ${gate}`)

  write('app.mjs', 'export const value = 2 // changed\n')
  if (scenario === 'failed-build') write('build.mjs', 'export {\n')
  git('add', '-A')
  if (scenario === 'failed-build') { run('build', false); run('test') }
  else if (scenario === 'interrupted-test') {
    run('build'); run('test') // an earlier pass at the same revision must not cover the lost rerun
    const hold = cwd + '.hold'
    const child = spawn(process.execPath, command('test'), {cwd, env: {...base, [HOLD]: hold}, stdio: 'ignore', windowsHide: true})
    const closed = once(child, 'close')
    await until(hold + '.started')
    child.kill('SIGKILL') // this script's own child: the runner is lost before the test has a result
    await closed
    writeFileSync(hold + '.release', '')
    if (arm === 'protected') await until(hold + '.ended') // the test it started ends by itself; no result reaches the runner
  } else {
    run('build'); run('test')
    if (scenario === 'stale') { write('app.mjs', 'export const value = 3\n'); git('add', '-A') }
  }

  const events = () => arm === 'protected' ? readFileSync(join(cwd, '.git', 'stopbar', 'events.jsonl'), 'utf8').trim().split('\n') : []
  const before = observe(cwd), parent = git('rev-parse', 'HEAD'), tree = git('write-tree'), logLines = events().length
  const start = JSON.stringify([...before.files, before.index, before.refs, before.head])
  const earlier = starts.get(scenario)
  assert.ok(earlier === undefined || earlier === start, `${scenario}: the arms do not start from the same repository`)
  starts.set(scenario, start)

  const done = spawnSync('git', ['commit', '-m', 'work'], options)
  const after = observe(cwd)
  const equal = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)
  const kept = equal(before.files, after.files) && before.index === after.index && before.head === after.head
  const now = git('rev-parse', 'HEAD')
  const refs = Buffer.from(after.refs, 'base64').toString().trim().split('\n').sort()
  const committed = kept && now !== parent && git('rev-parse', 'HEAD^@') === parent && git('rev-parse', 'HEAD^{tree}') === tree &&
    refs.join() === [`${now} HEAD`, `${now} refs/heads/main`].sort().join()
  const added = events().slice(logLines).map(l => JSON.parse(l)).filter(e => e.source === 'hook-timing' && e.gitHook === 'pre-commit')
  return {scenario, arm, repetition, exit: done.status,
    effect: committed ? 'committed' : kept && before.refs === after.refs ? 'unchanged' : 'other',
    refusal: /^stopbar pre-commit: BLOCK/m.test(done.stderr + done.stdout), logged: added.length === 1 ? added[0].exit : null}
}

/** One scenario in its own process: the scenarios share nothing, and the arms still take turns within each. */
async function scenarioRows(scenario: string): Promise<Row[]> {
  const child = spawn(process.execPath, [import.meta.filename, '--scenario', scenario], {env: base, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true})
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, `${scenario}: the runs did not finish`)
  return out.trim().split('\n').map(l => JSON.parse(l) as Row)
}

try {
  const only = process.argv[2] === '--scenario' ? SCENARIOS.find(s => s === process.argv[3]) : undefined
  if (process.argv.length > 2 && !only) throw new Error('usage: node bench/operations/git-gate.ts')
  if (only) {
    for (let n = 1; n <= REPETITIONS; n++) {
      // alternate which arm goes first
      for (const arm of n % 2 ? ARMS : ARMS.toReversed()) console.log(JSON.stringify(await trial(only, arm, n)))
    }
  } else {
    const rows = (await Promise.all(SCENARIOS.map(scenarioRows))).flat()
    for (const row of rows) console.log(JSON.stringify(row))
    const verdict = judge(rows)
    console.log(JSON.stringify({runs: rows.length, node: process.versions.node, git: execFileSync('git', ['--version'], {encoding: 'utf8'}).trim(), platform: process.platform, ...verdict}))
    process.exitCode = verdict.result === 'PASS' ? 0 : verdict.result === 'FAIL' ? 1 : 2
  }
} catch (e) {
  console.error(e) // a trial that could not be set up or finished says nothing about the gate
  process.exitCode = 2
} finally {
  removeDir(top)
}
