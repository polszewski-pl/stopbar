// The gates judge the working tree, `git commit` writes the index. A real `git commit` with the installed native hook:
// a difference is reported and logged, and the commit still goes on (a partial commit is normal work).
import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {removeDir, tempDir} from '../lib.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const WARNING = /WARNING \(stopbar\): the commit differs from the tree that the gates checked/

function fixture(t: TestContext) {
  const top = tempDir('unit-commit-index'), dir = join(top, 'repo with space')
  t.after(() => removeDir(top))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, {GIT_CONFIG_GLOBAL: join(top, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1'})
  execFileSync('git', ['init', '-q', '--template=', '--initial-branch=main', dir], {env})
  const options = {cwd: dir, env, encoding: 'utf8' as const, windowsHide: true}
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], options)
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
  const commit = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'work', ...args], options)
    return {code: r.status, text: r.stdout + r.stderr}
  }
  const gates = () => { for (const g of ['build', 'test']) execFileSync(process.execPath, [cli, 'run', g], options) }
  const logged = () => readFileSync(join(dir, '.git', 'stopbar', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    .filter(e => e.source === 'hook-timing' && e.gitHook === 'pre-commit').at(-1)
  write('.gitignore', 'kept.log\n')
  write('app.js', 'module.exports = 2\n')
  write('lib.js', 'module.exports = 1\n')
  write('app.test.js', "require('node:assert').equal(require('./app.js'), 2)\n")
  git('add', '-A'); git('commit', '-qm', 'base')
  execFileSync(process.execPath, [cli, 'init', '--build', 'node --check app.js', '--test', 'node app.test.js', '--hooks', 'git', '--no-pin', '--require-run'], options)
  return {git, write, commit, gates, logged, dir, options}
}

test('staged content that no gate saw is named, logged and still committed', t => {
  const f = fixture(t)
  f.write('app.js', 'module.exports = 3\n')
  f.git('add', 'app.js')
  f.write('app.js', 'module.exports = 2 // tested\n')
  f.gates()
  const r = f.commit()
  assert.equal(r.code, 0, r.text)
  assert.match(r.text, WARNING)
  assert.match(r.text, /other content: "app\.js"/)
  assert.match(r.text, /git commit --amend/)
  assert.deepEqual(f.logged().indexDiffers, {changed: 1, notCommitted: 0, notInTree: 0})
  assert.equal(f.git('show', 'HEAD:app.js').trim(), 'module.exports = 3')
})

test('a commit of the tested tree has no warning: git add, commit -a, a tracked file that .gitignore names', t => {
  const f = fixture(t)
  f.write('app.js', 'module.exports = 2 // one\n'); f.git('add', '-A'); f.gates()
  const plain = f.commit()
  assert.equal(plain.code, 0, plain.text)
  assert.doesNotMatch(plain.text, WARNING)
  assert.equal(f.logged().indexDiffers, undefined)
  f.write('app.js', 'module.exports = 2 // two\n'); f.gates()
  const all = f.commit('-a')
  assert.equal(all.code, 0, all.text)
  assert.doesNotMatch(all.text, WARNING, 'commit -a hands the hook its own index')
  f.write('kept.log', 'one\n'); f.git('add', '-f', 'kept.log'); f.gates()
  assert.doesNotMatch(f.commit().text, WARNING, 'force-added')
  f.write('app.js', 'module.exports = 2 // three\n'); f.gates()
  const later = f.commit('-a')
  assert.equal(later.code, 0, later.text)
  assert.doesNotMatch(later.text, WARNING, 'no lasting warning for a tracked file that .gitignore names')
})

test('a file left out, a partial commit by path and a file deleted only in the working tree are reported', t => {
  const f = fixture(t)
  f.write('new file.js', 'module.exports = 5\n'); f.write('app.js', 'module.exports = 2 // x\n'); f.git('add', 'app.js'); f.gates()
  const left = f.commit()
  assert.equal(left.code, 0, left.text)
  assert.match(left.text, /not in the commit: "new file\.js"/)
  assert.deepEqual(f.logged().indexDiffers, {changed: 0, notCommitted: 1, notInTree: 0})
  f.git('add', '-A'); f.gates(); assert.doesNotMatch(f.commit().text, WARNING)

  f.write('app.js', 'module.exports = 2 // y\n'); f.write('lib.js', 'module.exports = 7\n'); f.git('add', '-A'); f.gates()
  const path = f.commit('--', 'app.js')
  assert.equal(path.code, 0, path.text)
  assert.match(path.text, /other content: "lib\.js"/, 'git commit <path> hands the hook an index with that path only')
  f.gates(); assert.doesNotMatch(f.commit().text, WARNING)

  rmSync(join(f.dir, 'lib.js')); f.write('app.js', 'module.exports = 2 // z\n'); f.git('add', 'app.js'); f.gates()
  const gone = f.commit()
  assert.equal(gone.code, 0, gone.text)
  assert.match(gone.text, /only in the commit: "lib\.js"/)
  assert.deepEqual(f.logged().indexDiffers, {changed: 0, notCommitted: 0, notInTree: 1})
})

test('the warning lists few names, and a refused commit has only its refusal', t => {
  const f = fixture(t)
  for (let i = 0; i < 6; i++) f.write(`extra-${i}.js`, `${i}\n`)
  f.write('app.js', 'module.exports = 2 // w\n'); f.git('add', 'app.js')
  const refused = f.commit()
  assert.equal(refused.code, 1)
  assert.doesNotMatch(refused.text, WARNING)
  f.gates()
  const r = f.commit()
  assert.equal(r.code, 0, r.text)
  assert.match(r.text, /not in the commit: "extra-0\.js", "extra-1\.js", "extra-2\.js" and 3 more/)
  assert.doesNotMatch(r.text, /extra-3/)
})

test('a file added with git add -N is reported as left out', t => {
  const f = fixture(t)
  f.write('later.js', 'module.exports = 4\n'); f.git('add', '-N', 'later.js')
  f.write('app.js', 'module.exports = 2 // n\n'); f.git('add', 'app.js'); f.gates()
  const r = f.commit()
  assert.equal(r.code, 0, r.text)
  assert.match(r.text, /not in the commit: "later\.js"/)
  assert.deepEqual(f.logged().indexDiffers, {changed: 0, notCommitted: 1, notInTree: 0})
})

test('an index that cannot be compared gives a warning and does not refuse the commit', t => {
  const f = fixture(t)
  f.write('app.js', 'module.exports = 2 // c\n'); f.git('add', 'app.js'); f.gates()
  f.write('.git/broken-index', 'not an index')
  const r = spawnSync(process.execPath, [cli, 'git-hook', 'pre-commit'], {...f.options, env: {...f.options.env, GIT_INDEX_FILE: join(f.dir, '.git', 'broken-index')}})
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout + r.stderr, /WARNING \(stopbar\): could not compare the commit/)
  assert.equal(f.logged().indexDiffers, 'unknown')
})

test('the advice does not touch an earlier commit, and hidden characters in a name are visible', t => {
  const f = fixture(t)
  f.write('a\u202eb.js', '1\n'); f.write('app.js', 'module.exports = 2 // h\n'); f.git('add', 'app.js'); f.gates()
  const r = f.commit()
  assert.equal(r.code, 0, r.text)
  assert.ok(r.text.includes('not in the commit: "a\\u{202e}b.js"'), JSON.stringify(r.text))
  assert.match(r.text, /run `git commit --amend` after this commit succeeds and before you push/)
})

test('a warning that nobody reads any more does not stop the commit, and a refusal stays a refusal', async t => {
  const f = fixture(t)
  const unread = async () => {
    const child = spawn('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'work'], {cwd: f.dir, env: f.options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
    child.stdout.destroy(); child.stderr.destroy()
    return (await once(child, 'close'))[0]
  }
  f.write('left out.js', '1\n'); f.write('app.js', 'module.exports = 2 // p\n'); f.git('add', 'app.js')
  const base = f.git('rev-parse', 'HEAD')
  assert.notEqual(await unread(), 0)
  assert.equal(f.git('rev-parse', 'HEAD'), base, 'refused without the gates')
  f.gates()
  await unread()
  assert.deepEqual(f.logged().indexDiffers, {changed: 0, notCommitted: 1, notInTree: 0})
  assert.equal(f.git('rev-parse', 'HEAD~1'), base, 'the allowed commit exists')
})
