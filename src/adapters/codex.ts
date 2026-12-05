// Codex CLI (hooks.json, Claude Code compatible events). Schemas from the CLI's own command-hook JSON schemas
// (pre-tool-use / post-tool-use / stop .command.input and .command.output): every input carries turn_id and model.
// There is no failure event: PostToolUse also follows a failed command, so a gate passes only with exit code 0 in a
// number field of tool_response as an object (exitInfoIn). A text result, the plain output of the command, has no exit
// code, whatever it says (since 1.3.0). Output: JSON on stdout with exit 0 (permissionDecision deny / decision block).
// Run id: tool_use_id of PreToolUse and PostToolUse (as in the payloads of tests/unit/adapters.test.ts and tests/e2e.ts;
// not yet confirmed from a live session), passed on so that a gate result is bound to its own run.
// Shell directory (since 1.3.0): tool_input.workdir, relative to cwd; that the shell runs there is [teza].
import {type Adapter, str, type Kind, byName, commandText, edit, errorFlagOf, exitInfoIn, json, make, patchPaths, shellDirIn, runIdOf, shell, type ToolClass, withExitCode} from './types.ts'

const SHELL = new Set(['Bash', 'shell', 'exec_command', 'local_shell', 'unified_exec', 'shell_command', 'container.exec'])

function tool(name: string, ti: Record<string, unknown>): ToolClass {
  if (SHELL.has(name)) return shell(commandText(ti.command ?? ti.cmd ?? ti.argv))
  if (name === 'apply_patch') return edit(patchPaths(ti.input ?? ti.patch ?? ti.command))
  if (name.startsWith('mcp__')) return {tool_name: name, tool_input: ti}
  if (['Edit', 'Write', 'MultiEdit', 'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'].includes(name)) return {tool_name: name, tool_input: ti}
  return byName(name, ti, ti.command)
}

export const codex: Adapter = {
  name: 'codex',
  detect: (i) => typeof i.hook_event_name === 'string' && typeof i.turn_id === 'string',
  normalize(i) {
    const ev = i.hook_event_name, ti = (i.tool_input && typeof i.tool_input === 'object' ? i.tool_input : {}) as Record<string, unknown>
    if (ev === 'PreToolUse') {
      const t = tool(String(i.tool_name ?? ''), ti)
      return {kind: 'pre-tool', event: make('codex', i, ev, {hook_event_name: 'PreToolUse', cwd: str(i.cwd), ...t, ...runIdOf(i.tool_use_id)}, {tool: str(i.tool_name), shellDir: shellDirIn(ti.workdir)})}
    }
    if (ev === 'PostToolUse') {
      const t = tool(String(i.tool_name ?? ''), ti)
      const x = exitInfoIn(i.tool_response)
      const failed = x !== undefined && x.code !== 0
      return {kind: failed ? 'post-tool-failure' : 'post-tool',
        event: make('codex', i, ev, {hook_event_name: failed ? 'PostToolUseFailure' : 'PostToolUse', cwd: str(i.cwd), ...t, ...runIdOf(i.tool_use_id), ...errorFlagOf(i),
          tool_response: x === undefined ? i.tool_response : withExitCode(x)}, {requireExitCode: true, tool: str(i.tool_name), shellDir: shellDirIn(ti.workdir)})}
    }
    if (ev === 'Stop') return {kind: 'stop', event: make('codex', i, ev, {hook_event_name: 'Stop', cwd: str(i.cwd), stop_hook_active: i.stop_hook_active === true})}
    return {kind: 'other', event: null}
  },
  render(kind: Kind, out) {
    if (kind === 'pre-tool') {
      if (out.code === 0) return {code: 0}
      return {code: 0, stdout: json({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: out.msg ?? 'blocked by stopbar'}}) + '\n', stderr: (out.msg ?? '') + '\n'}
    }
    if (kind === 'post-tool' || kind === 'post-tool-failure' || kind === 'stop') {
      return out.msg && out.code !== 0 ? {code: 0, stdout: json({decision: 'block', reason: out.msg}) + '\n'} : {code: 0}
    }
    return {code: 0}
  },
}
