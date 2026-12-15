import {readSync} from 'node:fs'

export const MAX_HOOK_BYTES = 8 * 1024 * 1024
export const MAX_COMMAND_BYTES = 16 * 1024
export const INPUT_LIMIT = 'hook input exceeds the 8 MiB limit'

/** One extra byte distinguishes an exact fit from overflow without reading to EOF. */
export function readHookInput(fd: number): {raw: string} | {error: string} {
  const block = Buffer.allocUnsafe(64 * 1024)
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
  let bytes = 0, raw = ''
  try {
    for (;;) {
      const n = readSync(fd, block, 0, Math.min(block.length, MAX_HOOK_BYTES + 1 - bytes), null)
      if (!n) return {raw: raw + decoder.decode()}
      bytes += n
      if (bytes > MAX_HOOK_BYTES) return {error: INPUT_LIMIT}
      raw += decoder.decode(block.subarray(0, n), {stream: true})
    }
  } catch {
    return {error: 'cannot read stdin as UTF-8'}
  }
}

/** Check normalized external events before repository access or shell classification. */
export function commandIssue(event: Record<string, unknown>): string | undefined {
  const tool = event.tool_name
  if (tool !== 'Bash' && tool !== 'PowerShell' && tool !== 'Monitor') return
  const command = (event.tool_input as Record<string, unknown> | undefined)?.command
  if (tool === 'Monitor' && command == null) return
  if (typeof command !== 'string') return 'shell command must be a string'
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) return 'shell command exceeds the 16 KiB limit'
  if (tool !== 'Monitor' && !command.trim()) return 'shell command must not be blank'
}
