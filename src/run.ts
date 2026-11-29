// `stopbar run build|test`: runs the configured gate command itself and records its real exit status in the kernel.
// For agents without hooks (with the git fallback) this is how a build or full test run counts. The working tree is
// synced before the run; the result is recorded at that revision and a change made during the run is counted after it,
// so a run never passes a revision it did not see.
import {spawnSync} from 'node:child_process'
import {runEvent, runHint} from './hook.ts'
import {findRepo} from './repo.ts'
import {readConfig} from './store.ts'

type Opts = {get: (name: string) => string | undefined}

/** The environment of the gate command. On Windows `shell: true` starts cmd.exe; a PWD=C:/... inherited from Git Bash
 *  would reach a bash inside the gate, where `PATH="$PWD/node_modules/.bin:$PATH"` breaks at the colon of `C:` (exit
 *  127). Without PWD
 *  that shell sets it from its own working directory. Other platforms: the environment as it is. */
export function gateEnv(env: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() !== 'PWD') out[k] = v
  return out
}

export function runGate(which: string, o: Opts): {code: number; msg?: string} {
  if (which !== 'build' && which !== 'test') return {code: 1, msg: 'usage: stopbar run build|test'}
  const cwd = o.get('repo') ?? process.cwd()
  const repo = findRepo(cwd)
  const cfg = readConfig(repo)
  const command = which === 'build' ? cfg.buildCmd : cfg.fullTestCmd
  const meta = (event: string) => ({adapter: 'run', rawKeys: [], event})
  // the sync before the run also saves its start: until the result is saved, an earlier pass of this gate allows no commit
  const before = runEvent({hook_event_name: 'PostToolUse', cwd: repo.root, tool_name: 'Bash', tool_input: {command: ':'}, tool_response: {exitCode: 0}, stopbar: {...meta('sync'), start: which}})
  const started = before.facts?.started
  if (!started) return {code: 2, msg: before.msg ?? `stopbar run ${which}: the start of the run could not be saved; \`${command}\` was not started`}
  const r = spawnSync(command, {cwd: repo.root, shell: true, stdio: 'inherit', env: gateEnv(process.env)})
  const exit = r.status ?? 1
  const after = runEvent({hook_event_name: exit === 0 ? 'PostToolUse' : 'PostToolUseFailure', cwd: repo.root, tool_name: 'Bash', tool_input: {command},
    tool_response: {exitCode: exit}, stopbar: {...meta(which), attempt: started.id, expectedSnapshot: started.snapshot, expectedRev: started.rev}})
  // the outcome comes from what the handler saved, not from its message: the exit code of the command, whether its
  // result is in state.json, and an error after that. Three errors are told apart: the state write (nothing saved), the
  // event entry of the saved result or a later step (the result stands, the CLI exits non-zero), and the hook-timing
  // entry alone (diagnostics: the result stands and decides the exit code). A saved failure keeps the command's exit code.
  const f = after.facts ?? {}
  const head = `stopbar run ${which}: \`${command}\` exited ${exit}`
  if (f.saved) {
    const diagOnly = after.diag !== undefined && f.code === 0 && !f.failed
    const tail = f.logFailed ? `WARN (stopbar): the result is saved in state.json, but its event log entry could not be written (${f.logFailed}); the rest of this hook call did not run, so \`stopbar attest\` reports the log as not matching the state:\n${after.msg}`
      : f.failed ? `WARN (stopbar): the result is saved in state.json, but a later step of the same hook call failed:\n${after.msg}`
        : diagOnly ? `WARN (stopbar): the result is saved in state.json; only the diagnostic hook-timing entry could not be written (${after.diag})` : after.msg
    const code = exit !== 0 ? exit : f.failed ? 2 : after.code === 0 || diagOnly ? 0 : 2
    return {code, msg: `${head}; recorded as ${f.saved.passed ? 'a pass' : 'a failure'} (saved in state.json)${tail ? `\n${tail}` : ''}`}
  }
  if (f.unconfirmed) {
    // the kernel did not take the result (halted session or budget): no result is on disk, only the unconfirmed gate
    const why = f.unconfirmed.why === 'halted' ? 'the session was halted' : 'the session reached its budget'
    const tail = f.failed ? `\nWARN (stopbar): the unconfirmed gate is saved in state.json, but a later step of the same hook call failed:\n${after.msg}` : after.msg ? `\n${after.msg}` : ''
    return {code: 2, msg: `${head}, but ${why} when it finished, so the result was not counted: the ${which} gate is unconfirmed (saved in state.json) and allows no commit; after \`stopbar resume\`, re-run \`${runHint(cfg, which)}\`${tail}`}
  }
  if (f.skipped) return {code: exit || 2, msg: `${head}, but was not recorded\n${after.msg ?? ''}`.trimEnd()}
  return {code: 2, msg: `${head}, but the result was not saved: the ${which} gate stays unconfirmed and allows no commit; re-run \`${runHint(cfg, which)}\`${after.msg ? `\n${after.msg}` : ''}`}
}
