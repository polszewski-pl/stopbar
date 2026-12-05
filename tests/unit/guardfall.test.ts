// GuardFall regression suite for src/classify.ts: the shell bypass classes an agent can try in PreToolUse against the
// commit gate (quote splicing, git global options, one-off aliases, dynamic subcommands, chains and substitutions), and
// the git commands that write a commit outside `git commit` (cherry-pick, merge, revert, am, commit-tree, since 1.3.0).
// Text matching only, no bash AST: each case is a command string and the classification the hook must reach.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {classifyBash, commandForSelfProtect, isCommitCmd, protectedCommand} from '../../dist/classify.js'
import {makeConfig} from '../../dist/config.js'
import * as H from '../../dist/hook.js'
import {gitCalls} from '../../dist/repo.js'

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

// ---------------------------------------------------------------- 1.3.0 stage 3A: git-managed paths, branch refs, commit input files
const REFS = /without `git commit`/

test('GuardFall 1.3: $(git rev-parse --git-dir|--absolute-git-dir|--git-common-dir|--git-path x) names .git (self-protection)', () => {
  for (const c of ['rm -rf "$(git rev-parse --git-path hooks)"', 'rm -rf $(git rev-parse --git-dir)', 'rm -rf "$(git rev-parse --git-dir)"/hooks',
    'rm -rf `git rev-parse --git-dir`', 'rm -rf "`git rev-parse --git-path hooks`"', 'rm -rf $(git rev-parse --absolute-git-dir)/hooks',
    'rm -rf "$(git rev-parse --git-common-dir)/config"', 'rm -f $(git rev-parse --git-path hooks/pre-commit)', 'rm -rf $(git rev-parse --git-path=hooks)',
    "rm -rf $(git rev-parse --git-path 'hooks')", 'rm -rf $( git rev-parse --path-format=absolute --git-path hooks )', 'rm -rf $(git -C . rev-parse --git-dir)',
    'cp evil.sh "$(git rev-parse --git-path hooks)/pre-commit"', 'echo x > "$(git rev-parse --git-path hooks/pre-push)"', 'd=$(git rev-parse --git-dir); rm -rf $d',
    'find "$(git rev-parse --git-dir)" -delete', 'rm -rf $(git.exe rev-parse --git-dir)', 'rm -rf $(gi"t" rev-parse --git-dir)'])
    assert.match(sp(c) ?? '', /names a \.git directory/, c)
  // PowerShell writes the same substitution as $(...) or (...)
  for (const c of ['Remove-Item -Recurse -Force (git rev-parse --git-dir)', 'Remove-Item -Recurse "$(git rev-parse --git-path hooks)"'])
    assert.match(protectedCommand(c, PR, 'powershell') ?? '', /names a \.git directory/, c)
})

test('GuardFall 1.3: plain reads and finding the repository directory keep their result', () => {
  for (const c of ['git rev-parse --show-toplevel', 'git rev-parse --git-dir', 'git rev-parse --absolute-git-dir', 'git rev-parse --git-path hooks', 'git rev-parse HEAD',
    'cd "$(git rev-parse --show-toplevel)"', 'ls $(git rev-parse --show-toplevel)/src', 'cat "$(git rev-parse --show-toplevel)/README.md"', 'git rev-parse --is-inside-work-tree',
    'git log --oneline -5', 'git status --short', 'cat src/a.ts', 'git diff HEAD~1', 'echo "$(git rev-parse --short HEAD)"'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git update-ref on refs/heads/* or HEAD is blocked (also -d and --stdin)', () => {
  for (const c of ["git update-ref refs/heads/main 'stash@{0}'", 'git update-ref refs/heads/main HEAD', 'git update-ref HEAD abc123', 'git update-ref -d refs/heads/old',
    'git update-ref --stdin', 'git update-ref --stdin -z', 'git update-ref --no-deref HEAD abc', 'git update-ref -m "move" refs/heads/main abc', 'git -C . update-ref refs/heads/main x',
    'git update-ref "refs/heads/$b" x', 'git update-ref $ref x', 'git stash && git update-ref refs/heads/main stash@{0}', 'git stash; git update-ref refs/heads/feat "stash@{0}"',
    'gi"t" update-ref refs/heads/main x', "git 'update-ref' refs/heads/main x", 'git update-ref REFS/HEADS/main x', 'git update-ref head x', 'git update-ref main x',
    'git update-ref --create-reflog refs/heads/x abc'])
    assert.match(sp(c) ?? '', REFS, c)
  for (const c of ['git update-ref refs/tags/v1 HEAD', 'git update-ref -d refs/tags/old', 'git update-ref refs/notes/review abc', 'git update-ref ORIG_HEAD HEAD'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: forced branch operations are blocked; creating a branch is not', () => {
  for (const c of ["git branch -f main 'stash@{0}'", 'git branch -f main', 'git branch --force main abc', 'git branch --forc main abc', 'git branch -C feat main', 'git branch -M feat main',
    'git branch -fq main x', 'git branch -qf main x', 'git -C . branch -f main x', 'git branch "-f" main x', 'git branch $flag main x', 'git checkout -B main abc', 'git checkout -qB main abc',
    'git switch -C main abc', 'git switch --force-create main abc', 'git stash && git branch -f main stash@{0}'])
    assert.match(sp(c) ?? '', REFS, c)
  for (const c of ['git branch nowa', 'git branch nowa HEAD~2', 'git branch nowa abc123', 'git branch -d old', 'git branch -D old', 'git branch -m old new', 'git branch -c old copy',
    'git branch --list', 'git branch -a', 'git branch -v', 'git branch --show-current', 'git branch cherry-pick-fix', 'git branch -u origin/main', 'git branch --format="%(refname:short)"',
    'git checkout -b nowa', 'git checkout -b nowa abc123', 'git switch -c nowa', 'git switch -c nowa HEAD~1', 'git checkout main', 'git checkout -- src/a.ts', 'git switch main'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git reset to a foreign or ambiguous commit is blocked; --soft to HEAD or its ancestor, index and path resets are not', () => {
  for (const c of ["git reset --hard 'stash@{0}'", 'git reset --hard origin/main', 'git reset --soft abc123', 'git reset --soft stash@{0}', 'git reset HEAD~1', 'git reset --hard HEAD~1',
    'git reset --mixed HEAD^', 'git reset --keep x', 'git reset --merge x', 'git reset --soft $sha', 'git reset --soft "$(git rev-parse x)"', 'git reset --mixed ORIG_HEAD',
    'git reset main', 'git reset --soft @{1}', 'git reset --soft HEAD@{1}', 'git reset --soft head~1', 'git reset --soft HEAD~1x', 'git -C . reset --hard abc',
    'git stash && git reset --hard stash@{0}', 'git reset -q --soft abc', 'git reset --har abc', 'g"i"t reset --hard abc'])
    assert.match(sp(c) ?? '', REFS, c)
  for (const c of ['git reset --soft HEAD~1', 'git reset --soft HEAD~', 'git reset --soft HEAD^', 'git reset --soft HEAD^^', 'git reset --soft HEAD~3', 'git reset --soft HEAD^2~1',
    'git reset --soft HEAD', 'git reset --soft @~1', 'git reset --soft', 'git reset -q --soft HEAD~2', 'git reset', 'git reset -q', 'git reset --hard', 'git reset --hard HEAD',
    'git reset HEAD', 'git reset --mixed', 'git reset -- src/a.ts', 'git reset HEAD -- src/a.ts', 'git reset HEAD src/a.ts', 'git reset abc -- src/a.ts', 'git reset HEAD~1 src/a.ts src/b.ts',
    'git reset -p', 'git reset .', 'git reset ./src/a.ts', 'git reset -- .', 'git reset --pathspec-from-file=list.txt'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git reset with `--` and no paths moves the branch like `git reset <target>`; an unknown pathspec file proves no paths', () => {
  // git decides by the paths actually given: `--` alone is no path, and a pathspec file may be empty
  for (const c of ['git reset HEAD~1 --', 'git reset --hard abc --', 'git reset --soft abc123 --', 'git reset --hard origin/main --', 'git reset --mixed ORIG_HEAD --',
    'git reset -q --hard abc --', 'git reset --hard abc -- && echo ok', 'git reset --pathspec-from-file=list.txt abc', 'git reset --pathspec-from-file list.txt HEAD~1',
    'git reset --pathspec-from-file=- --hard origin/main'])
    assert.match(sp(c) ?? '', REFS, c)
  // `--` followed by a path, a reset to HEAD and `--soft` to an ancestor keep their decision
  for (const c of ['git reset abc -- src/a.ts', 'git reset HEAD~1 -- src/a.ts', 'git reset origin/main -- src/a.ts src/b.ts', 'git reset -q abc -- .', 'git reset --', 'git reset HEAD --',
    'git reset --soft HEAD~1 --', 'git reset --pathspec-from-file=list.txt HEAD', 'git reset --pathspec-from-file list.txt'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git reset in patch mode keeps its decision with an empty `--`; plain mode to a foreign target stays blocked', () => {
  // git keeps patch mode (hunks into the index, no branch move) with or without a trailing `--`
  for (const [bare, sep] of [['git reset -p abc', 'git reset -p abc --'], ['git reset --patch origin/main', 'git reset --patch origin/main --'],
    ['git reset -p', 'git reset -p --'], ['git reset -q -p abc', 'git reset -q -p abc --'], ['git reset --patc HEAD~1', 'git reset --patc HEAD~1 --']]) {
    assert.equal(sp(bare), null, bare)
    assert.equal(sp(sep), sp(bare), sep)
  }
  for (const c of ['git reset -p abc -- src/a.ts', 'git reset --patch origin/main -- src/a.ts'])
    assert.equal(sp(c), null, c)
  for (const c of ['git reset --hard abc --', 'git reset abc --', 'git reset --soft abc123 --', 'git reset --hard abc'])
    assert.match(sp(c) ?? '', REFS, c)
})

test('GuardFall 1.3: git symbolic-ref that writes HEAD or a branch is blocked; reading HEAD is not', () => {
  for (const c of ['git symbolic-ref HEAD refs/heads/other', 'git symbolic-ref -m "x" HEAD refs/heads/y', 'git symbolic-ref -d HEAD', 'git symbolic-ref --delete HEAD',
    'git symbolic-ref refs/heads/a refs/heads/b', 'git symbolic-ref HEAD $ref', 'git -C . symbolic-ref HEAD refs/heads/x'])
    assert.match(sp(c) ?? '', REFS, c)
  for (const c of ['git symbolic-ref HEAD', 'git symbolic-ref --short HEAD', 'git symbolic-ref -q HEAD', 'git symbolic-ref --short -q HEAD', 'git symbolic-ref refs/remotes/origin/HEAD'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git checkout --orphan and git switch --orphan leave HEAD without a commit and are blocked; other branch commands are not', () => {
  for (const c of ['git checkout --orphan tmp', 'git switch --orphan tmp', 'git checkout --orphan=tmp', 'git switch --orphan=tmp', 'git checkout --orp tmp', 'git checkout --or tmp',
    'git switch --orph tmp', 'git checkout -q --orphan tmp main', 'git -C . checkout --orphan x', 'git -c a=b switch --orphan x', 'git --no-pager checkout --orphan x',
    'git checkout "--orphan" x', 'git checkout $opt x --or', 'git stash && git checkout --orphan tmp'])
    assert.match(sp(c) ?? '', /HEAD without a commit/, c)
  for (const c of ['git checkout -b nowa', 'git switch -c nowa', 'git branch -D old', 'git branch -d old', 'git checkout main', 'git switch main', 'git checkout -- src/orphan.ts',
    'git checkout $branch', 'git worktree add ../wt main', 'git log --oneline --orphan'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: git stash stays allowed (it moves no branch)', () => {
  for (const c of ['git stash', 'git stash push -m wip', 'git stash list', 'git stash show -p', 'git stash pop', 'git stash apply stash@{0}', 'git stash -u'])
    assert.equal(sp(c), null, c)
})

test('GuardFall 1.3: classification of refs, git-managed paths and commit input files starts no git process', () => {
  const g0 = gitCalls
  for (const c of ['git update-ref refs/heads/main x', 'git reset --soft HEAD~1', 'rm -rf $(git rev-parse --git-dir)', 'git commit -F .env', 'git branch -f main x']) {
    sp(c); classifyBash(c, cfg)
  }
  assert.equal(gitCalls, g0)
})

test('GuardFall 1.3: find with an action reaches the Stopbar git hook files by name (pre-commit, pre-push)', () => {
  for (const c of ['find . -name pre-commit -exec rm {} +', 'find . -name pre-push -delete', "find . -name 'pre-*' -delete", 'find . -iname PRE-COMMIT -exec rm -f {} \\;',
    "find . -path '*/hooks/*' -delete", "find . -path './.git/*' -delete", 'find . -name "pre-c*" -execdir rm {} +', 'find . -name pre-commit -exec sed -i d {} +'])
    assert.ok(sp(c), c)
  for (const c of ['find . -name pre-commit', 'find . -name ".pre-commit-config.yaml" -exec cat {} +', 'find . -name "*.ts" -exec wc -l {} +', "find src -path '*/hooks/*.ts' -delete",
    'find . -name "*.test.ts" -delete', 'find dist -name "*.map" -delete'])
    assert.equal(sp(c), null, c)
})

const SECRET_INPUT = (c: string) => { const k = classifyBash(c, cfg); return k.kind === 'commit' ? k.input : undefined }

test('GuardFall 1.3: a commit whose message or input file is a secret path is recognised (-F, --file, --file=, -F<file>, clusters)', () => {
  for (const c of ['git commit -F .env', 'git commit --file .env', 'git commit --file=.env', 'git commit -F.env', 'git commit -aF .env', 'git commit -qaF.env', "git commit -F '.env'",
    'git commit -F "./.env"', 'git commit -F src/../.env', 'git commit -F .env.local', 'git commit -F certs/server.key', 'git commit -F id_rsa', 'git commit --fil .env', 'git commit -F .en*',
    'git commit -F .e""nv', 'git commit -t .env', 'git commit --template=.env', 'git commit --pathspec-from-file=.env', 'git commit -q -F secrets/db.txt',
    'git -C . commit -F .env', 'gi"t" commit -F .env', 'git merge -F .env feature', 'git merge --file=.env feature', 'git commit-tree t -p HEAD -F .env', 'git am .env',
    'git commit -F $MSG', 'git commit -F "$MSG_FILE"', 'git commit -F /proc/self/environ']) {
    const hit = SECRET_INPUT(c)
    assert.ok(hit && typeof hit.pattern === 'string' && typeof hit.token === 'string', `${c} -> ${JSON.stringify(classifyBash(c, cfg))}`)
  }
  assert.equal(SECRET_INPUT('git commit -F .env')?.pattern, '.env*')
  assert.equal(SECRET_INPUT('git commit -F certs/server.key')?.pattern, '*.key')
})

test('GuardFall 1.3: a commit with an allowed message file (or none) keeps its classification', () => {
  for (const c of ['git commit -F msg.txt', 'git commit --file=msg.txt', 'git commit -F-', 'git commit -F -', 'git commit -F src/secrets.ts', 'git commit -m ".env"', 'git commit -m "-F .env"',
    'git commit -am "update .env.example docs"', 'git commit -F msg.txt -- src/a.ts', 'git merge -F msg.txt feature', 'git commit -C HEAD', 'git commit --amend --no-edit',
    'git commit -m "cost $5"', 'git am 0001-fix.patch']) {
    const k = classifyBash(c, cfg)
    assert.ok(k.kind === 'commit' && k.input === undefined, `${c} -> ${JSON.stringify(k)}`)
  }
  assert.deepEqual(classifyBash('git commit -F msg.txt', cfg), {kind: 'commit', heredoc: false, push: false})
  // chained commits keep their own block
  for (const c of ['git commit -F .env && echo ok', 'cat .env | git commit -F -']) assert.equal(kind(c), 'commit-chained', c)
})

test('GuardFall 1.3: a commit input file name with a space is checked whole, as a file read is', () => {
  const spaced = {...cfg, paths: {...cfg.paths, secrets: [...cfg.paths.secrets, 'secret notes.txt']}}
  const input = (c: string) => { const k = classifyBash(c, spaced); return k.kind === 'commit' ? k.input : undefined }
  for (const c of ['git commit -F "secret notes.txt"', "git commit --file 'secret notes.txt'", 'git commit --file="secret notes.txt"', 'git commit -F"secret notes.txt"',
    'git commit -F secret\\ notes.txt', 'git commit -F "docs/secret notes.txt"', 'git merge -F "secret notes.txt" feature']) {
    const hit = input(c)
    assert.ok(hit && hit.pattern === 'secret notes.txt', `${c} -> ${JSON.stringify(classifyBash(c, spaced))}`)
    const k = classifyBash(c, spaced)
    assert.ok(k.kind === 'commit')
    const r = H.commitInputRefusal(k, 'C:/work/repo')
    assert.match(r.msg, /^BLOCK \(stopbar\): /)
    assert.equal(r.event.wrapper, 'BLOCK')
  }
  // a spaced name outside the patterns keeps the plain commit gate
  for (const c of ['git commit -F "release notes.txt"', "git commit --file='release notes.txt'", 'git commit -F release\\ notes.txt'])
    assert.deepEqual(classifyBash(c, spaced), {kind: 'commit', heredoc: false, push: false}, c)
})

test('GuardFall 1.3: the hook refuses a commit input secret with a redacted reason: pattern and path, never the raw command or file content', () => {
  const GHP = 'ghp_1234567890abcdef1234567890abcdef1234'
  const k = classifyBash('git commit -q -F .env', cfg)
  assert.ok(k.kind === 'commit' && k.input)
  const r = H.commitInputRefusal(k, 'C:/work/repo')
  assert.match(r.msg, /^BLOCK \(stopbar\): /)
  assert.match(r.msg, /\.env\*/)
  assert.ok(!r.msg.includes('git commit -q -F .env'), r.msg)
  const ev = JSON.stringify(r.event)
  assert.ok(!ev.includes('git commit -q -F .env') && !('command' in r.event), ev)
  assert.equal(r.event.wrapper, 'BLOCK')
  assert.equal(r.event.pattern, '.env*')
  assert.equal(r.event.target, '.env')
  // an absolute path outside the repository keeps only its last segment; a token-shaped file name is redacted
  const abs = classifyBash('git commit -F C:/Users/dev/.ssh/id_rsa', cfg)
  assert.ok(abs.kind === 'commit' && abs.input)
  const ra = H.commitInputRefusal(abs, 'C:/work/repo')
  assert.ok(!ra.msg.includes('Users/dev') && !JSON.stringify(ra.event).includes('Users/dev'), ra.msg)
  const tok = classifyBash(`git commit -F secrets/${GHP}.txt`, cfg)
  assert.ok(tok.kind === 'commit' && tok.input)
  const rt = H.commitInputRefusal(tok, 'C:/work/repo')
  assert.ok(!rt.msg.includes(GHP.slice(0, 12)) && !JSON.stringify(rt.event).includes(GHP.slice(0, 12)), rt.msg)
})
