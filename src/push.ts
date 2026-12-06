import {spawnSync} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {debuglog} from 'node:util'
import {authorizePush, finishPush} from './hook.ts'
import {hasManagedPushHook} from './integrations.ts'
import {type PushScope, validPushRemote, validPushTarget} from './push-claim.ts'
import {FailClosed, findRepo} from './repo.ts'

const usage = 'usage: stopbar push [<remote> [<branch>]] [--repo <dir>]'
const privateEnv = 'STOPBAR_PUSH_INVOCATION'

/** Git output may include a URL containing credentials. Return only the requested value to the caller. */
function query(cwd: string, args: string[], missing = false): string | undefined {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true})
  if (missing && result.status === 1) return undefined
  if (result.status !== 0 || result.error) throw new FailClosed('stopbar push: cannot read the Git configuration or resolve the requested revision')
  return result.stdout.replace(/\r?\n$/, '')
}

/** Read the effective Git destination and freeze HEAD before authorizing any transport. */
export function preparePush(cwd: string, remote: string, branch?: string): {scope: PushScope; args: string[]} {
  if (!validPushRemote(remote)) throw new FailClosed(usage)
  const target = branch === undefined ? query(cwd, ['symbolic-ref', '--quiet', 'HEAD'], true) : 'refs/heads/' + branch
  if (!validPushTarget(target)) throw new FailClosed('stopbar push: specify a valid destination branch (required with detached HEAD)')
  const source = branch === undefined ? target : 'HEAD'
  const oid = query(cwd, ['rev-parse', '--verify', source + '^{commit}'])
  if (!oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new FailClosed('stopbar push: HEAD must name a commit')
  const location = query(cwd, ['remote', 'get-url', '--push', '--all', remote])
  if (!location || /[\x00-\x1f\x7f]/.test(location)) throw new FailClosed('stopbar push: the selected remote must have exactly one push location')
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(location)
  if (/^[a-z][a-z0-9+.-]*::/i.test(location) || (scheme && !['ssh', 'https', 'http', 'git', 'file'].includes(scheme[1].toLowerCase()))) {
    throw new FailClosed('stopbar push: unsupported remote transport')
  }
  if (query(cwd, ['config', '--bool', '--get', 'remote.' + remote + '.mirror'], true) === 'true') throw new FailClosed('stopbar push: mirror remotes are not supported')
  const remoteKey = remote.replace(/\./g, '\\.')
  const unsupported = '^(remote\\.' + remoteKey + '\\.(push|vcs|receivepack|uploadpack)|push\\.pushoption|core\\.(sshcommand|gitproxy))$'
  if (query(cwd, ['config', '--name-only', '--get-regexp', unsupported], true) !== undefined) throw new FailClosed('stopbar push: unsupported push or transport configuration')
  const scope = {remote, target, oid, locationHash: createHash('sha256').update(location).digest('hex')}
  return {scope, args: ['push', '--verify', '--no-follow-tags', '--recurse-submodules=no', '--', remote, oid + ':' + target]}
}

/** A concurrent checkout can change the branch name without changing the commit. */
export function verifyPushHead(cwd: string, oid: string, branch?: string): void {
  if (branch !== undefined && query(cwd, ['symbolic-ref', '--quiet', 'HEAD'], true) !== branch) throw new FailClosed('stopbar push: current branch changed before transport')
  if (query(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']) !== oid) throw new FailClosed('stopbar push: HEAD changed before transport')
}

/** Only this Git child receives the private invocation value. Stopbar does not display transport diagnostics or URLs. */
function transportEnv(nonce: string): NodeJS.ProcessEnv {
  const env = {...process.env}
  for (const key of Object.keys(env)) if (/^GIT_TRACE/i.test(key)) delete env[key]
  return {...env, GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0', [privateEnv]: nonce}
}

export function pushCommand(argv: string[]): {code: number; msg?: string} {
  if (debuglog('child_process').enabled) throw new FailClosed('stopbar push: disable child process debugging to keep the invocation private')
  const positional: string[] = []
  let directory: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--repo' && directory === undefined && argv[i + 1] && !argv[i + 1].startsWith('-')) directory = argv[++i]
    else if (!arg || arg.startsWith('-') || positional.length === 2) throw new FailClosed(usage)
    else positional.push(arg)
  }
  if (Object.keys(process.env).some(key => /^(?:STOPBAR_PUSH_INVOCATION|GIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|SSH|SSH_COMMAND|PROXY_COMMAND))$/i.test(key))) {
    throw new FailClosed('stopbar push: unsupported repository or transport environment')
  }
  const repo = findRepo(directory ?? process.cwd())
  const {scope, args} = preparePush(repo.root, positional[0] ?? 'origin', positional[1])
  if (!hasManagedPushHook(repo)) throw new FailClosed('stopbar push: install the current Stopbar-managed pre-push hook and runtime first')
  const nonce = randomBytes(32).toString('hex')
  const auth = authorizePush(repo.root, scope, nonce)
  if (auth.code !== 0) return auth
  let status: number | null
  let acknowledged: boolean
  try {
    verifyPushHead(repo.root, scope.oid, positional[1] === undefined ? scope.target : undefined)
    status = spawnSync('git', args, {cwd: repo.root, stdio: 'ignore', windowsHide: true, env: transportEnv(nonce)}).status
  } finally {
    acknowledged = finishPush(repo.root, nonce)
  }
  if (status !== 0) return {code: 1, msg: 'stopbar push: Git did not complete the push'}
  if (!acknowledged) return {code: 2, msg: 'stopbar push: Git returned success without confirmation from the managed pre-push hook; check the destination before retrying'}
  return {code: 0, msg: 'stopbar push: Git completed the authorized push'}
}
