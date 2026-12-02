// `init --no-git-hooks` and `doctor` without the git hooks name what only the git hooks gate. Since 1.3.0 that is
// `git rebase`, `git pull` and git aliases from a git config file: the agent hooks gate cherry-pick, merge, revert, am
// and commit-tree themselves (SECURITY.md). Both messages and SECURITY.md must name the same set, and none of the others.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = tempDir('unit-git-hooks-msg')
after(() => removeDir(TMP))
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', ...a], {cwd, encoding: 'utf8'})
const cli = (repo: string, ...a: string[]) => { const r = spawnSync(process.execPath, [CLI, ...a, '--repo', repo], {encoding: 'utf8'}); return `${r.stdout}\n${r.stderr}` }

const UNGATED = ['git pull', 'git rebase'] // backticked git commands, sorted; plus the alias phrase below
const ALIASES = /git aliases from a git config file/
const GATED = /cherry-pick|\bmerge\b|\bam\b|commit-tree|\brevert\b/
/** The backticked `git <word>` commands a message names (not `stopbar ... git` hints). */
const gitWords = (s: string) => [...new Set([...s.matchAll(/`(git [a-z-]+)`/g)].map((m) => m[1]))].sort()

test('--no-git-hooks: init and doctor name the same commands that only the git hooks gate, as SECURITY.md does', () => {
  rmSync(TMP, {recursive: true, force: true}); mkdirSync(TMP, {recursive: true})
  g(TMP, 'init', '-q')
  writeFileSync(join(TMP, 'build.mjs'), "console.log('build ok')\n")
  g(TMP, 'add', '-A'); g(TMP, 'commit', '-q', '-m', 'init')
  const init = cli(TMP, 'init', '--force', '--build', 'node build.mjs', '--test', 'node --test', '--hooks', 'claude', '--no-git-hooks', '--no-pin')
  const initLine = init.split('\n').find((l) => /WARN: --no-git-hooks/.test(l)) ?? ''
  const doctorLine = cli(TMP, 'doctor').split('\n').find((l) => /\[WARN\] hooks git/.test(l)) ?? ''
  const sec = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8').replace(/\s+/g, ' ')
  const secLine = /The agent hooks do not gate [^.]*\./.exec(sec)?.[0] ?? ''
  for (const [name, line] of [['init', initLine], ['doctor', doctorLine], ['SECURITY.md', secLine]] as const) {
    assert.ok(line, `${name}: message not found`)
    assert.deepEqual(gitWords(line), UNGATED, `${name}: ${line}`)
    assert.match(line, ALIASES, `${name}: ${line}`)
    assert.doesNotMatch(line, GATED, `${name}: ${line}`)
  }
})
