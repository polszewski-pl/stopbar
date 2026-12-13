// Adapter layer: every client's hook payload becomes one internal event, which has the shape of a Claude Code hook
// payload (the v1.0 interface): hook_event_name PreToolUse | PostToolUse | PostToolUseFailure | Stop, tool_name in Claude
// Code's vocabulary (Bash, Write, Read, Grep, Glob, WebFetch, WebSearch, mcp__*), tool_input with command or file_path(s).
// The same proven kernel then decides, and the adapter renders the result in the client's own output protocol.
import type {Out} from '../hook.ts'

export type Kind = 'pre-tool' | 'post-tool' | 'post-tool-failure' | 'stop' | 'other'
export type AdapterName = 'claude' | 'codex' | 'cursor' | 'gemini' | 'antigravity'
export const ADAPTERS: AdapterName[] = ['claude', 'codex', 'cursor', 'gemini', 'antigravity']

export type Internal = {
  hook_event_name: 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'Stop'
  cwd?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_response?: unknown
  /** The run id of one tool call, in its pre and post events, from a client whose events carry one (codex, cursor). */
  tool_use_id?: string
  is_error?: boolean
  is_interrupt?: boolean
  stop_hook_active?: boolean
  /** shellDir (since 1.3.0): the directory of the shell from the tool's arguments, '' when the client gives none. */
  stopbar: {adapter: AdapterName; rawKeys: string[]; requireExitCode?: boolean; event: string; tool?: string; shellDir?: string}
}
export type Normalized = {kind: Kind; event: Internal | null}
/** What the CLI writes and returns. */
export type Rendered = {code: number; stdout?: string; stderr?: string}

export interface Adapter {
  name: AdapterName
  /** Deterministic test on the parsed payload. */
  detect(input: Record<string, unknown>): boolean
  normalize(input: Record<string, unknown>): Normalized
  /** Output for a decision; `kind` is 'pre-tool' when the payload could not be read at all (fail closed). */
  render(kind: Kind, out: Out, input: Record<string, unknown> | null): Rendered
}

// ---------------------------------------------------------------- shared tool mapping
export type ToolClass = {tool_name: string; tool_input: Record<string, unknown>}

const strs = (...xs: unknown[]) => xs.flatMap((x) => (Array.isArray(x) ? x : [x])).filter((x): x is string => typeof x === 'string' && x.length > 0)

/** A shell command as text; argv arrays such as ["bash", "-lc", "cmd"] become "cmd". */
export function commandText(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) {
    const a = c as string[]
    if (a.length >= 3 && /(^|[\\/])(bash|sh|zsh|dash|pwsh|powershell|cmd)(\.exe)?$/i.test(a[0]) && /^(-l?c|-Command|\/c)$/i.test(a[1])) return a.slice(2).join(' ')
    return a.map((x) => (/[\s"']/.test(x) ? JSON.stringify(x) : x)).join(' ')
  }
  return ''
}

/** File paths named in an apply_patch style patch (*** Add/Update/Delete File: path, *** Move to: path). */
export function patchPaths(patch: unknown): string[] {
  if (typeof patch !== 'string') return []
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map((m) => m[1])
}

export const shell = (command: string, background = false): ToolClass => ({tool_name: 'Bash', tool_input: background ? {command, run_in_background: true} : {command}})
export function edit(paths: string[]): ToolClass {
  return {tool_name: 'Write', tool_input: {file_path: paths[0] ?? '', file_paths: paths}}
}
export const read = (paths: string[]): ToolClass => ({tool_name: 'Read', tool_input: {file_path: paths[0] ?? '', file_paths: paths}})
export const outbound = (name: string): ToolClass => ({tool_name: name.startsWith('mcp__') ? name : 'WebFetch', tool_input: {}})
export const other = (name: string): ToolClass => ({tool_name: `other:${name}`, tool_input: {}})

/** Paths from the usual argument keys of file tools (all clients). */
export function pathsOf(args: Record<string, unknown> | undefined): string[] {
  if (!args || typeof args !== 'object') return []
  const a = args as Record<string, unknown>
  return strs(a.file_path, a.filePath, a.path, a.target_file, a.targetFile, a.TargetFile, a.AbsolutePath, a.FilePath, a.File, a.Path,
    a.notebook_path, a.paths, a.file_paths, a.DirectoryPath, a.SearchPath, a.dir_path, a.source, a.destination, a.Source, a.Destination)
}

/** Fallback by name for tools a client adds later: shell, edit, read or outbound by keyword, else other. */
export function byName(name: string, args: Record<string, unknown> | undefined, command?: unknown): ToolClass {
  const n = name.toLowerCase()
  if (/shell|terminal|command|exec|bash|run_/.test(n)) return shell(commandText(command ?? args?.command ?? args?.CommandLine ?? ''))
  if (/write|edit|delete|replace|patch|create|move|rename|remove|change|propose|blob/.test(n)) return edit(pathsOf(args))
  if (/read|view|open_file|cat|grep|search_file|find|glob|list/.test(n)) return read(pathsOf(args))
  if (/fetch|web|browser|http|url|mcp/.test(n)) return outbound(n.startsWith('mcp') ? `mcp__${name}` : name)
  return other(name)
}

/** `shellDir` is always set ('' when the client gives none), so the hook reads the adapter's value only. */
export function make(adapter: AdapterName, raw: Record<string, unknown>, event: string, base: Partial<Internal> & {hook_event_name: Internal['hook_event_name']}, extra: Partial<Internal['stopbar']> = {}): Internal {
  return {...base, ...gateSignals(raw), stopbar: {adapter, rawKeys: Object.keys(raw), event, shellDir: '', ...extra}} as Internal
}
/** The shell directory from the tool's arguments (a non-empty string, maybe relative to the event's cwd), else ''. */
export const shellDirIn = (x: unknown): string => (typeof x === 'string' ? x : '')

/** Explicit result signals only. A timeout duration or a string in command output proves nothing. */
export function gateSignals(x: unknown): {timedOut?: true; background?: true} {
  if (!isObject(x)) return {}
  const signals = isObject(x.metadata) ? [x, x.metadata] : [x]
  return {
    ...(signals.some(r => r.timedOut === true || r.timed_out === true || r.timeout === true || r.failure_type === 'timeout') ? {timedOut: true} : {}),
    ...(signals.some(r => r.isAsync === true || r.background === true ||
      [r.backgroundTaskId, r.background_task_id].some(id => typeof id === 'string' && id.length > 0)) ? {background: true} : {}),
  }
}

/** The exit code of a tool result, and the flags the hook reads beside it (interrupted, is_error === true) of the result
 *  object and of its metadata object (also a JSON text: a flag can only turn a pass into an unknown result; since stage
 *  3A2, O-26). Since 1.3.0 the code comes only from a number field of the result object that the client built (the
 *  hook payload after its one JSON.parse; Cursor's tool_output after the one parse in its adapter), or of its metadata
 *  object. The gate command writes the text of its result itself, so no text gives a code: no phrase such as "exit code
 *  0", no JSON in a string value, no code below result, output, llmContent or returnDisplay. Without a code the gate
 *  result is not recorded (requireExitCode) and no failure is counted. When several fields (own or in metadata) carry a
 *  number, any non-zero one is the code: one field cannot hide a failure in another. */
export type ExitInfo = {code: number; interrupted: boolean; isError: boolean} & ReturnType<typeof gateSignals>
const flagsOf = (x: unknown): {interrupted: boolean; isError: boolean} => {
  let v = x
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { v = JSON.parse(v.trim()) } catch { v = undefined } }
  const o = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  return {interrupted: o.interrupted === true, isError: o.is_error === true}
}
const isObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x)
const CODE_FIELDS = ['exitCode', 'exit_code', 'returnCode', 'code', 'status_code']
const codesOf = (o: Record<string, unknown>): number[] => CODE_FIELDS.map((k) => o[k]).filter((v): v is number => typeof v === 'number')
export function exitInfoIn(r: unknown): ExitInfo | undefined {
  if (!isObject(r)) return undefined
  const own = flagsOf(r), meta = flagsOf(r.metadata)
  const codes = [...codesOf(r), ...(isObject(r.metadata) ? codesOf(r.metadata) : [])]
  if (!codes.length) return undefined
  return {code: codes.find((c) => c !== 0) ?? 0, interrupted: own.interrupted || meta.interrupted, isError: own.isError || meta.isError, ...gateSignals(r)}
}
/** Exit code of a tool result: a number field of the result object or of its metadata object, never text. */
export const exitCodeIn = (r: unknown): number | undefined => exitInfoIn(r)?.code

/** The run id of a tool call as the client sends it (a non-empty string), for the adapters of clients whose events carry
 *  one. Nothing else stands in for it: the event text, its hash, the output or the exit code do not tell runs apart. */
export const runIdOf = (x: unknown): {tool_use_id?: string} => (typeof x === 'string' && x.length > 0 ? {tool_use_id: x} : {})
/** A tool result replaced by its exit code keeps the flags the hook reads beside it (interrupted, is_error), from the
 *  place the code was found (exitInfoIn); an is_error of the event itself is kept too (errorFlagOf): exit code 0 with
 *  such a flag is no pass. */
export function withExitCode(x: ExitInfo): Record<string, unknown> {
  return {...(x.interrupted ? {interrupted: true} : {}), ...(x.isError ? {is_error: true} : {}), exitCode: x.code, ...gateSignals(x)}
}
export const errorFlagOf = (i: Record<string, unknown>): {is_error?: true} => (i.is_error === true ? {is_error: true} : {})

export const json = (o: unknown) => JSON.stringify(o)

/** A payload field that must be a string; anything else counts as absent. */
export const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined)
