// `stopbar approve-tests --from <worktree>`: a human reuses the approval of an identical protected comparison.
import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync, existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {handle} from '../../dist/adapters/index.js'
import {type Checkout, repository} from './review-helpers.ts'

/** `one` has an approved and committed test change. `two` starts from that commit. */
function stacked(t: {after(f: () => void): void}, approve = (one: Checkout) => { one.approve() }) {
  const main = repository(t)
  const one = main.worktree('one', 'main')
  one.init('--base-ref', 'main')
  one.write('a.test.js', 'one\nthree\n')
  one.gates()
  approve(one)
  one.git('commit', '-am', 'approved test change')
  const two = main.worktree('two', 'one')
  two.init('--base-ref', 'main')
  two.gates()
  return {main, one, two}
}
const state = (c: Checkout) => readFileSync(join(c.stateDir(), 'state.json'), 'utf8')
/** The command changes neither the state nor the journal of the target. */
function refused(target: Checkout, from: string, reason: RegExp) {
  const before = state(target), entries = target.journal().length
  const r = target.sb('approve-tests', '--from', from)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, reason)
  assert.equal(state(target), before)
  assert.equal(target.journal().length, entries)
  assert.equal(target.commitGate().status, 1)
}

test('an identical comparison approved in another worktree is approved here, and the journal names its source', t => {
  const {one, two} = stacked(t)
  assert.equal(two.commitGate().status, 1)
  const source = state(one), report = two.review()
  assert.equal(report.digest, one.review().digest)
  assert.match(two.ok('approve-tests', '--from', one.cwd), /tainted=false/)
  assert.equal(two.commitGate().status, 0)
  assert.equal(two.json('status', '--agent').action, 'ready')
  const entry = two.journal().findLast(e => e.source === 'human:approve-tests')
  const original = one.journal().findLast(e => e.source === 'human:approve-tests')
  assert.equal(entry.reviewDigest, report.digest)
  assert.deepEqual(entry.carriedFrom, {worktree: 'one', entry: original.hash, ts: original.ts})
  assert.deepEqual(two.json('attest').humanActions.findLast((a: {action: string}) => a.action === 'approve-tests').carriedFrom, {entry: original.hash, ts: original.ts})
  assert.equal(state(one), source)
  // the carried approval binds the same content: a later edit needs a new review
  two.write('a.test.js', 'one\nfour\n')
  two.gates()
  assert.equal(two.commitGate().status, 1)
  refused(two, one.cwd, /no approval of this comparison/)
})

test('a carried approval can be carried on, and one approval stays usable after a newer one in its worktree', t => {
  const {main, one, two} = stacked(t)
  two.ok('approve-tests', '--from', one.cwd)
  const three = main.worktree('three', 'two')
  three.init('--base-ref', 'main')
  three.gates()
  three.ok('approve-tests', '--from', two.cwd)
  assert.equal(three.commitGate().status, 0)
  one.write('b.test.js', 'changed\n')
  one.gates()
  one.approve()
  const four = main.worktree('four', 'two')
  four.init('--base-ref', 'main')
  four.gates()
  four.ok('approve-tests', '--from', one.cwd)
  assert.equal(four.commitGate().status, 0)
})

test('another comparison is refused: a different test, an added test, a moved base', t => {
  const {main, one, two} = stacked(t)
  two.write('c.test.js', 'new\n')
  two.gates()
  refused(two, one.cwd, /no approval of this comparison/)
  two.git('clean', '-fq', 'c.test.js')
  two.gates()
  main.write('app.js', '// base code\n')
  main.git('commit', '-am', 'base moved')
  refused(two, one.cwd, /no approval of this comparison/)
})

test('an approval by revision alone, a missing approval and an approval before a reset are not carried', t => {
  const byRevision = stacked(t, one => { one.ok('approve-tests') })
  refused(byRevision.two, byRevision.one.cwd, /no approval of this comparison/)
  const {one, two} = stacked(t)
  one.ok('reset')
  refused(two, one.cwd, /no approval of this comparison/)
})

test('a locked source and a source whose journal recovered from a torn write can be used', t => {
  const {main, one, two} = stacked(t)
  main.git('worktree', 'lock', one.cwd)
  appendFileSync(join(one.stateDir(), 'events.jsonl'), '{"ts":"torn')
  refused(two, one.cwd, /journal .* cannot be verified/)
  one.gates()
  const out = two.ok('approve-tests', '--from', one.cwd)
  // the person sees what the earlier approval covers and when it was given
  const original = one.journal().findLast(e => e.source === 'human:approve-tests')
  assert.ok(out.includes(original.ts), out)
  assert.match(out, /M a\.test\.js/)
  assert.equal(two.commitGate().status, 0)
})

test('an interrupted reset or init ends the earlier approvals too', t => {
  for (const args of [['reset'], ['init', '--build', 'node --check app.js', '--test', 'node --version', '--base-ref', 'main', '--no-pin', '--force']]) {
    const {one, two} = stacked(t)
    const journal = join(one.stateDir(), 'events.jsonl'), file = join(one.stateDir(), 'state.json')
    const before = readFileSync(journal), head = one.journal().at(-1)!.hash
    one.ok(...args)
    // the process ended after it wrote the new state and before it wrote the journal entry
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({...saved, journalHead: head}))
    writeFileSync(journal, before)
    one.gates()
    refused(two, one.cwd, /no approval of this comparison/)
  }
})

test('an approval without the marker of 1.7 is refused, and the next approval there can be reused', t => {
  const {one, two} = stacked(t)
  const file = join(one.stateDir(), 'state.json'), {epoch, ...saved} = JSON.parse(readFileSync(file, 'utf8'))
  assert.match(epoch, /^[0-9a-f]{64}$/)
  writeFileSync(file, JSON.stringify(saved))
  refused(two, one.cwd, /no approval of this comparison/)
  one.approve()
  assert.match(two.ok('approve-tests', '--from', one.cwd), /reused from/)
})

test('a source that another repository has replaced is refused', t => {
  const {main, one, two} = stacked(t)
  main.git('worktree', 'lock', one.cwd)
  renameSync(one.cwd, one.cwd + '-moved')
  main.git('clone', '-q', main.cwd, one.cwd)
  refused(two, one.cwd, /no other worktree of this clone/)
})

test('uncounted changes of this worktree are refused', t => {
  const {one, two} = stacked(t)
  two.write('app.js', '// not counted\n')
  refused(two, one.cwd, /not counted/)
})

test('the source must be another initialized worktree of this clone with a verified journal', t => {
  const {main, one, two} = stacked(t)
  const foreign = repository(t)
  foreign.init()
  refused(two, foreign.cwd, /no other worktree of this clone/)
  refused(two, two.cwd, /no other worktree of this clone/)
  refused(two, join(one.cwd, 'missing'), /no other worktree of this clone/)
  refused(two, main.cwd, /not initialized/)
  assert.equal(existsSync(join(main.stateDir())), false)
  const journal = join(one.stateDir(), 'events.jsonl'), text = readFileSync(journal, 'utf8')
  const digest = two.review().digest
  writeFileSync(journal, text.replaceAll(digest, 'f'.repeat(64)))
  refused(two, one.cwd, /journal .* cannot be verified/)
  writeFileSync(journal, text)
  appendFileSync(journal, JSON.stringify({source: 'human:approve-tests', decision: 'ALLOW', reviewDigest: digest}) + '\n')
  refused(two, one.cwd, /journal .* cannot be verified/)
})

test('the options exclude a revision or digest, and an agent cannot run the command', t => {
  const {one, two} = stacked(t)
  for (const args of [['--from'], ['--from', one.cwd, '--rev', '1'], ['--from', one.cwd, '--digest', 'a'.repeat(64)], ['--from', one.cwd, '--from', one.cwd]]) {
    const r = two.sb('approve-tests', ...args)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /usage: stopbar approve-tests/)
  }
  const command = `npx stopbar approve-tests --from "${one.cwd.replaceAll('\\', '/')}"`
  const r = handle(JSON.stringify({hook_event_name: 'PreToolUse', session_id: 's', cwd: two.cwd, tool_name: 'Bash', tool_input: {command}}), 'claude')
  assert.equal(r.code, 2)
  assert.equal(two.commitGate().status, 1)
})
