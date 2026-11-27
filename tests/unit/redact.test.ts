import assert from 'node:assert/strict'
import {test} from 'node:test'
import {redactSecretTarget} from '../../dist/hook.js'

test('redactSecretTarget: a path in the repository is relative, one outside it keeps only its file name', () => {
  assert.equal(redactSecretTarget('C:\\work\\repo\\.env', 'C:\\work\\repo', 'win32'), '.env')
  assert.equal(redactSecretTarget('c:/WORK/repo/config/.env.local', 'C:\\work\\repo', 'win32'), 'config/.env.local')
  assert.equal(redactSecretTarget('/home/dev/repo/secrets/db.txt', '/home/dev/repo', 'linux'), 'secrets/db.txt')
  assert.equal(redactSecretTarget('/home/dev/.ssh/id_rsa', '/home/dev/repo', 'linux'), '…/id_rsa')
  assert.equal(redactSecretTarget('~/.ssh/id_ed25519', '/home/dev/repo', 'linux'), '…/id_ed25519')
  assert.equal(redactSecretTarget('C:\\Users\\dev\\.ssh\\id_rsa', 'C:\\work\\repo', 'win32'), '…/id_rsa')
  // relative tokens and the other trigger kinds stay readable
  for (const t of ['.env', 'server.key', 'certs/server.key', 'src/../.env', 'printenv', 'Get-ChildItem Env:', 'find .env*', '.e""nv']) {
    assert.equal(redactSecretTarget(t, '/home/dev/repo', 'linux'), t)
  }
})

test('redactSecretTarget: never a secret value, a token or a key (negative redaction test)', () => {
  const VALUES = ['sk-ant-api03-AbCdEf0123456789xyz', 'supersecretvalue123', 'ghp_0123456789abcdefABCDEF0123456789abcd',
    'AKIAIOSFODNN7EXAMPLE', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'xoxb-1234567890-abcdefghij', 'glpat-AbCdEf012345']
  const raws = [
    '//api.example.invalid/secrets/sk-ant-api03-AbCdEf0123456789xyz',
    'https://user:supersecretvalue123@example.invalid/secrets/x',
    'secrets/SECRET=supersecretvalue123',
    '.env.supersecretvalue123',
    'secrets/ghp_0123456789abcdefABCDEF0123456789abcd.txt',
    '**/secrets/** AKIAIOSFODNN7EXAMPLE',
    'secrets/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
    'secrets/xoxb-1234567890-abcdefghij',
    '.env glpat-AbCdEf012345',
  ]
  for (const raw of raws) {
    for (const platform of ['linux', 'win32'] as const) {
      const out = redactSecretTarget(raw, '/home/dev/repo', platform)
      for (const v of VALUES) assert.ok(!out.includes(v) && !out.includes(v.slice(0, 12)), `${raw} -> ${out} leaks ${v}`)
      assert.ok(!out.includes('example.invalid'), `${raw} -> ${out} keeps the host`)
      assert.ok(out.length <= 120, out)
    }
  }
  assert.ok(redactSecretTarget('secrets/' + 'a'.repeat(400), '/r', 'linux').length <= 120)
})

test('redactSecretTarget: a file whose name (last path segment) is itself a token is [REDACTED]', () => {
  const GHP = 'ghp_1234567890abcdef1234567890abcdef1234'
  const cases: [string, string, string, string][] = [
    [`secrets/${GHP}.txt`, '/home/dev/repo', 'linux', 'secrets/[REDACTED].txt'],
    [`/home/dev/repo/secrets/${GHP}.txt`, '/home/dev/repo', 'linux', 'secrets/[REDACTED].txt'],
    [`/home/dev/.config/${GHP}.txt`, '/home/dev/repo', 'linux', '…/[REDACTED].txt'],
    [`C:\\Users\\dev\\${GHP}.txt`, 'C:\\work\\repo', 'win32', '…/[REDACTED].txt'],
    [`${GHP}.txt`, '/home/dev/repo', 'linux', '[REDACTED].txt'],
    [`.env.${GHP}`, '/home/dev/repo', 'linux', '.env.[REDACTED]'],
  ]
  for (const [raw, root, platform, want] of cases) {
    const out = redactSecretTarget(raw, root, platform)
    assert.equal(out, want, raw)
    assert.ok(!out.includes(GHP.slice(0, 12)) && !out.includes(GHP.slice(-12)), `${raw} -> ${out}`)
  }
})
