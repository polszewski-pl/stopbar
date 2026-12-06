import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {after, test} from 'node:test'
import {shellFileLookup} from '../../dist/hook.js'
import {removeDir, tempDir} from '../lib.ts'

const root = tempDir('unit-shell-file-lookup')
const nested = join(root, 'nested')
mkdirSync(nested)
writeFileSync(join(nested, 'child.txt'), '')
writeFileSync(join(root, 'parent.txt'), '')
after(() => removeDir(root))

test('a relative shell directory is resolved against the event cwd', () => {
  const exists = shellFileLookup({cwd: root, stopbar: {adapter: 'codex', shellDir: 'nested'}})
  assert.equal(exists('child.txt'), true)
})

test('a bare file name is looked up only in the shell directory', () => {
  const exists = shellFileLookup({cwd: root, stopbar: {adapter: 'cursor', shellDir: nested}})
  assert.equal(exists('parent.txt'), false)
  assert.equal(exists(join(root, 'parent.txt')), true)
})

test('events without an adapter shell directory use the event cwd', () => {
  assert.equal(shellFileLookup({cwd: nested})('child.txt'), true)
  assert.equal(shellFileLookup({cwd: nested, stopbar: {adapter: 'gemini', shellDir: ''}})('parent.txt'), false)
})

test('events without cwd use the hook process directory', () => {
  const name = relative(process.cwd(), join(nested, 'child.txt'))
  assert.equal(shellFileLookup({})(name), true)
})
