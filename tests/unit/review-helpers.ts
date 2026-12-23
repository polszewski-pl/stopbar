import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {removeDir} from '../lib.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
type Context = {after(f: () => void): void}
export type Checkout = ReturnType<typeof checkout>

/** The CLI and Git in one checkout. `sb` never throws: the tests read the exit status and both streams. */
function checkout(cwd: string, env: NodeJS.ProcessEnv) {
  const options = {cwd, env, windowsHide: true, encoding: 'utf8' as const}
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], options).trim()
  const sb = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], options)
  const ok = (...args: string[]) => {
    const r = sb(...args)
    if (r.status !== 0) throw new Error(`stopbar ${args.join(' ')} exited ${r.status}: ${r.stderr}`)
    return r.stdout
  }
  const json = (...args: string[]) => JSON.parse(ok(...args))
  const stateDir = () => resolve(cwd, git('rev-parse', '--git-dir'), 'stopbar')
  return {
    cwd, git, sb, ok, json, stateDir,
    write: (file: string, text: string | Buffer) => writeFileSync(join(cwd, file), text),
    init: (...args: string[]) => ok('init', '--build', 'node --check app.js', '--test', 'node --version', '--no-pin', '--no-git-hooks', '--require-run', ...args),
    gates: () => { ok('run', 'build'); ok('run', 'test') },
    review: () => json('review-tests', '--json'),
    approve: () => { const r = json('review-tests', '--json'); return ok('approve-tests', '--rev', String(r.reviewRevision), '--digest', r.digest) },
    commitGate: () => sb('git-hook', 'pre-commit'),
    journal: () => readFileSync(join(stateDir(), 'events.jsonl'), 'utf8').trim().split('\n').filter(line => line.endsWith('}')).map(line => JSON.parse(line)),
    /** A linked worktree of the same clone, next to the first checkout. */
    worktree: (name: string, from: string) => {
      const path = join(cwd, '..', name)
      git('worktree', 'add', '-q', '-b', name, path, from)
      return checkout(path, env)
    },
  }
}

/** A repository with one source file and two tests on `main`. */
export function repository(t: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'stopbar-unit-approval-'))
  t.after(() => removeDir(dir))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  env.GIT_CONFIG_GLOBAL = join(dir, 'empty.gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  mkdirSync(join(dir, 'main'))
  const main = checkout(join(dir, 'main'), env)
  main.git('init', '--template=', '--initial-branch=main')
  main.write('app.js', '')
  main.write('a.test.js', 'one\ntwo\n')
  main.write('b.test.js', 'one\n')
  main.git('add', '.')
  main.git('commit', '-m', 'first')
  return main
}
