// 1.3.0, stage 3P: the hash chain of events.jsonl and its binding to state.json.
// J1. Every new entry carries prevHash and hash; one canonical form for writing and for verifying.
// J2. state.json names the hash of the last entry (journalHead, a wrapper field); a state without it is read as before.
// J3. A journal may start with entries without hashes; after the first chained entry an entry without them is a break.
// J5. doctor and attest report: a changed entry, an entry removed from the middle, a truncated end, an entry appended
//     without the chain, a swapped order, a state hash that does not match; each with the first bad line.
// J6. Human operations keep the chain (approve-*, resume, clear-secret, upgrade) or start a new one with an entry that
//     names the head before it (reset, init --force, upgrade from kernel version 2).
// A1 to A8, B1 to B15: the findings of the two reviews of the first freeze (decision O-41).
// The crash points and concurrent writers: journal-chain-crash.test.ts.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs, {appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, join} from 'node:path'
import {after, test} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'
import * as Attest from '../../dist/attest.js'
import {human, init, upgrade} from '../../dist/commands.js'
import {doctor} from '../../dist/doctor.js'
import {runEvent} from '../../dist/hook.js'
import {findRepo} from '../../dist/repo.js'
import * as Store from '../../dist/store.js'

type Problem = {line: number; rule: string; detail: string}
type Chain = {status: 'none' | 'ok' | 'crash' | 'broken'; head: string | null; entries: number; firstLine: number | null; firstBadLine: number | null
  problems: Problem[]; problemCount: number; crash: string[]; notes: string[]; lines: number; linesSha256: string
  starts: number[]; stateBound: boolean; afterStateHead: number | null; recovered: {tornLines: number; stateBehind: number}; busy: boolean}
type Entry = Record<string, any>
// the chain API of store.js, typed here: a build without it fails each test at its first call, not at the import
const S = Store as unknown as typeof Store & {
  verifyJournal: (journal: string | Buffer, stateHead: string | null | undefined) => Chain
  JOURNAL_IO: {tail: number; chunk: number; pairTries: number; pairPauseMs: number}
  readJournalChain: (r: ReturnType<typeof findRepo>) => Chain
  journalHash: (prevHash: string, entry: Entry) => string
  canonicalJson: (v: unknown) => string
  appendEvent: (r: ReturnType<typeof findRepo>, entry: Entry, opts?: {newChain?: boolean}) => void
}

const TMP = tempDir('unit-journal-chain')
after(() => removeDir(TMP))
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@x.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {cwd, encoding: 'utf8'})
type Opt = Record<string, string>
const opts = (o: Opt) => ({get: (k: string) => o[k], has: (k: string) => k in o, int: (k: string, d: number) => (k in o ? Number(o[k]) : d)})
const ZERO = '0'.repeat(64), HEX = /^[0-9a-f]{64}$/

const {attest, attestation} = Attest
const chainDetail = (c: Chain): string => (Attest as unknown as {chainDetail: (c: Chain) => string}).chainDetail(c)
/** `stopbar init` in `d` (with `force`: over an initialised repository). */
function initIn(d: string, extra: Opt = {}) {
  const r = init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': '', ...extra}))
  assert.equal(r.code, 0, r.msg)
}
// git is the slow part of a test repository: one is made and initialised once, every test works on a copy of it
let n = 0
const copyOf = (src: string) => { const d = join(TMP, `r${n++}`); cpSync(src, d, {recursive: true}); return d }
let freshRepo: string | undefined, historyRepo: string | undefined
/** A repository with one commit, right after `stopbar init`. */
function repo() {
  if (!freshRepo) {
    const d = join(TMP, 'template')
    mkdirSync(join(d, 'src'), {recursive: true}); mkdirSync(join(d, 'tests'), {recursive: true})
    writeFileSync(join(d, 'src', 'a.mjs'), 'export const a = 1\n'); writeFileSync(join(d, 'tests', 't.test.mjs'), '// base test\n')
    g(d, 'init', '-q'); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'base')
    initIn(d)
    freshRepo = d
  }
  return copyOf(freshRepo)
}
const ev = (d: string, name: string, tool: string, input: object, extra: object = {}) =>
  runEvent({session_id: 'unit', hook_event_name: name, tool_name: tool, tool_input: input, cwd: d, ...extra})
const read = (d: string) => { const r = ev(d, 'PreToolUse', 'Read', {file_path: join(d, 'src', 'a.mjs')}); assert.equal(r.code, 0, r.msg); return r }
let edits = 0
const edit = (d: string) => {
  writeFileSync(join(d, 'src', 'a.mjs'), `export const a = ${++edits + 1}\n`)
  return ev(d, 'PostToolUse', 'Write', {file_path: join(d, 'src', 'a.mjs')}, {tool_response: {success: true}})
}
const statePath = (d: string) => join(d, '.git', 'stopbar', 'state.json')
const logPath = (d: string) => join(d, '.git', 'stopbar', 'events.jsonl')
/** The non-empty lines of the journal, without a carriage return at the end, and its entries (the lines that are JSON). */
const rawLines = (d: string) => readFileSync(logPath(d), 'utf8').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean)
const entries = (d: string): Entry[] => rawLines(d).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
const stateOf = (d: string): Entry => JSON.parse(readFileSync(statePath(d), 'utf8'))
const setLines = (d: string, ls: string[]) => writeFileSync(logPath(d), ls.map((l) => l + '\n').join(''))
const chain = (d: string) => S.verifyJournal(readFileSync(logPath(d), 'utf8'), stateOf(d).journalHead ?? null)
/** A repository with some history: init, two reads, an edit, a read. */
function history() {
  if (!historyRepo) {
    const d = repo()
    read(d); read(d); assert.equal(edit(d).code, 0); read(d)
    historyRepo = d
  }
  return copyOf(historyRepo)
}
const rules = (c: Chain) => c.problems.map((p) => `${p.rule}@${p.line}`)
/** The reference hash of one parsed line, written here without the code under test: sha256 over the domain line, the
 *  previous hash and the entry without prevHash and hash, keys sorted at every level, no whitespace. */
function refHash(e: Entry): string {
  const canon = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
    if (v && typeof v === 'object') return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).join(',')}}`
    return JSON.stringify(v)
  }
  const body = Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'prevHash' && k !== 'hash'))
  return createHash('sha256').update(`stopbar-journal-1\n${e.prevHash}\n${canon(body)}`, 'utf8').digest('hex')
}

/** An entry as a forger who knows the format writes it: linked to `prevHash`, with the hash that matches, and prevHash
 *  and hash as the last two fields of the line. */
const sealed = (e: Entry, prevHash: string) => {
  const body: Entry = {...e}
  delete body.prevHash; delete body.hash
  return `${JSON.stringify(body).slice(0, -1)},"prevHash":"${prevHash}","hash":"${refHash({...body, prevHash})}"}`
}
/** The sha256 a chain start records for the lines before it. */
const linesSha = (ls: string[]) => createHash('sha256').update(ls.map((l) => l + '\n').join('')).digest('hex')

// ---------------------------------------------------------------- J1 the entry and its hash
test('J1 every entry carries prevHash and hash: the first links to zeros, each next one to the entry before it', () => {
  const d = history()
  const es = entries(d)
  assert.ok(es.length >= 6, `init and four hook calls wrote ${es.length} entries`)
  let prev = ZERO
  es.forEach((e, i) => {
    assert.equal(e.kernelVersion, 3, `line ${i + 1}`)
    assert.match(String(e.hash), HEX, `line ${i + 1} has a hash`)
    assert.equal(e.prevHash, prev, `line ${i + 1} links to the entry before it`)
    assert.equal(e.hash, refHash(e), `line ${i + 1}: the hash is the reference hash of the parsed line`)
    assert.equal(S.journalHash(e.prevHash, e), e.hash, `line ${i + 1}: the verifier computes the same hash`)
    prev = e.hash
  })
  assert.equal(new Set(es.map((e) => e.hash)).size, es.length, 'no two entries share a hash')
  const c = chain(d)
  assert.equal(c.status, 'ok', JSON.stringify(c.problems))
  assert.equal(c.entries, es.length)
  assert.equal(c.head, prev)
  assert.equal(c.firstLine, 1)
  assert.equal(c.firstBadLine, null)
})

test('J1 canonical form: key order, undefined values, nested objects and non-ASCII text give the same hash on write and after JSON.parse', () => {
  const d = repo(), r = findRepo(d)
  const a = {b: 1, a: {z: [1, {y: 'ż', x: null}], k: undefined, m: {q: 2, p: [undefined, 3]}}, text: 'zażółć gęślą jaźń — 日本語 \u{1F600} \ud800 "q" \\ \n', zero: -0, big: 1e21, small: 1e-7, frac: 0.1}
  const b = {frac: 0.1, small: 1e-7, big: 1e21, zero: 0, text: a.text, a: {m: {p: [null, 3], q: 2}, z: [1, {x: null, y: 'ż'}]}, b: 1}
  assert.equal(S.journalHash(ZERO, a), S.journalHash(ZERO, JSON.parse(JSON.stringify(a))), 'an entry and its JSON round trip')
  assert.equal(S.journalHash(ZERO, JSON.parse(JSON.stringify(a))), S.journalHash(ZERO, b), 'the same fields in another key order')
  assert.notEqual(S.journalHash(ZERO, b), S.journalHash(ZERO, {...b, b: 2}), 'another value: another hash')
  assert.notEqual(S.journalHash(ZERO, b), S.journalHash('1'.repeat(64), b), 'another previous hash: another hash')
  assert.equal(S.journalHash(ZERO, {...b, hash: 'x', prevHash: 'y'}), S.journalHash(ZERO, b), 'prevHash and hash are no part of the hashed body')
  assert.equal(S.canonicalJson({b: [2, {d: 1, c: 'ż'}], a: null}), '{"a":null,"b":[2,{"c":"ż","d":1}]}')
  Store.withLock(r, () => {
    S.appendEvent(r, {source: 'x:order', ...a})
    S.appendEvent(r, {...b, source: 'x:order'})
    S.appendEvent(r, JSON.parse('{"source":"x:proto","__proto__":{"polluted":1},"constructor":{"x":1}}'))
  })
  const ls = rawLines(d), es = entries(d)
  for (const [i, e] of es.entries()) assert.equal(e.hash, refHash(e), `line ${i + 1}`)
  const [x, y, p] = es.slice(-3)
  assert.equal(x.text, a.text, 'non-ASCII text and a lone surrogate come back as written')
  assert.deepEqual(x.a, {z: [1, {y: 'ż', x: null}], m: {q: 2, p: [null, 3]}}, 'undefined leaves the line as JSON.stringify writes it')
  assert.equal(y.prevHash, x.hash)
  assert.ok(ls.at(-1)!.includes('"__proto__":{"polluted":1}'), 'a key named __proto__ is written as a key')
  assert.equal(p.hash, refHash(p))
  assert.equal(({} as Entry).polluted, undefined)
  assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d).problems))
})

test('J1 an entry with its own hash, prevHash, stateHead, chainStart or shadowed field keeps them under `shadowed`', () => {
  const d = repo(), r = findRepo(d)
  const own = {hash: 'mine', prevHash: 'theirs', stateHead: 'x', chainStart: {a: 1}, shadowed: 7}
  Store.withLock(r, () => { S.appendEvent(r, {source: 'x:collide', keep: 1, ...own}) })
  const e = entries(d).at(-1)!
  assert.deepEqual(e.shadowed, own)
  assert.equal(e.keep, 1)
  assert.match(e.hash, HEX)
  assert.equal(e.prevHash, entries(d).at(-2)!.hash)
  assert.equal(e.chainStart, undefined)
  assert.equal(e.hash, refHash(e))
  const c = chain(d)
  assert.equal(c.status, 'ok', JSON.stringify(c.problems))
})

// ---------------------------------------------------------------- J2 state.json names the head
test('J2 state.json names the hash of the last entry after init, after every hook call and after every human command', () => {
  const d = repo()
  const same = (what: string) => assert.equal(stateOf(d).journalHead, entries(d).at(-1)!.hash, what)
  same('init')
  read(d); same('PreToolUse')
  edit(d); same('PostToolUse with a kernel step')
  ev(d, 'Stop', '', {}); same('Stop')
  for (const [cmd, o] of [['approve-tests', {}], ['approve-shell', {}], ['clear-secret', {reason: 'a fixture'}], ['resume', {extra: '5'}], ['reset', {}]] as [string, Opt][]) {
    assert.equal(human(cmd, opts({repo: d, ...o})).code, 0, cmd); same(cmd)
  }
  assert.equal(upgrade(opts({repo: d})).code, 0); same('upgrade')
  assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d).problems))
})

test('J2 a state.json without journalHead is read as before; a journalHead that is no sha256 fails closed', () => {
  const d = repo(), r = findRepo(d)
  const s = stateOf(d)
  assert.match(s.journalHead, HEX)
  const {journalHead: _head, ...bare} = s
  writeFileSync(statePath(d), JSON.stringify(bare))
  assert.equal(Store.readState(r).version, 3)
  assert.ok(Store.validateState(bare))
  assert.ok(Store.validateState({...bare, journalHead: 'a'.repeat(64)}))
  for (const bad of ['abc', 'A'.repeat(64), 7, null, {}]) assert.throws(() => Store.validateState({...bare, journalHead: bad}), /journalHead/, JSON.stringify(bad))
  writeFileSync(statePath(d), JSON.stringify({...bare, journalHead: 'not-a-hash'}))
  const res = ev(d, 'PreToolUse', 'Read', {file_path: join(d, 'src', 'a.mjs')})
  assert.equal(res.code, 2)
  assert.match(res.msg ?? '', /FAIL-CLOSED[\s\S]*journalHead/)
})

test('J2 writeState keeps the head on disk: a state object read earlier never moves the head back', () => {
  const d = repo(), r = findRepo(d)
  const old = Store.readState(r)
  read(d); read(d)
  const head = stateOf(d).journalHead
  assert.notEqual(head, (old as Entry).journalHead)
  Store.writeState(r, old)
  assert.equal(stateOf(d).journalHead, head, 'outside a lock')
  Store.withLock(r, () => Store.writeState(r, old))
  assert.equal(stateOf(d).journalHead, head, 'under the lock')
  assert.equal(chain(d).status, 'ok')
})

// ---------------------------------------------------------------- J5 what the verifier reports
/** One manipulation of a healthy history: the lines and the state after it, the rule and the first bad line. */
type Case = {name: string; rule: string; make: (ls: string[], s: Entry) => {lines?: string[]; state?: Entry; line: number}}
// a value changed in place: the line keeps the form the writer gives it, only the hash tells
const swapField = (l: string) => { const e = JSON.parse(l); e.ts = '2001-01-01T00:00:00.000Z'; return JSON.stringify(e) }
const CASES: Case[] = [
  {name: 'a changed entry', rule: 'changed', make: (ls) => ({lines: ls.map((l, i) => (i === 3 ? swapField(l) : l)), line: 4})},
  {name: 'a changed first entry', rule: 'changed', make: (ls) => ({lines: ls.map((l, i) => (i === 0 ? swapField(l) : l)), line: 1})},
  {name: 'an entry removed from the middle', rule: 'link', make: (ls) => ({lines: ls.filter((_, i) => i !== 3), line: 4})},
  {name: 'the first chained entry removed', rule: 'start', make: (ls) => ({lines: ls.slice(1), line: 1})},
  {name: 'a truncated end (the last entry removed)', rule: 'state-missing', make: (ls) => ({lines: ls.slice(0, -1), line: ls.length})},
  {name: 'a truncated end (the last three entries removed)', rule: 'state-missing', make: (ls) => ({lines: ls.slice(0, -3), line: ls.length - 2})},
  {name: 'a journal truncated to zero', rule: 'state-missing', make: () => ({lines: [], line: 1})},
  {name: 'an entry appended without the chain', rule: 'unchained', make: (ls) => ({lines: [...ls, JSON.stringify({ts: 't', kernelVersion: 3, source: 'x:forged'})], line: ls.length + 1})},
  {name: 'an entry without the chain in the middle', rule: 'unchained', make: (ls) => ({lines: [...ls.slice(0, 3), JSON.stringify({ts: 't', kernelVersion: 3, source: 'x:forged'}), ...ls.slice(3)], line: 4})},
  {name: 'an entry with a prevHash and no hash', rule: 'unchained', make: (ls) => ({lines: [...ls, JSON.stringify({ts: 't', source: 'x:forged', prevHash: JSON.parse(ls.at(-1)!).hash})], line: ls.length + 1})},
  {name: 'two entries in swapped order', rule: 'link', make: (ls) => ({lines: [...ls.slice(0, 2), ls[3], ls[2], ...ls.slice(4)], line: 3})},
  {name: 'a repeated line', rule: 'link', make: (ls) => ({lines: [...ls.slice(0, 3), ls[2], ...ls.slice(3)], line: 4})},
  {name: 'a chain that starts again in the middle without a record', rule: 'start', make: (ls) => ({lines: [...ls, sealed({ts: 't', kernelVersion: 3, source: 'x:forged'}, ZERO)], line: ls.length + 1})},
  {name: 'a new chain record written by no human command', rule: 'start', make: (ls) => ({line: ls.length + 1,
    lines: [...ls, sealed({ts: 't', kernelVersion: 3, source: 'x:forged', chainStart: {previousHead: JSON.parse(ls.at(-1)!).hash, lines: ls.length, sha256: linesSha(ls)}}, ZERO)]})},
  {name: 'a new chain record that names another head', rule: 'start', make: (ls) => ({line: ls.length + 1,
    lines: [...ls, sealed({ts: 't', kernelVersion: 3, source: 'human:reset', chainStart: {previousHead: 'ab'.repeat(32), lines: ls.length, sha256: linesSha(ls)}}, ZERO)]})},
  {name: 'a state hash that is not in the journal', rule: 'state-missing', make: (ls, s) => ({state: {...s, journalHead: 'ab'.repeat(32)}, line: ls.length + 1})},
  {name: 'a state without a hash while the journal has a chain', rule: 'state-headless', make: (_ls, s) => { const {journalHead: _h, ...bare} = s; return {state: bare, line: 2} }},
]
for (const c of CASES) {
  test(`J5 verifyJournal reports ${c.name} with its first bad line`, () => {
    const d = history()
    assert.equal(chain(d).status, 'ok')
    const m = c.make(rawLines(d), stateOf(d))
    if (m.lines) setLines(d, m.lines)
    if (m.state) writeFileSync(statePath(d), JSON.stringify(m.state))
    const v = chain(d)
    assert.equal(v.status, 'broken', JSON.stringify(v))
    assert.equal(v.firstBadLine, m.line, JSON.stringify(v.problems))
    const first = v.problems.find((p) => p.line === m.line)!
    assert.equal(first.rule, c.rule, JSON.stringify(v.problems))
    assert.match(first.detail, /\S/)
    assert.equal(v.problemCount, v.problems.length)
    assert.deepEqual(S.readJournalChain(findRepo(d)), v, 'readJournalChain reads the same files')
  })
}

test('J5 one break is one report: a single changed, removed or forged line does not flag the lines after it', () => {
  for (const name of ['a changed entry', 'an entry removed from the middle', 'an entry without the chain in the middle', 'two entries in swapped order']) {
    const d = history()
    const m = CASES.find((c) => c.name === name)!.make(rawLines(d), stateOf(d))
    setLines(d, m.lines!)
    const v = chain(d)
    // a swap breaks the link of both moved entries and of the one after them, and the moved call start names a head that comes after it
    assert.ok(v.problemCount <= (name.includes('swapped') ? 4 : 1), `${name}: ${JSON.stringify(rules(v))}`)
    assert.equal(Math.min(...v.problems.map((p) => p.line)), m.line, name)
  }
})

test('J5 a state.json replaced by an older copy is reported with the line of the first call it does not know', () => {
  const d = repo()
  read(d)
  const older = readFileSync(statePath(d), 'utf8'), olderLines = rawLines(d).length
  read(d); read(d)
  writeFileSync(statePath(d), older)
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  // the call after the copied state is one unfinished call for the verifier; the call after that one saw a newer head
  const calls = entries(d).map((e, i) => ({line: i + 1, e})).filter(({e, line}) => 'stateHead' in e && line > olderLines)
  assert.equal(calls.length, 2)
  assert.equal(v.firstBadLine, calls[1].line)
  assert.equal(v.problems[0].rule, 'state-rollback')
  // the next call records the old head it found: the journal keeps the evidence after the state has caught up
  read(d)
  const w = chain(d)
  assert.equal(stateOf(d).journalHead, entries(d).at(-1)!.hash)
  assert.equal(w.status, 'broken', JSON.stringify(w))
  assert.equal(w.problems[0].rule, 'state-rollback')
  assert.deepEqual(rules(w), [`state-rollback@${rawLines(d).length}`], 'the call that found the old head')
})

test('J5 a call start that names a head no longer in the journal is reported, also when every link after the removed entry was recomputed', () => {
  const d = history()
  const es = entries(d)
  // the third entry ends the second read; the call after it recorded its hash as the head it found. A forger removes
  // it and recomputes every later hash and every later mention of one, but cannot make that call name another head
  // without changing what it recorded.
  const removed = es[2].hash
  assert.equal(es[3].stateHead, removed)
  const renamed = new Map<string, string>()
  let prev = es[1].hash
  const forged = es.filter((_, i) => i !== 2).map((e, i) => {
    if (i < 2) return e
    const {hash, prevHash: _p, ...body} = e
    if (typeof body.stateHead === 'string' && renamed.has(body.stateHead)) body.stateHead = renamed.get(body.stateHead)
    const line = JSON.parse(sealed(body, prev))
    renamed.set(hash, line.hash); prev = line.hash
    return line
  })
  setLines(d, forged.map((e) => JSON.stringify(e)))
  writeFileSync(statePath(d), JSON.stringify({...stateOf(d), journalHead: prev}))
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  assert.deepEqual(rules(v), ['state-missing@3'])
  assert.match(v.problems[0].detail, new RegExp(removed.slice(0, 16)))
})

test('J5 the list of problems is capped, the count is not', () => {
  const d = history()
  const forged = Array.from({length: 500}, (_, i) => JSON.stringify({ts: 't', source: 'x:forged', i}))
  appendFileSync(logPath(d), forged.map((l) => l + '\n').join(''))
  const v = chain(d)
  assert.equal(v.status, 'broken')
  assert.equal(v.problemCount, 500)
  assert.ok(v.problems.length <= 20, `${v.problems.length} listed`)
  assert.equal(v.firstBadLine, rawLines(d).length - 499)
})

test('J5 doctor and attest: a healthy journal is OK with the head and the entry count', async () => {
  const d = history()
  const es = entries(d)
  const doc = JSON.parse((await doctor({repo: d, json: true})).msg) as {checks: {status: string; name: string; detail: string}[]}
  const line = doc.checks.filter((c) => c.name === 'journal chain')
  assert.equal(line.length, 1, JSON.stringify(doc.checks.map((c) => c.name)))
  assert.equal(line[0].status, 'OK', line[0].detail)
  assert.ok(line[0].detail.includes(`${es.length} chained entr`), line[0].detail)
  assert.ok(line[0].detail.includes(es.at(-1)!.hash.slice(0, 16)), line[0].detail)
  const a = attestation(d) as Entry
  assert.deepEqual({head: a.log.chain.head, entries: a.log.chain.entries, status: a.log.chain.status, firstBadLine: a.log.chain.firstBadLine},
    {head: es.at(-1)!.hash, entries: es.length, status: 'ok', firstBadLine: null})
  assert.deepEqual([a.log.chain.ok, a.log.chain.starts, a.log.chain.afterStateHead, a.log.chain.recovered], [true, [1], 0, {tornLines: 0, stateBehind: 0}])
  assert.ok(line[0].detail.endsWith('; state.json names that head'), line[0].detail)
  const check = a.checks.find((c: Entry) => c.name === 'journal chain')
  assert.equal(check.ok, true, check.detail)
  assert.equal(a.consistent, true)
  assert.equal(attest({repo: d}).code, 0)
  const md = attest({repo: d, format: 'md'}).msg
  assert.match(md, new RegExp(`\\| Journal chain \\| .*${es.at(-1)!.hash}.*${es.length} chained`))
  assert.match(md, /- \[x\] journal chain: /)
})

const DOCTOR = ['a changed entry', 'a truncated end (the last entry removed)', 'a state hash that is not in the journal']
test('J5 doctor and attest: every manipulation is a FAIL with the first bad line; attest exits 1', async () => {
  for (const name of ['a changed entry', 'an entry removed from the middle', 'a truncated end (the last entry removed)', 'an entry appended without the chain',
    'two entries in swapped order', 'a state hash that is not in the journal']) {
    const d = history()
    const c = CASES.find((x) => x.name === name)!
    const m = c.make(rawLines(d), stateOf(d))
    if (m.lines) setLines(d, m.lines)
    if (m.state) writeFileSync(statePath(d), JSON.stringify(m.state))
    // doctor prints the text attest puts into its check; the command itself is run for three of the cases (it is slow)
    const text = chainDetail(chain(d))
    assert.ok(text.includes(`the first at line ${m.line} (${c.rule})`), `${name}: ${text}`)
    if (DOCTOR.includes(name)) {
      const out = await doctor({repo: d})
      const line = out.msg.split('\n').find((l) => l.includes('journal chain'))!
      assert.equal(line, `[FAIL] ${'journal chain'.padEnd(18)} ${text}`, name)
      assert.equal(out.code, 1, name)
    }
    const a = attestation(d) as Entry
    assert.equal(a.log.chain.status, 'broken', name)
    assert.equal(a.log.chain.firstBadLine, m.line, name)
    assert.equal(a.log.chain.problems[0].rule, c.rule, name)
    const check = a.checks.find((x: Entry) => x.name === 'journal chain')
    assert.equal(check.ok, false, name)
    assert.ok(check.detail.includes(`line ${m.line}`), `${name}: ${check.detail}`)
    assert.equal(attest({repo: d}).code, 1, `${name}: attest exits 1`)
    assert.match(attest({repo: d, format: 'md'}).msg, /- \[ \] journal chain: /, name)
  }
})

// ---------------------------------------------------------------- J3 entries before the chain
const LEGACY = [
  '{"ts":"2026-01-01T00:00:00.000Z","source":"human:init","version":"1.2.2"}', // 1.2.x: no kernelVersion
  '{"ts":"2026-01-01T00:00:01.000Z","source":"hook-timing","exit":0}',
  '{"ts":"2026-06-01T00:00:00.000Z","kernelVersion":3,"source":"hook-timing","exit":0}', // kernel version 3 before the chain
]
const unchained = (l: string) => { const {prevHash: _p, hash: _h, stateHead: _s, chainStart: _c, ...e} = JSON.parse(l); return JSON.stringify(e) }
/** A repository as a build from before the chain left it: entries of 1.2.x and of kernel version 3 without hashes in
 *  the journal, no head in the state. */
function oldBuild() {
  const d = repo()
  read(d)
  setLines(d, [...LEGACY.slice(0, 2), ...rawLines(d).map(unchained)])
  const {journalHead: _head, ...bare} = stateOf(d)
  writeFileSync(statePath(d), JSON.stringify(bare))
  return d
}
test('J3 entries without hashes before the first chained entry are accepted: of 1.2.x and of kernel version 3', () => {
  const d = oldBuild()
  const before = rawLines(d).length
  assert.equal(chain(d).status, 'none')
  read(d); read(d)
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v.problems))
  assert.equal(v.entries, rawLines(d).length - before)
  assert.equal(v.firstLine, before + 1)
  // the same entry after the chain has started is a break
  const now = rawLines(d)
  setLines(d, [...now.slice(0, before + 1), LEGACY[2], ...now.slice(before + 1)])
  const w = chain(d)
  assert.equal(w.status, 'broken')
  assert.deepEqual(rules(w), [`unchained@${before + 2}`])
})

test('J3 a journal and a state written before the chain existed: the next entry starts the chain and binds the lines before it', () => {
  const d = oldBuild(), r = findRepo(d)
  const old = rawLines(d), before = old.length
  assert.equal(chain(d).status, 'none')
  assert.equal(S.readJournalChain(r).entries, 0)
  read(d)
  const es = entries(d)
  const first = es[before]
  assert.equal(first.prevHash, ZERO)
  assert.equal(first.stateHead, null)
  assert.deepEqual(first.chainStart, {previousHead: null, lines: before, sha256: linesSha(old)})
  assert.equal(stateOf(d).journalHead, es.at(-1)!.hash)
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v.problems))
  assert.equal(v.firstLine, before + 1)
  assert.equal(v.entries, es.length - before)
  assert.deepEqual(v.starts, [before + 1])
})

// ---------------------------------------------------------------- J6 human operations
test('J6 approve-tests, approve-shell, clear-secret, resume and upgrade append to the chain', () => {
  const d = history()
  for (const [cmd, o] of [['approve-tests', {}], ['approve-shell', {}], ['clear-secret', {reason: 'a fixture'}], ['resume', {extra: '5'}], ['upgrade', {}]] as [string, Opt][]) {
    const head = entries(d).at(-1)!.hash
    const out = cmd === 'upgrade' ? upgrade(opts({repo: d})) : human(cmd, opts({repo: d, ...o}))
    assert.equal(out.code, 0, `${cmd}: ${out.msg}`)
    const e = entries(d).at(-1)!
    assert.equal(e.source, `human:${cmd}`)
    assert.equal(e.prevHash, head, `${cmd} links to the entry before it`)
    assert.equal(e.stateHead, head, `${cmd} is the first entry of its call`)
    assert.equal('chainStart' in e, false, cmd)
  }
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v.problems))
  assert.equal(v.entries, entries(d).length)
})

for (const op of ['reset', 'init --force']) {
  test(`J6 ${op} starts a new chain with an entry that names the head before it and binds the lines before it`, () => {
    const d = history()
    const before = rawLines(d), head = entries(d).at(-1)!.hash
    if (op === 'reset') assert.equal(human('reset', opts({repo: d})).code, 0)
    else initIn(d, {force: ''})
    const es = entries(d)
    const e = es[before.length]
    assert.equal(e.source, op === 'reset' ? 'human:reset' : 'human:init')
    assert.equal(e.prevHash, ZERO)
    assert.equal(e.stateHead, head)
    assert.deepEqual(e.chainStart, {previousHead: head, lines: before.length, sha256: linesSha(before)})
    assert.deepEqual(rawLines(d).slice(0, before.length), before, 'the lines before it are kept')
    read(d)
    const v = chain(d)
    assert.equal(v.status, 'ok', JSON.stringify(v.problems))
    assert.equal(v.entries, entries(d).length)
    assert.equal(v.head, stateOf(d).journalHead)
    // a line before the new chain changed afterwards: the entry itself and the record of the start both report it
    const ls = rawLines(d)
    setLines(d, ls.map((l, i) => (i === 2 ? swapField(l) : l)))
    const w = chain(d)
    assert.equal(w.status, 'broken')
    assert.equal(w.firstBadLine, 3)
    assert.deepEqual(rules(w), ['changed@3', `start@${before.length + 1}`])
    // a line before the new chain removed afterwards
    setLines(d, ls.filter((_, i) => i !== before.length - 1))
    const x = chain(d)
    assert.equal(x.status, 'broken')
    assert.deepEqual(rules(x), [`start@${before.length}`, `state-missing@${before.length}`], 'the record of the start and the head the command found')
  })
}

test('J6 reset repairs a broken chain: the problems before it are history, later ones are reported again', () => {
  const d = history()
  const ls = rawLines(d)
  setLines(d, ls.filter((_, i) => i !== 3))
  assert.equal(chain(d).status, 'broken')
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v))
  assert.match(v.notes.join('\n'), /1 problem.*before line \d+.*line 4/)
  read(d)
  assert.equal(chain(d).status, 'ok')
  appendFileSync(logPath(d), '{"source":"x:forged"}\n')
  const w = chain(d)
  assert.equal(w.status, 'broken')
  assert.deepEqual(rules(w), [`unchained@${rawLines(d).length}`])
})

test('J6 reset after a journal was emptied or state.json lost: a new chain, and the record names what was there', () => {
  // the journal emptied: the state still names a head
  const d = history()
  const head = stateOf(d).journalHead
  writeFileSync(logPath(d), '')
  assert.equal(chain(d).status, 'broken')
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const e = entries(d)[0]
  assert.deepEqual(e.chainStart, {previousHead: head, lines: 0, sha256: createHash('sha256').update('').digest('hex'), found: {problems: 1, firstLine: 1, rules: ['state-missing']}})
  assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d)))
  // state.json damaged: the journal still has its chain
  const d2 = history()
  const last = entries(d2).at(-1)!.hash, count = rawLines(d2).length
  writeFileSync(statePath(d2), '{"version": 3, "kern')
  assert.equal(human('reset', opts({repo: d2})).code, 0)
  const e2 = entries(d2)[count]
  assert.equal(e2.stateHead, last, 'the head of the state.json the reset wrote before its entry: the last entry of the journal')
  assert.equal(e2.chainStart.previousHead, last)
  assert.equal(e2.prevHash, ZERO)
  read(d2)
  assert.equal(chain(d2).status, 'ok', JSON.stringify(chain(d2)))
})

test('J6 upgrade from a state of kernel version 2 starts a new chain; reset of such a state too', () => {
  for (const op of ['upgrade', 'reset']) {
    const d = history()
    const cur = stateOf(d), head = entries(d).at(-1)!.hash, count = rawLines(d).length
    const scalars = {treeRev: 4, buildOkRev: 4, testsOkRev: 4, testsTainted: 0, secretTainted: 0, shellToken: 0, buildFails: 0, testFails: 0, spent: 7,
      capNow: 120, halted: 0, decision: 0, commitExecuted: 0, gRev: 4, gBuildOk: 1, gTestsOk: 1, gMaxSusp: 3, gMaxAppr: 3, gBuildFails: 0, gTestFails: 0}
    writeFileSync(statePath(d), JSON.stringify({version: 2, kernel: {scalars, maps: {}}, snapshot: cur.snapshot, params: cur.params}))
    const out = op === 'upgrade' ? upgrade(opts({repo: d})) : human('reset', opts({repo: d}))
    assert.equal(out.code, 0, out.msg)
    const e = entries(d)[count]
    assert.equal(e.source, `human:${op}`)
    assert.equal(e.fromKernelVersion, 2)
    assert.equal(e.prevHash, ZERO)
    assert.equal(e.stateHead, head, 'the head of the state.json the command wrote before its entry')
    assert.equal(e.chainStart.previousHead, head)
    assert.equal(stateOf(d).journalHead, entries(d).at(-1)!.hash)
    read(d)
    assert.equal(chain(d).status, 'ok', `${op}: ${JSON.stringify(chain(d))}`)
  }
})

// ---------------------------------------------------------------- file forms
test('file forms: a missing or empty journal, no final newline, CRLF lines and empty lines', () => {
  // missing and empty: nothing to verify; with a state that names no head this is no problem
  assert.deepEqual([S.verifyJournal('', null).status, S.verifyJournal('', undefined).status, S.verifyJournal('\n\n', null).status], ['none', 'none', 'none'])
  assert.equal(S.verifyJournal('', 'a'.repeat(64)).status, 'broken')
  const d0 = join(TMP, 'bare'); mkdirSync(d0, {recursive: true}); g(d0, 'init', '-q')
  const r0 = findRepo(d0)
  assert.equal(S.readJournalChain(r0).status, 'none')
  mkdirSync(r0.stateDir, {recursive: true})
  S.appendEvent(r0, {source: 'x', n: 1}); S.appendEvent(r0, {source: 'x', n: 2})
  assert.equal(existsSync(join(r0.stateDir, 'state.json')), false, 'appendEvent never creates state.json')
  const e0 = Store.readEvents(r0).events as Entry[]
  assert.deepEqual([e0[0].prevHash, e0[1].prevHash], [ZERO, e0[0].hash])
  assert.equal(S.readJournalChain(r0).status, 'ok')

  // no final newline after a complete entry: the next entry starts its own line and links to it
  const d = history()
  const text = readFileSync(logPath(d), 'utf8')
  writeFileSync(logPath(d), text.slice(0, -1))
  assert.equal(chain(d).status, 'ok')
  read(d)
  assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d).problems))
  assert.equal(entries(d).length, text.split('\n').filter(Boolean).length + 1, 'the entry before it is still a line of its own')

  // empty lines: the same entries, the same hashes, the line numbers of the file
  const ls = rawLines(d)
  writeFileSync(logPath(d), '\n' + ls.join('\n\n\n') + '\n\n')
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v.problems))
  assert.deepEqual([v.entries, v.firstLine, v.head], [ls.length, 2, JSON.parse(ls.at(-1)!).hash])
  // CRLF line ends: every line was rewritten, so every entry is reported; the entries and their links are still read,
  // and the next entry continues the chain
  writeFileSync(logPath(d), ls.join('\r\n') + '\r\n')
  const crlf = chain(d)
  assert.equal(crlf.status, 'broken')
  assert.deepEqual([crlf.entries, crlf.head, crlf.firstBadLine, crlf.problemCount], [ls.length, JSON.parse(ls.at(-1)!).hash, 1, ls.length])
  assert.deepEqual([...new Set(crlf.problems.map((p) => p.rule))], ['changed'])
  read(d)
  const w = chain(d)
  assert.equal(w.problemCount, ls.length, 'the new entry adds no problem')
  assert.equal(w.entries, entries(d).length)
  assert.equal(entries(d)[ls.length].prevHash, JSON.parse(ls.at(-1)!).hash)
})

test('file forms: a journal that is only a torn line: the next entry starts the chain on a line of its own', () => {
  const d = join(TMP, 'torn-only'); mkdirSync(d, {recursive: true}); g(d, 'init', '-q')
  const r = findRepo(d), f = join(r.stateDir, 'events.jsonl')
  mkdirSync(r.stateDir, {recursive: true})
  writeFileSync(f, '{"ts":"2026-01-01T00:00:00.000Z","source":"hu')
  const torn = S.readJournalChain(r)
  assert.deepEqual([torn.status, torn.entries, torn.crash.length], ['crash', 0, 1])
  S.appendEvent(r, {source: 'x', n: 1})
  const ls = readFileSync(f, 'utf8').split('\n').filter(Boolean)
  assert.equal(ls.length, 2, 'the torn line stays a line of its own')
  assert.equal(JSON.parse(ls[1]).prevHash, ZERO)
  const c = S.readJournalChain(r)
  assert.deepEqual([c.status, c.entries, c.firstLine], ['ok', 1, 2])
})

test('file forms: reset binds the lines before it as the verifier counts them (CRLF, empty lines, a torn line)', () => {
  const d = history()
  const ls = rawLines(d)
  writeFileSync(logPath(d), ls.join('\r\n') + '\r\n\n{"torn": ')
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const e = entries(d).find((x) => x.source === 'human:reset')!
  assert.equal(e.chainStart.lines, ls.length + 1)
  assert.equal(e.chainStart.sha256, createHash('sha256').update(ls.map((l) => l + '\r\n').join('') + '{"torn": \n').digest('hex'), 'the lines as they are in the file')
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v))
  assert.match(v.notes.join('\n'), new RegExp(`${ls.length} problem\\(s\\) before line ${ls.length + 3} predate the new chain`))
})

// ---------------------------------------------------------------- findings of the design review (U1 to U9)
const chainedOf = (d: string) => entries(d).filter((e) => HEX.test(e.hash ?? '') && HEX.test(e.prevHash ?? ''))
/** No second branch: no two chained entries link to the same entry (a new chain record links to zeros). */
function assertNoFork(d: string, what: string) {
  const links = chainedOf(d).filter((e) => !e.chainStart).map((e) => e.prevHash)
  assert.equal(new Set(links).size, links.length, `${what}: two entries link to the same entry`)
}
/** One call that appends `entry` and whose process ends before the head is saved: state.json stays as it was. */
function unfinishedCall(d: string, entry: Entry) {
  const r = findRepo(d), behind = readFileSync(statePath(d))
  Store.withLock(r, () => S.appendEvent(r, entry))
  writeFileSync(statePath(d), behind)
}

const TORN = '{"ts":"2026-01-01T00:00:00.000Z","kernelVersion":3,"source":"ho'
const OLD_BUILD = (count: number) => Array.from({length: count}, (_, i) => JSON.stringify({ts: '2026-01-01T00:00:00.000Z', kernelVersion: 3, source: 'hook-timing', event: 'PreToolUse', tool: 'Read', exit: 0, i, pad: 'x'.repeat(80)}) + '\n').join('')
const ENDS: {name: string; make: (d: string) => void; whole: boolean}[] = [
  {name: 'an entry over 4 KiB and a short torn line', whole: true, make: (d) => { unfinishedCall(d, {source: 'x:big', pad: 'x'.repeat(6000)}); appendFileSync(logPath(d), TORN) }},
  {name: 'more than 4 KiB of lines without the chain', whole: false, make: (d) => { unfinishedCall(d, {source: 'x:small'}); appendFileSync(logPath(d), OLD_BUILD(60)) }},
  {name: 'an entry over 1 MiB and a torn line', whole: true, make: (d) => { unfinishedCall(d, {source: 'x:huge', pad: 'x'.repeat((1 << 20) + 5000)}); appendFileSync(logPath(d), TORN) }},
  {name: 'an entry over 1 MiB as the last line', whole: true, make: (d) => unfinishedCall(d, {source: 'x:huge', pad: 'x'.repeat((1 << 20) + 5000)})},
]
for (const end of ENDS) {
  test(`U1 a state behind the journal and ${end.name}: the next entry links to the last chained entry, not to the head state.json names`, () => {
    const d = history()
    const stateHead = stateOf(d).journalHead
    end.make(d)
    const last = chainedOf(d).at(-1)!
    assert.notEqual(last.hash, stateHead, 'state.json is behind the journal')
    const count = chainedOf(d).length
    read(d)
    const first = chainedOf(d)[count]
    assert.equal(first.stateHead, stateHead, 'the call found the old head in state.json')
    assert.equal(first.prevHash, last.hash, 'and linked to the last chained entry of the file')
    assertNoFork(d, end.name)
    const v = chain(d)
    if (end.whole) assert.equal(v.status, 'ok', JSON.stringify(v.problems))
    else assert.deepEqual([...new Set(v.problems.map((p) => p.rule))], ['unchained'], JSON.stringify(v.problems.slice(0, 3)))
    assert.equal(stateOf(d).journalHead, chainedOf(d).at(-1)!.hash)
  })
}

test('U2 a new chain record written by hand does not clear a removal before it: the removed entry stays reported with its line; `stopbar reset` clears it', () => {
  const d = history()
  const ls = rawLines(d), state = stateOf(d)
  const cut = ls.filter((_, i) => i !== 3)
  // the forger removes an entry, appends a reset record that binds the changed lines, and leaves state.json alone
  const record = sealed({ts: '2026-01-01T00:00:00.000Z', kernelVersion: 3, source: 'human:reset', stateHead: state.journalHead,
    chainStart: {previousHead: JSON.parse(cut.at(-1)!).hash, lines: cut.length, sha256: linesSha(cut)}}, ZERO)
  setLines(d, [...cut, record])
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  assert.equal(v.firstBadLine, 4)
  assert.deepEqual(rules(v), ['link@4'])
  assert.match(v.notes.join('\n'), new RegExp(`the new chain record of line ${cut.length + 1} \\(human:reset\\) does not clear the 1 problem`))
  assert.deepEqual(v.starts, [1, cut.length + 1], 'the lines where a chain starts')
  // the next call finds state.json naming an entry before the record, and says so in its first entry: still reported
  read(d)
  const w = chain(d)
  assert.equal(w.status, 'broken', JSON.stringify(w))
  assert.deepEqual(rules(w), ['link@4'])
  assert.equal(attest({repo: d}).code, 1)
  assert.deepEqual((attestation(d) as Entry).log.chain.starts, [1, cut.length + 1])
  // a forged call start that claims the state named the record: state.json and the next call say otherwise
  const d2 = history()
  const claim = sealed({ts: '2026-01-01T00:00:01.000Z', kernelVersion: 3, source: 'hook-timing', stateHead: JSON.parse(record).hash}, JSON.parse(record).hash)
  setLines(d2, [...cut, record, claim])
  const x = chain(d2)
  assert.equal(x.status, 'broken', JSON.stringify(x))
  assert.equal(x.problems[0].rule, 'state-rollback')
  // the reset of a human writes state.json too: the removal becomes history, with its line in a note
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const y = chain(d)
  assert.equal(y.status, 'ok', JSON.stringify(y))
  assert.match(y.notes.join('\n'), /1 problem\(s\) before line \d+ predate the new chain that human:reset started there \(first at line 4\)/)
  assert.equal(y.starts.length, 3)
  read(d)
  assert.equal(chain(d).status, 'ok')
  // a record in line 1 that claims lines before it
  const first = sealed({ts: '2026-01-01T00:00:00.000Z', kernelVersion: 3, source: 'human:reset', stateHead: null, chainStart: {previousHead: 'ab'.repeat(32), lines: 3, sha256: linesSha(ls.slice(0, 3))}}, ZERO)
  const z = S.verifyJournal(first + '\n', undefined)
  assert.equal(z.status, 'broken')
  assert.deepEqual(rules(z), ['start@1'])
})

test('U3 state.json put back by one call reads as an unfinished call, with the count of entries after its head (the known limit); by two calls it is reported', () => {
  const d = repo()
  read(d)
  const two = readFileSync(statePath(d))
  read(d)
  const one = readFileSync(statePath(d))
  read(d)
  writeFileSync(statePath(d), one)
  const v = chain(d)
  assert.equal(v.status, 'crash', JSON.stringify(v))
  assert.equal(v.afterStateHead, 1)
  assert.match(chainDetail(v), /; 1 entry after the head state\.json names/)
  assert.equal((attestation(d) as Entry).log.chain.afterStateHead, 1)
  writeFileSync(statePath(d), two)
  const w = chain(d)
  assert.equal(w.status, 'broken', JSON.stringify(w))
  assert.deepEqual(rules(w), [`state-rollback@${rawLines(d).length}`])
  assert.equal(w.afterStateHead, 2)
})

test('U6 a crash leaves a warning only until the next write: then the chain is OK and attest counts what was taken in', () => {
  const d = history()
  unfinishedCall(d, {source: 'x:unfinished'})
  appendFileSync(logPath(d), TORN)
  const v = chain(d)
  assert.equal(v.status, 'crash')
  assert.equal(v.crash.length, 2, JSON.stringify(v.crash))
  assert.deepEqual([v.afterStateHead, v.recovered], [1, {tornLines: 0, stateBehind: 0}])
  read(d)
  const w = chain(d)
  assert.equal(w.status, 'ok', JSON.stringify(w))
  assert.deepEqual([w.afterStateHead, w.recovered, w.crash], [0, {tornLines: 1, stateBehind: 1}, []])
  assert.match(chainDetail(w), /state\.json names that head; taken in after earlier crashes: 1 torn line\(s\), 1 call\(s\) that began with state\.json behind the journal$/)
  const a = attestation(d) as Entry
  assert.deepEqual([a.log.chain.ok, a.log.chain.status, a.log.chain.recovered], [true, 'ok', {tornLines: 1, stateBehind: 1}])
  assert.equal(a.checks.find((c: Entry) => c.name === 'journal chain').ok, true)
  assert.equal(attest({repo: d}).code, 0)
})

test('U7 a line that is not the text the writer gives for its entry is a changed entry, though its hash matches', () => {
  const FORMS: [string, (l: string) => string][] = [
    ['a duplicate key earlier in the line', (l) => l.replace('{', '{"source":"x:hidden",')],
    ['white space', (l) => l.replace('{', '{ ')],
    ['another key order', (l) => { const {ts, ...rest} = JSON.parse(l); return JSON.stringify({...rest, ts}) }],
    ['a number spelled 3.0', (l) => l.replace('"kernelVersion":3', '"kernelVersion":3.0')],
    ['a character spelled as an escape', (l) => l.replace('"ts":"2', '"ts":"\\u0032')],
    ['a carriage return', (l) => l + '\r'],
  ]
  for (const [name, form] of FORMS) {
    const d = history()
    const ls = rawLines(d)
    const line = form(ls[2])
    assert.notEqual(line, ls[2], name)
    const e = JSON.parse(line)
    assert.deepEqual(e, JSON.parse(ls[2]), `${name}: the same value after JSON.parse`)
    assert.equal(S.journalHash(e.prevHash, e), e.hash, `${name}: the hash alone does not see it`)
    writeFileSync(logPath(d), ls.map((l, i) => (i === 2 ? line : l) + '\n').join(''))
    const v = chain(d)
    assert.equal(v.status, 'broken', name)
    assert.deepEqual(rules(v), ['changed@3'], name)
    assert.match(v.problems[0].detail, /not the text Stopbar writes for this entry/, name)
  }
})

test('U7 the writer and the verifier agree on -0, undefined, a lone surrogate, keys beyond the BMP and a key named __proto__', () => {
  const d = repo(), r = findRepo(d)
  const count = entries(d).length
  const own = JSON.parse('{"source":"x:proto","__proto__":{"polluted":true},"hash":"mine","b":1}')
  assert.ok(Object.hasOwn(own, '__proto__'))
  Store.withLock(r, () => {
    S.appendEvent(r, {source: 'x:forms', zero: -0, lone: 'a\ud800b', pair: '😀', keys: {'～': 1, '😀': 2, a: 3, B: 4, 10: 5, 9: 6}, undef: undefined, nested: {u: undefined, arr: [undefined, -0]}})
    S.appendEvent(r, own)
  })
  const [forms, proto] = entries(d).slice(count)
  assert.deepEqual([forms.zero, forms.lone, 'undef' in forms, forms.nested], [0, 'a\ud800b', false, {arr: [null, 0]}])
  assert.ok(Object.hasOwn(proto, '__proto__'), 'a key named __proto__ is a key like any other')
  assert.deepEqual(proto.shadowed, {hash: 'mine'})
  assert.equal(({} as Entry).polluted, undefined)
  for (const e of [forms, proto]) assert.equal(e.hash, refHash(e), 'the hash of the reference, which sorts keys by code unit')
  // keys in UTF-16 code unit order: the surrogates of U+1F600 (d83d) sort before U+FF5E, digits before letters
  assert.equal(S.canonicalJson({'～': 1, '😀': 2, a: 3, B: 4}), '{"B":4,"a":3,"😀":2,"～":1}')
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v.problems))
  assert.equal(v.entries, count + 2)
})

test('U8 entries of an older build after the chain began: reported with their line and the name of the situation, the next entry does not fork, reset is the way out', () => {
  const d = history()
  const count = rawLines(d).length, head = stateOf(d).journalHead
  // what a build from before the chain does: it keeps the field journalHead of state.json as it found it and appends
  // entries without prevHash and hash
  appendFileSync(logPath(d), OLD_BUILD(60))
  const v = chain(d)
  assert.equal(v.status, 'broken')
  assert.deepEqual([v.firstBadLine, v.problemCount, v.problems[0].rule], [count + 1, 60, 'unchained'])
  assert.match(v.problems[0].detail, /an entry of an older build after the chain began .*A human runs `stopbar reset`: it starts a new chain and keeps these lines as evidence$/)
  assert.doesNotMatch(v.problems[0].detail, /stopbar upgrade/, 'upgrade does not clear this state')
  assert.match(chainDetail(v), new RegExp(`the first at line ${count + 1} \\(unchained\\): .*older build after the chain began`))
  read(d)
  assert.equal(chainedOf(d).at(-1)!.prevHash, head, 'the next entry links to the last chained entry, before the lines of the older build')
  assertNoFork(d, 'after the lines of an older build')
  assert.equal(chain(d).status, 'broken', 'the lines stay reported')
  assert.equal(human('reset', opts({repo: d})).code, 0)
  const w = chain(d)
  assert.equal(w.status, 'ok', JSON.stringify(w))
  assert.match(w.notes.join('\n'), /60 problem\(s\) before line \d+ predate the new chain/)
})

test('U9 attest: log.chain.ok goes with the exit code, also where `consistent` is true; two runs over the same files give the same bytes', () => {
  const d = history()
  for (const format of ['json', 'md']) assert.equal(attest({repo: d, format}).msg, attest({repo: d, format}).msg, format)
  const a = JSON.parse(attest({repo: d}).msg)
  assert.deepEqual([a.consistent, a.log.chain.ok, a.log.chain.starts, a.log.chain.afterStateHead, attest({repo: d}).code], [true, true, [1], 0, 0])
  const ls = rawLines(d)
  setLines(d, ls.map((l, i) => (i === 2 ? l.replace('{', '{ ') : l)))
  const one = attest({repo: d}), two = attest({repo: d})
  assert.equal(one.msg, two.msg)
  const b = JSON.parse(one.msg)
  assert.deepEqual([b.consistent, b.log.chain.ok, b.log.chain.firstBadLine, one.code], [true, false, 3, 1])
})

// ---------------------------------------------------------------- findings of the two reviews of the first freeze (O-41)
const stateDirOf = (d: string) => join(d, '.git', 'stopbar')
const FS = fs as unknown as Record<'readSync' | 'readFileSync' | 'writeSync' | 'openSync' | 'closeSync', (...a: any[]) => any>
/** Runs `f` with functions of node:fs replaced, also for the modules that imported them by name. */
function withFs<T>(patch: Partial<typeof FS>, f: () => T): T {
  const orig = Object.fromEntries(Object.keys(patch).map((k) => [k, FS[k as keyof typeof FS]]))
  Object.assign(FS, patch); syncBuiltinESMExports()
  try { return f() } finally { Object.assign(FS, orig); syncBuiltinESMExports() }
}
/** Runs `f` with other read sizes and another patience of readJournalChain. */
function withIo<T>(io: Partial<typeof S.JOURNAL_IO>, f: () => T): T {
  const was = {...S.JOURNAL_IO}
  Object.assign(S.JOURNAL_IO, io)
  try { return f() } finally { Object.assign(S.JOURNAL_IO, was) }
}
const doctorLine = async (d: string) => (await doctor({repo: d})).msg.split('\n').find((l) => l.includes('journal chain'))!
/** The state of `d` as Stopbar 1.2.x wrote it (kernel version 2), with the kernel fields the state has now. */
function asV2(d: string) {
  const cur = stateOf(d)
  const {suspRev: _s, gSuspRev: _g, ...scalars} = cur.kernel.scalars
  writeFileSync(statePath(d), JSON.stringify({version: 2, kernel: {scalars: {...scalars, gMaxSusp: 0}, maps: cur.kernel.maps}, snapshot: cur.snapshot, params: cur.params}))
}

test('B1 the last entry, the one state.json names, changed in place is a changed entry; the entry before it removed is a broken link at the last entry', () => {
  const d = history()
  const ls = rawLines(d), n = ls.length
  assert.equal(JSON.parse(ls[n - 1]).hash, stateOf(d).journalHead, 'state.json names the last entry')
  setLines(d, ls.map((l, i) => (i === n - 1 ? swapField(l) : l)))
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  assert.deepEqual(rules(v), [`changed@${n}`])
  setLines(d, ls.filter((_, i) => i !== n - 2))
  const w = chain(d)
  assert.equal(w.status, 'broken', JSON.stringify(w))
  assert.equal(w.firstBadLine, n - 1)
  assert.ok(rules(w).includes(`link@${n - 1}`), JSON.stringify(rules(w)))
})

test('B2 a new chain record changed after it was written starts no chain: it is reported, and so is the problem before it', () => {
  const d = history()
  setLines(d, rawLines(d).map((l, i) => (i === 1 ? swapField(l) : l)))
  assert.deepEqual(rules(chain(d)), ['changed@2'])
  assert.equal(human('reset', opts({repo: d})).code, 0)
  assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d)))
  const now = rawLines(d), at = now.findIndex((l) => JSON.parse(l).source === 'human:reset')
  setLines(d, now.map((l, i) => (i === at ? swapField(l) : l)))
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  assert.deepEqual(rules(v), ['changed@2', `changed@${at + 1}`], 'the line the reset had covered, and the record')
  read(d)
  assert.deepEqual(rules(chain(d)), ['changed@2', `changed@${at + 1}`], 'after the next call')
})

test('B3 journalHead taken out of state.json: the next call records that it found none, and is reported as state-headless', () => {
  const d = history()
  const {journalHead: _h, ...bare} = stateOf(d)
  writeFileSync(statePath(d), JSON.stringify(bare))
  const n = rawLines(d).length
  read(d)
  assert.equal(entries(d)[n].stateHead, null, 'the call found no head')
  assert.equal(entries(d)[n].prevHash, entries(d)[n - 1].hash, 'and continued the chain')
  assert.equal(stateOf(d).journalHead, entries(d).at(-1)!.hash, 'state.json names a head again')
  const v = chain(d)
  assert.equal(v.status, 'broken', JSON.stringify(v))
  assert.deepEqual(rules(v), [`state-headless@${n + 1}`])
})

for (const op of ['reset', 'init --force']) {
  test(`B4 ${op} with state.json one call behind the journal: the new chain record names the head of the journal, not the head of the state`, () => {
    const d = history()
    const stateHead = stateOf(d).journalHead
    unfinishedCall(d, {source: 'x:unfinished'})
    const last = entries(d).at(-1)!.hash, n = rawLines(d).length
    assert.notEqual(last, stateHead)
    assert.equal(chain(d).status, 'crash')
    if (op === 'reset') assert.equal(human('reset', opts({repo: d})).code, 0)
    else initIn(d, {force: ''})
    const rec = entries(d)[n]
    assert.equal(rec.chainStart.previousHead, last, 'the head of the journal')
    assert.equal(rec.stateHead, stateHead, 'the head the command found in state.json')
    assert.equal('found' in rec.chainStart, false, 'a state behind the journal is no problem to record')
    assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d)))
    read(d)
    assert.equal(chain(d).status, 'ok', JSON.stringify(chain(d)))
    assertNoFork(d, op)
  })
}

test('A1 a line added, changed, moved or removed before the first chained entry is reported at the chain start, also before a chain that starts in line 1', () => {
  const d = oldBuild()
  const first = rawLines(d).length
  read(d); read(d)
  const ls = rawLines(d)
  assert.equal(chain(d).status, 'ok')
  const forged = JSON.stringify({ts: '2026-01-01T00:00:02.000Z', source: 'human:approve-tests', decision: 'ALLOW'})
  const EDITS: [string, (x: string[]) => string[], number][] = [
    ['a line added', (x) => [x[0], forged, ...x.slice(1)], first + 2],
    ['a line changed', (x) => x.map((l, i) => (i === 0 ? l.replace('"version":"1.2.2"', '"version":"1.2.3"') : l)), first + 1],
    ['two lines in swapped order', (x) => [x[1], x[0], ...x.slice(2)], first + 1],
    ['a line removed', (x) => x.slice(1), first],
  ]
  for (const [name, edit, line] of EDITS) {
    const lines = edit(ls)
    assert.notDeepEqual(lines, ls, name)
    setLines(d, lines)
    const v = chain(d)
    assert.equal(v.status, 'broken', `${name}: ${JSON.stringify(v)}`)
    assert.deepEqual(rules(v), [`start@${line}`], name)
    assert.match(v.problems[0].detail, /a line before it was changed, removed or added/, name)
    assert.deepEqual(S.readJournalChain(findRepo(d)), v, name)
  }
  // a chain that starts in line 1: nothing may come before it
  const h = history()
  setLines(h, [forged, ...rawLines(h)])
  const w = chain(h)
  assert.equal(w.status, 'broken', JSON.stringify(w))
  assert.deepEqual([rules(w), w.firstBadLine], [['start@2'], 2])
  // a first chained entry without the record: the lines before it are bound by nothing
  const bare = S.verifyJournal([...LEGACY, sealed({ts: 't', kernelVersion: 3, source: 'hook-timing', stateHead: null}, ZERO)].map((l) => l + '\n').join(''), null)
  assert.equal(bare.status, 'broken')
  assert.deepEqual(rules(bare), ['start@4'])
  assert.match(bare.problems[0].detail, /without the record of the lines before it/)
})

for (const from of ['a state of 1.2.x converted by upgrade', 'an init of this build']) {
  test(`A1 entries put in before the chain of ${from} fail doctor and attest`, async () => {
    const d = history()
    let start = 1
    if (from.includes('1.2.x')) {
      setLines(d, rawLines(d).map(unchained))
      asV2(d)
      start = rawLines(d).length + 1
      const up = upgrade(opts({repo: d}))
      assert.equal(up.code, 0, up.msg)
      assert.deepEqual(entries(d)[start - 1].chainStart, {previousHead: null, lines: start - 1, sha256: linesSha(rawLines(d).slice(0, start - 1))})
    }
    assert.match(await doctorLine(d), /^\[OK  \] journal chain/)
    const clean = attestation(d) as Entry
    assert.deepEqual([clean.log.chain.ok, clean.log.chain.status], [true, 'ok'], JSON.stringify(clean.log.chain))
    // what the review put in: a human approval and a probe result at the current tree, without hashes, before the chain
    const ls = rawLines(d)
    const forged = [JSON.stringify({ts: '2026-01-01T00:00:02.000Z', source: 'human:approve-tests', decision: 'ALLOW'}),
      JSON.stringify({ts: '2026-01-01T00:00:03.000Z', source: 'probe:result', target: 'forged', ok: true, treeSnapshot: stateOf(d).snapshot})]
    setLines(d, [...ls.slice(0, start - 1), ...forged, ...ls.slice(start - 1)])
    const v = S.readJournalChain(findRepo(d))
    assert.equal(v.status, 'broken', JSON.stringify(v))
    assert.deepEqual(rules(v), [`start@${start + 2}`])
    assert.match(await doctorLine(d), new RegExp(`^\\[FAIL\\] journal chain .*the first at line ${start + 2} \\(start\\)`))
    const out = attest({repo: d})
    assert.equal(out.code, 1)
    const a = JSON.parse(out.msg)
    assert.deepEqual([a.log.chain.ok, a.log.chain.firstBadLine, a.checks.find((c: Entry) => c.name === 'journal chain').ok], [false, start + 2, false])
  })
}

test('A2 the first chained write, reset and upgrade read the journal in pieces: the same records with pieces of 7 bytes, and no read of the whole file', () => {
  const d = oldBuild()
  // text beyond ASCII across the edges of the pieces, a line longer than any piece, a torn line
  const old = [...rawLines(d), JSON.stringify({ts: 't', source: 'x:old', note: 'zażółć gęślą jaźń 日本語 \u{1F600}', pad: 'ż'.repeat(300)}), '{"torn": "ó']
  setLines(d, old)
  // the reads of events.jsonl while Stopbar runs: none of the whole file, none longer than a piece
  const fds = new Set<number>()
  let whole = 0, longest = 0, reads = 0, on = false
  const stopbar = <T>(f: () => T): T => { on = true; try { return f() } finally { on = false } }
  const o = {...FS}
  const out = withIo({tail: 5, chunk: 7}, () => withFs({
    openSync: (...a) => { const fd = o.openSync(...a); if (basename(String(a[0])) === 'events.jsonl') fds.add(fd); return fd },
    closeSync: (...a) => { fds.delete(a[0]); return o.closeSync(...a) },
    readSync: (...a) => { if (on && fds.has(a[0])) { reads++; longest = Math.max(longest, a[3]) } return o.readSync(...a) },
    readFileSync: (...a) => { if (on && basename(String(a[0])) === 'events.jsonl') whole++; return o.readFileSync(...a) },
  }, () => {
    stopbar(() => read(d))
    const first = entries(d).find((e) => e.chainStart)!
    stopbar(() => { read(d); edit(d) })
    const beforeReset = rawLines(d)
    const reset = stopbar(() => human('reset', opts({repo: d})))
    stopbar(() => read(d))
    asV2(d)
    const beforeUpgrade = rawLines(d)
    const up = stopbar(() => upgrade(opts({repo: d})))
    return {first, beforeReset, reset, beforeUpgrade, up}
  }))
  assert.deepEqual(out.first.chainStart, {previousHead: null, lines: old.length, sha256: linesSha(old)}, 'the first chained write')
  assert.equal(out.reset.code, 0, out.reset.msg)
  const es = entries(d)
  const rec = es.find((e) => e.source === 'human:reset')!
  assert.deepEqual(rec.chainStart, {previousHead: JSON.parse(out.beforeReset.at(-1)!).hash, lines: out.beforeReset.length, sha256: linesSha(out.beforeReset)}, 'reset')
  assert.equal(out.up.code, 0, out.up.msg)
  const upg = es.find((e) => e.source === 'human:upgrade')!
  assert.deepEqual(upg.chainStart, {previousHead: JSON.parse(out.beforeUpgrade.at(-1)!).hash, lines: out.beforeUpgrade.length, sha256: linesSha(out.beforeUpgrade)}, 'upgrade from kernel version 2')
  assert.equal(whole, 0, 'no read of events.jsonl as a whole')
  assert.ok(reads > 100 && longest <= 7, `${reads} reads, the longest of ${longest} bytes`)
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v))
  assert.deepEqual(S.verifyJournal(readFileSync(logPath(d)), stateOf(d).journalHead), v, 'the bytes and the text of the journal verify alike')
  assert.deepEqual(S.JOURNAL_IO, {tail: 4096, chunk: 65536, pairTries: 80, pairPauseMs: 25}, 'the sizes in use')
})

for (const op of ['reset', 'init --force']) {
  for (const state of ['damaged', 'missing']) {
    test(`A3 ${op} over a ${state} state.json, ended between the state write and the entry: no break, and the next call continues the chain`, async () => {
      const d = history()
      const head = entries(d).at(-1)!.hash, n = rawLines(d).length
      if (state === 'damaged') writeFileSync(statePath(d), '{"version": 3, "kern')
      else rmSync(statePath(d))
      // the write of the entry of the command fails: state.json is written, the entry is not, as when the process ends there
      const o = {...FS}
      const run = () => (op === 'reset' ? human('reset', opts({repo: d})) : init(opts({repo: d, build: 'node -v', test: 'npm -v', 'no-pin': '', force: ''})))
      assert.throws(() => withFs({writeSync: (...a) => { if (typeof a[1] === 'string' && /"source":"human:(reset|init)"/.test(a[1])) throw Object.assign(new Error('EIO (injected)'), {code: 'EIO'}); return o.writeSync(...a) }}, run), /EIO \(injected\)/)
      assert.equal(rawLines(d).length, n, 'no entry of the command')
      assert.equal(stateOf(d).version, 3, 'state.json was written')
      assert.equal(stateOf(d).journalHead, head, 'and names the last entry of the journal')
      const left = S.readJournalChain(findRepo(d))
      assert.deepEqual([left.status, left.problemCount, left.afterStateHead], ['ok', 0, 0], JSON.stringify(left))
      assert.match(await doctorLine(d), /^\[OK  \] journal chain/)
      read(d)
      const v = chain(d)
      assert.equal(v.status, 'ok', JSON.stringify(v))
      assert.equal(entries(d)[n].prevHash, head)
      assertNoFork(d, `${op}, ${state}`)
    })
  }
}

test('A4 doctor while a live process holds the lock: the call is in progress, no process has ended (SKIP, no WARN)', async () => {
  const d = history(), r = findRepo(d)
  unfinishedCall(d, {source: 'x:in-progress'}) // the entry is written, the head is not saved yet
  const lock = join(stateDirOf(d), 'lock')
  writeFileSync(lock, String(process.pid)) // this process is alive
  const was = {...S.JOURNAL_IO}
  Object.assign(S.JOURNAL_IO, {pairTries: 3, pairPauseMs: 1})
  try {
    const c = S.readJournalChain(r)
    assert.deepEqual([c.busy, c.status, c.afterStateHead, c.problemCount], [true, 'crash', 1, 0])
    const line = await doctorLine(d)
    assert.match(line, /^\[SKIP\] journal chain .*a call is in progress \(a live process holds the lock/, line)
    assert.doesNotMatch(line, /a process ended|no manipulation/, line)
    // a break is a break also while the lock is held
    const ls = rawLines(d)
    setLines(d, ls.map((l, i) => (i === 2 ? swapField(l) : l)))
    assert.match(await doctorLine(d), /^\[FAIL\] journal chain .*the first at line 3 \(changed\)/)
    setLines(d, ls)
  } finally { Object.assign(S.JOURNAL_IO, was); rmSync(lock, {force: true}) }
  // the lock is gone and the head is still not saved: now a process has ended
  const e = S.readJournalChain(r)
  assert.deepEqual([e.busy, e.status], [false, 'crash'])
  assert.match(await doctorLine(d), /^\[WARN\] journal chain .*no manipulation, a process ended mid-call/)
})

test('A5 doctor with an unreadable state.json: the journal chain line is a WARN that says the head was not checked', async () => {
  const d = history()
  writeFileSync(statePath(d), '{"version": 3, "kern')
  const c = S.readJournalChain(findRepo(d))
  assert.deepEqual([c.status, c.stateBound, c.afterStateHead], ['ok', false, null])
  const line = await doctorLine(d)
  assert.match(line, /^\[WARN\] journal chain /, line)
  assert.ok(line.endsWith('; state.json is not readable as kernel version 3: the head it names was not checked'), line)
  // a readable state: no such note
  assert.doesNotMatch(await doctorLine(history()), /was not checked/)
})

test('A6 the new chain record keeps what the check against the old state.json found: a truncated end, a state without a head, a state put back', () => {
  const note = (rule: string, line: number) => new RegExp(`1 problem\\(s\\) before line \\d+ predate the new chain that human:reset started there \\(first at line ${line}\\), as that command recorded them \\(${rule}\\)`)
  const recordOf = (d: string) => entries(d).findLast((e) => e.source === 'human:reset')!.chainStart
  // a truncated end
  const d = history()
  const n = rawLines(d).length
  setLines(d, rawLines(d).slice(0, -1))
  assert.deepEqual(rules(chain(d)), [`state-missing@${n}`])
  assert.equal(human('reset', opts({repo: d})).code, 0)
  assert.deepEqual(recordOf(d).found, {problems: 1, firstLine: n, rules: ['state-missing']})
  const v = chain(d)
  assert.equal(v.status, 'ok', JSON.stringify(v))
  assert.match(v.notes.join('\n'), note('state-missing', n))
  read(d)
  assert.match(chain(d).notes.join('\n'), note('state-missing', n), 'after the next call')
  // a state without a head
  const d2 = history()
  const {journalHead: _h, ...bare} = stateOf(d2)
  writeFileSync(statePath(d2), JSON.stringify(bare))
  assert.deepEqual(rules(chain(d2)), ['state-headless@2'])
  assert.equal(human('reset', opts({repo: d2})).code, 0)
  assert.deepEqual(recordOf(d2).found, {problems: 1, firstLine: 2, rules: ['state-headless']})
  assert.match(chain(d2).notes.join('\n'), note('state-headless', 2))
  // a state put back by two calls
  const d3 = repo()
  read(d3)
  const two = readFileSync(statePath(d3))
  read(d3); read(d3)
  writeFileSync(statePath(d3), two)
  const at = rawLines(d3).length
  assert.deepEqual(rules(chain(d3)), [`state-rollback@${at}`])
  assert.equal(human('reset', opts({repo: d3})).code, 0)
  assert.deepEqual(recordOf(d3).found, {problems: 1, firstLine: at, rules: ['state-rollback']})
  assert.equal(chain(d3).status, 'ok')
  assert.match(chain(d3).notes.join('\n'), note('state-rollback', at))
})

test('A7 attest with a line that is JSON and no object: a break with its line, no exception', async () => {
  for (const junk of ['null', '7', '"x"', '[1]', 'true']) {
    const d = history()
    const n = rawLines(d).length
    appendFileSync(logPath(d), junk + '\n')
    const out = attest({repo: d})
    assert.equal(out.code, 1, junk)
    const a = JSON.parse(out.msg)
    assert.deepEqual([a.log.chain.status, a.log.chain.firstBadLine, a.log.chain.problems[0].rule, a.log.entries], ['broken', n + 1, 'unchained', n + 1], junk)
    assert.match(attest({repo: d, format: 'md'}).msg, new RegExp(`\\| Journal chain \\| BROKEN at line ${n + 1}: `), junk)
    if (junk === 'null') assert.match(await doctorLine(d), new RegExp(`^\\[FAIL\\] journal chain .*the first at line ${n + 1} \\(unchained\\)`))
  }
})

test('A8 upgrade says that the journal head of state.json moves', () => {
  const d = history()
  const out = upgrade(opts({repo: d}))
  assert.equal(out.code, 0, out.msg)
  assert.match(out.msg ?? '', /state\.json keeps revision, gates, taint and budget \(only its journal head moves, to the entry of this upgrade\); config\.json and the snapshots are unchanged/)
  assert.equal(stateOf(d).journalHead, entries(d).at(-1)!.hash)
})

test('B5 attest log.chain.entries counts the chained entries, not the lines of the journal', () => {
  const d = oldBuild()
  read(d); read(d)
  const a = attestation(d) as Entry
  assert.equal(a.log.chain.entries, chainedOf(d).length)
  assert.equal(a.log.entries, entries(d).length)
  assert.ok(a.log.entries > a.log.chain.entries, `${a.log.entries} lines, ${a.log.chain.entries} chained`)
  assert.equal(a.log.chain.firstLine, a.log.entries - a.log.chain.entries + 1)
})

test('B6 attest --format md names the first bad line of a broken chain', () => {
  const d = history()
  setLines(d, rawLines(d).map((l, i) => (i === 3 ? swapField(l) : l)))
  const md = attest({repo: d, format: 'md'}).msg
  assert.match(md, /\| Journal chain \| BROKEN at line 4: head /)
  assert.match(md, /- \[ \] journal chain: 1 problem\(s\), the first at line 4 \(changed\)/)
})

test('B8 readJournalChain reads state.json again after the journal: a whole call of another process between the two reads gives no warning', () => {
  const d = history(), r = findRepo(d)
  const n = rawLines(d).length
  const o = {...FS}
  let journalReads = 0, inside = false
  const c = withFs({readFileSync: (...a) => {
    // after state.json was read and before the journal is: one whole call (entry, head save, lock released)
    if (!inside && basename(String(a[0])) === 'events.jsonl' && journalReads++ === 0) { inside = true; try { read(d) } finally { inside = false } }
    return o.readFileSync(...a)
  }}, () => S.readJournalChain(r))
  assert.equal(rawLines(d).length, n + 1, 'the call ran')
  assert.deepEqual([c.status, c.busy, c.afterStateHead, c.entries], ['ok', false, 0, n + 1], JSON.stringify(c.crash))
  assert.equal(journalReads, 2, 'the pair was read once more')
})

test('B8 readJournalChain gives up after JOURNAL_IO.pairTries reads while a live process holds the lock, and says busy', () => {
  const d = history(), r = findRepo(d)
  const lock = join(stateDirOf(d), 'lock')
  writeFileSync(lock, String(process.pid))
  const o = {...FS}
  let journalReads = 0
  try {
    const c = withIo({pairTries: 3, pairPauseMs: 1}, () => withFs({readFileSync: (...a) => { if (basename(String(a[0])) === 'events.jsonl') journalReads++; return o.readFileSync(...a) }}, () => S.readJournalChain(r)))
    assert.equal(journalReads, 3)
    assert.deepEqual([c.busy, c.status], [true, 'ok'], 'the files agree: only the pair is not certain')
  } finally { rmSync(lock, {force: true}) }
  assert.equal(S.readJournalChain(r).busy, false)
})

test('B11 events.jsonl removed while state.json names a head: broken', async () => {
  const d = history()
  rmSync(logPath(d))
  const c = S.readJournalChain(findRepo(d))
  assert.equal(c.status, 'broken', JSON.stringify(c))
  assert.deepEqual(rules(c), ['state-missing@1'])
  assert.match(await doctorLine(d), /^\[FAIL\] journal chain .*the first at line 1 \(state-missing\)/)
  const out = attest({repo: d})
  assert.equal(out.code, 1)
  assert.deepEqual([JSON.parse(out.msg).log.chain.ok, JSON.parse(out.msg).log.chain.firstBadLine], [false, 1])
})
