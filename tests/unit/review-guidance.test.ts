// What `status`, the refusals and `review-tests` tell a person: every blocker, the file and the command to run.
import test from 'node:test'
import assert from 'node:assert/strict'
import {listed} from '../../dist/review-tests.js'
import {repository} from './review-helpers.ts'

test('status calls a gate stale while the tree holds uncounted changes, and lists every blocker', t => {
  const repo = repository(t)
  repo.init()
  repo.gates()
  assert.match(repo.ok('status'), /^build +ok at revision \d+/m)
  repo.write('a.test.js', 'one\nthree\n')
  repo.gates()
  repo.write('app.js', '// later edit\n')
  const text = repo.ok('status')
  assert.match(text, /^build +stale: passed at revision \d+, before the current changes/m)
  assert.match(text, /^full tests +stale: passed at revision \d+, before the current changes/m)
  const blocked = /^commit +blocked: (.*)$/m.exec(text)![1]
  assert.match(blocked, /not yet counted/)
  assert.match(blocked, /approve-tests --rev 1/)
  assert.equal(repo.json('status', '--json').commitBlockedBy, blocked)
  repo.gates()
  assert.match(repo.ok('status'), /^build +ok at revision \d+/m)
})

test('status announces the review of a changed test before a gate run has counted it', t => {
  const repo = repository(t)
  repo.init()
  repo.gates()
  repo.write('a.test.js', 'one\nthree\n')
  assert.match(repo.ok('status'), /^commit +blocked: .*not yet counted.*; .*a\.test\.js.*human/m)
  repo.write('a.test.js', 'one\ntwo\n')
  repo.write('app.js', '// code only\n')
  repo.write('new.test.js', 'a new test needs no review\n')
  assert.doesNotMatch(repo.ok('status'), /human/)
})

test('a test added after a review is named with the next step, in status, the commit hook and Stop', t => {
  const repo = repository(t)
  repo.init()
  repo.write('a.test.js', 'one\nthree\n')
  repo.gates()
  repo.approve()
  repo.write('late.test.js', 'new\n')
  repo.gates()
  const stop = repo.sb('git-hook', 'pre-commit')
  assert.equal(stop.status, 1)
  for (const text of [repo.ok('status'), repo.json('status', '--json').commitBlockedBy, stop.stderr]) {
    assert.match(text, /review changed: .*late\.test\.js/)
    assert.doesNotMatch(text, /a\.test\.js/)
    assert.match(text, /human must run `stopbar review-tests`, then `stopbar approve-tests --rev 1` with the `--digest`/)
  }
  // public outputs keep the reason and leave out the path
  assert.match(repo.json('attest').gates.why, /review changed/)
  assert.doesNotMatch(JSON.stringify(repo.json('attest')), /late\.test\.js/)
  assert.doesNotMatch(repo.ok('status', '--agent'), /late\.test\.js/)
})

test('a withdrawn test change and a moved base have their own reason', t => {
  const repo = repository(t)
  const one = repo.worktree('one', 'main')
  one.init('--base-ref', 'main')
  one.write('a.test.js', 'one\nthree\n')
  one.write('b.test.js', 'two\n')
  one.gates()
  one.approve()
  repo.write('app.js', '// base code\n')
  repo.git('commit', '-am', 'base moved')
  assert.match(one.ok('status'), /review changed: the base ref main moved/)
  repo.git('reset', '-q', '--hard', 'HEAD~1')
  assert.match(one.ok('status'), /^commit +allowed/m)
  one.write('b.test.js', 'one\n')
  one.gates()
  assert.match(one.ok('status'), /review changed: an approved test change is no longer there/)
})

test('a tainted commit points to the review with a digest first', t => {
  const repo = repository(t)
  repo.init()
  repo.write('a.test.js', 'one\nthree\n')
  repo.gates()
  for (const text of [repo.ok('status'), repo.commitGate().stderr]) {
    assert.match(text, /stopbar review-tests.*stopbar approve-tests --rev 1` with the `--digest`/)
  }
})

test('init names committed test changes as differences from the base, not as uncommitted', t => {
  const repo = repository(t)
  const one = repo.worktree('one', 'main')
  one.write('a.test.js', 'one\nthree\n')
  one.git('commit', '-am', 'committed')
  const out = one.init('--base-ref', 'main')
  assert.match(out, /WARN: test or test-config changes against main: existing test M a\.test\.js/)
  assert.doesNotMatch(out, /uncommitted/)
  assert.match(out, /approve-tests --from/)
})

test('review-tests counts added and removed lines without changing the digest', t => {
  const repo = repository(t)
  repo.init()
  repo.write('a.test.js', 'one\ntwo\nthree\n')
  repo.write('b.test.js', 'changed\nmore\n')
  repo.write('c.test.js', 'new\n')
  repo.write('d.test.js', Buffer.from([0, 1, 2, 255]))
  repo.gates()
  const report = repo.review()
  const lines = Object.fromEntries(report.changes.map((c: {path: string; added: number; removed: number; onlyAdded: boolean}) => [c.path, [c.added, c.removed, c.onlyAdded]]))
  assert.deepEqual(lines, {'a.test.js': [1, 0, true], 'b.test.js': [2, 1, false], 'c.test.js': [1, 0, true], 'd.test.js': [null, null, null]})
  assert.match(repo.ok('approve-tests', '--rev', String(report.reviewRevision), '--digest', report.digest), /tainted=false/)
})

test('--require-digest refuses an approval by revision alone', t => {
  const repo = repository(t)
  repo.init('--require-digest')
  repo.write('a.test.js', 'one\nthree\n')
  repo.gates()
  const r = repo.sb('approve-tests', '--rev', '1')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /requires --digest.*stopbar review-tests/)
  assert.equal(repo.json('status', '--agent').action, 'request_review')
  assert.equal(repo.json('attest').config.requireDigest, true)
  repo.approve()
  assert.equal(repo.commitGate().status, 0)
})

test('attest writes its report to stdout for every exit code, and --require-allow fails on a blocked state', t => {
  const repo = repository(t)
  repo.init()
  const plain = repo.sb('attest'), strict = repo.sb('attest', '--require-allow')
  assert.deepEqual([plain.status, strict.status], [0, 1])
  assert.equal(JSON.parse(strict.stdout).evidence.decision, 'BLOCK')
  assert.equal(strict.stdout, plain.stdout)
  assert.match(strict.stderr, /attest: the decision is BLOCK/)
  assert.equal(repo.sb('attest', '--format', 'md', '--require-allow').status, 1)
  repo.gates()
  const allowed = repo.sb('attest', '--require-allow')
  assert.deepEqual([allowed.status, JSON.parse(allowed.stdout).evidence.decision, allowed.stderr], [0, 'ALLOW', ''])
})

test('status reports a missing base ref, also while a changed test is not counted yet', t => {
  const repo = repository(t)
  repo.git('branch', 'base')
  repo.init('--base-ref', 'base')
  repo.gates()
  repo.git('branch', '-D', 'base')
  repo.write('a.test.js', 'one\nthree\n')
  assert.match(repo.ok('status'), /^commit +blocked: .*not yet counted.*; review unavailable: .*the base ref base/m)
  assert.match(repo.json('status', '--json').commitBlockedBy, /review unavailable/)
})

test('a base that moved is named before and after its merge', t => {
  const repo = repository(t)
  const one = repo.worktree('one', 'main')
  one.init('--base-ref', 'main')
  one.write('a.test.js', 'one\nthree\n')
  one.gates()
  one.approve()
  one.git('commit', '-am', 'approved test change')
  repo.write('c.test.js', 'from the base\n')
  repo.git('add', '.')
  repo.git('commit', '-m', 'a new test in the base')
  assert.match(one.ok('status'), /review changed: the base ref main moved\. A human/)
  one.git('merge', '-q', '--no-edit', 'main')
  one.gates()
  const text = one.ok('status')
  assert.match(text, /review changed: the base ref main moved/)
  assert.doesNotMatch(text, /no longer there|c\.test\.js/)
})

test('the announced review names only the files that need one', t => {
  const repo = repository(t)
  const one = repo.worktree('one', 'main')
  one.init('--base-ref', 'main')
  one.gates()
  repo.write('b.test.js', 'changed in the base\n')
  repo.git('commit', '-am', 'base test change')
  one.git('checkout', 'main', '--', 'b.test.js')
  one.write('a.test.js', 'one\nthree\n')
  one.write('new.test.js', 'new\n')
  const text = one.ok('status')
  assert.match(text, /a\.test\.js/)
  assert.doesNotMatch(text, /new\.test\.js|same as base ref/)
})

test('attest refuses an unknown option, so a misspelled --require-allow cannot pass a job', t => {
  const repo = repository(t)
  repo.init()
  for (const args of [['--require-alow'], ['--format'], ['extra']]) {
    const r = repo.sb('attest', ...args)
    assert.deepEqual([r.status, r.stdout], [1, ''])
    assert.match(r.stderr, /usage: stopbar attest/)
  }
})

test('a control character in a file name is shown escaped', () => {
  assert.equal(listed(['M a\n\u001b[2Kcommit     allowed.test.js']), 'M a\\u{a}\\u{1b}[2Kcommit     allowed.test.js')
})

test('without a base ref, a merge after the commit of an approved change says that HEAD moved', t => {
  const repo = repository(t)
  const one = repo.worktree('one', 'main')
  one.init()
  one.write('a.test.js', 'one\nthree\n')
  one.gates()
  one.approve()
  one.git('commit', '-am', 'approved test change')
  repo.git('rm', '-q', 'b.test.js')
  repo.git('commit', '-m', 'remove a test')
  one.git('merge', '-q', '--no-edit', 'main')
  one.gates()
  assert.match(one.ok('status'), /review changed: HEAD moved\. A human/)
  one.write('late.test.js', 'new\n')
  one.gates()
  assert.match(one.ok('status'), /review changed: 1 change\(s\).*\(A late\.test\.js\)/)
})
