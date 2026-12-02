// The CLI contract: exit code and output of every CLI surface the gate tests read in this process (cliInProcess in
// tests/unit/gate-helpers.ts) are those of the real process `node bin/stopbar.mjs ...`, allowed and refused. Two twin
// repositories get the same calls: one through real processes, the other in this process; after each call both report
// the same exit code and the same output (the repository path written as <repo>), and both state.json files hold the
// same kernel state, so the in-process reads of the gate tests read what a new process reads.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {removeDir, tempDir} from '../lib.ts'
import {cliInProcess, kitRunId} from './gate-helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const DIR = tempDir('unit-cli-contract')
after(() => removeDir(DIR))
const {repo, event, pre, client, withId, edit, BUILD, TEST} = kitRunId(DIR)

type Out = {code: number; stdout: string; stderr: string}
const proc = (d: string, args: string[], input?: string): Out => {
  const r = spawnSync(process.execPath, [CLI, ...args], {cwd: d, input, encoding: 'utf8'})
  return {code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? ''}
}
/** The repository path, in both spellings, as <repo>; nothing else is changed. */
const norm = (d: string, s: string) => s.split(d).join('<repo>').split(d.replace(/\\/g, '/')).join('<repo>').split(JSON.stringify(d).slice(1, -1)).join('<repo>')
/** The kernel state and the gates of the open runs (run ids are random per repository). */
const stateOf = (d: string) => { const s = JSON.parse(readFileSync(join(d, '.git', 'stopbar', 'state.json'), 'utf8')); return {kernel: s.kernel, snapshot: s.snapshot, open: Object.keys(s.runs ?? {}).filter((k) => k === 'build' || k === 'test').sort()} }

/** One call on both twins: the same exit code, the same stdout and stderr, the same state after it. */
function same(a: string, b: string, args: (d: string) => string[], input?: (d: string) => string, why = '') {
  const p = proc(a, args(a), input?.(a)), q = cliInProcess(args(b), input?.(b))
  const label = `${why || args('<repo>').join(' ')}`
  assert.equal(q.code, p.code, `${label}: exit code`)
  assert.equal(norm(b, q.stdout), norm(a, p.stdout), `${label}: stdout`)
  assert.equal(norm(b, q.stderr), norm(a, p.stderr), `${label}: stderr`)
  assert.deepEqual(stateOf(b), stateOf(a), `${label}: state.json after the call`)
  return p
}
/** A read-only call (status, attest) on one repository: the process and this process print the same and change nothing
 *  (twins differ in commit times and log timestamps, which attest reports). */
function sameRead(a: string, args: string[]) {
  const s0 = readFileSync(join(a, '.git', 'stopbar', 'state.json'), 'utf8'), l0 = readFileSync(join(a, '.git', 'stopbar', 'events.jsonl'), 'utf8')
  const p = proc(a, args), q = cliInProcess(args)
  const label = args.join(' ').split(a).join('<repo>')
  assert.equal(q.code, p.code, `${label}: exit code`)
  assert.equal(q.stdout, p.stdout, `${label}: stdout`)
  assert.equal(q.stderr, p.stderr, `${label}: stderr`)
  assert.equal(readFileSync(join(a, '.git', 'stopbar', 'state.json'), 'utf8'), s0, `${label}: state.json unchanged`)
  assert.equal(readFileSync(join(a, '.git', 'stopbar', 'events.jsonl'), 'utf8'), l0, `${label}: events.jsonl unchanged`)
}
const hookIn = (name: string, tool: string, input: object, extra: object = {}) => (d: string) => JSON.stringify(event(d, name, tool, input, extra))
const twins = () => { const a = repo(), b = repo(); return [a, b] as const }

test('CLI contract: status, attest, git-hook, PreToolUse commit and Stop of a green tree, by a process and in this process', () => {
  const [a, b] = twins()
  for (const d of [a, b]) { client(d, BUILD, withId()); client(d, TEST, withId()) }
  for (const d of [a, b]) { sameRead(d, ['status', '--json', '--repo', d]); sameRead(d, ['status', '--repo', d]); sameRead(d, ['attest', '--repo', d]); sameRead(d, ['attest', '--format', 'md', '--repo', d]) }
  assert.equal(same(a, b, (d) => ['git-hook', 'pre-commit', '--repo', d]).code, 0, 'git-hook allows')
  assert.equal(same(a, b, () => ['hook'], hookIn('PreToolUse', 'Bash', {command: 'git commit -m x'}), 'hook PreToolUse git commit').code, 0, 'PreToolUse allows')
  assert.equal(same(a, b, () => ['hook'], hookIn('Stop', '', {}), 'hook Stop').code, 0, 'Stop allows')
})

test('CLI contract: the same surfaces refuse an unverified tree, also in the codex format and on bad input, by a process and in this process', () => {
  const [a, b] = twins()
  for (const d of [a, b]) { client(d, BUILD, withId()); client(d, TEST, withId()); edit(d, 3) }
  for (const d of [a, b]) { sameRead(d, ['status', '--json', '--repo', d]); sameRead(d, ['status', '--repo', d]); sameRead(d, ['attest', '--repo', d]) }
  assert.equal(same(a, b, (d) => ['git-hook', 'pre-commit', '--repo', d]).code, 1, 'git-hook refuses')
  assert.equal(same(a, b, () => ['hook'], hookIn('PreToolUse', 'Bash', {command: 'git commit -m x'}), 'hook PreToolUse git commit').code, 2, 'PreToolUse refuses')
  assert.equal(same(a, b, () => ['hook'], hookIn('Stop', '', {}), 'hook Stop').code, 2, 'Stop refuses')
  const codex = (d: string) => JSON.stringify({session_id: 's', transcript_path: null, cwd: d, hook_event_name: 'PreToolUse', model: 'm', tool_name: 'Bash', tool_input: {command: 'git commit -m x'}, tool_use_id: 'c1'})
  const cx = same(a, b, () => ['hook', '--adapter', 'codex'], codex, 'hook --adapter codex PreToolUse git commit')
  assert.match(cx.stdout, /"permissionDecision":"deny"/, 'codex: deny in its JSON format')
  assert.equal(same(a, b, () => ['hook'], () => '{not json', 'hook with bad JSON').code, 2, 'bad JSON fails closed')
})

test('CLI contract: gate results as PostToolUse and PostToolUseFailure, with and without a run id, also delivered again, by a process and in this process', () => {
  const [a, b] = twins()
  for (const d of [a, b]) { client(d, BUILD, withId()); client(d, TEST, withId()) }
  // a failure of the open run with its id: counted, the gate red
  const id = withId()
  for (const d of [a, b]) assert.equal(pre(d, TEST, id).code, 0)
  const failed = hookIn('PostToolUseFailure', 'Bash', {command: TEST}, {error: 'Command failed with exit code 1', is_interrupt: false, ...id})
  same(a, b, () => ['hook'], failed, 'hook PostToolUseFailure with a run id')
  same(a, b, () => ['hook'], failed, 'hook PostToolUseFailure with a run id, delivered again')
  // a pass of the open run with its id: recorded; delivered again: superseded
  const id2 = withId()
  for (const d of [a, b]) assert.equal(pre(d, TEST, id2).code, 0)
  const passed = hookIn('PostToolUse', 'Bash', {command: TEST}, {tool_response: {stdout: '', stderr: '', interrupted: false}, ...id2})
  assert.equal(same(a, b, () => ['hook'], passed, 'hook PostToolUse with a run id').code, 0, 'the pass of its own run is recorded')
  same(a, b, () => ['hook'], passed, 'hook PostToolUse with a run id, delivered again')
  // id-less results: matched to no run, the gate unconfirmed, nothing counted
  const idlessPass = hookIn('PostToolUse', 'Bash', {command: BUILD}, {tool_response: {stdout: 'id-less', stderr: '', interrupted: false}})
  assert.equal(same(a, b, () => ['hook'], idlessPass, 'hook PostToolUse without a run id').code, 2, 'an id-less pass is not recorded')
  same(a, b, () => ['hook'], idlessPass, 'hook PostToolUse without a run id, delivered again')
  const idlessFail = hookIn('PostToolUseFailure', 'Bash', {command: BUILD}, {error: 'Command failed with exit code 1', is_interrupt: false})
  same(a, b, () => ['hook'], idlessFail, 'hook PostToolUseFailure without a run id')
  same(a, b, () => ['hook'], idlessFail, 'hook PostToolUseFailure without a run id, delivered again')
})

test('CLI contract: resume and reset, and a repository without Stopbar, by a process and in this process', () => {
  const [a, b] = twins()
  same(a, b, (d) => ['resume', '--extra', '10', '--repo', d])
  for (const d of [a, b]) sameRead(d, ['status', '--json', '--repo', d])
  same(a, b, (d) => ['reset', '--repo', d])
  for (const d of [a, b]) sameRead(d, ['status', '--json', '--repo', d])
  // fails closed with the same message where Stopbar is not initialised
  const p = proc(DIR, ['status', '--repo', join(DIR, 'none')]), q = cliInProcess(['status', '--repo', join(DIR, 'none')])
  assert.equal(q.code, p.code, 'no repository: exit code'); assert.equal(q.stderr, p.stderr, 'no repository: stderr'); assert.notEqual(p.code, 0)
})
