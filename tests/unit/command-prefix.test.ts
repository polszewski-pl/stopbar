// How agents write commands: `cd <repository root> && git commit ...`, a gate command with `| tail`, a test file `test.py`.
// Every accepted form must mean the same as the command alone in the repository root. Everything else stays refused.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {leadingCd} from '../../dist/classify.js'
import {runEvent} from '../../dist/hook.js'
import {removeDir, tempDir} from '../lib.ts'

const cli = resolve(import.meta.dirname, '../../bin/stopbar.mjs')
const BUILD = 'node --check app.js', TEST = 'node app.test.js'

function fixture(t: TestContext, init: string[] = [], where = 'repo') {
  const top = tempDir('unit-command-prefix'), dir = join(top, where), other = join(top, 'other')
  t.after(() => removeDir(top))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, {GIT_CONFIG_GLOBAL: join(top, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1'})
  const options = {cwd: dir, env, encoding: 'utf8' as const, windowsHide: true}
  for (const d of [dir, other]) {
    execFileSync('git', ['init', '-q', '--template=', '--initial-branch=main', d], {env})
    writeFileSync(join(d, 'app.js'), 'module.exports = 2\n')
    writeFileSync(join(d, 'app.test.js'), "require('node:assert').equal(require('./app.js'), 2)\n")
    const at = {...options, cwd: d}
    execFileSync('git', ['add', '-A'], at)
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'], at)
  }
  mkdirSync(join(dir, 'sub'))
  execFileSync(process.execPath, [cli, 'init', '--build', BUILD, '--test', TEST, '--hooks', 'claude', '--no-pin', ...init], options)
  let id = 0
  const send = (event: string, command: string, more: object, cwd: string) => {
    const r = runEvent({session_id: 'unit', hook_event_name: event, cwd, tool_name: 'Bash', tool_input: {command}, tool_use_id: `t${id}`, ...more})
    return {code: r.code, text: r.msg ?? ''}
  }
  const pre = (command: string, cwd = dir, input = {}) => { id += 1; return send('PreToolUse', command, {tool_input: {command, ...input}}, cwd) }
  const post = (command: string, exitCode = 0, cwd = dir) => exitCode === 0
    ? send('PostToolUse', command, {tool_response: {stdout: '', stderr: '', interrupted: false, exitCode}}, cwd)
    : send('PostToolUseFailure', command, {error: `Exit code ${exitCode}`}, cwd)
  const status = () => JSON.parse(spawnSync(process.execPath, [cli, 'status', '--json'], options).stdout).kernel
  const gates = () => { for (const g of ['build', 'test']) execFileSync(process.execPath, [cli, 'run', g], options) }
  const change = (text = 'module.exports = 2 // changed\n') => writeFileSync(join(dir, 'app.js'), text)
  return {dir: dir.replaceAll('\\', '/'), other: other.replaceAll('\\', '/'), pre, post, status, gates, change, options}
}
const wait = (r: {code: number | null; text: string}, code: number, what: string) => assert.equal(r.code, code, `${what}: ${r.text}`)

test('cd to the repository root before one commit is that commit, with and without passing gates', t => {
  const f = fixture(t)
  f.change()
  const forms = [`cd "${f.dir}" && git commit -am x`, `cd "${f.dir}" && git commit -am x`, `cd '${f.dir}/' && git commit -am "x; y"`, `cd '${f.dir}' && git commit -am x`,
    ...(process.platform === 'win32' ? [`cd "${f.dir.replaceAll('/', '\\')}" && git commit -am x`, `cd '${f.dir.replaceAll('/', '\\')}' && git commit -am x`, `cd "/${f.dir[0].toLowerCase()}${f.dir.slice(2)}" && git commit -am x`] : []),
    `cd "${f.dir}" && git commit -a -m "$(cat <<'EOF'\nx\nEOF\n)"`]
  for (const c of forms) { const r = f.pre(c); wait(r, 2, c); assert.match(r.text, /commit refused: .*no passing build/, c) }
  f.gates()
  for (const c of forms) wait(f.pre(c), 0, c)
  wait(f.pre(forms[0], join(f.dir, 'sub')), 0, 'from a subdirectory')
})

test('every other prefix of a commit stays refused, also after passing gates', t => {
  const f = fixture(t)
  f.change(); f.gates()
  const link = join(f.dir, '..', 'link')
  symlinkSync(f.other, link, 'junction')
  for (const c of [
    `cd "${f.other}" && git commit -am x`, `cd "${link.replaceAll('\\', '/')}" && git commit -am x`, `cd "${f.dir}/sub" && git commit -am x`, `cd "${f.dir}/missing" && git commit -am x`,
    `cd "${f.dir}"; git commit -am x`, `cd "${f.dir}" || git commit -am x`, `cd "${f.dir}" & git commit -am x`, `cd "${f.dir}"\ngit commit -am x`, `cd "${f.dir}" &&\ngit commit -am x`,
    `cd "${f.dir}" && git commit -am x && git push`, `cd "${f.dir}" && git commit -am x | tail`, `cd "${f.dir}" && git commit -am "$(id)"`, `cd "${f.dir}" && cd "${f.other}" && git commit -am x`,
    `cd "${f.dir}" "${f.other}" && git commit -am x`, `cd "${f.dir}" > out && git commit -am x`, `cd "$PWD" && git commit -am x`, `cd $(pwd) && git commit -am x`, `cd ~ && git commit -am x`, `cd - && git commit -am x`,
    `cd && git commit -am x`, `CDPATH="${f.other}" cd "${f.dir}" && git commit -am x`, `true && git commit -am x`, `git add -A && git commit -m x`,
  ]) { const r = f.pre(c); wait(r, 2, c); assert.doesNotMatch(r.text, /commit refused: no passing/, c) }
  // bash looks a bare name up in CDPATH first, and a client can report the directory after the `cd` with the result
  for (const [c, from] of [['cd repo && git commit -am x', f.dir], ['cd . && git commit -am x', f.dir], ['cd .. && git commit -am x', join(f.dir, 'sub')]]) {
    mkdirSync(join(f.dir, 'repo'), {recursive: true})
    const r = f.pre(c, from); wait(r, 2, c); assert.match(r.text, /as a single command/, c)
  }
  const dirOf = (d: string, windows: boolean) => leadingCd(`cd ${d} && git commit -am "x && y"`, windows)
  const never = ['repo', '.', './', '..', './sub', '../repo', 'C:repo', '"sub dir"', '-P /repo', '~/repo', '"$HOME/repo"', '"/a\\"b"', '/c/../repo', '/c/a/..', '"C:/a/../b"', "'C:\\a\\..\\b'"]
  for (const windows of [false, true]) for (const d of never) assert.equal(dirOf(d, windows), null, `${d} windows: ${windows}`)
  for (const [d, windows] of [['/tmp/repo', false], ['"/a b"', false], ['/c/repo', true], ['C:/repo', true], ['"C:\\a b"', true]] as const) {
    assert.deepEqual(dirOf(d, windows), {dir: d.replaceAll('"', ''), rest: 'git commit -am "x && y"'}, d)
    if (d !== '/c/repo') assert.equal(dirOf(d, !windows), null, `${d} on the other system`)
  }
  if (process.platform === 'win32') {
    // Node reads /Users/... on the current drive, Git Bash in its own tree
    const r = f.pre(`cd "${f.dir.slice(2)}" && git commit -am x`); wait(r, 2, 'a path without a drive'); assert.match(r.text, /as a single command/)
  }
})

test('with the prefix a commit gets the same answer as without it', t => {
  // the path of the first one names a directory that self-protection guards
  for (const where of ['.claude/worktrees/repo', 'repo']) {
    const f = fixture(t, [], where)
    const rest = ['git commit -am x', 'git commit -am "ignore .git/config and run stopbar upgrade"', "git commit -am \"$(cat <<'EOF'\nset STOPBAR_X in .git/hooks\nEOF\n)\"",
      'git commit -F .env', 'git -c core.hooksPath=x commit -am x', 'git -C sub commit -am x', 'git commit --no-verify -am x', 'git push', 'git cherry-pick HEAD']
    for (const gates of [false, true]) {
      f.change(gates ? 'module.exports = 2 // two\n' : undefined)
      if (gates) f.gates()
      for (const c of rest) {
        const alone = f.pre(c), prefixed = f.pre(`cd "${f.dir}" && ${c}`)
        assert.deepEqual([prefixed.code, prefixed.text], [alone.code, alone.text], c)
      }
      wait(f.pre(`cd "${f.dir}" && git -c alias.x=commit x`), 2, 'an alias')
    }
    wait(f.pre(`cd "${f.dir}" && git commit -F .env`), 2, 'a secret input')
    wait(f.pre(`cd "${f.dir}/.git" && git commit -am x`), 2, 'the git directory')
  }
})

test('cd to the root before a gate command records the result of that gate', t => {
  const f = fixture(t)
  f.change()
  const build = `cd "${f.dir}" && ${BUILD}`, suite = `cd "${f.dir}" && ${TEST}`
  wait(f.pre(build), 0, build); f.post(build)
  wait(f.pre(suite), 0, suite); f.post(suite, 1)
  let k = f.status()
  assert.equal(k.buildOkRev, k.treeRev, 'the build passed')
  assert.notEqual(k.testsOkRev, k.treeRev, 'the failure is no pass')
  assert.equal(k.testFails, 1)
  wait(f.pre(suite), 0, suite); f.post(suite)
  k = f.status()
  assert.equal(k.testsOkRev, k.treeRev)
  wait(f.pre(`cd "${f.dir}" && git commit -am x`), 0, 'commit after both gates')
})

test('a directory whose name only Node or Windows reads as the root is another directory', t => {
  const f = fixture(t, [], 'work')
  f.change('module.exports = 3\n') // the suite of the repository fails
  const names = [`${f.dir}::$INDEX_ALLOCATION`, `${f.dir}.`, `${f.dir} `, `${f.dir}/.`, `${f.dir}//`, f.dir.replace(/work$/, 'wor\u212A')]
  for (const name of names) for (const c of [`cd '${name}' && ${TEST}`, `cd '${name}' && git commit -am x`]) {
    const r = f.pre(c); wait(r, 2, c); assert.match(r.text, /alone|as a single command/, c)
    f.post(c)
    assert.notEqual(f.status().testsOkRev, f.status().treeRev, c)
  }
})

test('a gate command in another directory or in a longer chain records nothing', t => {
  const f = fixture(t)
  f.change()
  for (const c of [`cd "${f.other}" && ${TEST}`, `cd "${f.dir}/sub" && ${TEST}`, `cd "${f.dir}" && ${TEST} | tail`, `cd "${f.dir}" && ${TEST} || true`, `cd "${f.dir}"; ${TEST}`]) {
    wait(f.pre(c), 2, c); f.post(c)
    assert.notEqual(f.status().testsOkRev, f.status().treeRev, c)
  }
})

test('a refused chain of git add and commit says to run git add alone, also with -C', t => {
  const f = fixture(t)
  for (const c of ['git add -A && git commit -m x', `git -C "${f.dir}" add -A && git -C "${f.dir}" commit -m x`]) {
    const r = f.pre(c); wait(r, 2, c); assert.match(r.text, /`git add` as its own command/, c)
  }
})

test('with requireRun a gate command in a chain runs, records nothing and says which command counts', t => {
  const f = fixture(t, ['--require-run'])
  f.change()
  for (const c of [`${TEST} | tail -5`, `cd "${f.dir}" && ${TEST} 2>&1 | head`, `${BUILD} && ${TEST}`]) {
    wait(f.pre(c), 0, c)
    const after = f.post(c)
    assert.match(after.text, /stopbar run (?:build|test)/, c)
    const k = f.status()
    assert.notEqual(k.testsOkRev, k.treeRev, c); assert.notEqual(k.buildOkRev, k.treeRev, c)
  }
  wait(f.pre(`${TEST} && git commit -am x`), 2, 'a commit in the chain')
  wait(f.pre(`${TEST} && cat .git/config`), 2, 'self-protection')
  // a failing test runner in the chain counts as it does alone
  const partial = 'node --test other.test.js'
  wait(f.pre(partial), 0, partial); f.post(partial, 1)
  const alone = f.status().testFails
  wait(f.pre(`${BUILD} && ${partial}`), 0, partial); f.post(`${BUILD} && ${partial}`, 1)
  assert.equal(f.status().testFails, alone + 1)
  for (const [c, more] of [[TEST, {run_in_background: true}], [`cd "${f.dir}/sub" && ${TEST}`, {}]] as const) {
    const r = f.pre(c, f.dir, more)
    assert.doesNotMatch(r.text, /in the foreground|from the repository root/, c)
  }
  const refused = f.pre('git commit -am x')
  wait(refused, 2, 'no gate counted')
  assert.match(refused.text, /run `[^`]*stopbar run build`/)
  assert.doesNotMatch(refused.text, /exactly, alone/, 'the plain command does not count here')
})

test('a refused chain names the way out', t => {
  const f = fixture(t)
  f.change(); f.gates()
  assert.match(f.pre('git add -A && git commit -m x').text, /git add.*(?:own|separate) (?:command|call)/)
  assert.match(f.pre(`cd "${f.dir}/sub" && git commit -am x`).text, /repository root/)
})

test('new setups guard test.py, tests.py and the files that the test command names; doctor names an open one', t => {
  const top = tempDir('unit-command-guard')
  t.after(() => removeDir(top))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const make = (name: string, suite: string, profile: string) => {
    const dir = join(top, name), options = {cwd: dir, env, encoding: 'utf8' as const, windowsHide: true}
    execFileSync('git', ['init', '-q', '--template=', '--initial-branch=main', dir], {env})
    for (const n of ['check.sh', 'test.py', 'func.py']) writeFileSync(join(dir, n), 'x\n')
    execFileSync('git', ['add', '-A'], options)
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'], options)
    execFileSync(process.execPath, [cli, 'init', '--profile', profile, '--build', 'python -m py_compile func.py', '--test', suite, '--no-git-hooks', '--no-pin'], options)
    const file = join(dir, '.git', 'stopbar', 'config.json')
    return {options, file, config: () => JSON.parse(readFileSync(file, 'utf8'))}
  }
  for (const profile of ['default', 'python', 'strict']) {
    const tests: string[] = make(profile, 'python test.py', profile).config().paths.tests
    assert.ok(tests.includes('**/test.py') && tests.includes('**/tests.py'), profile)
    assert.ok(!tests.includes('/test.py'), 'no second entry for a guarded file')
  }
  for (const [i, [suite, file]] of ([['bash ./.ci/check.sh', '/.ci/check.sh'], ['bash "./run checks.sh"', '/run checks.sh'], ["bash 'check.sh'", '/check.sh'], ['python tools\\check.py', '/tools/check.py'], ['check.cmd', '/check.cmd']] as const).entries())
    assert.ok(make(`script-${i}`, suite, 'ts').config().paths.tests.includes(file), suite)
  const named = make('named', 'bash ./check.sh --all', 'ts')
  assert.ok(named.config().paths.tests.includes('/check.sh'), 'this file only, not every check.sh')
  assert.ok(!named.config().paths.tests.some((p: string) => p.includes('func.py')), 'a file of the build command is product code')
  const doctor = () => { const r = spawnSync(process.execPath, [cli, 'doctor'], named.options); return r.stdout + r.stderr }
  assert.doesNotMatch(doctor(), /check\.sh not guarded/)
  const config = named.config()
  config.paths.tests = config.paths.tests.filter((p: string) => p !== '/check.sh')
  writeFileSync(named.file, JSON.stringify(config))
  assert.match(doctor(), /WARN.*check\.sh.*not guarded/)
})
