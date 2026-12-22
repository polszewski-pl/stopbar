import test from 'node:test'
import assert from 'node:assert/strict'
import {secretInCommand} from '../../src/classify.ts'
import {makeConfig} from '../../src/config.ts'

const {paths} = makeConfig({buildCmd: 'npm run build', fullTestCmd: 'npm test'})
const pattern = (cmd: string) => secretInCommand(cmd, paths)?.pattern ?? null

test('commands that print a stored credential count as a secret read', () => {
  for (const cmd of ['gh auth token', 'gh auth token --hostname github.com', 'gh.exe auth token', 'X=$(gh auth token) make', 'g""h auth token',
    'gh auth status --show-token', 'gh auth status -t', 'gh auth status --hostname github.com -t']) assert.equal(pattern(cmd), 'cli:gh auth token', cmd)
  for (const cmd of ['aws configure export-credentials', 'aws configure export-credentials --format env', 'aws --profile dev configure export-credentials'])
    assert.equal(pattern(cmd), 'cli:aws configure export-credentials', cmd)
})

test('neighbouring commands that print no credential stay ordinary', () => {
  for (const cmd of ['gh auth status', 'gh auth login', 'gh pr list', 'gh auth token-help', 'aws configure list', 'aws s3 ls', 'gh auth status && make -t'])
    assert.equal(pattern(cmd), null, cmd)
})
