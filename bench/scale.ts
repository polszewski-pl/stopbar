// After npm run build: node bench/scale.ts [--sizes 100,5000] [--rounds 20] [--hold-ms 100]
// Time actual paired hooks with synthetic successful shell responses. Command execution is excluded.
// The build pre-hook sees one edit. The test pre-hook sees an unchanged tree. Lock trials use a
// separate process holding the same repo's real lock, outside the hook timings.
import {execFileSync, fork} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {findRepo} from '../dist/repo.js'
import {withLock} from '../dist/store.js'
import {percentile, removeDir, tempDir} from '../tests/lib.ts'

const cli = fileURLToPath(new URL('../bin/stopbar.mjs', import.meta.url))
const preload = new URL('./count-git.mjs', import.meta.url).href
const env = {...process.env, GIT_AUTHOR_NAME: 'bench', GIT_AUTHOR_EMAIL: 'b@x.invalid', GIT_COMMITTER_NAME: 'bench', GIT_COMMITTER_EMAIL: 'b@x.invalid'}
const arg = (key: string, fallback: string) => {
  const i = process.argv.indexOf(key)
  return i === -1 ? fallback : process.argv[i + 1] ?? ''
}
const positive = (s: string) => {
  if (!Number.isSafeInteger(Number(s)) || Number(s) < 1) throw Error('Expected a positive integer')
  return Number(s)
}
const rounds = positive(arg('--rounds', '20'))
const holdMs = positive(arg('--hold-ms', '100'))
const sizes = arg('--sizes', '100,5000').split(',').map(positive)

function distribution(values: number[]) {
  if (values.length !== rounds || !values.every(Number.isFinite)) throw Error('Incomplete benchmark')
  return {n: values.length, p50: +percentile(values, 50).toFixed(2), p95: +percentile(values, 95).toFixed(2)}
}

function contestedWait(dir: string): Promise<number> {
  const repo = findRepo(dir)
  return new Promise((resolve, reject) => {
    let ms: number | undefined
    const child = fork(fileURLToPath(import.meta.url), ['--holder', dir, '--hold-ms', String(holdMs)], {timeout: 30_000 + holdMs})
    child.once('error', reject)
    child.once('message', () => {
      try {
        const start = performance.now()
        ms = withLock(repo, () => performance.now() - start, 20_000 + holdMs)
      } catch (e) { reject(e) }
    })
    child.once('exit', (code) => {
      if (code === 0 && ms !== undefined) resolve(ms)
      else reject(Error(`Lock holder exited ${code} before measurement`))
    })
  })
}

async function trial(size: number) {
  const tmp = tempDir('scale')
  try {
    const cwd = join(tmp, 'repo')
    const output = join(tmp, 'hooks.jsonl')
    mkdirSync(cwd)
    const command = (file: string, args: string[]) => execFileSync(file, args, {cwd, env, encoding: 'utf8', windowsHide: true}).trim()
    command('git', ['init', '-q'])
    for (let i = 0; i < size; i++) {
      const d = join(cwd, 'dir' + Math.floor(i / 100))
      if (i % 100 === 0) mkdirSync(d)
      writeFileSync(join(d, i + '.mjs'), 'export default ' + i)
    }
    command('git', ['add', '-A'])
    command('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', 'commit', '-qm', 'fixture'])
    const commands = {build: 'node build.mjs', test: 'node --test'}
    command(process.execPath, [cli, 'init', '--build', commands.build, '--test', commands.test, '--no-pin', '--no-git-hooks', '--cap', String(20 * rounds + 10)])
    const rows: {phase: string; wallMs: number}[] = []
    const lockMs: number[] = []
    for (let i = 0; i < rounds; i++) {
      writeFileSync(join(cwd, 'dir0', '0.mjs'), 'export default ' + (i + 1))
      for (const [gate, command] of Object.entries(commands)) {
        for (const event of ['PreToolUse', 'PostToolUse']) {
          const input = JSON.stringify({session_id: 'scale', cwd, hook_event_name: event, tool_name: 'Bash',
            tool_use_id: gate + i, tool_input: {command},
            ...(event === 'PostToolUse' ? {tool_response: {stdout: '', stderr: '', interrupted: false}} : {})})
          const t = performance.now()
          execFileSync(process.execPath, ['--import', preload, cli, 'hook'], {cwd, input, env: {...env, BENCH_GIT_OUT: output}, windowsHide: true})
          rows.push({phase: gate + event, wallMs: performance.now() - t})
        }
      }
      const status = JSON.parse(command(process.execPath, [cli, 'status', '--json']))
      if (!status.commitAllowedNow || !status.workingTreeCounted) throw Error('Incomplete gate cycle: ' + status.commitBlockedBy)
      lockMs.push(await contestedWait(cwd))
    }
    const stats = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    if (stats.length !== rows.length) throw Error('Missing hook statistics')
    const samples = rows.map((r, i) => ({...r, gitCalls: stats[i].gitCalls, gitMs: stats[i].gitMs, peakRssKiB: stats[i].peakRssKiB}))
    const hooks = Object.fromEntries([...new Set(rows.map(r => r.phase))].map(phase => {
      const group = samples.filter(r => r.phase === phase)
      return [phase, {wallMs: distribution(group.map(r => r.wallMs)), gitMs: distribution(group.map(r => r.gitMs)),
        gitCalls: distribution(group.map(r => r.gitCalls)), peakRssKiB: distribution(group.map(r => r.peakRssKiB))}]
    }))
    return {files: size, hooks, lockWaitMs: distribution(lockMs)}
  } finally { removeDir(tmp) }
}

if (process.argv[2] === '--holder' && process.send) {
  withLock(findRepo(process.argv[3]), () => {
    process.send!('locked')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs)
  })
} else {
  const trials = []
  for (const size of sizes) trials.push(await trial(size))
  const version = execFileSync(process.execPath, [cli, '--version'], {encoding: 'utf8'}).trim()
  console.log(JSON.stringify({version, node: process.version, platform: process.platform, rounds, holdMs, trials}, null, 2))
}
