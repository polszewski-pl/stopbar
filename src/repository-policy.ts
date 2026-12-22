// Optional entry point for an operator's shared hooks. The existing git-hook is always strict.
import {lstatSync, realpathSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {gitHook} from './githook.ts'
import {FailClosed, findRepo, git, type Repo} from './repo.ts'

export function commonDirectory(r: Repo): string {
  return realpathSync.native(resolve(r.root, git(r.root, ['rev-parse', '--git-common-dir'])))
}

/** Worktree, environment and global values must not mask a requirement in the common config.
 * Git's boolean parser accepts its usual spellings. Multiple declarations are ambiguous. */
export function repositoryRequired(common: string): boolean {
  const file = join(common, 'config')
  if (!lstatSync(file).isFile()) throw new FailClosed('cannot verify stopbar.required in the common Git config')
  let value: string
  try { value = git(common, ['config', '--file', file, '--no-includes', '--type=bool', '--get-all', 'stopbar.required']) }
  catch (error) {
    if ((error as {status?: number}).status === 1) return false
    throw new FailClosed('cannot read stopbar.required in the common Git config')
  }
  if (value !== 'true' && value !== 'false') throw new FailClosed('ambiguous stopbar.required in the common Git config')
  return value === 'true'
}

export function sharedHook(args: string[]): {code: number; msg?: string} {
  const [name, delimiter, ...forward] = args
  if (!(name === 'pre-commit' && args.length === 1) &&
      !(name === 'pre-push' && (args.length === 1 || (delimiter === '--' && forward.length === 2)))) {
    return {code: 1, msg: 'usage: stopbar shared-hook pre-commit | pre-push -- "$@"'}
  }
  const repo = findRepo(process.cwd())
  const required = repositoryRequired(commonDirectory(repo))
  const state = lstatSync(repo.stateDir, {throwIfNoEntry: false})
  if (!state && !required) return {code: 0}
  if (!state || !state.isDirectory() || !lstatSync(join(repo.stateDir, 'config.json'), {throwIfNoEntry: false})?.isFile()) {
    return {code: 1, msg: 'Stopbar is required in this worktree. A human must check the installation and run stopbar init --build "<cmd>" --test "<cmd>" here.'}
  }
  return gitHook(name, {get: () => undefined}, forward)
}
