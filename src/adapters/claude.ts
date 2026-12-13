// Claude Code uses the internal event shape. Check required fields before dispatching it.
// Output: exit 0 allows, exit 2 blocks; the reason goes to stderr (stdout for exit 0 messages).
import type {Adapter, Internal, Kind} from './types.ts'

const KIND: Record<string, Kind> = {PreToolUse: 'pre-tool', PostToolUse: 'post-tool', PostToolUseFailure: 'post-tool-failure', Stop: 'stop'}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

export const claude: Adapter = {
  name: 'claude',
  detect: (i) => typeof i.hook_event_name === 'string',
  normalize(i) {
    if (!validName(i.hook_event_name)) throw new Error('invalid hook_event_name')
    if (!Object.hasOwn(KIND, i.hook_event_name)) return {kind: 'other', event: null}
    const kind = KIND[i.hook_event_name]
    if (kind !== 'stop') {
      if (!validName(i.tool_name)) throw new Error('invalid tool_name')
      if (!i.tool_input || typeof i.tool_input !== 'object' || Array.isArray(i.tool_input)) throw new Error('invalid tool_input')
    }
    // Only the in-process run adapter can supply a start or attempt. An external
    // Claude event uses the same shape but does not own the internal metadata.
    const {stopbar: _private, ...event} = i
    return {kind, event: event as Internal}
  },
  render(_kind, out) {
    if (!out.msg) return {code: out.code}
    return out.code === 0 ? {code: 0, stdout: out.msg + '\n'} : {code: out.code, stderr: out.msg + '\n'}
  },
}
