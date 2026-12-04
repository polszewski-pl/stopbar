// 1.3.0, stage 3P: mutants of the hash chain of events.jsonl. Each Jnn takes one check out of the verifier or one rule
// out of the writer, as a text patch of the source, and names the tests that must fail on it.
// In the suite (npm test) this file only checks that every patch still applies to the sources: exactly one place each.
// The kill run builds a copy of the tree per mutant and runs its tests there:
//   STOPBAR_CHAIN_MUTANTS=1 node --test tests/unit/journal-chain-mutants.test.ts     (optional: STOPBAR_CHAIN_MUTANTS_ONLY=J01,J02)
// A control copy without a patch runs every named test first: a test that fails there kills nothing.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {availableParallelism, tmpdir} from 'node:os'
import {dirname, join, relative, resolve, sep} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {reportDir} from '../lib.ts'
import {applyMutant} from '../wrapper-mutants.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const STORE = 'src/store.ts', CHAIN = 'tests/unit/journal-chain.test.ts', CRASH = 'tests/unit/journal-chain-crash.test.ts'
type Mutant = {id: string; rule: string; edits: {file: string; find: string; replace: string}[]; file: string; tests: string[]}
const reports = (name: string) => `J5 verifyJournal reports ${name} with its first bad line`
const OLDER_COPY = 'J5 a state.json replaced by an older copy is reported with the line of the first call it does not know'
const ENDS = (name: string) => `U1 a state behind the journal and ${name}: the next entry links to the last chained entry, not to the head state.json names`
const U2 = 'U2 a new chain record written by hand does not clear a removal before it: the removed entry stays reported with its line; `stopbar reset` clears it'
const RESET_BINDS = 'J6 reset starts a new chain with an entry that names the head before it and binds the lines before it'
const KERNEL_V3 = 'tests/unit/kernel-v3.test.ts'
const D1_TESTS = ['K4 PreToolUse: every spelling of clear-secret, approve-tests and approve-shell is BLOCK, with no kernel step and no taint change',
  'K4 Write and Edit of state.json and events.jsonl are BLOCK with no git call, in a repository and in a git worktree']
const CRASH_AT = (cmd: string) => `J4 a process ended at every write of ${cmd}: a crash state, never a break; the next event continues the chain`
const B1 = 'B1 the last entry, the one state.json names, changed in place is a changed entry; the entry before it removed is a broken link at the last entry'
const B2 = 'B2 a new chain record changed after it was written starts no chain: it is reported, and so is the problem before it'
const B3 = 'B3 journalHead taken out of state.json: the next call records that it found none, and is reported as state-headless'
const B4 = (op: string) => `B4 ${op} with state.json one call behind the journal: the new chain record names the head of the journal, not the head of the state`
const B5 = 'B5 attest log.chain.entries counts the chained entries, not the lines of the journal'
const B6 = 'B6 attest --format md names the first bad line of a broken chain'
const B8_PAIR = 'B8 readJournalChain reads state.json again after the journal: a whole call of another process between the two reads gives no warning'
const B8_BOUND = 'B8 readJournalChain gives up after JOURNAL_IO.pairTries reads while a live process holds the lock, and says busy'
const B11 = 'B11 events.jsonl removed while state.json names a head: broken'
const A1 = 'A1 a line added, changed, moved or removed before the first chained entry is reported at the chain start, also before a chain that starts in line 1'
const A1_PUT = (from: string) => `A1 entries put in before the chain of ${from} fail doctor and attest`
const A2 = 'A2 the first chained write, reset and upgrade read the journal in pieces: the same records with pieces of 7 bytes, and no read of the whole file'
const A3 = (op: string, state: string) => `A3 ${op} over a ${state} state.json, ended between the state write and the entry: no break, and the next call continues the chain`
const A4 = 'A4 doctor while a live process holds the lock: the call is in progress, no process has ended (SKIP, no WARN)'
const A5 = 'A5 doctor with an unreadable state.json: the journal chain line is a WARN that says the head was not checked'
const A6 = 'A6 the new chain record keeps what the check against the old state.json found: a truncated end, a state without a head, a state put back'
const A7 = 'A7 attest with a line that is JSON and no object: a break with its line, no exception'

export const MUTANTS: Mutant[] = [
  // ---- the verifier: one detection rule each
  {id: 'J01', rule: 'changed entry: the verifier does not compare the entry with its hash',
    edits: [{file: STORE, find: '        const hashOk = journalHash(prevHash, o) === hash\n', replace: '        const hashOk = true\n'}],
    file: CHAIN, tests: [reports('a changed entry'), reports('a changed first entry')]},
  {id: 'J02', rule: 'removed from the middle, swapped, repeated: the verifier does not compare prevHash with the entry before',
    edits: [{file: STORE, find: "        else if (prevHash !== prev.hash) bad(no, 'link', ", replace: "        else if (prevHash !== prev.hash) void ("}],
    file: CHAIN, tests: [reports('an entry removed from the middle'), reports('two entries in swapped order'), reports('a repeated line')]},
  {id: 'J03', rule: 'entry without the chain after the chain began is accepted',
    edits: [{file: STORE, find: "        if (prev) bad(no, 'unchained', ", replace: "        if (prev) void ("}],
    file: CHAIN, tests: [reports('an entry appended without the chain'), reports('an entry without the chain in the middle'), reports('an entry with a prevHash and no hash'),
      'U8 entries of an older build after the chain began: reported with their line and the name of the situation, the next entry does not fork, reset is the way out']},
  {id: 'J04', rule: 'start: the first chained entry may link to an entry that is not in the file',
    edits: [{file: STORE, find: "        } else if (!prev) bad(no, 'start', ", replace: "        } else if (!prev) void ("}],
    file: CHAIN, tests: [reports('the first chained entry removed')]},
  {id: 'J05', rule: 'start: a chain may begin again in the middle without a record',
    edits: [{file: STORE, find: "          if (!cs) bad(no, 'start', prev ? ", replace: "          if (!cs && !prev) bad(no, 'start', prev ? "},
      {file: STORE, find: '          else {\n            const why = prev && ', replace: '          else if (cs) {\n            const why = prev && '}],
    file: CHAIN, tests: [reports('a chain that starts again in the middle without a record')]},
  {id: 'J06', rule: 'start: the record of a new chain is not compared with the lines before it',
    edits: [{file: STORE, find: "                : cs.lines !== linesBefore || cs.sha256 !== digest.copy().digest('hex') ? ", replace: '                : false ? '}],
    file: CHAIN, tests: [RESET_BINDS, A1, A1_PUT('an init of this build')]},
  {id: 'J07', rule: 'start: any source may write the record of a new chain',
    edits: [{file: STORE, find: '            const why = prev && !CHAIN_STARTERS.includes(String(o.source)) ? ', replace: '            const why = false ? '}],
    file: CHAIN, tests: [reports('a new chain record written by no human command')]},
  {id: 'J08', rule: 'start: the record of a new chain may name any head before it',
    edits: [{file: STORE, find: '              : (prev ? cs.previousHead !== prev.hash : cs.previousHead !== null && !isHash(cs.previousHead)) ? ', replace: '              : false ? '}],
    file: CHAIN, tests: [reports('a new chain record that names another head')]},
  {id: 'J09', rule: 'truncated end: a head in state.json that is no entry of the journal is accepted',
    edits: [{file: STORE, find: "      if (!named) bad(lastLine + 1, 'state-missing', ", replace: '      if (!named) void ('}],
    file: CHAIN, tests: [reports('a truncated end (the last entry removed)'), reports('a truncated end (the last three entries removed)'), reports('a state hash that is not in the journal')]},
  {id: 'J10', rule: 'truncated to zero: a head in state.json with no chained entry in the journal is accepted',
    edits: [{file: STORE, find: "      if (stateHead !== null) bad(lastLine + 1, 'state-missing', ", replace: '      if (stateHead !== null) void ('}],
    file: CHAIN, tests: [reports('a journal truncated to zero')]},
  {id: 'J11', rule: 'state rolled back or without a head: the calls after the entry state.json names are not asked what they found',
    edits: [{file: STORE, find: '        const wrong = callStarts.find((s) => s.line > named.line && s.line >= boundary && s.head !== stateHead)\n', replace: '        const wrong = callStarts.find(() => false)\n'}],
    file: CHAIN, tests: [OLDER_COPY, reports('a state without a hash while the journal has a chain')]},
  {id: 'J12', rule: 'state rolled back earlier: a call start that found an older head than the call before it is accepted',
    edits: [{file: STORE, find: '          else if (p < seen) {\n', replace: '          else if (p < -1) {\n'}],
    file: CHAIN, tests: [OLDER_COPY]},
  {id: 'J13', rule: 'removed entries: a call start that names a head which is no entry before it is accepted',
    edits: [{file: STORE, find: "          else if (p === undefined) bad(no, 'state-missing', ", replace: '          else if (p === undefined) void ('}],
    file: CHAIN, tests: ['J5 a call start that names a head no longer in the journal is reported, also when every link after the removed entry was recomputed']},
  // ---- the writer and the commands
  {id: 'J14', rule: 'the first entry of a call does not record the head state.json named',
    edits: [{file: STORE, find: '      if (call.appended === 0) body.stateHead = call.saved !== undefined ? call.saved : seen.head\n', replace: ''}],
    file: CHAIN, tests: ['J6 approve-tests, approve-shell, clear-secret, resume and upgrade append to the chain', OLDER_COPY]},
  {id: 'J15', rule: 'the first entry of a call links to the head state.json names, not to the last entry of the file (a second branch after a crash)',
    edits: [{file: STORE, find: '        prev = tail.hash ?? (seen.head as string)\n', replace: '        prev = seen.head ?? (tail.hash as string)\n'}],
    file: CRASH, tests: ['J4 a call that throws after an entry keeps its error, releases the lock and leaves a crash state; a failed head save changes no result']},
  {id: 'J16', rule: 'no newline before an entry that follows a line without one (the entry is glued onto a torn line)',
    edits: [{file: STORE, find: "    if (end === size) lead = b[b.length - 1] === 0x0a ? '' : '\\n'\n", replace: "    if (end === size) lead = ''\n"}],
    file: CHAIN, tests: ['file forms: a missing or empty journal, no final newline, CRLF lines and empty lines']},
  {id: 'J17', rule: 'writeState takes the head of the state object before the head on disk (a state read earlier moves the head back)',
    edits: [{file: STORE, find: '  const head = call?.head ?? (seen.bound ? seen.head : journalEnd(r)) ?? (isHash(s.journalHead) ? s.journalHead : null)\n',
      replace: '  const head = call?.head ?? (isHash(s.journalHead) ? s.journalHead : null) ?? (seen.bound ? seen.head : journalEnd(r))\n'}],
    file: CHAIN, tests: ['J2 writeState keeps the head on disk: a state object read earlier never moves the head back']},
  {id: 'J18', rule: 'the head is not saved at the end of a call',
    edits: [{file: STORE, find: '    saveHead(r, call)\n', replace: ''}],
    file: CHAIN, tests: ['J2 state.json names the hash of the last entry after init, after every hook call and after every human command']},
  {id: 'J19', rule: "an entry's own hash and prevHash fields overwrite nothing only because they are moved aside: not moved",
    edits: [{file: STORE, find: '  if (own.length) {\n', replace: '  if (own.length < 0) {\n'}],
    file: CHAIN, tests: ['J1 an entry with its own hash, prevHash, stateHead, chainStart or shadowed field keeps them under `shadowed`']},
  {id: 'J20', rule: 'canonical form: keys in insertion order',
    edits: [{file: STORE, find: '  return `{${Object.keys(o).sort().map(', replace: '  return `{${Object.keys(o).map('}],
    file: CHAIN, tests: ['J1 canonical form: key order, undefined values, nested objects and non-ASCII text give the same hash on write and after JSON.parse']},
  {id: 'J21', rule: 'the hash does not cover prevHash',
    edits: [{file: STORE, find: '`${JOURNAL_DOMAIN}\\n${prevHash}\\n{${body}}`', replace: '`${JOURNAL_DOMAIN}\\n\\n{${body}}`'}],
    file: CHAIN, tests: ['J1 every entry carries prevHash and hash: the first links to zeros, each next one to the entry before it']},
  {id: 'J22', rule: 'reset appends to the old chain instead of starting a new one',
    edits: [{file: 'src/commands.ts', find: "        ...(old?.version === 2 ? {fromKernelVersion: 2} : {})}, {newChain: true})\n", replace: "        ...(old?.version === 2 ? {fromKernelVersion: 2} : {})})\n"}],
    file: CHAIN, tests: [RESET_BINDS, 'J6 reset after a journal was emptied or state.json lost: a new chain, and the record names what was there']},
  {id: 'J23', rule: 'attest exits 0 on a broken chain',
    edits: [{file: 'src/attest.ts', find: '  return {code: a.consistent && a.log.chain.ok ? 0 : 1, msg:', replace: '  return {code: a.consistent ? 0 : 1, msg:'}],
    file: CHAIN, tests: ['J5 doctor and attest: every manipulation is a FAIL with the first bad line; attest exits 1']},
  {id: 'J24', rule: 'an ordinary hook event reads the whole journal to find its last entry',
    edits: [{file: STORE, find: "  let lead = '', end = size, win = Math.max(1, JOURNAL_IO.tail)\n", replace: "  let lead = '', end = size, win = Math.max(1, size)\n"}],
    file: CRASH, tests: ['J4 a long journal: an ordinary hook event reads its last 4 KiB, not the file']},
  // ---- what doctor and attest make of the verdict
  {id: 'J25', rule: 'doctor reports a broken chain as a warning',
    edits: [{file: 'src/doctor.ts', find: "    add(chain.status === 'broken' ? 'FAIL' : unchecked ? ", replace: "    add(chain.status === 'broken' ? 'WARN' : unchecked ? "}],
    file: CHAIN, tests: ['J5 doctor and attest: every manipulation is a FAIL with the first bad line; attest exits 1']},
  {id: 'J26', rule: 'the attest check `journal chain` passes on a broken chain',
    edits: [{file: 'src/attest.ts', find: "    checks.push({name: 'journal chain', ok: chain.status !== 'broken', detail: chainDetail(chain)})", replace: "    checks.push({name: 'journal chain', ok: true, detail: chainDetail(chain)})"}],
    file: CHAIN, tests: ['J5 doctor and attest: every manipulation is a FAIL with the first bad line; attest exits 1']},
  {id: 'J27', rule: 'a crash state is reported as manipulation: a state behind the journal by an unfinished call is a problem',
    edits: [{file: STORE, find: '        } else if (last.line > named.line) {\n', replace: "        } else if (last.line > named.line && (bad(last.line, 'state-missing', 'behind'), false)) {\n"}],
    file: CRASH, tests: ['J4 doctor and attest name a torn last line and a state behind the journal as crash states: WARN, attest stays 0']},
  // ---- the findings of the design review (U1 to U9)
  {id: 'J28', rule: 'U1 the tail window does not grow: with no chained entry in the last 4 KiB the entry links to the head state.json names (a second branch)',
    edits: [{file: STORE, find: '    end = start\n', replace: '    return {lead, hash: null}\n'}],
    file: CHAIN, tests: [ENDS('an entry over 4 KiB and a short torn line'), ENDS('more than 4 KiB of lines without the chain'), ENDS('an entry over 1 MiB and a torn line'), ENDS('an entry over 1 MiB as the last line')]},
  {id: 'J29', rule: 'U1 the tail stops at the first line that is JSON, also when it is no chained entry',
    edits: [{file: STORE, find: '      if (h) return {lead, hash: h}\n      carry = []\n', replace: '      if (h || !blankLine(piece)) return {lead, hash: h}\n      carry = []\n'}],
    file: CHAIN, tests: [ENDS('more than 4 KiB of lines without the chain')]},
  {id: 'J30', rule: 'U2 a new chain record clears the problems before it whatever the next call found in state.json',
    edits: [{file: STORE, find: '        if (isCall && open.pending) settle(p !== undefined && p >= open.pending.line)\n', replace: '        if (isCall && open.pending) settle(true)\n'}],
    file: CHAIN, tests: [U2]},
  {id: 'J31', rule: 'U2 a new chain record with no call after it clears the problems before it whatever state.json names',
    edits: [{file: STORE, find: "  if (open.pending) settle(typeof stateHead === 'string' && (at.get(stateHead)?.line ?? -1) >= open.pending.line)\n", replace: '  if (open.pending) settle(true)\n'}],
    file: CHAIN, tests: [U2]},
  {id: 'J32', rule: 'U7 the line is not compared with the text the writer gives for its entry',
    edits: [{file: STORE, find: "        const sameText = raw.equals(Buffer.from(journalLine(rest, prevHash, hash), 'utf8'))\n", replace: '        const sameText = true\n'}],
    file: CHAIN, tests: ['U7 a line that is not the text the writer gives for its entry is a changed entry, though its hash matches']},
  {id: 'J33', rule: 'U5 the head in memory moves before the entry is written',
    edits: [{file: STORE, find: '    writeSync(fd, `${lead}${journalLine(body, prev, hash)}\\n`)\n    call.head = hash\n    call.appended++\n',
      replace: '    call.head = hash\n    call.appended++\n    writeSync(fd, `${lead}${journalLine(body, prev, hash)}\\n`)\n'}],
    file: CRASH, tests: ['U5 a write of an entry that fails (a kernel step entry, the hook-timing entry): the head in memory does not move, state.json names an entry that is in the journal']},
  {id: 'J34', rule: 'U5 the head in memory outlives the lock section (the second section of `stopbar run` links past the hooks between)',
    edits: [{file: STORE, find: '  const call = newCall()\n  calls.set(r.stateDir, call)\n', replace: '  const call = (globalThis.kept3p ??= newCall())\n  calls.set(r.stateDir, call)\n'}],
    file: CRASH, tests: ['U5 `stopbar run`: a hook of another process between the gate start and the gate result: one chain, the result links to the entry of that hook']},
  {id: 'J35', rule: 'U4 the pair of files is read while a call holds the lock',
    edits: [{file: STORE, find: '    const held = lockHeld(f.lock)\n', replace: '    const held = false\n'}],
    file: CRASH, tests: ['U4 doctor reads state.json and the journal as one pair: a call in progress is waited for (no WARN), hooks of other processes give no WARN and no FAIL']},
  {id: 'J36', rule: 'U6 a call that began with state.json behind the journal is not counted',
    edits: [{file: STORE, find: '            if (prev && p < prev.line) stateBehind++', replace: '            if (prev && p < -1) stateBehind++'}],
    file: CHAIN, tests: ['U6 a crash leaves a warning only until the next write: then the chain is OK and attest counts what was taken in']},
  {id: 'J37', rule: 'U9 log.chain.ok of attest is true on a broken chain',
    edits: [{file: 'src/attest.ts', find: "        chain: {ok: chain.status !== 'broken', head:", replace: '        chain: {ok: true, head:'}],
    file: CHAIN, tests: ['U9 attest: log.chain.ok goes with the exit code, also where `consistent` is true; two runs over the same files give the same bytes']},
  {id: 'J38', rule: 'U3 state.json put back by two calls is taken for an unfinished call (no call after the named entry is asked)',
    edits: [{file: STORE, find: '        afterStateHead = entries - named.n\n', replace: '        afterStateHead = entries - named.n\n        callStarts.length = 0\n'}],
    file: CHAIN, tests: ['U3 state.json put back by one call reads as an unfinished call, with the count of entries after its head (the known limit); by two calls it is reported']},
  // ---- the findings of the two reviews of the first freeze (O-41: A1 to A8, B1 to B14)
  {id: 'J39', rule: 'B1 the entry state.json names is not compared with its hash',
    edits: [{file: STORE, find: '        const hashOk = journalHash(prevHash, o) === hash\n', replace: '        const hashOk = hash === stateHead || journalHash(prevHash, o) === hash\n'}],
    file: CHAIN, tests: [B1]},
  {id: 'J40', rule: 'B1 the link of the entry state.json names is not checked',
    edits: [{file: STORE, find: "        else if (prevHash !== prev.hash) bad(no, 'link', ", replace: "        else if (prevHash !== prev.hash && hash !== stateHead) bad(no, 'link', "}],
    file: CHAIN, tests: [B1]},
  {id: 'J41', rule: 'B2 a new chain record that does not match its own hash still starts a chain (and clears the problems before it)',
    edits: [{file: STORE, find: '            else if (intact) {\n', replace: '            else {\n'}],
    file: CHAIN, tests: [B2]},
  {id: 'J42', rule: 'B3 a call start that found no head in state.json is not compared with what earlier calls found',
    edits: [{file: STORE, find: '        const p = !isCall ? undefined : h === null ? -1 : ', replace: '        const p = !isCall ? undefined : h === null ? seen : '}],
    file: CHAIN, tests: [B3]},
  {id: 'J43', rule: 'B4 the new chain record names the head of state.json, not the head of the journal',
    edits: [{file: STORE, find: '        const previousHead = before.head ?? seen.head\n', replace: '        const previousHead = seen.head ?? before.head\n'}],
    file: CHAIN, tests: [B4('reset'), B4('init --force')]},
  {id: 'J44', rule: 'A1 the first chain of a journal needs no record of the lines before it',
    edits: [{file: STORE, find: "          if (!cs) bad(no, 'start', prev ? ", replace: "          if (!cs && prev) bad(no, 'start', prev ? "}],
    file: CHAIN, tests: [A1]},
  {id: 'J45', rule: 'A1 the first chain of a journal is written without a record of the lines before it',
    edits: [{file: STORE, find: '        body.chainStart = record\n', replace: '        if (previousHead !== null) body.chainStart = record\n'}],
    file: CHAIN, tests: ['J3 a journal and a state written before the chain existed: the next entry starts the chain and binds the lines before it', A1, A1_PUT('a state of 1.2.x converted by upgrade')]},
  {id: 'J46', rule: 'A2 a line longer than a piece keeps only its last part (the read in pieces)',
    edits: [{file: STORE, find: '    if (from < got) carry.push(Buffer.from(buf.subarray(from, got)))\n', replace: '    if (from < got) carry = [Buffer.from(buf.subarray(from, got))]\n'}],
    file: CHAIN, tests: [A2]},
  {id: 'J47', rule: 'A2 the read from the end keeps only one piece of a line that spans more of them',
    edits: [{file: STORE, find: '    if (to > 0) carry.unshift(b.subarray(0, to))', replace: '    if (to > 0) carry = [b.subarray(0, to)]'}],
    file: CHAIN, tests: [ENDS('an entry over 1 MiB and a torn line'), ENDS('an entry over 1 MiB as the last line')]},
  {id: 'J48', rule: 'A3 a state.json written where none was readable names no head, beside a journal that has one',
    edits: [{file: STORE, find: '  const head = call?.head ?? (seen.bound ? seen.head : journalEnd(r)) ?? ', replace: '  const head = call?.head ?? seen.head ?? '}],
    file: CHAIN, tests: [A3('reset', 'damaged'), A3('reset', 'missing'), A3('init --force', 'damaged'), A3('init --force', 'missing')]},
  {id: 'J49', rule: 'A4 a read while a live process holds the lock is not marked: its call is reported as ended',
    edits: [{file: STORE, find: '  let state: Buffer | null = null, log: Buffer | null = null, busy = true\n', replace: '  let state: Buffer | null = null, log: Buffer | null = null, busy = false\n'}],
    file: CHAIN, tests: [A4]},
  {id: 'J50', rule: 'A5 doctor prints OK for the journal chain when state.json is not readable',
    edits: [{file: 'src/doctor.ts', find: "    add(chain.status === 'broken' ? 'FAIL' : unchecked ? 'WARN' : ", replace: "    add(chain.status === 'broken' ? 'FAIL' : "}],
    file: CHAIN, tests: [A5]},
  {id: 'J51', rule: 'B7 doctor does not say that the head was not checked',
    edits: [{file: 'src/doctor.ts', find: "      chainDetail(chain) + (unchecked ? '; state.json is not readable as kernel version 3: the head it names was not checked' : ''))", replace: '      chainDetail(chain))'}],
    file: CHAIN, tests: [A5]},
  {id: 'J52', rule: 'A6 a command that starts a new chain checks the journal without the state.json it found',
    edits: [{file: STORE, find: '        const before = verifyJournal(fileLines(fd, size), tail || !seen.bound ? undefined : seen.head)\n', replace: '        const before = verifyJournal(fileLines(fd, size), undefined)\n'}],
    file: CHAIN, tests: [A6, 'J6 reset after a journal was emptied or state.json lost: a new chain, and the record names what was there']},
  {id: 'J53', rule: 'A7 attest takes a line that is JSON and no object as an entry object',
    edits: [{file: 'src/attest.ts', find: 'events.push({line: i + 1, e: entryOf(JSON.parse(l))})', replace: 'events.push({line: i + 1, e: JSON.parse(l)})'}],
    file: CHAIN, tests: [A7]},
  {id: 'J54', rule: 'B5 log.chain.entries of attest counts the lines of the journal',
    edits: [{file: 'src/attest.ts', find: 'head: chain.head, entries: chain.entries, firstLine: chain.firstLine,', replace: 'head: chain.head, entries: chain.lines, firstLine: chain.firstLine,'}],
    file: CHAIN, tests: [B5]},
  {id: 'J55', rule: 'B6 the markdown of attest names the first chained line, not the first bad line',
    edits: [{file: 'src/attest.ts', find: 'BROKEN at line ${a.log.chain.firstBadLine}', replace: 'BROKEN at line ${a.log.chain.firstLine}'}],
    file: CHAIN, tests: [B6]},
  {id: 'J56', rule: 'B8 state.json is not read again after the journal',
    edits: [{file: STORE, find: '    if (!held && unchanged) { busy = false; break }\n', replace: '    if (!held) { busy = false; break }\n'}],
    file: CHAIN, tests: [B8_PAIR]},
  {id: 'J57', rule: 'B8 the number of reads of the pair is not the one set (JOURNAL_IO.pairTries)',
    edits: [{file: STORE, find: '  for (let i = 0; i < JOURNAL_IO.pairTries; i++) {\n', replace: '  for (let i = 0; i < 80; i++) {\n'}],
    file: CHAIN, tests: [B8_BOUND]},
  {id: 'J58', rule: 'B9 the head is saved at the end of a call also when state.json already names it (one more write of state.json)',
    edits: [{file: STORE, find: '  if (!call.appended || call.head === call.saved) return\n', replace: '  if (!call.appended) return\n'}],
    file: CRASH, tests: [CRASH_AT('approve-tests'), CRASH_AT('approve-shell'), CRASH_AT('clear-secret'), CRASH_AT('resume')]},
  {id: 'J59', rule: 'B10 a state.json written before the first entry of a call loses the journal head',
    edits: [{file: STORE, find: '  const head = call?.head ?? (seen.bound ? seen.head : journalEnd(r)) ?? (isHash(s.journalHead) ? s.journalHead : null)\n', replace: '  const head = call?.head ?? null\n'}],
    file: CRASH, tests: [CRASH_AT('hook: PostToolUse of the build command (a gate result)'), CRASH_AT('run test (gate start, the command, gate result)')]},
  {id: 'J60', rule: 'B10 the first entry of an empty journal carries no record of the chain start',
    edits: [{file: STORE, find: '        body.chainStart = record\n', replace: '        if (before.lines > 0 || previousHead !== null) body.chainStart = record\n'}],
    file: CRASH, tests: [CRASH_AT('init (the first one, on a repository without Stopbar)')]},
  {id: 'J61', rule: 'B11 a missing events.jsonl is not checked against the head state.json names',
    edits: [{file: STORE, find: '  return {...verifyJournal(log ?? Buffer.alloc(0), seen.bound ? seen.head : undefined), busy}\n', replace: '  return {...verifyJournal(log ?? Buffer.alloc(0), log && seen.bound ? seen.head : undefined), busy}\n'}],
    file: CHAIN, tests: [B11]},
  {id: 'J62', rule: 'B12 approve-shell exits 1 after it has approved',
    edits: [{file: 'src/commands.ts', find: "      res = after.shellToken ? {code: 0, msg: 'approved: one risky or outbound call'}", replace: "      res = after.shellToken ? {code: 1, msg: 'approved: one risky or outbound call'}"}],
    file: CHAIN, tests: ['J6 approve-tests, approve-shell, clear-secret, resume and upgrade append to the chain', 'J2 state.json names the hash of the last entry after init, after every hook call and after every human command']},
  {id: 'J63', rule: 'B14 the head save writes state.json in another form (the head first): the same value, other bytes',
    edits: [{file: STORE, find: '    atomicWrite(files(r).state, JSON.stringify({...o, journalHead: call.head}))\n', replace: '    atomicWrite(files(r).state, JSON.stringify({journalHead: call.head, ...o}))\n'}],
    file: KERNEL_V3, tests: D1_TESTS},
  {id: 'J64', rule: 'B14 the head save writes the head the call found, not the hash of its last entry',
    edits: [{file: STORE, find: '    atomicWrite(files(r).state, JSON.stringify({...o, journalHead: call.head}))\n', replace: '    atomicWrite(files(r).state, JSON.stringify({...o, journalHead: call.state?.head ?? call.head}))\n'}],
    file: KERNEL_V3, tests: D1_TESTS},
]

const text = (file: string) => readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')
/** Test names made from a template: the pattern of the name, and the texts its file must hold for the name to exist. */
const TEMPLATES: [RegExp, (hit: RegExpExecArray) => string[]][] = [
  [/^J5 verifyJournal reports (.*) with its first bad line$/, (h) => ['test(`J5 verifyJournal reports ${c.name} with its first bad line`', `{name: '${h[1]}'`]],
  [/^U1 a state behind the journal and (.*): the next entry links to the last chained entry, not to the head state\.json names$/, (h) => ['test(`U1 a state behind the journal and ${end.name}: ', `{name: '${h[1]}'`]],
  [/^J6 (reset|init --force) starts a new chain with an entry that names the head before it and binds the lines before it$/, () => ['test(`J6 ${op} starts a new chain with an entry that names the head before it and binds the lines before it`']],
  [/^B4 (reset|init --force) with state\.json one call behind the journal: the new chain record names the head of the journal, not the head of the state$/, () => ['test(`B4 ${op} with state.json one call behind the journal: the new chain record names the head of the journal, not the head of the state`']],
  [/^A3 (reset|init --force) over a (damaged|missing) state\.json, ended between the state write and the entry: no break, and the next call continues the chain$/, () => ['test(`A3 ${op} over a ${state} state.json, ended between the state write and the entry: no break, and the next call continues the chain`']],
  [/^A1 entries put in before the chain of (.*) fail doctor and attest$/, (h) => ['test(`A1 entries put in before the chain of ${from} fail doctor and attest`', `'${h[1]}'`]],
  [/^J4 a process ended at every write of (.*): a crash state, never a break; the next event continues the chain$/, (h) => ['test(`J4 a process ended at every write of ${c.name}: a crash state, never a break; the next event continues the chain`', `('${h[1]}', {ops: `]],
]
test('every mutant patch applies to the sources at exactly one place, and names tests that exist', () => {
  assert.equal(new Set(MUTANTS.map((m) => m.id)).size, MUTANTS.length)
  for (const m of MUTANTS) {
    for (const e of m.edits) {
      const src = text(e.file), at = src.indexOf(e.find)
      assert.ok(at >= 0, `${m.id}: the text to patch is not in ${e.file}`)
      assert.equal(src.indexOf(e.find, at + 1), -1, `${m.id}: the text to patch occurs more than once in ${e.file}`)
      assert.notEqual(e.find, e.replace, m.id)
    }
    assert.ok(m.tests.length > 0, m.id)
    // a test name is in its file as written, or as the template of a case table with the case named in the file
    const tests = text(m.file)
    for (const name of m.tests) {
      const made = TEMPLATES.some(([re, parts]) => { const hit = re.exec(name); return hit !== null && parts(hit).every((p) => tests.includes(p)) })
      assert.ok(tests.includes(`test('${name}'`) || tests.includes(`test(\`${name}\``) || made, `${m.id}: no test named ${JSON.stringify(name)} in ${m.file}`)
    }
  }
})

// ---------------------------------------------------------------- the kill run (on request)
const SKIP = new Set(['node_modules', 'dist', '.git', '.test-out', '.e2e-tmp', '.fuzz-tmp', '.bench-tmp', 'results'])
function copyTree(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `stopbar-chain-mutant-${tag}-`)))
  cpSync(ROOT, dir, {recursive: true, filter: (src) => { const rel = relative(ROOT, src); return rel === '' || !SKIP.has(rel.split(sep)[0]) }})
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  return dir
}
const clean = (dir: string) => rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})
function exec(args: string[], cwd: string, timeoutMs: number): Promise<{code: number; out: string}> {
  return new Promise((ok) => {
    // a test runner of its own: without NODE_TEST_CONTEXT, which makes `node --test` in a child of a test skip its files
    const env: NodeJS.ProcessEnv = {...process.env, STOPBAR_CHAIN_MUTANTS: ''}
    delete env.NODE_TEST_CONTEXT
    const ch = spawn(process.execPath, args, {cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env})
    let out = ''
    const t = setTimeout(() => ch.kill(), timeoutMs)
    ch.stdout.on('data', (d) => { out += d }); ch.stderr.on('data', (d) => { out += d })
    ch.on('close', (code) => { clearTimeout(t); ok({code: code ?? 1, out}) })
  })
}
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Runs the named tests of one file in `dir`: which passed and which failed (by name). */
async function runNamed(dir: string, file: string, names: string[]) {
  const r = await exec(['--test', '--test-reporter=tap', `--test-name-pattern=^(?:${[...new Set(names)].map(reEscape).join('|')})$`, file], dir, 30 * 60_000)
  const passed = new Set<string>(), failed = new Set<string>()
  for (const l of r.out.split('\n')) {
    const m = /^(not ok|ok) \d+ - (.*?)(?: # .*)?$/.exec(l.trimEnd())
    if (m && !/# SKIP/.test(l)) (m[1] === 'ok' ? passed : failed).add(m[2].replace(/\\#/g, '#').replace(/\\\\/g, '\\'))
  }
  return {passed, failed, out: r.out}
}

const KILL = process.env.STOPBAR_CHAIN_MUTANTS === '1'
const ONLY = process.env.STOPBAR_CHAIN_MUTANTS_ONLY?.split(',')
const JOBS = Math.max(1, Math.min(4, availableParallelism() - 1))
// registered only on request, so the suite has no skipped test
if (KILL) test('every mutant is killed by the tests it names (kill run)', {concurrency: JOBS, timeout: 3 * 60 * 60_000}, async (t) => {
  const chosen = MUTANTS.filter((m) => !ONLY || ONLY.includes(m.id))
  const out = reportDir(ROOT, 'unit-journal-chain-mutants')
  // control: every named test passes on a copy without a patch
  const control = copyTree('control')
  try {
    const b = await exec(['scripts/build.ts'], control, 10 * 60_000)
    assert.equal(b.code, 0, `control build: ${b.out.slice(-500)}`)
    for (const file of new Set(chosen.map((m) => m.file))) {
      const names = chosen.filter((m) => m.file === file).flatMap((m) => m.tests)
      const r = await runNamed(control, file, names)
      for (const name of new Set(names)) assert.ok(r.passed.has(name) && !r.failed.has(name), `control: ${file} :: ${name} does not pass without a patch\n${r.out.slice(-1500)}`)
    }
  } finally { clean(control) }
  const rows: {id: string; rule: string; killed: boolean; tests: string[]}[] = []
  await Promise.all(chosen.map((m) => t.test(`${m.id} ${m.rule}`, async () => {
    const dir = copyTree(m.id.toLowerCase())
    try {
      applyMutant({id: m.id, bug: m.rule, edits: m.edits, test: {file: m.file, name: m.tests[0]}}, dir)
      const b = await exec(['scripts/build.ts'], dir, 10 * 60_000)
      assert.equal(b.code, 0, `${m.id}: the mutant does not build: ${b.out.slice(-500)}`)
      const r = await runNamed(dir, m.file, m.tests)
      const survived = m.tests.filter((name) => !r.failed.has(name))
      rows.push({id: m.id, rule: m.rule, killed: survived.length === 0, tests: m.tests})
      if (survived.length) writeFileSync(join(out, `${m.id}-survived.log`), r.out)
      assert.deepEqual(survived, [], `${m.id} survives ${JSON.stringify(survived)}`)
    } finally { clean(dir) }
  })))
  mkdirSync(out, {recursive: true})
  writeFileSync(join(out, 'mutants.json'), JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id)), null, 1))
})
