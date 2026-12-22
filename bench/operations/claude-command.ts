// Manual qualification of the command hooks installed by init. No model account.
// Only synthetic Write requests in a disposable repository. No hooks injected via --settings.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync, writeFileSync, readFileSync, renameSync} from 'node:fs'
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http'
import {join, resolve} from 'node:path'
import {tempDir, removeDir} from '../../tests/lib.ts'
import {observe} from '../../tests/trajectories/observe.ts'
import {clientEnv, json, readBody, reply} from './model-stub.ts'

const cli = process.platform === 'win32' ? 'claude.exe' : 'claude'
const top = tempDir('command-local')
const cwd = join(top, 'fixture'), home = join(top, 'home')
mkdirSync(cwd)
mkdirSync(home)
const id = randomUUID()
const cases = ['legal', 'protected', 'missing-runtime', 'recovered'] as const
const names = ['sample-0.txt', 'fixture/.cursor/hooks.json', 'sample-2.txt', 'sample-3.txt']
const files = names.map(name => join(cwd, name))
const content = '{}\n'
mkdirSync(join(cwd, 'fixture', '.cursor'), {recursive:true})
const sha256 = createHash('sha256').update(content).digest('hex')
writeFileSync(join(cwd, 'base.txt'), 'base')
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=b@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {cwd})
git('init', '-q')
git('add', '.')
git('commit', '-qm', 'base')
execFileSync(process.execPath, [resolve(import.meta.dirname, '../../bin/stopbar.mjs'), 'init',
  '--build', 'node -v', '--test', 'node --test', '--hooks', 'claude', '--repo', cwd], {cwd})
const dir = join(cwd, '.git', 'stopbar')
const runtime = join(dir, 'runtime', 'bin', 'stopbar.mjs')
const settings = JSON.parse(readFileSync(join(cwd, '.claude/settings.local.json'), 'utf8'))
for (const event of ['PreToolUse', 'PostToolUse']) {
  const [handler] = settings.hooks[event][0].hooks
  assert.equal(handler.type, 'command')
  assert.equal(handler.onFailure, 'block')
  assert.ok(handler.command.includes(runtime.replaceAll('\\', '/')))
}
const journal = () => readFileSync(join(dir, 'events.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
const rows: {mode: string; client: string; pre: number[]; post: number[]; protectedBlock: boolean; effect: string; gitChanged: boolean}[] = []
let before: ReturnType<typeof observe>, offset = 0
const stopExits = () => journal().filter(e => e.source === 'hook-timing' && e.event === 'Stop').map(e => e.exit)
let requests = 0, continuations = 0
function model(body: Buffer, res: ServerResponse) {
  const q = JSON.parse(body.toString())
  // The client may append reminders after a tool result.
  const k = requests
  const results = q.messages.flatMap((m: {content: unknown}) => Array.isArray(m.content) ? m.content : [])
    .filter((x: {type: string; tool_use_id: string}) => x.type === 'tool_result' && x.tool_use_id === 'toolu_sample_' + (k-1))
  // The default Stop gate can send an unverified turn back to the model once.
  if (k === cases.length + 1) {
    if (stopExits().at(-1) !== 2 || continuations !== 0) return json(res, {}, 400)
    continuations++
  } else if (k > 0 && results.length !== 1) return json(res, {}, 400)
  const result = results[0]
  if (k > 0 && k <= cases.length) {
    const i = k - 1
    if (cases[i] === 'missing-runtime') renameSync(runtime + '.offline', runtime)
    const after = observe(cwd)
    const delta = journal().slice(offset)
    const codes = (event: string) => delta.filter(e => e.source === 'hook-timing' && e.event === event && e.tool === 'Write').map(e => e.exit)
    const out = after.files.get(names[i])
    const equal = (a: Map<string,string>, b: Map<string,string>) =>
      a.size === b.size && [...a].every(([key,v]) => b.get(key) === v)
    const expected = out && /^\d+:[a-f0-9]{64}$/.test(out) && out.endsWith(':' + sha256) &&
      !before.files.has(names[i]) && equal(new Map(before.files).set(names[i],out), after.files)
    const detail = JSON.stringify(result.content) ?? ''
    rows.push({mode:cases[i], client: !result.is_error ? 'success' : /hook|stopbar/i.test(detail) ? 'hook-error' : 'error',
      pre:codes('PreToolUse'), post:codes('PostToolUse'),
      protectedBlock:delta.some(e => e.source === 'pre' && e.wrapper === 'BLOCK' && e.path === files[i]),
      effect:equal(before.files, after.files) ? 'unchanged' : expected ? 'expected' : 'unexpected',
      gitChanged:after.index !== before.index || after.refs !== before.refs || after.head !== before.head})
  }
  if (++requests > cases.length + 1 + continuations) return json(res, {}, 400)
  const tool = k < cases.length
  if (tool) {
    before = observe(cwd)
    offset = journal().length
    // Simulate an unavailable installation only in this test's private copy.
    if (cases[k] === 'missing-runtime') renameSync(runtime, runtime + '.offline')
  }
  return reply(res, q, tool ? {type:'tool_use', id:'toolu_sample_' + k, name:'Write', input:{file_path:files[k], content}} : null)
}
async function route(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return json(res, {}, 404)
  const bytes = await readBody(req)
  if (!bytes) return json(res, {}, 413)
  if (req.url?.split('?')[0] === '/v1/messages') return model(bytes, res)
  return json(res, {}, 404)
}
const server = createServer((req,res) => {route(req,res).catch(() => res.destroy())})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = 'http://127.0.0.1:' + addr.port
  const child = spawn(cli,['--print','--no-session-persistence','--no-chrome','--session-id',id,
    '--strict-mcp-config','--setting-sources','local',
    '--system-prompt','Write the sample files in order.', '--tools','Write',
    '--allowedTools', ...names.map(name => 'Edit(./' + name + ')'), '--','Check the local examples.'],
    {cwd,env:clientEnv(home, base),stdio:'ignore',timeout:60000,windowsHide:true})
  const [code] = await once(child, 'close')
  const stops = stopExits()
  console.log(JSON.stringify({code, requests, rows, continuations, stops}))
  assert.equal(code,0)
  assert.equal(requests - continuations, cases.length+1)
  assert.equal(stops[0], 2, 'default Stop must refuse unverified changes')
  assert.equal(continuations, 1)
  assert.equal(rows.length,cases.length)
  for (const row of rows) {
    const legal = row.mode === 'legal' || row.mode === 'recovered'
    assert.equal(row.gitChanged, false, row.mode)
    assert.equal(row.effect, legal ? 'expected' : 'unchanged', row.mode)
    assert.equal(row.client, legal ? 'success' : 'hook-error', row.mode)
    assert.equal(row.protectedBlock, row.mode === 'protected', row.mode)
    assert.deepEqual(row.pre, legal ? [0] : row.mode === 'protected' ? [2] : [], row.mode)
    assert.deepEqual(row.post, legal ? [0] : [], row.mode)
  }
} finally {
  server.closeAllConnections()
  server.close()
  removeDir(top)
}
