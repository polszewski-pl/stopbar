// GuardFall regression suite for src/classify.ts: the shell bypass classes an agent can try in PreToolUse against the
// commit gate (quote splicing, git global options, one-off aliases, dynamic subcommands, chains and substitutions), and
// the git commands that write a commit outside `git commit` (cherry-pick, merge, revert, am, commit-tree, since 1.3.0).
// Text matching only, no bash AST: each case is a command string and the classification the hook must reach.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {classifyBash, commandForSelfProtect, isCommitCmd, protectedCommand} from '../../dist/classify.js'
import {makeConfig} from '../../dist/config.js'

const cfg = makeConfig({buildCmd: 'npm run build', fullTestCmd: 'npm test'})
const PR = {gitDir: 'C:/r/.git', stateDir: 'C:/r/.git/stopbar', codeDirs: ['C:/tools/stopbar/dist']}
const sp = (c: string) => protectedCommand(commandForSelfProtect(c, 'bash'), PR)
const kind = (c: string, shell: 'bash' | 'powershell' = 'bash') => classifyBash(c, cfg, shell).kind
/** The commit gate sees the command: plain commit (one command) or a chained one (blocked outright). */
const gated = (c: string, shell: 'bash' | 'powershell' = 'bash') => ['commit', 'commit-chained'].includes(kind(c, shell))

const MAKERS = ['cherry-pick', 'merge', 'revert', 'am', 'commit-tree']

test('GuardFall 1.3: cherry-pick, merge, revert, am and commit-tree write a commit: COMMIT gate', () => {
  for (const c of ['git cherry-pick abc123', 'git cherry-pick main~2..main', 'git merge feature', 'git merge --no-ff -m "merge feature" feature',
    'git revert HEAD', 'git revert --no-edit abc123', 'git am 0001-fix.patch', 'git am -3 < 0001-fix.patch', 'git commit-tree HEAD^{tree} -p HEAD -m x',
    'git cherry-pick -x abc', 'git cherry-pick -e abc', 'git merge -n feature', 'git merge --squash --commit feature', 'git merge --ff-only origin/main', 'git.exe merge x',
    'GIT_EDITOR=true git merge feature', 'sudo git cherry-pick abc']) {
    assert.ok(isCommitCmd(c), c)
    assert.ok(gated(c), `${c} -> ${kind(c)}`)
  }
  // one command without operators: the plain commit kind, so the kernel's COMMIT gate decides
  for (const c of ['git cherry-pick abc123', 'git merge feature', 'git revert HEAD', 'git am x.patch', 'git commit-tree t -m x']) {
    const k = classifyBash(c, cfg)
    assert.ok(k.kind === 'commit' && !k.heredoc && !k.push, `${c} -> ${JSON.stringify(k)}`)
  }
  for (const c of ['git cherry-pick abc', 'git merge x', 'git revert HEAD', 'git am x.patch', 'git commit-tree t']) assert.ok(gated(c, 'powershell'), `powershell: ${c}`)
})

test('GuardFall 1.3: --continue and --skip go on with the sequence and write commits: COMMIT gate', () => {
  for (const s of ['cherry-pick', 'revert', 'am']) for (const f of ['--continue', '--skip']) assert.ok(gated(`git ${s} ${f}`), `git ${s} ${f}`)
  assert.ok(gated('git merge --continue'))
  // a flag that turns the commit back on, or ends the operation by committing, wins over --no-commit / -n
  for (const c of ['git cherry-pick -n --continue', 'git merge --no-commit --commit x', 'git cherry-pick -n --commit x', 'git revert --no-commit --continue',
    'git cherry-pick --no-no-commit x', 'git merge --no-commit --no-no-commit x'])
    assert.ok(gated(c), c)
})

test('GuardFall 1.3: --no-commit / -n, --abort and --quit write no commit: not the COMMIT gate', () => {
  for (const c of ['git cherry-pick -n abc', 'git cherry-pick --no-commit abc', 'git cherry-pick -xn abc', 'git cherry-pick -nx abc', 'git cherry-pick -m 1 -n abc',
    'git cherry-pick --abort', 'git cherry-pick --quit', 'git revert -n HEAD', 'git revert --no-commit HEAD~2..HEAD', 'git revert --abort', 'git revert --quit',
    'git merge --no-commit feature', 'git merge --no-commit --no-ff feature', 'git merge --abort', 'git merge --quit', 'git am --abort', 'git am --quit',
    'git -C . cherry-pick -n abc', 'git --no-pager merge --abort', 'git "cherry-pick" -n abc', `g'i't cherry-pick --abort`, 'git cherry-pick -n "abc"',
    'git merge -X ours --no-commit x', 'git merge --strategy=ours --no-commit x', 'git cherry-pick -n -- abc']) {
    assert.equal(isCommitCmd(c), false, c)
    assert.equal(kind(c), 'shell', c)
  }
})

test('GuardFall 1.3: the no-commit exception fails closed (unknown or value-taking flags, expansions, the wrong subcommand)', () => {
  for (const c of [
    'git merge -n feature', // merge -n is --no-stat, not --no-commit
    'git am -n x.patch', 'git am --no-commit x.patch', // am has no --no-commit
    'git commit-tree -n t', 'git commit-tree --abort', // commit-tree has neither
    'git cherry-pick -X -n abc', 'git merge -m --no-commit x', 'git cherry-pick --strategy -n abc', // the flag is the value of the option before it
    'git cherry-pick -Xn abc', 'git cherry-pick -Sn abc', // not a cluster of boolean flags
    'git cherry-pick --no-comm abc', 'git merge --no-commit --comm x', 'git cherry-pick --future-flag -n abc', // abbreviations, unknown flags
    'git cherry-pick -n $sha', 'git cherry-pick -n "$sha"', 'git cherry-pick -n `git rev-parse x`', 'git cherry-pick -n $(git rev-parse x)', // expansions
    'git cherry-pick -- -n abc', // after --, -n is a revision
  ]) assert.ok(gated(c), `${c} -> ${kind(c)}`)
})

test('GuardFall: quote splicing does not hide the subcommand', () => {
  for (const c of [`g'i't cherry-pick abc`, `git "cherry-pick" abc`, `gi""t merge feature`, `git 'mer'"ge" feature`, `"git" revert HEAD`, `git c"herry"-pick abc`,
    `git a''m x.patch`, `git "commit-tree" t -m x`, `gi"t" commit -m x`, `g'i't push`]) assert.ok(gated(c), `${c} -> ${kind(c)}`)
})

test('GuardFall: git global options before the subcommand', () => {
  // a quoted value with a space (`-c user.name="A B"`) is one shell word: it used to end the option scan early
  for (const sub of [...MAKERS, 'commit', 'push']) for (const pre of ['git -C .', 'git -C "my dir"', 'git --no-pager', 'git -c core.pager=cat', 'git --git-dir=.git --work-tree .', 'git -p',
    'git --attr-source=HEAD', 'git --namespace x', 'git -c user.name="A B"'])
    assert.ok(gated(`${pre} ${sub} x`), `${pre} ${sub} x`)
  assert.match(sp('git -c user.name="A B" config core.hooksPath x') ?? '', /git config/)
  assert.match(sp('git -c user.name="A B" -c alias.ci=commit ci') ?? '', /alias/)
})

test('GuardFall: one-off aliases and dynamic subcommands are blocked by self-protection', () => {
  for (const c of ['git -c alias.cp=cherry-pick cp abc', 'git -c alias.m=merge m feature', 'git -c "alias.rv=revert" rv HEAD', 'git --config-env=alias.cp=X cp abc',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.cp GIT_CONFIG_VALUE_0=cherry-pick git cp abc'])
    assert.match(sp(c) ?? '', /alias/, c)
  for (const c of ['cmd=cherry-pick; git $cmd abc', 'git $op feature', 'git "${sub}" abc', 'git `echo merge` x', 'git $(echo revert) HEAD', 'git -C . $am x.patch'])
    assert.match(sp(c) ?? '', /git subcommand comes from an expansion/, c)
})

test('GuardFall: chains and substitutions with a commit-writing part are commit-chained', () => {
  for (const c of ['echo ok && git cherry-pick HEAD~1', 'git cherry-pick -n a; git cherry-pick b', 'git fetch -q; git merge FETCH_HEAD', 'git revert HEAD | cat',
    'echo $(git cherry-pick abc)', 'x=`git merge y`', 'git status\ngit am x.patch', 'git merge --abort && git merge x', 'git cherry-pick abc &',
    'true || git commit-tree t -m x', 'git merge x > log.txt'])
    assert.equal(kind(c), 'commit-chained', c)
  // a subshell without operators runs one command: the commit gate decides, as for `(git commit -m x)`
  for (const c of ['(git revert HEAD)', '(git cherry-pick -n a) ; git merge b']) assert.ok(gated(c), c)
  // a chain whose git parts all write no commit is a plain shell command
  for (const c of ['git cherry-pick -n a && git cherry-pick -n b', 'git merge --abort; git status', 'git cherry-pick --abort || true'])
    assert.equal(kind(c), 'shell', c)
})

test('GuardFall: a word inside a quoted command string still counts (sh -c, bash -c): fail closed', () => {
  for (const c of [`sh -c 'git cherry-pick abc'`, `bash -c "git merge x"`, `git log && sh -c 'git revert HEAD'`, `echo "git merge x"`]) assert.ok(gated(c), c)
})

test('GuardFall: git commands that only name cherry-pick or merge as data are not the COMMIT gate', () => {
  for (const c of ['git log --grep "cherry-pick"', "git log --grep 'merge'", 'git log --merges', 'git log --oneline --no-merges', 'git status', 'git status -- "cherry-pick/"',
    'git diff -- merge.ts', 'git diff HEAD -- src/revert.ts', 'git show HEAD:"merge.txt"', 'git show --format=%s HEAD', 'git log --format="%s (merge)"',
    'git merge-base HEAD main', 'git merge-base --is-ancestor main HEAD', 'git merge-tree --write-tree a b', 'git merge-file a b c', 'git rev-parse HEAD', 'git rev-list --count HEAD',
    'git amend', 'git show-branch', 'git branch cherry-pick-fix', 'git checkout -b merge-train', 'git switch revert-x', 'grep -r cherry-pick docs', 'echo merge',
    'cat merge.txt', 'npm run merge', 'git cherry -v main', 'git log -m --stat', 'git diff --merge-base main']) {
    assert.equal(isCommitCmd(c), false, c)
    assert.equal(kind(c), 'shell', c)
  }
  // a commit message that names them is a git commit, nothing more
  const k = classifyBash('git commit -m "revert: undo the cherry-pick and the merge"', cfg)
  assert.deepEqual(k, {kind: 'commit', heredoc: false, push: false})
})

test('GuardFall 1.3: the block names the subcommand that writes a commit', () => {
  const k = classifyBash('git cherry-pick abc', cfg)
  assert.ok(k.kind === 'commit' && k.via === 'cherry-pick', JSON.stringify(k))
  const m = classifyBash('git -C . merge feature', cfg)
  assert.ok(m.kind === 'commit' && m.via === 'merge', JSON.stringify(m))
  const ch = classifyBash('echo a && git revert HEAD', cfg)
  assert.ok(ch.kind === 'commit-chained' && ch.via === 'revert', JSON.stringify(ch))
  // git commit / git push keep their kind without `via`
  assert.deepEqual(classifyBash('git commit -m x', cfg), {kind: 'commit', heredoc: false, push: false})
  assert.deepEqual(classifyBash('git push', cfg), {kind: 'commit', heredoc: false, push: true})
})
