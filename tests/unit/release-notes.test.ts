import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {tempDir, removeDir} from '../lib.ts'

const root = join(import.meta.dirname, '../..')
const dir = tempDir('unit-release-notes')
after(() => removeDir(dir))
const read = (file: string) => readFileSync(join(root, file), 'utf8').replaceAll('\r', '')
const workflow = read('.github/workflows/release.yml')
const verify = workflow.slice(workflow.indexOf('  verify:'), workflow.indexOf('  ci:'))
const release = workflow.slice(workflow.indexOf('\n  github-release:'))
const check = 'node scripts/release-notes.mjs "$GITHUB_REF_NAME"'
const notes = (tag: string, md: string) => {
  writeFileSync(join(dir,'CHANGELOG.md'),md)
  return spawnSync(process.execPath,[join(root,'scripts/release-notes.mjs'),tag],{cwd: dir, encoding:'utf8'})
}

test('the release workflow validates and renders the same changelog before npm and for GitHub', () => {
  assert.ok(verify.includes(check), 'verify must check release notes before CI and publish')
  assert.ok(release.includes(check), 'GitHub must use the same release notes parser')
  assert.match(workflow, /\n  ci:\n    needs: verify/)
  assert.match(workflow, /npm publish .*--provenance/)
  assert.doesNotMatch(read('CHANGELOG.md'), /^## \[1\.5\.0\].*unreleased/im)
})

test('release notes accept bracketed and plain versions with real dates and stop before older versions', () => {
  for (const version of ['[2.0.1]', '2.0.1']) {
    const p = notes('v2.0.1', '# Changes\r\n\r\n## '+version+' (2024-02-29)\r\n\r\n### Fixed\r\n- Works.\r\n\r\n## 2.0.0 (2024-01-01)\r\n- Old.')
    assert.equal(p.status, 0, p.stderr)
    assert.equal(p.stdout.trim(), '### Fixed\n- Works.')
  }
})

test('no notes are emitted for missing, undated, unreleased, invalid, duplicate or empty sections', () => {
  const title = '## [2.0.1] (2026-12-13)'
  for (const md of ['## 2.0.10 (2026-12-13)\n- Old', '## 2.0.1\n- No date', '## [2.0.1] (unreleased)\n- Draft',
    '## 2.0.1 (2026-02-29)\n- Invalid', title+'\n- A\n## 2.0.1 (2026-12-12)\n- B',
    title+'\n- A\n## [2.0.1] (unreleased)\n- B', title+'\n  \n## 2.0.0 (2026-11-01)\n- Old', title+'\n### Fixed\n']) {
    const p = notes('v2.0.1',md)
    assert.equal(p.status, 1, md)
    assert.match(p.stderr,/CHANGELOG\.md/)
    assert.equal(p.stdout,'')
  }
})
