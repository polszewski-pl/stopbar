// stopbar CLI. Exit codes: hook 0 = allow, 2 = block or fail closed. Human commands: 0 = ok, 1 = refused, 2 = fail closed.
import {readFileSync} from 'node:fs'
import {VERSION} from './store.ts'

const t0 = performance.now()
const argv = process.argv.slice(2)
const cmd = argv[0] ?? 'help'

const HELP = `stopbar ${VERSION}: proven gates for coding agents (Claude Code hooks)

  stopbar init --build "<cmd>" --test "<cmd>" [--profile default|ts|python|strict] [--base-ref <ref>] [--max-retries 3] [--cap 500]
               [--cost 1] [--hooks claude,claude-project,cursor,codex,gemini,antigravity,git] [--no-pin] [--force] [--force-hooks] [--repo <dir>]
               [--cli "<cmd>"] [--stop-gate block|warn] [--require-run] [--require-digest] [--no-git-hooks] [--safe-tools "<glob>,<glob>"]
                                   --hooks <clients> adds the git hooks (pre-commit, pre-push) unless --no-git-hooks;
                                     a foreign git hook is kept with a warning (replace it: --hooks git --force-hooks)
                                   --cli: command that starts Stopbar in hints (default: npx --no-install stopbar)
                                   --stop-gate warn: Stop only warns; git commit and git push stay blocked until the gates pass
                                   --require-run: build and full test gates count only through stopbar run build|test
                                   --require-digest: approve-tests needs the digest of the report that was read
                                   --safe-tools: local tools that are never outbound (globs; --force keeps the previous list)
  stopbar upgrade [--hooks <targets>] [--force-hooks] [--repo <dir>]
                                   a human re-pins the hook runtime from this package (and rewrites hooks with --hooks);
                                   state, gates, taint and budget stay as they are; a state.json of 1.2.x (kernel
                                   version 2) is converted to version 3, unless its tests are tainted (then: reset)
  stopbar worktrees [--json] [--repo <dir>]
                                   inspect every registered worktree without running gates or updating state
  stopbar worktrees upgrade (--dry-run | --apply) [--base-ref <ref>] [--require-run] [--json] [--repo <dir>]
                                   skip unreviewed, missing, busy or unsafe copies. Explicit policy changes expire gates
  stopbar shared-hook pre-commit|pre-push  for shared Git hooks only. Set git config --local stopbar.required true
                                   to require init in every worktree. Keep git-hook for unconditional protection
  stopbar hook [--adapter auto|claude|cursor|codex|gemini|antigravity]
                                   agent JSON on stdin (8 MiB), shell command (16 KiB), measured in UTF-8 bytes
                                   auto detects the client after reading a valid payload
  stopbar git-hook pre-commit|pre-push   fallback gate run by git (installed by init --hooks git)
  stopbar run build|test           runs the configured gate command and records its exit status
  stopbar push [<remote> [<branch>]]   pushes HEAD to one branch through the managed pre-push hook (default: origin and the current branch)
  stopbar review-tests [--json]    review the protected path list, changed lines, before/after blob IDs and digest
  stopbar approve-tests [--rev N [--digest SHA256]]   human review of protected test and config changes
                                   supply both values from review-tests to bind approval to the reviewed diff
                                   without a digest, only the revision is checked (default: current suspicious revision)
  stopbar approve-tests --from <worktree>   a human reuses the approval by digest of exactly the same changes in
                                   another worktree of this clone
  stopbar status [--json]          gates, taint, budget, why a commit is blocked
  stopbar status --agent          compact JSON with blockers and the next action, without paths or commands
  stopbar status --github-summary   path-free Markdown for GitHub Actions
  stopbar approve-shell            a human allows ONE risky or outbound call after a secret was read
  stopbar clear-secret --reason "<why>"
                                   a human lifts the secret gate (e.g. a false positive); the reason goes to the log
  stopbar resume --extra N         a human lifts a halt and adds N to the budget
  stopbar reset                    a human starts a fresh kernel state (config and event log stay)
  stopbar inspect-agents [--repo path] [--json] [--compare]
                                   inventory project files before init. Compare with a previous JSON report on stdin.
  stopbar doctor [--json] [--strict] [--canary]
                                   environment, config, state, hooks and a dry run; --strict: a [WARN] fails (exit 1);
                                   --canary (also run by --strict): the installed hook as a process on a scratch repo
                                   must BLOCK dangerous calls (about a second); without it the canary is skipped

Four pillars:
  PROVE   stopbar prove [--out f.json] [--lean f.lean] [--write-proofs]   inductive proof of the kernel and the 13
          mutants; proofs/ must equal the Lean export (--write-proofs writes it after a kernel change)
          (npm run verify:lean checks the Lean export with lake build in Docker)
  PROBE   stopbar probe [--target wrapper|<file> | --cmd "<command>" [--target-file <path>] [--cmd-timeout 300000]]
                        [--runs 200] [--seed 1] [--jobs N] [--work dir] [--out dir] [--regressions dir]
                        [--regressions-only] [--check-mutants] [--mutant-runs 50] [--max-time <seconds>] [--no-record]
          stateful probing: --target wrapper (default) checks the hooks against the proven kernel on real git
          repositories; --target <file.ts|.mts|.js|.mjs> runs a model of any TS/JS project (defineModel from
          'stopbar/probe', export default or export target). Each kind of failure is shrunk once
          to repro-<seed>.json in --out. The next run with the same --out replays it first and removes it when it passes.
          --cmd: a program in any language (Python, Go, Rust, ...), one process per job, NDJSON on stdin/stdout:
            {"op":"info"} -> {"name","description","mutants"?}   {"op":"generate","seed":N} -> {"seed":N,"actions":[...]}
            {"op":"execute","run":{...},"dir":"...","mutant"?} -> {"ok":true,"steps","cov"} | {"ok":false,"mismatch":{...}}
            --target-file: the file hashed as targetSha256 (default: the first existing file in the command)
            --cmd-timeout: ms to wait for one answer (0 = no limit); a crash or bad answer exits 1 with its stderr
          --check-mutants: every mutant of the target must fail within --mutant-runs seeds (exit 0 only if all do)
          --max-time: start no sequence after this many seconds. A run that it cuts short exits 1 as INCOMPLETE
          --no-record: do not append probe:result to events.jsonl (else recorded when Stopbar is initialised)
          stopbar probe keep <repro.json> --regressions <dir>   moves a case to the permanent regressions
          stopbar probe init [--lang ts|py] [--name sample] [--out probes] [--force] [--repo <dir>]
                                   writes a starter target (<name>.probe.ts or <name>_probe.py, 2 mutants) and
                                   prints the command that runs it
  GATE    init, upgrade, hook, status, approve-tests, approve-shell, clear-secret, resume, reset, doctor (above)
  ATTEST  stopbar attest [--format json|md] [--require-allow]   deterministic attestation: HEAD, tree, gates, human actions, log sha256,
          probe evidence (the latest probe:result per target, and whether it was taken at the current snapshot)
          exit 0 means that log and state agree, also for the decision BLOCK; --require-allow: exit 1 unless it is ALLOW
All commands take --repo <dir> (default: the current directory) and --help / -h. 'verify' is an alias of 'prove'.`

const APPROVE_USAGE = 'usage: stopbar approve-tests [--rev N [--digest SHA256] | --from <worktree>] [--repo path]'

function opts(a: string[]) {
  const get = (name: string) => { const i = a.indexOf(`--${name}`); return i >= 0 && i + 1 < a.length ? a[i + 1] : undefined }
  return {
    get, has: (name: string) => a.includes(`--${name}`),
    int: (name: string, def: number) => {
      const raw = get(name); if (raw === undefined) return def
      const n = Number(raw); if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`--${name} must be a non-negative integer`)
      return n
    },
  }
}

// flags that take a value: a --help right after one of them is that value (e.g. --cmd --help), not a request for help
const VALUE_FLAGS = new Set(['build', 'test', 'profile', 'base-ref', 'max-retries', 'cap', 'cost', 'hooks', 'repo', 'cli', 'stop-gate', 'safe-tools', 'rev', 'digest', 'from', 'extra', 'reason',
  'target', 'cmd', 'target-file', 'cmd-timeout', 'runs', 'seed', 'jobs', 'work', 'out', 'regressions', 'mutant-runs', 'max-time', 'lang', 'name', 'format', 'lean', 'adapter', 'worker', 'worker-file'].map((f) => `--${f}`))
/** --help or -h as a word of its own after the subcommand: print the help, run nothing. */
const wantsHelp = (a: string[]) => a.some((x, i) => (x === '--help' || x === '-h') && !VALUE_FLAGS.has(a[i - 1] ?? ''))

type Result = {code: number; msg?: string; report?: boolean; note?: string}
async function main(): Promise<Result> {
  if (cmd === 'shared-hook') return (await import('./repository-policy.ts')).sharedHook(argv.slice(1))
  if (cmd === 'git-hook' && argv[1] === 'pre-push' && (argv[2] === '--' || process.env.STOPBAR_PUSH_INVOCATION !== undefined)) {
    return (await import('./githook.ts')).gitHook('pre-push', opts([]), argv[2] === '--' ? argv.slice(3) : [])
  }
  if (wantsHelp(argv.slice(1))) return {code: 0, msg: HELP}
  if (cmd === 'hook') {
    const {handleStdin} = await import('./adapters/index.ts')
    const i = argv.indexOf('--adapter')
    const which = i >= 0 ? argv[i + 1] ?? '' : 'auto'
    const r = handleStdin(which, t0)
    if (r.stdout) process.stdout.write(r.stdout)
    if (r.stderr) process.stderr.write(r.stderr)
    return {code: r.code}
  }
  if (cmd === 'git-hook') return (await import('./githook.ts')).gitHook(argv[1] ?? '', opts(argv.slice(2)))
  if (cmd === 'run') return (await import('./run.ts')).runGate(argv[1] ?? '', opts(argv.slice(2)))
  if (cmd === 'push') return (await import('./push.ts')).pushCommand(argv.slice(1))
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return {code: 0, msg: HELP}
  if (cmd === '--version' || cmd === 'version') return {code: 0, msg: VERSION}
  const o = opts(argv.slice(1))
  if (cmd === 'inspect-agents') return (await import('./inspect-agents.ts')).inspectAgents(argv.slice(1))
  if (cmd === 'worktrees') return (await import('./worktrees.ts')).worktrees(argv.slice(1))
  if (cmd === 'approve-tests') {
    // Unknown, repeated or valueless options must never silently select the legacy approval path.
    const remaining = new Set(['--repo', '--rev', '--digest', '--from'])
    for (let i = 1; i < argv.length; i += 2) {
      if (!remaining.delete(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
        return {code: 1, msg: APPROVE_USAGE}
      }
    }
    const from = o.get('from')
    if (from !== undefined) return o.has('rev') || o.has('digest') ? {code: 1, msg: APPROVE_USAGE} : (await import('./carry.ts')).carryApproval(from, o.get('repo'))
  }
  if (cmd === 'init') return (await import('./commands.ts')).init(o)
  if (cmd === 'upgrade') {
    // Never let an option intended for another version turn a preview into a write.
    const remaining = new Set(['--repo', '--hooks', '--force-hooks'])
    for (let i = 1; i < argv.length; i++) {
      if (!remaining.delete(argv[i]) || (argv[i] !== '--force-hooks' && (!argv[++i] || argv[i].startsWith('--')))) {
        return {code: 1, msg: 'usage: stopbar upgrade [--hooks <targets>] [--force-hooks] [--repo <dir>]. To preview all copies use stopbar worktrees upgrade --dry-run'}
      }
    }
    return (await import('./commands.ts')).upgrade(o)
  }
  if (['status', 'review-tests', 'approve-tests', 'approve-shell', 'clear-secret', 'resume', 'reset'].includes(cmd)) return (await import('./commands.ts')).human(cmd, o)
  if (cmd === 'doctor') return (await import('./doctor.ts')).doctor({repo: o.get('repo'), json: o.has('json'), strict: o.has('strict'), canary: o.has('canary')})
  if (cmd === 'prove' || cmd === 'verify') {
    const verifier = (await import('./verifier.ts')).verifierCheck()
    if (verifier.status !== 'OK') return {code: 2, msg: 'stopbar ' + cmd + ': ' + verifier.detail}
    const r = await (await import('./verify.ts')).verify({out: o.get('out'), lean: o.get('lean'), writeProofs: o.has('write-proofs')})
    return {code: r.ok ? 0 : 1}
  }
  if (cmd === 'probe') {
    const P = await import('./probe/index.ts')
    // a worker share: --worker-file <path> (the runner), or --worker <json> (older runners)
    if (o.has('worker-file')) { await P.worker(JSON.parse(readFileSync(o.get('worker-file')!, 'utf8'))); return {code: 0} }
    if (o.has('worker')) { await P.worker(JSON.parse(o.get('worker')!)); return {code: 0} }
    const num = (n: string) => (o.get(n) === undefined ? undefined : o.int(n, 0))
    try {
      if (argv[1] === 'init') {
        const io = opts(argv.slice(2))
        const r = (await import('./probe/init.ts')).initProbe({lang: io.get('lang'), name: io.get('name'), out: io.get('out'), force: io.has('force'), repo: io.get('repo')})
        return {code: 0, msg: r.message}
      }
      if (argv[1] === 'keep') {
        const dir = opts(argv.slice(2)).get('regressions')
        if (argv.length !== 5 || argv[3] !== '--regressions' || !argv[2] || !dir) throw new P.ProbeError('usage: stopbar probe keep <repro.json> --regressions <dir>')
        return {code: 0, msg: P.keepCase(argv[2], dir)}
      }
      for (const f of ['target', 'cmd', 'target-file', 'max-time']) if (o.has(f) && o.get(f) === undefined) throw new P.ProbeError(`--${f} needs a value`)
      const r = await P.probe({target: o.get('target'), cmd: o.get('cmd'), targetFile: o.get('target-file'), cmdTimeoutMs: num('cmd-timeout'), runs: num('runs'), seed: num('seed'), jobs: num('jobs'), work: o.get('work'), out: o.get('out'),
        regressions: o.get('regressions'), regressionsOnly: o.has('regressions-only'), checkMutants: o.has('check-mutants'), mutantRuns: num('mutant-runs'), maxTime: num('max-time'),
        repo: o.get('repo'), record: !o.has('no-record')})
      return {code: r.ok ? 0 : 1}
    } catch (e) {
      if (e instanceof P.ProbeError) return {code: 1, msg: `stopbar probe: ${e.message}`}
      throw e
    }
  }
  if (cmd === 'attest') {
    // A misspelled --require-allow must not turn a failing job into a passing one.
    const remaining = new Set(['--repo', '--format', '--require-allow'])
    for (let i = 1; i < argv.length; i++) {
      if (!remaining.delete(argv[i]) || (argv[i] !== '--require-allow' && (!argv[++i] || argv[i].startsWith('--')))) {
        return {code: 1, msg: 'usage: stopbar attest [--format json|md] [--require-allow] [--repo path]'}
      }
    }
    const r = (await import('./attest.ts')).attest({repo: o.get('repo'), format: o.get('format')})
    return o.has('require-allow') && r.report && r.decision !== 'ALLOW' ? {...r, code: 1, note: `stopbar attest: the decision is ${r.decision}, not ALLOW`} : r
  }
  return {code: 1, msg: `unknown command ${cmd}\n\n${HELP}`}
}

let res: Result
try { res = await main() } catch (e) {
  const {failMsg} = await import('./hook.ts')
  res = {code: 2, msg: failMsg(e)}
}
// Git runs this hook: the exit code alone decides, also when nobody reads the text any more (EPIPE would end with exit 1)
if (process.argv[2] === 'git-hook') for (const s of [process.stdout, process.stderr]) s.on('error', () => {})
// a report goes to stdout whatever the exit code, so a redirected file is never empty
if (res.msg) (res.code === 0 || res.report ? process.stdout : process.stderr).write(res.msg + '\n')
if (res.note) process.stderr.write(res.note + '\n')
process.exitCode = res.code
