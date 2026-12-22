// The parts of a local Messages API that the client exercises share. No account and no real model.
import {randomUUID} from 'node:crypto'
import type {IncomingMessage, ServerResponse} from 'node:http'
import {MAX_HOOK_BYTES} from '../../dist/hook-input.js'

export type ToolUse = {type: 'tool_use'; id: string; name: string; input: Record<string, unknown>}

export const json = (res: ServerResponse, data: unknown, status = 200) =>
  res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(data))

/** The request body, or null above the size limit of a hook input. */
export async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_HOOK_BYTES) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Answers with one tool call, or with a final text when there is none. */
export function reply(res: ServerResponse, request: {model: string; stream?: boolean}, call: ToolUse | null) {
  const block = call ?? {type: 'text' as const, text: 'done'}
  const message = {id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [block], model: request.model,
    stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null, usage: {input_tokens: 10, output_tokens: 10}}
  if (!request.stream) return json(res, message)
  res.writeHead(200, {'Content-Type': 'text/event-stream'})
  const emit = (type: string, fields: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({type, ...fields})}\n\n`)
  emit('message_start', {message: {...message, content: [], stop_reason: null}})
  emit('content_block_start', {index: 0, content_block: call ? {...call, input: {}} : {type: 'text', text: ''}})
  emit('content_block_delta', {index: 0, delta: call ? {type: 'input_json_delta', partial_json: JSON.stringify(call.input)} : {type: 'text_delta', text: 'done'}})
  emit('content_block_stop', {index: 0})
  emit('message_delta', {delta: {stop_reason: message.stop_reason, stop_sequence: null}, usage: message.usage})
  emit('message_stop', {})
  res.end()
}

/** An environment with a private home and no way out except the stub at `base`. */
export function clientEnv(home: string, base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['SystemRoot', 'PATH', 'PATHEXT', 'ComSpec', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)']) if (process.env[k]) env[k] = process.env[k]
  return Object.assign(env, {HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
    CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
    ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: randomUUID(), NO_PROXY: '127.0.0.1,localhost',
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1'})
}
