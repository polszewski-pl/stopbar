// Test helpers shared by the unit tests, the E2E test, the fuzzer and the benchmark.
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

/** A new directory of one test process (its real path): mkdtemp in os.tmpdir(), or under `base`. Remove it with removeDir. */
export function tempDir(tag: string, base: string = tmpdir()): string {
  mkdirSync(base, {recursive: true})
  return realpathSync.native(mkdtempSync(join(base, `stopbar-${tag}-`)))
}
export function removeDir(dir: string) { rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}) }
/** The id of one test run: TEST_RUN_ID (set by tests/run-all.ts for every suite it starts, and passed on to the
 *  processes a suite starts), else one of this process, the same for every call. */
let RUN_ID: string | undefined
export function runId(): string {
  RUN_ID ??= process.env.TEST_RUN_ID || `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`
  process.env.TEST_RUN_ID = RUN_ID
  return RUN_ID
}
/** The report directory of one test run: .test-out/<run id>/<suite>. */
export function reportDir(root: string, suite: string): string {
  const d = join(root, '.test-out', runId(), suite)
  mkdirSync(d, {recursive: true})
  return d
}

/** bash to run agent commands with, as Claude Code's Bash tool does. On Windows: Git Bash next to git (never WSL). */
export function findBash(): string | null {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : null
  try {
    const exec = execFileSync('git', ['--exec-path'], {encoding: 'utf8'}).trim() // <Git>/<mingw64|ucrt64>/libexec/git-core
    const gitRoot = resolve(exec, '..', '..', '..')
    for (const c of [join(gitRoot, 'bin', 'bash.exe'), join(gitRoot, 'usr', 'bin', 'bash.exe')]) if (existsSync(c)) return c
  } catch { /* no git */ }
  return null
}

export function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return NaN
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
