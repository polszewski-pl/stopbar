// Read a static project snapshot before enabling an agent. Never import project code.
import {createHash} from 'node:crypto'
import {closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {readHookInput} from './hook-input.ts'

const paths = [
  '.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json', '.codex/hooks.json',
  '.gemini/settings.json', '.agents/hooks.json', '.codex/config.toml', '.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json',
  '.vscode/tasks.json', 'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'GEMINI.md', '.cursorrules',
]
const rules = '.cursor/rules'
const schema = 'stopbar.project-inventory.v1'
const limit = 1024 * 1024
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
type Action = {event: string; kind: string; failure: string; async: boolean; failClosed?: boolean}
type Entry = {path: string; sha256: string; flags: string[]; actions: Action[]}
class Issue extends Error {}
function reject(reason: string): never { throw new Issue(reason) }

// Reject links in every project-relative component, including Windows junctions.
// The operator supplies a quiescent root. This is not a sandbox against concurrent replacement.
function locate(root: string, relative: string, directory = false) {
  let file = root
  const parts = relative.split('/')
  for (const [i, part] of parts.entries()) {
    file = join(file, part)
    let stat
    try { stat = lstatSync(file) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    if (stat.isSymbolicLink()) reject('LINK')
    if (directory || i < parts.length - 1) {
      if (!stat.isDirectory()) reject('NOT_DIRECTORY')
    } else {
      if (!stat.isFile()) reject('NOT_FILE')
      if (stat.nlink !== 1) reject('LINK')
    }
    if (i === parts.length - 1) return {file, stat}
  }
}

function read(root: string, relative: string) {
  const item = locate(root, relative)
  if (!item) return
  const {file, stat} = item
  if (stat.size > limit) reject('TOO_LARGE')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = fstatSync(fd)
    if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev) reject('CHANGED')
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null)
      if (!n) break
      size += n
    }
    if (size !== stat.size || fstatSync(fd).ctimeMs !== stat.ctimeMs) reject('CHANGED')
    return bytes.subarray(0, size)
  } finally { closeSync(fd) }
}

function describe(path: string, bytes: Buffer): Entry {
  const entry: Entry = {path, sha256: hash(bytes), flags: [], actions: []}
  const flag = (name: string) => { if (!entry.flags.includes(name)) entry.flags.push(name) }
  let text: string
  try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes) } catch { reject('INVALID_UTF8') }
  if (path.endsWith('.toml')) reject('UNSUPPORTED')
  if (!path.endsWith('.json')) {
    flag('INSTRUCTIONS')
    return entry
  }
  let data: unknown
  try { data = JSON.parse(text) } catch { reject('INVALID_JSON') }
  if (!object(data)) reject('UNSUPPORTED')
  if (data.disableAllHooks === true) flag('HOOKS_DISABLED')
  if ('disableAllHooks' in data && typeof data.disableAllHooks !== 'boolean') reject('UNSUPPORTED')
  const add = (event: string, raw: unknown) => {
    if (!object(raw)) reject('UNSUPPORTED')
    if (entry.actions.length >= 256) reject('TOO_MANY_ACTIONS')
    const kind = raw.type === 'http' || typeof raw.url === 'string' ? 'http' : typeof raw.command === 'string' ? 'command'
      : raw.type === 'prompt' || raw.type === 'agent' ? raw.type : 'other'
    const failure = raw.onFailure === 'block' ? 'block' : raw.onFailure === undefined ? 'unspecified' : 'other'
    const async = raw.async === true || raw.asyncRewake === true
    if (async) flag('ASYNC')
    if (event === 'SessionStart') flag('SESSION_START')
    if (path.startsWith('.claude/') && event === 'PreToolUse') {
      if (failure !== 'block') flag('CHECK_FAILURE_POLICY')
      if (kind === 'http') flag('HTTP_EMPTY_RESPONSE_RISK')
    }
    const failClosed = typeof raw.failClosed === 'boolean' ? raw.failClosed : undefined
    if (event === 'preToolUse' && failClosed !== true) flag('CHECK_FAILURE_POLICY')
    if (kind === 'other') flag('UNKNOWN_ACTION')
    entry.actions.push({event, kind, failure, async, failClosed})
  }
  const sources = path === '.agents/hooks.json' ? Object.values(data) : 'hooks' in data ? [data.hooks] : []
  for (const source of sources) {
    if (!object(source)) reject('UNSUPPORTED')
    for (const [key, groups] of Object.entries(source)) {
      const event = ['SessionStart','PreToolUse','PostToolUse','PostToolUseFailure','Stop','BeforeTool',
        'AfterTool','AfterAgent','preToolUse','postToolUse','postToolUseFailure','stop',
        'beforeShellExecution','beforeMCPExecution'].includes(key) ? key : 'other'
      if (!Array.isArray(groups)) reject('UNSUPPORTED')
      for (const group of groups) {
        if (!object(group)) reject('UNSUPPORTED')
        if (!('hooks' in group)) add(event, group)
        else if (Array.isArray(group.hooks)) for (const action of group.hooks) add(event, action)
        else reject('UNSUPPORTED')
      }
    }
  }
  if (path === '.vscode/tasks.json') {
    if (!Array.isArray(data.tasks)) reject('UNSUPPORTED')
    for (const task of data.tasks) {
      add('task', task)
      if (object(task.runOptions) && task.runOptions.runOn === 'folderOpen') flag('FOLDER_OPEN')
    }
  }
  for (const key of ['mcpServers', 'servers']) {
    const servers = data[key]
    if (servers === undefined) continue
    if (!object(servers)) reject('UNSUPPORTED')
    for (const server of Object.values(servers)) add('mcp', server)
  }
  return entry
}

function baseline() {
  const input = readHookInput(0)
  if ('error' in input) reject('INVALID_BASELINE')
  const prior: unknown = JSON.parse(input.raw)
  if (!object(prior) || prior.schema !== schema || prior.scope !== 'project' || prior.complete !== true
    || !Array.isArray(prior.issues) || prior.issues.length || !Array.isArray(prior.entries)
    || prior.entries.length > paths.length + 128) reject('INVALID_BASELINE')
  const result = new Map<string, string>()
  for (const e of prior.entries) {
    if (!object(e) || typeof e.path !== 'string' || result.has(e.path)
      || !(paths.includes(e.path) || /^\.cursor\/rules\/#[0-9a-f]{64}$/.test(e.path))
      || typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) reject('INVALID_BASELINE')
    result.set(e.path, e.sha256)
  }
  return result
}

export function inspectAgents(args: string[]) {
  const json = args.includes('--json')
  const finish = (report: object, lines: string[], code: number) => {
    process.stdout.write((json ? JSON.stringify(report) : lines.join('\n')) + '\n')
    return {code}
  }
  const fail = (error: string) => finish({schema, complete: false, error}, [error], 2)
  let root = process.cwd()
  const flags = new Set(['--repo','--json','--compare'])
  for (let i = 0; i < args.length; i++) {
    if (!flags.delete(args[i])) return fail('INVALID_OPTIONS')
    if (args[i] === '--repo') {
      const dir = args[++i]
      if (!dir || dir.startsWith('--')) return fail('INVALID_OPTIONS')
      root = resolve(dir)
    }
  }
  let prior: Map<string, string> | undefined
  if (args.includes('--compare')) {
    if (process.stdin.isTTY) return fail('INVALID_BASELINE')
    try { prior = baseline() } catch { return fail('INVALID_BASELINE') }
  }
  try {
    const stat = lstatSync(root)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return fail('INVALID_ROOT')
    root = realpathSync.native(root)
  } catch { return fail('INVALID_ROOT') }
  const entries: Entry[] = [], issues: {path: string; reason: string}[] = []
  const issue = (path: string, e: unknown) => issues.push({path, reason: e instanceof Issue ? e.message : 'UNREADABLE'})
  const inspect = (relative: string, label = relative) => {
    try {
      const bytes = read(root, relative)
      if (bytes) entries.push(describe(label, bytes))
      else if (relative !== label) reject('CHANGED')
    } catch (e) { issue(label, e) }
  }
  for (const path of paths) inspect(path)
  try {
    const item = locate(root, rules, true)
    if (item) {
      const dir = opendirSync(item.file)
      let count = 0
      try {
        for (let child; (child = dir.readSync());) {
          if (++count > 128) reject('TOO_MANY_RULES')
          if (child.isDirectory() || child.isSymbolicLink()) reject('UNSUPPORTED')
          if (/\.mdc$/i.test(child.name)) inspect(rules + '/' + child.name, rules + '/#' + hash(child.name))
        }
      } finally { dir.closeSync() }
    }
  } catch (e) { issue(rules, e) }
  entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const complete = !issues.length
  const current = new Map(entries.map(e => [e.path, e.sha256]))
  const changes = prior && complete ? {
    added: [...current.keys()].filter(k => !prior.has(k)),
    changed: [...current.keys()].filter(k => prior.has(k) && prior.get(k) !== current.get(k)),
    removed: [...prior.keys()].filter(k => !current.has(k)).sort(),
  } : undefined
  const lines = ['Project inventory only. Effective policy UNKNOWN. Review before starting an agent.']
  for (const e of entries) {
    lines.push([e.path, ...e.flags].join(' '))
    for (const a of e.actions) lines.push('  ' + a.event + ' ' + a.kind + ' onFailure=' + a.failure
      + (a.failClosed === undefined ? '' : ' failClosed=' + a.failClosed) + (a.async ? ' async' : ''))
  }
  for (const i of issues) lines.push(i.path + ' ' + i.reason)
  if (changes) for (const [kind, files] of Object.entries(changes)) for (const file of files) lines.push(kind + ' ' + file)
  return finish({schema, scope: 'project', effectivePolicy: 'UNKNOWN', complete, entries, issues, changes}, lines, complete ? 0 : 2)
}
