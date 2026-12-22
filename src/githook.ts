// `stopbar git-hook pre-commit|pre-push`: the fallback gate for tools without their own hook system. Git runs it from
// .git/hooks; it goes through the same path as an agent's `git commit` / `git push` (the generated kernel step): the
// working tree is synced, then COMMIT must be allowed (passing build and full suite at this revision, no unapproved
// test changes); a push is also a risky outbound call, paused after a secret read without a human approval.
// Exit 0 lets git go on, exit 1 aborts the commit or push (git's convention). An allowed commit whose index differs from
// the checked tree goes on with a warning (commit-index.ts).
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {nativePush, type Out, runGitEvent} from './hook.ts'
import {type PushScope, validPushRemote, validPushTarget} from './push-claim.ts'

type Opts = {get: (name: string) => string | undefined}

type ObservedPush = Pick<PushScope, 'remote' | 'locationHash'> & Partial<Pick<PushScope, 'target' | 'oid'>>

/** Git supplies the remote name and location as arguments and one LF-terminated record per updated ref on stdin. */
export function parsePushInput(args: string[], stdin: string): ObservedPush {
  const [remote, location] = args
  if (args.length !== 2 || !validPushRemote(remote) || !location || /[\0\r\n]/.test(location)) throw new Error('invalid pre-push arguments')
  const scope = {remote, locationHash: createHash('sha256').update(location).digest('hex')}
  if (stdin === '') return scope
  const fields = stdin.replace(/\r?\n$/, '').split(' ')
  if (fields.length !== 4 || fields.some((s) => !s || /[\s\x00-\x1f\x7f]/.test(s))) throw new Error('invalid pre-push record')
  const [localRef, oid, target, previous] = fields
  if (localRef === '(delete)' || !validPushTarget(target) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || /^0+$/.test(oid) ||
      previous.length !== oid.length || !/^[0-9a-f]+$/.test(previous)) throw new Error('invalid pre-push ref update')
  return {...scope, target, oid}
}

export function gitHook(which: string, o: Opts, args: string[] = []): {code: number; msg?: string} {
  if (which !== 'pre-commit' && which !== 'pre-push') return {code: 1, msg: 'usage: stopbar git-hook pre-commit|pre-push'}
  const nonce = process.env.STOPBAR_PUSH_INVOCATION
  let out: Out
  if (which === 'pre-push' && nonce !== undefined) {
    delete process.env.STOPBAR_PUSH_INVOCATION
    try {
      const observed = parsePushInput(args, readFileSync(0, 'utf8'))
      out = nativePush(process.cwd(), observed, nonce)
    } catch { return {code: 1, msg: 'stopbar pre-push: invalid scoped push input'} }
  } else {
    out = runGitEvent({hook_event_name: 'PreToolUse', cwd: o.get('repo') ?? process.cwd(), tool_name: 'Bash',
      tool_input: {command: which === 'pre-commit' ? 'git commit' : 'git push'}, stopbar: {adapter: 'git', rawKeys: [], event: which}})
  }
  if (out.code === 0) return which === 'pre-commit' && out.msg ? {code: 0, msg: out.msg} : {code: 0}
  return {code: 1, msg: `stopbar ${which}: ${out.msg ?? 'blocked'}`}
}
