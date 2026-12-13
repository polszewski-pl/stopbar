// 1.3.0, stage 3P: the hash chain of events.jsonl at its write points, with real processes.
// J4. A process is ended before every write to events.jsonl and to state.json (and inside every entry write) of every
//     command that writes them. What it leaves is never reported as manipulation, the report says which crash state it
//     is, and the next event in a new process continues the chain from the last complete entry: no second branch.
//     The writes of every command and the state every crash point leaves are written down here (ops, left): a change
//     of the order of writes changes the table and fails the test.
//     Then two crashes in a row, processes that append at the same time, and a long journal.
// The entry format, the verifier's rules and the human operations: journal-chain.test.ts.
import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import fs, {appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, dirname, join, resolve} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {removeDir, reportDir, tempDir} from '../lib.ts'
import {captureJ4} from '../j4-fixture.ts'
import * as Attest from '../../dist/attest.js'
import {init} from '../../dist/commands.js'
import {doctor} from '../../dist/doctor.js'
import {runEvent} from '../../dist/hook.js'
import {findRepo} from '../../dist/repo.js'
import * as Store from '../../dist/store.js'

type Chain = {status: 'none' | 'ok' | 'crash' | 'broken'; head: string | null; entries: number; firstBadLine: number | null
  problems: {line: number; rule: string; detail: string}[]; problemCount: number; crash: string[]; notes: string[]
  starts: number[]; stateBound: boolean; afterStateHead: number | null; recovered: {tornLines: number; stateBehind: number}; busy: boolean}
type Entry = Record<string, any>
type Repo = ReturnType<typeof findRepo>
const S = Store as unknown as typeof Store & {
  verifyJournal: (text: string, stateHead: string | null | undefined) => Chain
  readJournalChain: (r: Repo) => Chain
  appendEvent: (r: Repo, entry: Entry, opts?: {newChain?: boolean}) => void
}
const chainDetail = (c: Chain): string => (Attest as unknown as {chainDetail: (c: Chain) => string}).chainDetail(c)

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(ROOT, 'bin', 'stopbar.mjs')
const TMP = tempDir('unit-journal-chain-crash')
after(() => removeDir(TMP))
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
const opts = (o: Record<string, string>) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})

// git is the slow part of a test repository: one is made and initialised once, every case works on a copy of it
let n = 0
const copyOf = (snapshot: ReturnType<typeof captureJ4>) => snapshot(join(TMP, `r${n++}`))
let bareTemplate: ReturnType<typeof captureJ4> | undefined, template: ReturnType<typeof captureJ4> | undefined
/** A repository with one commit and no Stopbar. */
function bare() {
  if (!bareTemplate) {
    const d = join(TMP, 'bare-template')
    mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
    g(d, 'init', '-q'); g(d, 'add', '-A')
    // Background maintenance can remove .git/objects/maintenance.lock during capture.
    g(d, '-c', 'maintenance.auto=false', 'commit', '-qm', 'base')
    bareTemplate = captureJ4(d)
  }
  return copyOf(bareTemplate)
}
/** A repository right after `stopbar init` and one hook event. */
function repo() {
  if (!template) {
    const d = bare()
    const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': ''}))
    assert.equal(r.code, 0, r.msg)
    assert.equal(readIn(d).code, 0)
    template = captureJ4(d)
  }
  return copyOf(template)
}
const event = (d: string, name: string, tool: string, input: object, extra: object = {}) => ({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
const READ = (d: string) => event(d, 'PreToolUse', 'Read', {file_path: join(d, 'src', 'a.mjs')})
const readIn = (d: string) => runEvent(READ(d))
const stateDir = (d: string) => join(d, '.git', 'stopbar')
const statePath = (d: string) => join(stateDir(d), 'state.json')
const logPath = (d: string) => join(stateDir(d), 'events.jsonl')
const rawLines = (d: string) => readFileSync(logPath(d), 'utf8').split('\n').filter(Boolean)
const entries = (d: string): Entry[] => rawLines(d).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
const stateOf = (d: string): Entry => JSON.parse(readFileSync(statePath(d), 'utf8'))
const chain = (d: string) => S.readJournalChain(findRepo(d))
/** The chain is whole and the state names its last entry: every chained entry links to the one before it (or starts a
 *  chain with a record), checked here line by line as well as by the verifier. */
function assertWhole(d: string, what: string) {
  const c = chain(d)
  assert.equal(c.status, 'ok', `${what}: ${JSON.stringify({problems: c.problems, crash: c.crash})}`)
  const es = entries(d).filter((e) => typeof e.hash === 'string')
  es.forEach((e, i) => { if (i > 0 && !e.chainStart) assert.equal(e.prevHash, es[i - 1].hash, `${what}: entry ${i + 1} links to the entry before it (no second branch)`) })
  const links = es.filter((e, i) => i > 0 && !e.chainStart).map((e) => e.prevHash)
  assert.equal(new Set(links).size, links.length, `${what}: no two entries link to the same entry`)
  assert.equal(stateOf(d).journalHead, es.at(-1)!.hash, `${what}: state.json names the last entry`)
}

// ---------------------------------------------------------------- a process that ends at a chosen write
// Loaded before the CLI: counts the writes of journal entries (one writeSync of a line each), the renames onto state.json
// and the removal of the lock, in order. At write CRASH_AT the process ends itself before the write; with CRASH_TORN it
// first writes the first half of the entry. The kinds seen so far go to CRASH_COUNT, and a file beside it marks a process
// that ended itself (on Windows such a process has exit status 1 and no signal). With CRASH_THROW the write fails with
// EIO instead and the process goes on.
const CRASH = join(TMP, 'crash.mjs'), COUNT = join(TMP, 'ops.json')
writeFileSync(CRASH, [
  "import fs from 'node:fs'", "import {syncBuiltinESMExports} from 'node:module'", "import {basename} from 'node:path'",
  "const at = Number(process.env.CRASH_AT || 0), torn = process.env.CRASH_TORN === '1', out = process.env.CRASH_COUNT",
  'const w = fs.writeSync, r = fs.renameSync, rm = fs.rmSync, wf = fs.writeFileSync, seen = []',
  "const hit = (kind, tear) => { seen.push(kind); if (out) wf(out, JSON.stringify(seen)); if (seen.length === at) { if (process.env.CRASH_THROW === '1') throw Object.assign(new Error('EIO (injected)'), {code: 'EIO'}); if (tear) tear(); if (out) wf(out + '.ended', ''); process.kill(process.pid, 'SIGKILL') } }",
  "fs.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes('\"source\":\"')) hit('entry', torn ? () => w(a[0], a[1].slice(0, a[1].length >> 1)) : null); return w(...a) }",
  "fs.renameSync = (...a) => { if (basename(String(a[1])) === 'state.json') hit('state'); return r(...a) }",
  "fs.rmSync = (...a) => { if (basename(String(a[0])) === 'lock' && fs.existsSync(a[0])) hit('unlock'); return rm(...a) }",
  'syncBuiltinESMExports()', ''].join('\n'))
// what `stopbar probe` does to record a result: one entry under the lock, no state write of its own
const APPEND = join(TMP, 'append.mjs')
writeFileSync(APPEND, [
  `import {findRepo} from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'repo.js')).href)}`,
  `import {appendEvent, readConfig, readState, withLock} from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'store.js')).href)}`,
  'const repo = findRepo(process.argv[2])',
  "withLock(repo, () => { readConfig(repo); readState(repo); appendEvent(repo, {source: 'probe:result', target: 'unit', ok: true}) })", ''].join('\n'))

/** `ops`: the writes of the command in order (e an entry of events.jsonl, s state.json, u the lock removed). `left`: the
 *  chain status every crash point leaves, in order: before each write, and for an entry also inside it (o ok, c a crash
 *  state, n no chained entry yet). `bare`: the command runs on a repository without Stopbar. */
type Cmd = {name: string; argv: (d: string) => string[]; stdin?: (d: string) => string; prepare?: (d: string) => void; bare?: boolean; ops: string; left: string}
type Table = {ops: string; left: string; bare?: boolean}
const hookCmd = (name: string, t: Table, ev: (d: string) => object, prepare?: (d: string) => void): Cmd => ({name, argv: () => [CLI, 'hook'], stdin: (d) => JSON.stringify(ev(d)), prepare, ...t})
const cli = (name: string, t: Table, args: string[], prepare?: (d: string) => void): Cmd => ({name, argv: (d) => [CLI, ...args, '--repo', d], prepare, ...t})
const editTest = (d: string) => writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test, weakened\n')
const damageState = (d: string) => writeFileSync(statePath(d), '{"version": 3, "kern')
const INIT = ['--build', 'node -v', '--test', 'npm -v', '--no-pin']
const HOOK_READ = hookCmd('hook: PreToolUse Read (the hook-timing entry and the head save)', {ops: 'esu', left: 'occo'}, READ)
const RESET = cli('reset', {ops: 'sesu', left: 'oocco'}, ['reset'])
const CMDS: Cmd[] = [
  HOOK_READ,
  hookCmd('hook: PostToolUse Write of a source file (a kernel step)', {ops: 'esesu', left: 'occocco'}, (d) => event(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}}),
    (d) => writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 2\n')),
  hookCmd('hook: PostToolUse Write of an existing test (taint)', {ops: 'esesu', left: 'occocco'}, (d) => event(d, 'PostToolUse', 'Write', {file_path: join(d, 'tests', 't.test.mjs')}, {tool_response: {success: true}}), editTest),
  hookCmd('hook: PreToolUse of the build command (a gate start)', {ops: 'sesu', left: 'oocco'}, (d) => event(d, 'PreToolUse', 'Bash', {command: 'node -v'}, {tool_use_id: 'toolu_unit_1'})),
  hookCmd('hook: PostToolUse of the build command (a gate result)', {ops: 'seeesu', left: 'oocccccco'}, (d) => event(d, 'PostToolUse', 'Bash', {command: 'node -v'}, {tool_use_id: 'toolu_unit_2', tool_response: {stdout: 'v24.0.0', stderr: '', interrupted: false}}),
    (d) => assert.equal(runEvent(event(d, 'PreToolUse', 'Bash', {command: 'node -v'}, {tool_use_id: 'toolu_unit_2'})).code, 0)),
  hookCmd('hook: PreToolUse of a blocked command (a wrapper entry)', {ops: 'eesu', left: 'occcco'}, (d) => event(d, 'PreToolUse', 'Bash', {command: 'git commit -m x && git push'})),
  hookCmd('hook: Stop', {ops: 'esu', left: 'occo'}, (d) => event(d, 'Stop', '', {})),
  cli('run build (gate start, the command, gate result)', {ops: 'esesuseeesu', left: 'occoccooocccccco'}, ['run', 'build']),
  cli('run test (gate start, the command, gate result)', {ops: 'esesuseeesu', left: 'occoccooocccccco'}, ['run', 'test']),
  cli('approve-tests', {ops: 'esu', left: 'occo'}, ['approve-tests']),
  cli('approve-shell', {ops: 'esu', left: 'occo'}, ['approve-shell']),
  cli('clear-secret', {ops: 'esu', left: 'occo'}, ['clear-secret', '--reason', 'a fixture']),
  cli('resume', {ops: 'esu', left: 'occo'}, ['resume', '--extra', '5']),
  cli('upgrade', {ops: 'esu', left: 'occo'}, ['upgrade']),
  RESET,
  cli('reset with uncommitted test changes (a counted step after the reset entry)', {ops: 'sesesu', left: 'ooccocco'}, ['reset'], editTest),
  cli('reset of a damaged state.json', {ops: 'sesu', left: 'oocco'}, ['reset'], damageState),
  cli('reset of a missing state.json', {ops: 'sesu', left: 'oocco'}, ['reset'], (d) => rmSync(statePath(d))),
  cli('init (the first one, on a repository without Stopbar)', {ops: 'sesu', left: 'nncco', bare: true}, ['init', ...INIT]),
  cli('init --force', {ops: 'sesu', left: 'oocco'}, ['init', '--force', ...INIT]),
  cli('init --force over a damaged state.json', {ops: 'sesu', left: 'oocco'}, ['init', '--force', ...INIT], damageState),
  {name: 'an entry under the lock without a state write (probe:result)', argv: (d) => [APPEND, d], ops: 'esu', left: 'occo'},
]
/** A new copy of the repository `c` starts from. */
function start(c: Cmd): string {
  const d = c.bare ? bare() : repo()
  c.prepare?.(d)
  return d
}
type Ran = {status: number | null; signal: string | null; killed: boolean; ops: string[]; out: string}
function runCmd(d: string, c: Cmd, env: Record<string, string> = {}): Ran {
  rmSync(COUNT, {force: true}); rmSync(COUNT + '.ended', {force: true})
  const p = spawnSync(process.execPath, ['--import', pathToFileURL(CRASH).href, ...c.argv(d)], {input: c.stdin?.(d) ?? '', encoding: 'utf8', env: {...process.env, CRASH_COUNT: COUNT, CRASH_AT: '', CRASH_TORN: '', CRASH_THROW: '', ...env}})
  const killed = existsSync(COUNT + '.ended') && (p.signal === 'SIGKILL' || (process.platform === 'win32' && p.status === 1))
  return {status: p.status, signal: p.signal, killed, ops: existsSync(COUNT) ? JSON.parse(readFileSync(COUNT, 'utf8')) : [], out: p.stdout + p.stderr}
}
/** A new process sends one more event; it must run, and then the chain is whole. */
function nextEvent(d: string, what: string) {
  const r = runCmd(d, HOOK_READ)
  assert.equal(r.killed, false, what)
  assert.doesNotMatch(r.out, /FAIL-CLOSED/, `${what}: the next event runs`)
  assert.equal(existsSync(join(stateDir(d), 'lock')), false, `${what}: the lock of the ended process was taken over and released`)
  assertWhole(d, what)
}

type Row = {command: string; write: number; kind: string; torn: boolean; left: string; stateReadable: boolean; description: string; afterNext: string}
const table: Row[] = []
after(() => { if (table.length) writeFileSync(join(reportDir(ROOT, 'unit-journal-chain-crash'), 'crash-table.json'), JSON.stringify(table, null, 1)) })

for (const c of CMDS) {
  test(`J4 a process ended at every write of ${c.name}: a crash state, never a break; the next event continues the chain`, () => {
    const clean = start(c)
    const whole = runCmd(clean, c)
    assert.equal(whole.killed, false, whole.out)
    assert.doesNotMatch(whole.out, /FAIL-CLOSED/, whole.out)
    const writes = whole.ops
    assert.ok(writes.includes('entry') && writes.at(-1) === 'unlock', `the command writes entries and releases the lock: ${writes.join(',')}`)
    assertWhole(clean, 'without a crash')
    let second = 0, seen = ''
    for (let at = 1; at <= writes.length; at++) {
      for (const torn of writes[at - 1] === 'entry' ? [false, true] : [false]) {
        const what = `${c.name}, ended ${torn ? 'inside' : 'before'} write ${at} (${writes[at - 1]})`
        const d = crashed(c, at, torn, what)
        const left = chain(d)
        assert.notEqual(left.status, 'broken', `${what}: reported as manipulation: ${JSON.stringify(left.problems)}`)
        assert.equal(left.problemCount, 0, what)
        seen += left.status[0]
        if (torn) assert.match(left.crash.join('\n'), /line \d+ is a torn write/, what)
        else if (left.status === 'crash') assert.match(left.crash.join('\n'), /state\.json is behind the journal by \d+ entr/, what)
        if (left.status === 'crash') assert.match(chainDetail(left), /no manipulation, a process ended mid-call/, what)
        // no readable state.json: the command ended before it wrote one over a damaged or missing file. The hooks fail
        // closed and name the command a human runs; after it the chain is whole.
        const unreadable = !left.stateBound
        if (unreadable) { const fix = runCmd(d, RESET); assert.equal(fix.status, 0, `${what}: stopbar reset: ${fix.out}`) }
        nextEvent(d, what)
        table.push({command: c.name, write: at, kind: writes[at - 1], torn, left: left.status, stateReadable: left.stateBound, description: left.crash.join(' | '), afterNext: chain(d).status})
        if (unreadable) continue
        // two crashes in a row: the next process ends at one of its own writes too, then a third one runs
        // (write 1 of that process is the removal of the lock the first one left, 2 its entry, 3 its head save)
        const d2 = crashed(c, at, torn, what)
        const again = runCmd(d2, HOOK_READ, {CRASH_AT: String(1 + (second % 3)), CRASH_TORN: second % 2 ? '1' : ''})
        second++
        assert.equal(again.killed, true, `${what}, second crash: ${again.out}`)
        const left2 = chain(d2)
        assert.equal(left2.problemCount, 0, `${what}, second crash: ${JSON.stringify(left2.problems)}`)
        nextEvent(d2, `${what}, then a second crash`)
      }
    }
    assert.deepEqual({ops: writes.map((k) => k[0]).join(''), left: seen}, {ops: c.ops, left: c.left}, 'the writes of the command and the state every crash point leaves, as written down in CMDS')
  })
}
test('J4 the crash table: 22 commands, every crash point with its state written down', () => {
  assert.equal(CMDS.length, 22)
  for (const c of CMDS) {
    assert.match(c.ops, /^[esu]+u$/, c.name)
    assert.match(c.left, /^[ocn]+$/, c.name)
    assert.equal(c.left.length, c.ops.length + c.ops.split('e').length - 1, `${c.name}: one point before every write and one inside every entry`)
  }
  assert.equal(CMDS.reduce((sum, c) => sum + c.left.length, 0), 136, 'the crash points of all commands')
})
/** A new copy of the repository in which the process of `c` ended itself at write `at` (`torn`: inside that entry). */
function crashed(c: Cmd, at: number, torn: boolean, what: string): string {
  const d = start(c)
  const r = runCmd(d, c, {CRASH_AT: String(at), CRASH_TORN: torn ? '1' : ''})
  assert.equal(r.killed, true, `${what}: status ${r.status} signal ${r.signal} ${r.out}`)
  assert.equal(r.ops.length, at, what)
  return d
}

// ---------------------------------------------------------------- what doctor and attest say about a crash state
test('J4 doctor and attest name a torn last line and a state behind the journal as crash states: WARN, attest stays 0', async () => {
  // a torn last line: alone after a whole entry, and as the only line of the journal
  const d = repo()
  appendFileSync(logPath(d), '{"ts":"2026-01-01T00:00:00.000Z","kernelVersion":3,"source":"hook-ti')
  const c = chain(d)
  assert.equal(c.status, 'crash')
  assert.deepEqual(c.crash.length, 1)
  assert.match(c.crash[0], new RegExp(`^line ${rawLines(d).length} is a torn write .*links to line ${rawLines(d).length - 1}`))
  const a = Attest.attestation(d) as Entry
  const check = a.checks.find((x: Entry) => x.name === 'journal chain')
  assert.equal(check.ok, true, check.detail)
  assert.match(check.detail, /no manipulation, a process ended mid-call: line \d+ is a torn write/)
  assert.equal(a.log.chain.status, 'crash')
  assert.equal(Attest.attest({repo: d}).code, 0, 'a crash state does not fail attest')
  const out = await doctor({repo: d})
  const line = out.msg.split('\n').find((l) => l.includes('journal chain'))!
  assert.equal(line, `[WARN] ${'journal chain'.padEnd(18)} ${chainDetail(c)}`)
  assert.equal(S.verifyJournal('{"ts":"x","source":"hu', null).status, 'crash', 'a torn line as the only line')
  assert.equal(S.verifyJournal('{"ts":"x","source":"hu', null).crash.length, 1)
  // the next write keeps the torn line as a line of its own
  assert.equal(readIn(d).code, 0)
  assertWhole(d, 'after the torn line')
  assert.equal(Store.readEvents(findRepo(d)).torn.length, 1)

  // the state behind the journal by the entry of one call
  const e = repo()
  const before = readFileSync(statePath(e), 'utf8'), lines = rawLines(e).length
  assert.equal(readIn(e).code, 0)
  writeFileSync(statePath(e), before) // as if the process had ended before the head save
  const one = chain(e)
  assert.equal(one.status, 'crash')
  assert.deepEqual(one.crash, [`state.json is behind the journal by 1 entry (line ${lines + 1}) of one call that did not finish: a process ended before it saved the journal head; the next call saves it`])
  const a2 = Attest.attestation(e) as Entry
  assert.equal(a2.checks.find((x: Entry) => x.name === 'journal chain').ok, true)
  assert.equal(a2.log.chain.status, 'crash')
})

test('J4 a call that throws after an entry keeps its error, releases the lock and leaves a crash state; a failed head save changes no result', () => {
  const d = repo(), r = findRepo(d)
  const lines = rawLines(d).length
  assert.throws(() => Store.withLock(r, () => { S.appendEvent(r, {source: 'x:a'}); S.appendEvent(r, {source: 'x:b'}); throw new Error('ends here') }), /^Error: ends here$/)
  assert.equal(existsSync(join(stateDir(d), 'lock')), false)
  const c = chain(d)
  assert.equal(c.status, 'crash')
  assert.match(c.crash[0], new RegExp(`behind the journal by 2 entries \\(lines ${lines + 1}-${lines + 2}\\) of one call`))
  // the head save fails (the rename onto state.json is refused): the hook answers as before, the state stays behind
  // (only the renames after the hook-timing entry are refused: a write of the state by the handler is no head save)
  const FS = fs as unknown as Record<'renameSync' | 'writeSync', (...a: unknown[]) => unknown>, orig = FS.renameSync, origWrite = FS.writeSync
  let refused = 0, timed = false
  FS.writeSync = (...a) => { if (typeof a[1] === 'string' && a[1].includes('"source":"hook-timing"')) timed = true; return origWrite(...a) }
  FS.renameSync = (...a) => { if (timed && basename(String(a[1])) === 'state.json') { refused++; throw Object.assign(new Error('EPERM (injected)'), {code: 'EPERM'}) } return orig(...a) }
  syncBuiltinESMExports()
  let res
  try { res = readIn(d) } finally { FS.renameSync = orig; FS.writeSync = origWrite; syncBuiltinESMExports() }
  assert.equal(res.code, 0, res.msg)
  assert.equal(res.msg, undefined)
  assert.ok(refused > 1, `the head save was tried and retried (${refused})`)
  const c2 = chain(d)
  assert.equal(c2.status, 'crash')
  assert.match(c2.crash[0], /behind the journal by 3 entries .* of 2 calls that did not finish/)
  assert.equal(readIn(d).code, 0)
  assertWhole(d, 'after the next call')
})

// ---------------------------------------------------------------- processes that append at the same time
test('J4 hooks and `stopbar run` in several processes at once: one chain, each call in one piece, the state names the last entry', async () => {
  const d = repo()
  const before = entries(d).length
  const start = (argv: string[], input: string) => new Promise<{code: number | null; out: string}>((done) => {
    const p = spawn(process.execPath, argv, {stdio: ['pipe', 'pipe', 'pipe']})
    let out = ''
    p.stdout.on('data', (b) => { out += b }); p.stderr.on('data', (b) => { out += b })
    p.on('close', (code) => done({code, out}))
    p.stdin.end(input)
  })
  const reads = Array.from({length: 6}, () => start([CLI, 'hook'], JSON.stringify(READ(d))))
  const blocked = start([CLI, 'hook'], JSON.stringify(event(d, 'PreToolUse', 'Bash', {command: 'git commit -m x && git push'})))
  const run = start([CLI, 'run', 'build', '--repo', d], '')
  const all = await Promise.all([...reads, blocked, run])
  for (const r of all) assert.doesNotMatch(r.out, /FAIL-CLOSED|busy/, r.out)
  assert.deepEqual(all.slice(0, 6).map((r) => r.code), [0, 0, 0, 0, 0, 0])
  assert.equal(all[7].code, 0, all[7].out)
  assertWhole(d, 'after 8 processes')
  const es = entries(d).slice(before)
  assert.ok(es.filter((e) => e.source === 'hook-timing').length >= 9, 'six reads, the blocked command, the gate start and the gate result')
  // every call found the head the call before it had saved: its first entry links to the head state.json named
  for (const e of es) if ('stateHead' in e) assert.equal(e.stateHead, e.prevHash, `${e.source}: the call starts where the last one ended`)
  assert.equal(chain(d).crash.length, 0)
})

// ---------------------------------------------------------------- a long journal
test('J4 a long journal: an ordinary hook event reads its last 4 KiB, not the file', () => {
  const d = repo(), r = findRepo(d)
  const pad = 'x'.repeat(900)
  Store.withLock(r, () => { for (let i = 0; i < 3000; i++) S.appendEvent(r, {source: 'x:fill', i, pad}) })
  const size = statSync(logPath(d)).size
  assert.ok(size > 3_000_000, `${size} bytes`)
  const FS = fs as unknown as Record<'readSync' | 'readFileSync', (...a: any[]) => any>, rs = FS.readSync, rf = FS.readFileSync
  let bytes = 0, whole = 0
  FS.readSync = (...a) => { const got = rs(...a); bytes += got; return got }
  FS.readFileSync = (...a) => { if (basename(String(a[0])) === 'events.jsonl') whole++; return rf(...a) }
  syncBuiltinESMExports()
  let res
  try { res = readIn(d) } finally { FS.readSync = rs; FS.readFileSync = rf; syncBuiltinESMExports() }
  assert.equal(res.code, 0, res.msg)
  assert.equal(whole, 0, 'the hook does not read events.jsonl as a whole')
  assert.ok(bytes <= 4096, `the hook read ${bytes} bytes through readSync`)
  const t0 = performance.now()
  const c = chain(d)
  const ms = performance.now() - t0
  assert.equal(c.status, 'ok', JSON.stringify(c.problems))
  assert.equal(c.entries, rawLines(d).length)
  assert.ok(ms < 20_000, `verified ${c.entries} entries in ${ms.toFixed(0)} ms`)
  // an entry longer than the window: the next write still finds it
  Store.withLock(r, () => { S.appendEvent(r, {source: 'x:long', pad: 'y'.repeat(40_000)}) })
  assert.equal(readIn(d).code, 0)
  const es = entries(d)
  assert.equal(es.at(-1)!.prevHash, es.at(-2)!.hash)
  assert.equal(es.at(-2)!.source, 'x:long')
  assertWhole(d, 'after a long entry')
})

// ---------------------------------------------------------------- findings of the design review (U4, U5)
test('U5 a write of an entry that fails (a kernel step entry, the hook-timing entry): the head in memory does not move, state.json names an entry that is in the journal', () => {
  for (const c of [HOOK_READ, CMDS[1], CMDS[2]]) {
    const writes = runCmd(start(c), c).ops
    let failed = 0
    writes.forEach((kind, i) => {
      if (kind !== 'entry') return
      const what = `${c.name}, write ${i + 1} fails`
      const d = start(c)
      const r = runCmd(d, c, {CRASH_AT: String(i + 1), CRASH_THROW: '1'})
      assert.equal(r.killed, false, what)
      assert.match(r.out, /FAIL-CLOSED/, `${what}: the hook fails closed`)
      failed++
      const head = stateOf(d).journalHead, hashes = entries(d).map((e) => e.hash)
      assert.ok(hashes.includes(head), `${what}: state.json names ${String(head).slice(0, 16)}, which is no entry of the journal`)
      const left = chain(d)
      assert.equal(left.problemCount, 0, `${what}: ${JSON.stringify(left.problems)}`)
      nextEvent(d, what)
    })
    assert.ok(failed >= 1, c.name)
  }
})

test('U5 `stopbar run`: a hook of another process between the gate start and the gate result: one chain, the result links to the entry of that hook', () => {
  const d = repo()
  // the build command is a script that sends one hook event of its own while the gate runs
  const tick = join(TMP, 'tick.mjs')
  writeFileSync(tick, [
    "import {spawnSync} from 'node:child_process'",
    `const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, 'hook'], {input: JSON.stringify({session_id: 'tick', hook_event_name: 'PreToolUse', tool_name: 'Glob', tool_input: {pattern: '*'}, cwd: process.cwd()}), encoding: 'utf8'})`,
    'process.exit(r.status === 0 ? 0 : 1)', ''].join('\n'))
  const again = spawnSync(process.execPath, [CLI, 'init', '--force', '--repo', d, '--build', `node ${tick.replace(/\\/g, '/')}`, '--test', 'npm -v', '--no-pin'], {encoding: 'utf8'})
  assert.equal(again.status, 0, again.stdout + again.stderr)
  const before = entries(d).length
  const run = runCmd(d, cli('run build', {ops: '', left: ''}, ['run', 'build']))
  assert.equal(run.status, 0, run.out)
  assertWhole(d, 'after stopbar run with a hook inside the gate')
  const es = entries(d).slice(before)
  const inside = es.findIndex((e) => e.source === 'hook-timing' && e.tool === 'Glob')
  assert.ok(inside > 0 && inside < es.length - 1, `the hook of the other process wrote between the entries of the run: ${es.map((e) => e.source).join(',')}`)
  assert.equal(es[inside + 1].prevHash, es[inside].hash, 'the second lock section of the run reads the end of the file again')
  assert.equal(es[inside + 1].stateHead, es[inside].hash, 'and is a call of its own')
})

test('U4 doctor reads state.json and the journal as one pair: a call in progress is waited for (no WARN), hooks of other processes give no WARN and no FAIL', async () => {
  const d = repo(), r = findRepo(d)
  // a call that has written its entry and not yet saved the head, for a while
  const hold = join(TMP, 'hold.mjs'), flag = join(TMP, 'hold.flag')
  writeFileSync(hold, [
    `import {writeFileSync} from 'node:fs'`,
    `import {findRepo} from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'repo.js')).href)}`,
    `import {appendEvent, readState, withLock} from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'store.js')).href)}`,
    'const repo = findRepo(process.argv[2])',
    "withLock(repo, () => { readState(repo); appendEvent(repo, {source: 'probe:result', target: 'hold', ok: true}); writeFileSync(process.argv[3], ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900) })", ''].join('\n'))
  const done = (p: ReturnType<typeof spawn>) => new Promise<number | null>((ok) => p.on('close', ok))
  const holder = spawn(process.execPath, [hold, d, flag], {stdio: 'ignore'})
  const ended = done(holder)
  while (!existsSync(flag)) await new Promise((ok) => setTimeout(ok, 5))
  const unpaired = S.verifyJournal(readFileSync(logPath(d), 'utf8'), stateOf(d).journalHead ?? null)
  assert.equal(unpaired.status, 'crash', 'what a read between the entry and the head save sees')
  const paired = S.readJournalChain(r)
  assert.equal(paired.status, 'ok', JSON.stringify({crash: paired.crash, problems: paired.problems}))
  assert.equal(paired.afterStateHead, 0)
  assert.equal(await ended, 0)
  // hooks of other processes while the chain is read again and again, and while doctor runs
  const kids = Array.from({length: 6}, () => { const p = spawn(process.execPath, [CLI, 'hook'], {stdio: ['pipe', 'ignore', 'ignore']}); p.stdin!.end(JSON.stringify(READ(d))); return done(p) })
  let running = kids.length, reads = 0
  for (const k of kids) void k.then(() => { running-- })
  const doc = doctor({repo: d})
  while (running > 0) {
    const c = S.readJournalChain(r)
    assert.equal(c.status, 'ok', `read ${reads}: ${JSON.stringify({crash: c.crash, problems: c.problems})}`)
    reads++
    await new Promise((ok) => setTimeout(ok, 1))
  }
  assert.ok(reads > 0)
  const line = (await doc).msg.split('\n').find((l) => l.includes('journal chain'))!
  assert.match(line, /^\[OK  \] journal chain/, line)
  assertWhole(d, 'after the hooks')
})
