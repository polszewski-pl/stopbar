import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'

const workflow = (name:string) => readFileSync(join(import.meta.dirname, '../../.github/workflows', name + '.yml'), 'utf8').replaceAll('\r', '')
const job = (text:string, name:string) => text.split('\n  ' + name + ':\n')[1]?.split(/\n  [a-z-]+:\n/)[0] ?? ''

test('every release must replay transitions after compiling the pinned Lean project', () => {
  const ci = workflow('ci')
  assert.match(ci, /^  workflow_call:/m)
  const lean = job(ci, 'lean')
  const proof = lean.indexOf('run: node scripts/verify-lean.ts --local')
  const replay = lean.indexOf('run: node bench/operations/compare-lean.ts --local')
  assert.ok(proof >= 0 && replay > proof, 'missing replay after a successful Lean build')
  assert.doesNotMatch(lean, /continue-on-error:|\|\| true|^\s+if:/m)
  assert.match(workflow('release'), /uses: \.\/\.github\/workflows\/ci\.yml/)
})

test('release stability runs the actual command hook on three systems after verifying the client', () => {
  const command = job(workflow('stability'), 'command')
  assert.match(command, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
  assert.match(command, /startsWith\(github.head_ref, 'release\/stopbar-'\)/)
  assert.match(command, /os: \[ubuntu-latest, macos-latest, windows-latest\]/)
  const verify = command.indexOf('Get-FileHash')
  const run = command.indexOf('node bench/operations/claude-command.ts')
  assert.ok(verify >= 0 && run > verify, 'verified client must precede the real client check')
  assert.doesNotMatch(command, /continue-on-error:|\|\| true|secrets\./)
})

test('the shell gate runs with the same verified client, and the commit trials run on the same three systems', () => {
  const command = job(workflow('stability'), 'command')
  const guard = command.indexOf("throw 'Unexpected client on PATH'")
  const shell = command.indexOf('run: node bench/operations/claude-shell.ts\n')
  const commits = command.indexOf('run: node bench/operations/git-gate.ts\n')
  assert.ok(guard >= 0 && shell > guard, 'the client on PATH must be checked before the shell gate')
  assert.ok(commits > 0, 'missing commit trials')
})
