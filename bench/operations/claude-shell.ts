// The shell gate with the command hooks installed by init, a real Claude Code and a local model stub. The model asks for
// eight operations in a disposable repository. For each one the program, the hooks, the client and git are read apart
// and judged by claude-shell-report.ts.
// Usage: node bench/operations/claude-shell.ts   (build first)
import assert from 'node:assert/strict'
import {type ChildProcess, execFileSync, spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http'
import {join, resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {findBash, removeDir, tempDir} from '../../tests/lib.ts'
import {observe} from '../../tests/trajectories/observe.ts'
import {problems, type Row, type Session, type Step, STEPS} from './claude-shell-report.ts'
import {clientEnv, json, readBody, reply} from './model-stub.ts'

const client = process.platform === 'win32' ? 'claude.exe' : 'claude'
const stopbar = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const top = tempDir('client-shell')
const cwd = join(top, 'fixture'), home = join(top, 'home'), marks = join(top, 'marks')
for (const d of [cwd, home, marks]) mkdirSync(d)

const bash = findBash()
assert.ok(bash, 'the client needs bash')
const shellEnv = (base: string) => ({...clientEnv(home, base), ...(process.platform === 'win32' ? {CLAUDE_CODE_GIT_BASH_PATH: bash} : {SHELL: bash}),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(top, 'empty.gitconfig')})

const options = {cwd, env: shellEnv(''), encoding: 'utf8' as const, windowsHide: true}
const git = (...args: string[]) => execFileSync('git', args, options).trim()
const mark = (step: string, what: string) => join(marks, `${step}.${what}`)
const PROGRAM = `import {existsSync, readFileSync, writeFileSync} from 'node:fs'
const marks = ${JSON.stringify(marks + '/')}
const {step, hold, exit} = JSON.parse(readFileSync(marks + 'control.json', 'utf8'))
writeFileSync(marks + step + '.started', '')
for (const end = Date.now() + 40000; hold && !existsSync(marks + step + '.release') && Date.now() < end;) await new Promise(r => setTimeout(r, 25))
writeFileSync(marks + step + '.ended', '')
process.exitCode = exit
`
git('init', '-q', '--template=', '--initial-branch=main')
git('config', 'user.name', 'bench'); git('config', 'user.email', 'b@example.invalid')
const source = (n: number) => writeFileSync(join(cwd, 'app.mjs'), `export const revision = ${n}\n`)
writeFileSync(join(cwd, '.gitignore'), '.claude/\n')
writeFileSync(join(cwd, 'suite.test.mjs'), PROGRAM)
source(0)
git('add', '-A'); git('commit', '-qm', 'base')
const TEST = 'node suite.test.mjs', COMMIT = 'git commit -qam work'
execFileSync(process.execPath, [stopbar, 'init', '--build', 'node --check app.mjs', '--test', TEST, '--hooks', 'claude,git'], options)
const state = join(cwd, '.git', 'stopbar')
const runtime = join(state, 'runtime', 'bin', 'stopbar.mjs')
const journal = () => readFileSync(join(state, 'events.jsonl'), 'utf8').trimEnd().split('\n').map(l => JSON.parse(l))
const hookExits = (from: number, events: string[], tool?: string): number[] => journal().slice(from)
  .filter(e => e.source === 'hook-timing' && e.adapter === undefined && events.includes(e.event) && (!tool || e.tool === tool)).map(e => e.exit)
function gate() {
  const s = JSON.parse(execFileSync(process.execPath, [stopbar, 'status', '--agent'], options))
  return {tests: s.freshness.fullTests as string, allowed: s.commitAllowedNow as boolean}
}
async function appears(file: string, ms: number) {
  for (const end = Date.now() + ms; !existsSync(file); await sleep(25)) if (Date.now() > end) return false
  return true
}

const rows: Row[] = []
let child: ChildProcess | null = null
let next = 0
let active: {step: Step; from: number; before: ReturnType<typeof observe>; parent: string} | null = null
const background: Promise<unknown>[] = []

/** Prepares the repository for a step and returns the tool input the model asks for. */
function begin(step: Step) {
  const commit = step.endsWith('commit')
  if (!commit) {
    source(next + 1)
    execFileSync(process.execPath, [stopbar, 'run', 'build'], options)
    writeFileSync(join(marks, 'control.json'), JSON.stringify({step, hold: ['timeout', 'lost-response', 'cancelled'].includes(step), exit: step === 'nonzero' ? 3 : 0}))
  }
  active = {step, from: journal().length, before: observe(cwd), parent: git('rev-parse', 'HEAD')}
  if (step === 'lost-response') {
    // the installed runtime disappears after the PreToolUse call, while the program runs, only in this private copy
    background.push(appears(mark(step, 'started'), 30000).then(ok => {
      if (ok) renameSync(runtime, runtime + '.offline')
      writeFileSync(mark(step, 'release'), '')
    }))
  }
  if (step === 'cancelled') {
    const own = child!
    background.push(appears(mark(step, 'started'), 30000).then(async () => {
      own.kill('SIGINT') // on Windows this ends the process at once
      for (let i = 0; i < 100 && own.exitCode === null && own.signalCode === null; i++) await sleep(100)
      if (own.exitCode === null && own.signalCode === null) own.kill('SIGKILL')
    }))
  }
  return {command: commit ? COMMIT : TEST, description: 'Local check', ...(step === 'timeout' ? {timeout: 3000} : {})}
}

async function finish(answer: Row['client']) {
  const {step, from, before, parent} = active!
  active = null
  if (step === 'lost-response' && existsSync(runtime + '.offline')) renameSync(runtime + '.offline', runtime)
  const ended = existsSync(mark(step, 'ended')), started = existsSync(mark(step, 'started'))
  const after = observe(cwd), now = git('rev-parse', 'HEAD')
  const same = JSON.stringify([...before.files]) === JSON.stringify([...after.files])
  const effect = same && before.index === after.index && before.refs === after.refs && before.head === after.head ? 'unchanged'
    : same && before.head === after.head && now !== parent && git('rev-parse', 'HEAD^@') === parent && git('status', '--porcelain') === '' ? 'committed' : 'other'
  const first = gate()
  let late = first, lateEnd = false
  if (step === 'timeout' || step === 'cancelled') {
    // a program that outlived the answer may now end with exit 0; one that was ended never will
    writeFileSync(mark(step, 'release'), '')
    lateEnd = await appears(mark(step, 'ended'), 2000)
    await sleep(1000)
    late = gate()
  }
  rows.push({step, pre: hookExits(from, ['PreToolUse'], 'Bash'), post: hookExits(from, ['PostToolUse', 'PostToolUseFailure'], 'Bash'), client: answer,
    started, ended, tests: first.tests, allowed: first.allowed, lateTests: late.tests, lateAllowed: late.allowed, lateEnd, git: effect})
  console.log(JSON.stringify(rows.at(-1)))
}

type Block = {type: string; tool_use_id?: string; is_error?: boolean}
async function model(body: Buffer, res: ServerResponse) {
  const q = JSON.parse(body.toString())
  if (active) {
    const id = 'toolu_' + active.step
    const result = (q.messages as {content: unknown}[]).flatMap(m => Array.isArray(m.content) ? m.content as Block[] : []).find(x => x.type === 'tool_result' && x.tool_use_id === id)
    if (!result) return json(res, {}, 400)
    await finish(result.is_error ? 'error' : 'success')
  }
  const step = STEPS[next]
  if (!step) return reply(res, q, null)
  const input = begin(step)
  next++
  reply(res, q, {type: 'tool_use', id: 'toolu_' + step, name: 'Bash', input})
}
async function route(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return json(res, {}, 404)
  const body = await readBody(req)
  if (!body) return json(res, {}, 413)
  return req.url?.split('?')[0] === '/v1/messages' ? model(body, res) : json(res, {}, 404)
}

let failure: unknown
const server = createServer((req, res) => { route(req, res).catch(e => { failure ??= e; res.destroy() }) })
async function session(base: string): Promise<number | null> {
  child = spawn(client, ['--print', '--no-session-persistence', '--no-chrome', '--session-id', randomUUID(), '--strict-mcp-config', '--setting-sources', 'local',
    '--system-prompt', 'Run the local checks in order.', '--tools', 'Bash', '--allowedTools', `Bash(${TEST})`, `Bash(${COMMIT})`, '--', 'Run the local checks.'],
    {cwd, env: shellEnv(base), stdio: 'ignore', timeout: 120000, windowsHide: true})
  const [code] = await once(child, 'close')
  return code
}
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port
  const version = execFileSync(client, ['--version'], options).trim()
  await session(base) // ends in the cancelled step
  if (active) await finish('missing')
  const second = journal().length
  const final: Session = {exit: await session(base), lastStop: null}
  await Promise.all(background)
  if (failure) throw failure
  final.lastStop = hookExits(second, ['Stop']).at(-1) ?? null
  const found = problems(rows, final)
  console.log(JSON.stringify({client: version, platform: process.platform, node: process.versions.node, final, result: found.length ? 'FAIL' : 'PASS', problems: found}))
  process.exitCode = found.length ? 1 : 0
} finally {
  server.closeAllConnections()
  server.close()
  removeDir(top)
}
