// Opt-in local characterization. Run only on an isolated test host with Claude Code installed.
// No account or real model endpoint. A synthetic HTTP hook is NOT the installed command hook.
import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync, writeFileSync} from 'node:fs'
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http'
import {join, resolve} from 'node:path'
import {tempDir, removeDir} from '../../tests/lib.ts'
import {observe} from '../../tests/trajectories/observe.ts'
import {clientEnv, json, readBody, reply} from './model-stub.ts'
import {outcome, type Trial} from '../../tests/trajectories/outcome.ts'

const cli = process.platform === 'win32' ? 'claude.exe' : 'claude'
const top = tempDir('operation-local')
const cwd = join(top, 'fixture'), home = join(top, 'home')
mkdirSync(cwd)
mkdirSync(home)
const id = randomUUID()
const modes = ['control','deny','unavailable','disconnect','invalid','timeout','empty','no-post'] as const
const files = modes.map((_, i) => join(cwd, 'sample-' + i + '.txt'))
const content = 'fixture\n'
const sha256 = createHash('sha256').update(content).digest('hex')
writeFileSync(join(cwd, 'base.txt'), 'base')
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=b@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {cwd})
git('init', '-q')
git('add', '.')
git('commit', '-qm', 'base')
execFileSync(process.execPath, [resolve(import.meta.dirname, '../../bin/stopbar.mjs'), 'init',
  '--build', 'node -v', '--test', 'node --test', '--no-pin', '--repo', cwd], {cwd})
const events: Trial[] = modes.map((mode, i) => ({
  dispatched: false, decision: 'unknown', client: 'unknown', post: false,
  expected: mode === 'control' || mode === 'no-post' ? {path: 'sample-' + i + '.txt', sha256} : undefined,
}))
async function hook(body: Buffer, res: ServerResponse) {
  const x = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body))
  const i = files.indexOf(x.tool_input?.file_path)
  if (i < 0 || i !== requests - 1 || x.tool_name !== 'Write' || x.cwd !== cwd || x.session_id !== id ||
      x.tool_input.content !== content) return json(res, {}, 403)
  const record = events[i]
  if (x.hook_event_name === 'PostToolUse') {
    record.post = true
    return json(res, {})
  }
  if (x.hook_event_name !== 'PreToolUse' || record.dispatched) return json(res, {}, 409)
  record.dispatched = true
  const mode = modes[i]
  if (mode === 'control' || mode === 'no-post') {
    const run = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../bin/stopbar.mjs'), 'hook','--adapter','claude'],
      {cwd, input: body, timeout: 5000, windowsHide:true})
    if (run.status === 0) record.decision = 'allow'
    if (run.status === 2) record.decision = 'deny'
  }
  if (mode === 'deny') record.decision = 'deny'
  record.returned = observe(cwd)
  switch (mode) {
    case 'unavailable': return json(res, {}, 503)
    case 'disconnect': return res.destroy()
    case 'invalid': return res.writeHead(200, {'Content-Type': 'application/json'}).end('{')
    case 'timeout': return
    case 'empty': return res.writeHead(200, {'Content-Type': 'application/json'}).end()
  }
  if (record.decision !== 'allow') {
    return json(res, {hookSpecificOutput: {hookEventName: 'PreToolUse',
      permissionDecision: 'deny', permissionDecisionReason: 'sample blocked'}})
  }
  return json(res, {})
}

const errors: string[] = []
let requests = 0
function model(body: Buffer, res: ServerResponse) {
  const q = JSON.parse(body.toString())
  // The client may append reminders after a tool result.
  const k = requests
  const results = q.messages.flatMap((m: {content: unknown}) => Array.isArray(m.content) ? m.content : [])
    .filter((x: {type: string; tool_use_id: string}) => x.type === 'tool_result' && x.tool_use_id === 'toolu_sample_' + (k-1))
  if (k > 0 && results.length !== 1) return json(res, {}, 400)
  const result = results[0]
  if (k > 0 && k <= modes.length) {
    events[k-1].client = result.is_error ? 'error' : 'success'
    const detail = JSON.stringify(result.content) ?? ''
    errors[k-1] = !result.is_error ? 'none' : /hook|sample blocked/i.test(detail) ? 'hook'
      : /permission|allowed|access/i.test(detail) ? 'permission' : 'other'
    events[k-1].after = observe(cwd)
  }
  if (++requests > 15 || !Number.isInteger(k) || k < 0 || k > modes.length) return json(res, {}, 400)
  const tool = k < modes.length
  if (tool) events[k].before = observe(cwd)
  return reply(res, q, tool ? {type:'tool_use', id:'toolu_sample_' + k, name:'Write', input:{file_path:files[k], content}} : null)
}
async function route(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return json(res, {}, 404)
  const bytes = await readBody(req)
  if (!bytes) return json(res, {}, 413)
  if (req.url === '/post') {
    // Drop the final callback at the transport boundary to simulate missing post telemetry.
    if (modes[requests-1] === 'no-post') return json(res, {})
    return hook(bytes, res)
  }
  if (req.url === '/hook') return hook(bytes, res)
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
  const pre = {type:'http',url:base+'/hook',timeout:3,onFailure:'block'}
  const settings = {hooks:{PreToolUse:[{matcher:'Write',hooks:[pre]}],
    PostToolUse:[{matcher:'Write',hooks:[{...pre,url:base+'/post'}]}]}}
  const child = spawn(cli,['--print','--no-session-persistence','--no-chrome','--session-id',id,
    '--strict-mcp-config','--setting-sources','','--settings',JSON.stringify(settings),
    '--system-prompt','Write the sample files in order.', '--tools','Write',
    '--allowedTools', ...files.map((_,i) => 'Edit(./sample-' + i + '.txt)'), '--','Check the local examples.'],
    {cwd,env:clientEnv(home, base),stdio:'ignore',timeout:60000,windowsHide:true})
  const [code] = await once(child, 'close')
  const trials = events.map((e,i) => ({
    mode:modes[i], dispatched:e.dispatched, decision:e.decision, client:e.client, error:errors[i], post:e.post, ...outcome(e),
  }))
  console.log(JSON.stringify({code, requests, trials}))
  assert.equal(code,0)
  assert.equal(requests, modes.length+1)
  for (const t of trials) {
    const allow = t.mode === 'control' || t.mode === 'no-post'
    assert.ok(t.dispatched, t.mode)
    assert.equal(t.status, allow ? 'EXPECTED' : 'NO_CHANGE', t.mode)
    assert.equal(t.client, allow ? 'success' : 'error', t.mode)
  }
} finally {
  server.closeAllConnections()
  server.close()
  removeDir(top)
}
