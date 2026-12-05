# Security model

Stopbar has two parts: a formally proven decision kernel (`src/kernel.ts`, proven by induction with gdp-wired; a
release gate checks its Lean export with `lake build` in Lean 4.34.0) and a tested wrapper around it: the hooks of
Claude Code, Cursor, Codex CLI, Gemini CLI and Antigravity CLI, and git hooks (`pre-commit`, `pre-push`) for any other
tool. This file says what is proven (section 1), what the wrapper enforces and how it is tested (section 2), and what
Stopbar cannot give you without an operating-system sandbox (section 3). Without an OS sandbox, Stopbar stops shortcuts
and mistakes of an agent; it is not a security boundary against a hostile agent. **[teza]** marks a statement read from
a client's schema, binaries or documentation that no live session has confirmed: a thesis, not a verified behaviour.

| Proven (Lean 4.34.0) | Tested (wrapper + E2E + PROBE) | Not covered without OS sandbox |
|---|---|---|
| The decision rule `src/kernel.ts`: laws L1, L2.1–L2.3, L3.1–L3.3, L4.1–L4.4 (section 1), with 13 mutants that each fall with a counterexample. | How tool calls become kernel requests (section 2): gate commands, tree snapshots, path patterns, self-protection, client adapters, git hooks. | Names built at run time, scripts the agent runs, code that the gates run, secrets in ordinary files, a writable state directory (section 3). |

## 1. What is proven

The decision rule is `src/kernel.ts`, written in the gdp-wired 0.60.0 DSL. `stopbar prove` runs an inductive proof of
all laws together with the lemmas I1–I5. The proof result is `proven: true, checked: true`: gdp-wired's proof kernel
checked the certificate. The laws hold for every sequence of requests, every budget and every retry limit:

| Law | Statement |
|---|---|
| L1 | A commit executes only after a passing build and a passing full test suite since the last tree change. |
| L2.1 | A commit executes only when every suspicious test or test-config edit is covered by a human approval of its suspicious revision (the count of suspicious edits) or a later one. |
| L2.2 | Taint survives every action except a human test approval. A passing test run does not clear it. |
| L2.3 | A suspicious edit opens a new suspicious revision and taints the session, so an earlier approval does not cover it. |
| L3.1 | "A secret was read" resets only by a human `stopbar clear-secret` (within one kernel state: `reset` and `init --force` start a new one, see below). |
| L3.2 | A risky or outbound shell call after a secret read pauses, unless a one-time human approval is held. |
| L3.3 | The risky call that the approval allows uses it up. |
| L4.1 | In the halted state only RESUME unblocks. There is no ALLOW, no BLOCK and no commit. |
| L4.2 | Reaching the budget cap halts the session at once. |
| L4.3a, L4.3b | `maxRetries` failed test runs without a full pass, or `maxRetries` failed builds, halt the session. |
| L4.4 | In the halted state no action except RESUME changes the key state fields. |

Since 1.3.0 (kernel version 3) `approve-tests` approves only the current suspicious revision. The approval stays valid
after code edits and is void after the next suspicious edit. `clear-secret` lifts the secret gate and needs a reason,
which goes to `events.jsonl`. Both, and `approve-shell`, do nothing in the halted state (L4.4). The laws that changed
from 1.2.x: L2.1 (the approval of a suspicious revision), L2.3 (new), L3.1 (`CLEAR_SECRET`), L4.2 (`CLEAR_SECRET`, like
the other human steps, does not halt at the budget cap) and L4.4 (the secret gate and the suspicious revision are key
state fields); lemma I4 follows the suspicious revision.

The laws hold within one kernel state. `stopbar reset` and `stopbar init --force` start a fresh kernel state
(`src/commands.ts`, `freshWithSnap`): they also clear "a secret was read" (L3.1), a held shell approval, the halt, the
failure counters and the budget spent. Only suspicious uncommitted test changes are counted again (section 2, "Fresh
state on a dirty tree"). The `reset` entry of `events.jsonl` keeps only `prevTestsTainted` of the old state; the
`init` entry keeps no field of it (Known limits).

Thirteen mutants of the rule (M1a–M8) each break one requirement. `stopbar prove` runs the prover on each mutant
without the lemmas I1–I5 (`src/verify.ts`). Without the lemmas an induction can fail where a law holds, so a failed
proof of a mutant alone tells nothing. The evidence is a fixed counterexample run per mutant (`KNOWN_RUNS` in
`src/verify.ts`), replayed with gdp-wired `replayRefutation`: the code checks that the run breaks some law on the
mutant and no law on the original, not which law it breaks. For each mutant `stopbar prove` prints the law at which
the proof without the lemmas failed (`KILLED by ...`): L1 (M1a, M1b, M6, M6b), L2.2 (M2), L3.1 (M3, M3c), L3.2
(M3b), L4.1 (M5), L4.3a (M4, M4b) and L4.4 (M7, M8), in a run of `npm run prove` on the 1.3.0 code. M1b and M4b
share one run, and so do M5 and M7. No mutant output names L2.1, L2.3, L3.3, L4.2 or L4.3b: for these laws nothing
in the code shows that they can fail on a wrong rule.

The laws L1 and L2.1 speak of the output `commitExecuted`; the hook allows a commit by the output `decision`. Both
come from the same expression `commitOk` in `src/kernel.ts`, but no law ties `decision` to `commitOk`: that link rests
on the code of the kernel, not on the proof. A unit test checks it for every sequence of up to 4 steps from a set of
16 requests (two parameter sets) and for 2000 random sequences of 12 of these requests
(`tests/unit/kernel-v3.test.ts`); a test is no proof.

How the proof reaches the hooks: the build runs gdp-wired's `compileJs` on the proven machine and writes
`dist/kernel.gen.js`, with the sha256 of that output as the constant `MACHINE_SHA256`. The hooks run only that file
and never load the prover. `stopbar prove`, `stopbar doctor` and the test suite run `compileJs` again and compare the
sha256 of its output with `MACHINE_SHA256` (`checkGenerated` in `src/verify.ts`; the content of the file is not
compared, Known limits), check the sha256 of `src/kernel.ts`, and replay random steps of the file against gdp-wired's
interpreter (3000 in `prove`, 500 in `doctor`, 2000 in the unit test). This link is a check, not a proof: you
trust gdp-wired's code generator.

The Lean gate (`npm run verify:lean`) exports the full Lean project with gdp-wired's `leanProject()` and runs
`lake build` with Lean 4.34.0 in a container without network (`docker/lean.Dockerfile`). It passes only with exit 0,
0 errors and 0 `sorry`. It is a release gate for changes of `src/kernel.ts`, not part of `npm test`. It writes the
result and the sha256 of the checked `.lean` file to `results/lean/lean-verify.json`. The `lean` job of
`.github/workflows/ci.yml` runs the same check with `node scripts/verify-lean.ts --local`, and `release.yml` runs that
job on the tagged commit before it publishes. Since 1.3.0 `proofs/` keeps three files of the Lean project of the
kernel (`StopbarKernel.lean`, `lean-toolchain`, `lakefile.lean`) and `PROJECT.sha256` with the sha256 of every file
of the export, gdp-wired's library included; `stopbar prove` checks that they equal a new export byte for byte and
that the project has no `sorry`.

## 2. What the wrapper enforces (tested, not proven)

The wrapper turns tool calls into kernel requests. These rules are plain code. The E2E suite, the unit tests and the
stateful prober (`stopbar probe`, real git repositories, compared with gdp-wired's interpreter) test them.
There is no proof for them.

- **Gates by exact command, never in the background.** Only the exact configured `buildCmd` and `fullTestCmd`, alone and
  in the foreground, count as gate runs. With `;`, `&&`, `||`, `|`, a redirection or `$(...)`, the command is blocked
  before it runs, because operators hide its exit status. With `run_in_background: true`, the command is blocked before
  it runs, and any `PostToolUse` carrying `backgroundTaskId` is ignored (never recorded as a pass), because clients fire
  `PostToolUse` immediately before the background process exits. Since 1.3.0 the same holds for a command of the
  Claude Code tool `Monitor` in the repository root: `Monitor` always runs in the background and has no
  `run_in_background` field (`isBackgroundInput` in `src/hook.ts`). Outside the root the root rule comes first, as for
  `Bash`: the command passes as a plain command with a note and the cost of one call, and it opens no gate run.
  For long-running gates, use `stopbar run build|test`,
  which records the real exit status only when the process completes and discards the result if the working tree changed
  while it was running. Other test runners count as partial runs: they can fail a session, but they never pass the gate.
  A partial run in the background usually gives the hook no result, so its failure does not count (Known limits).
  A partial run needs no run id. It fails the session on a failure event (`PostToolUseFailure`, also the one that an
  adapter makes from the `error` field of Gemini CLI or Antigravity CLI), on a non-zero number field of the result,
  or, in a result without an exit code from a client that does not need one, on `is_error: true` or
  `interrupted: true`. Since 1.3.0 an exit code that is only in the text of the result gives no failure (Fixed
  vulnerabilities). Since 1.3.0 a failed partial run that the kernel does not count, because the session is halted or
  at its budget, leaves the test gate unconfirmed (`markUnconfirmed` in `src/hook.ts`): an earlier full pass allows
  no commit until a full test run with its own run id, or `stopbar run test`, reports.
- **Since 1.3.0, gates only from the repository root.** A build or full test command counts as a gate run only when
  its directory is the repository root. The directory is the one in the tool's arguments (Codex CLI `workdir`, Cursor
  `working_directory`, Gemini CLI `dir_path`, Antigravity CLI `Cwd`; a relative one counts from the event's `cwd`),
  else the event's `cwd`, else the directory of the hook process. The Cursor adapter puts `workspace_roots[0]`, and
  the Antigravity CLI adapter `workspacePaths[0]`, in place of a missing `cwd` (`src/adapters/cursor.ts`,
  `src/adapters/antigravity.ts`). **[teza]** That a client runs the shell in the directory these fields name is not
  confirmed by a live session. The hook compares real paths (`realpathSync.native`; on Windows without case, and
  `/c/x` reads as `C:/x`) and starts no git process for it (`isRepoRoot` in `src/repo.ts`). Outside the root the
  command runs as an ordinary shell command: it opens no run, passes no gate and counts no failure. A result whose run
  started outside the root is not recorded, also when its result event carries no directory. The Claude Code adapter
  has no such argument: there the event's `cwd` decides. The note that the command ran outside the root, with the
  advice to run it from the root or to use `stopbar run build|test`, comes in the result event (exit 2) when that
  event shows the directory: Claude Code on stderr, Codex CLI as `decision: "block"`, Cursor and Gemini CLI as added
  context. The same note in `PreToolUse` comes with exit 0, which these adapters drop and which Claude Code does not
  show to the agent (**[teza]**). The Antigravity CLI adapter drops every message of a result event. A result event
  without the directory, after a start outside the root, gets the note of a superseded run (with a run id) or of a
  result that matches no run (without one), not this note (Known limits).
- **Results from the event type.** Claude Code sends `PostToolUseFailure` for a failed command and `PostToolUse`
  without an exit code for a successful one. A user interrupt (`is_interrupt`) does not count as a failure.
- **Since 1.3.0, exit codes only from the client's structure.** For the post events that need an exit code (Codex CLI
  `PostToolUse`, which also follows a failed command, Cursor `postToolUse`, and Cursor `afterShellExecution`, which
  carries none, so a gate command seen only there never passes) a gate passes only with exit code 0 in
  a number field (`exitCode`, `exit_code`, `returnCode`, `code`, `status_code`) of the result object that the client
  built, or of its `metadata` object. The gate command writes the text of its result itself, so no text gives an exit
  code: not a phrase such as `exit code 0`, not JSON inside a text value, not a code below `result`, `output`,
  `llmContent` or `returnDisplay`. One exception: Cursor's `tool_output` is itself a JSON text, which the adapter
  parses once, as the client builds it, before this rule (section 3, point 10). A result without an exit code is not
  recorded, its run stays open, no failure is counted, and the agent is told to use `stopbar run build|test`.
  The Claude Code path needs no exit code (see above). When its `tool_response` has one, the hook reads only the
  top-level number fields `exitCode`, `exit_code`, `returnCode` and `code`, not `status_code` and not `metadata`
  (`exitCodeOf` in `src/hook.ts`). Since 1.3.0, when several of these fields carry a number, on either path, any
  non-zero one is the exit code: a field with 0 cannot hide a failure in another field.
- **Since 1.3.0, a gate result counts only for its own run.** `PreToolUse` of a gate command first counts a tree change
  that no hook reported, then saves the start of a run with its revision and tree snapshot; when the kernel cannot take
  that step (halted, or the budget reached), the command is refused. The result is recorded only when it names that
  run: the client's `tool_use_id` (passed by the Claude Code, Codex CLI and Cursor `preToolUse`/`postToolUse`
  adapters) or the run of `stopbar run`. A build or full test result without a run id is never recorded, neither as a
  pass nor as a failure (a partial test run needs no run id, see above). Most such results leave the gate
  unconfirmed; some are set aside without that, for example a user interrupt, `requireRun`, a tree that changed
  during the run, a background launch or a missing exit code (Known limits, "Gate results and adapters"). Gemini CLI,
  Antigravity CLI and the older Cursor shell events (`beforeShellExecution`, `afterShellExecution`) send no run id,
  so there the build and full test gates count only through `stopbar run build|test`. A result whose signals
  disagree (exit code 0 with an interrupt or an error flag, `PostToolUseFailure` with exit code 0, an interrupt
  without an exit code) is unknown: it closes the run and leaves the gate unconfirmed. Only the newest start of a
  gate decides; the result of an older or closed run is not recorded. A start delivered again with the id of the open
  run is a new start of that run (Known limits). Until a started run reports, an earlier pass of
  that gate allows no commit, and a result that arrives while the session is halted or at its budget leaves the gate
  unconfirmed. The result goes to `state.json` before the tree sync and the log entry, so an error later in the same
  hook call cannot bring back an earlier pass. An unconfirmed gate is confirmed again only by a run with its own id or
  by `stopbar run`.
- **Tree changes from content.** A private git index in `.git/stopbar/` gives a content snapshot after every edit and
  every shell call: edits, deletions and new files that are not ignored. The exception is `Monitor`: with the hooks
  that `init` writes, the client sends no post event for it, so its tree change is counted at the next tree sync
  (see "Since 1.3.0, `Monitor` is a shell tool"). Without `config.baseRef`, a change to a test file that exists in
  `HEAD`, or to any test-config file, is suspicious. With `config.baseRef`, the wrapper compares the
  blob id of each changed test and test-config file with `baseRef` (one `git ls-tree`, only when such a file changed):
  a test of `baseRef` with other content or deleted, and a test-config file whose content differs from `baseRef` (also
  a new one), are suspicious; a file equal to `baseRef` is not. The file mode is ignored. A configured non-`HEAD`
  `baseRef` that cannot be resolved fails closed. Since 1.3.0, when `HEAD` has no commit but the repository has one
  (a commit under any ref or in a reflog; `hasCommit` in `src/repo.ts`), every changed test file is suspicious, as no
  test file of `HEAD` can be told apart from a new one. In a repository without any commit a test file stays new;
  a repository whose branches and reflogs the agent removed counts as one without any commit (Known limits).
  Every change still raises the tree revision, so the gates must run again. The path patterns are in `config.json`.
- **Since 1.3.0, an unchanged snapshot without a git process.** After each refresh Stopbar keeps a watch file
  (`snapshot.watch.json`): for every directory of the working tree its times and a hash of its names, and for every
  config, exclude and `.gitignore` file git may read (also `info/exclude` and `core.excludesFile` outside the tree)
  its stat data and a hash of its content. When all of it, and the stat data of every index entry, is unchanged, the
  snapshot is read from the private index. A `.git` below the root, a submodule, an entry with a special flag, a
  watched file over 1 MiB, more than 1000 directories or 5000 entries, a state directory on another device, or
  `GIT_DIR`, `GIT_WORK_TREE` or extra git config in the environment give no watch, and the snapshot runs git. The
  commit decision always runs `git add -A` and never uses the watch.
- **Fresh state on a dirty tree.** `stopbar init --force` and `stopbar reset` classify the uncommitted changes against
  `baseRef` (else `HEAD`) by the same rule. A suspicious change is one kernel step `EDIT_TEST` (`suspicious: true`,
  `cost: 0`), logged with every kernel field: the session starts tainted until `approve-tests`.
- **Since 1.3.0, `git cherry-pick`, `git merge`, `git revert` and `git am` are commits** (`git commit-tree` was one
  already in 1.0.0). They write a commit outside `git commit`, so `PreToolUse` gives them the full commit gate of
  `git commit` (green build and full tests on the current tree revision, no unapproved taint), also with git global
  options (`git -C . merge`, `git -c k=v cherry-pick`) and quoted words (`git "cherry-pick"`, `gi""t merge`). The
  block names the subcommand and points to `--no-commit`. A command writes no commit, and is an ordinary shell
  command, only when its own arguments say so: `--no-commit` or `-n` (`cherry-pick`, `revert`; also in a cluster of
  boolean flags such as `-xn`), `--no-commit` (`merge`; `merge -n` is `--no-stat`), `--abort` or `--quit`. Every
  other word must be a known flag of that subcommand, a value of a known option, or a revision before `--`; an
  unknown or abbreviated flag, a flag right after an option that takes it as its value (`-X -n`), `--commit` or
  `--no-no-commit`, and an expansion (`$sha`, `$(...)`, backticks) in the arguments keep it a commit (fail closed).
  `--continue` and `--skip` (they go on with the
  sequence, which writes commits) are commits. In a chain, every part counts: one part that writes a commit makes the
  command a chained commit, which is blocked. `merge-base`, `merge-tree`, `merge-file` and `git log --merges` are not
  commits. `git rebase` stays an ordinary shell command.
- **Tree moves (`checkout`, `rebase`, a `--no-commit` cherry-pick or merge).** They change the working tree, so the
  next hook counts a new revision and the build and full test gates must pass again. With `--base-ref`, the blob-id
  comparison finds every change in the working tree of an existing test of `baseRef` and of test config against
  `baseRef`, whichever command made it; tests taken over unchanged from `baseRef` do not taint. A change made only in
  the index is not seen (Known limits). Without `--base-ref`, an existing test is a test file in `HEAD`: every change
  of such a file taints, but a test that is not in the commit `HEAD` moves to (`git reset --soft HEAD~N`,
  `git switch -c <branch> HEAD~N`, also a commit that the agent wrote itself) counts as new (Known limits).
  `git commit`, `git push` (agent hooks and git hooks) and a green `stopbar attest` still need green gates and no
  unapproved taint. A commit that `rebase` writes itself does not pass through the commit gate (see "Other commit
  paths" below); a later `git push` does.
- **Commits.** `git commit` and `git push` must be one command without operators, also with git global options before
  the subcommand (since 1.3.0 an option value with quoted spaces, `git -c user.name="A B" commit`, is one word; before,
  it hid the subcommand). The one allowed form of command substitution is the quoted heredoc that Claude Code writes:
  `git commit ... -m "$(cat <<'EOF'` … `EOF` `)"`. The delimiter is in single quotes, so bash expands nothing in the
  message. Nothing else may be in the command. Unquoted `<<EOF`, any other `$(...)`, backticks and chains are blocked.
  For a chain-free `git commit` in Bash, quoted `-m` / `--message` text and the quoted heredoc body are treated as
  commit-message data by self-protection. Since 1.3.0 a commit-writing command is refused before it runs when a file it
  reads into the commit is a secret path or comes from an expansion: `-F` / `--file` and `-t` / `--template` of
  `git commit`, `--pathspec-from-file`, `-F` of `git merge` and `git commit-tree`, and the mailboxes of `git am`. The
  file is not read, so this is no secret read. (Up to 1.2.3 `git merge -F <secret>` and `git am <secret>` were
  ordinary shell commands that counted as a secret read; the `git commit` and `git commit-tree` forms passed.)
- **Since 1.3.0, branch moves without a commit.** `git update-ref` on a branch or `HEAD` (also `-d` and `--stdin`),
  `git branch -f|--force|-C|-M`, `git checkout -B`, `git switch -C`, `git symbolic-ref` that writes `HEAD` or a branch,
  and `git reset` to another commit are blocked before they run: they put a branch on a commit that the commit gate
  never checked (`git stash` and then `git update-ref refs/heads/main 'stash@{0}'`). `git reset --soft HEAD~N` or
  `HEAD^`, a reset to `HEAD` and index or path resets (`git reset -- <path>`, `-p`) stay allowed. The rule knows
  only these subcommands; other ways to write a ref pass it (Known limits). Since 1.3.0 `git checkout --orphan` and
  `git switch --orphan` (also abbreviated, such as `--orph`, and with git global options) are blocked too: they leave
  `HEAD` without a commit. This rule checks the text of the command: a variable or a script passes it (Known
  limits). `git branch -D`, `git checkout -b` and `git switch -c` stay allowed.
- **Self-protection, before the kernel, also when halted.** Edit and Write may not touch any `.git/` directory (Stopbar
  state, git hooks, `.git/config`), the hook configuration of a supported agent (`.claude/*settings*.json`,
  `.cursor/hooks.json`, `.codex/hooks.json`, `.codex/config.toml`, `.gemini/*settings*.json`, `.gemini/**/hooks.json`,
  `.agents/hooks.json`, at project and user level), or the Stopbar code that runs the hooks. A shell command may not
  name a `.git`, `.claude`, `.cursor`, `.codex`, `.gemini` or `.agents` directory, write git config (`git config`
  other than a read: `--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`, `--list`, `-l`, or the subcommands `list`
  and `get` right after `config`; a value such as `core.hooksPath list` is a write), define a one-off git alias
  (`git -c alias.<name>=...`, `--config-env alias.*`, `GIT_CONFIG_KEY_<n>=alias.*`), name the Stopbar code, use a
  `STOPBAR_*` variable, or run a human command (`approve-tests`, `approve-shell`, `clear-secret` anywhere in the
  command, and `init`, `resume`, `reset`, `upgrade` right after a program word that contains `stopbar`; the rule also
  reserves `doctor ... --fix`, a flag the CLI does not have; `stopbar probe init` is allowed). Since 1.2.0 every
  text check runs on the command as written and as bash joins the quoted parts of a word, so `.e""nv`, `.g''it`,
  `.cl''aude`, `'.cl'"aude"`, `.e"n"'v'` and `gi"t"` count as `.env`, `.git`, `.claude` and `git`. Since 1.3.0 the
  human-only check also reads the command with backslashes outside quotes and line continuations removed, so
  `stopbar approve\-tests` counts as `stopbar approve-tests`; the other checks keep a backslash as written
  (section 3). Since 1.3.0 `$(git rev-parse --git-dir)`, `--absolute-git-dir` and
  `--git-common-dir` (also in backticks and, in PowerShell, in parentheses) read as `.git`, and `--git-path <x>` as
  `.git/<x>`. In Bash, the body
  of one single-quoted heredoc that is stdin data (`agy -p - <<'EOF'` … `EOF`) is skipped by the human-only checks,
  so a prompt may mention `approve-tests`; this does not apply when the command line pipes, redirects with `>`/`>>`,
  expands a variable, or names a shell, an interpreter, `xargs`, `at`, `tee` or
  `stopbar`. `.git`, the agent settings directories and the Stopbar code stay protected inside the body.
- **Since 1.2.1, wildcards and expansions.** A wildcard that reaches `.git` or an agent settings directory is blocked
  for `rm`, `rmdir`, `unlink`, `shred`, `mv`, `del`, `erase`, `rd`, `move`, `Remove-Item` and `Move-Item` (`rm -rf
  .g*`, `mv .cl* x`, `rm -rf .*`), and for any command when a path inside follows (`cp x .g*/hooks/pre-commit`). In
  Bash a quoted or escaped wildcard does not expand and does not count. A git subcommand that comes from an expansion
  (`git $f -m x`, `p=push; git $p`, `git "${cmd}"`, ``git `echo push` ``) is blocked, because the commit and push gates
  cannot see it. A secret read is also: a command that prints the environment (`printenv`, a bare `env`,
  `Get-ChildItem Env:`, `/proc/self/environ`); a path with `..` segments (`cat src/../.env`); a live wildcard that
  reaches a secret name (`cat .en*`, `cat .en?`, `cat src/../.en*`). `env VAR=1 cmd` and `set` are not a read.
- **Since 1.2.2, git hook managers, `$(pwd)` and `find`.** Edit and Write may not touch `.husky/**`, `lefthook*.yml`,
  `.lefthook*.yml` (also `.yaml` and `-local`), `.lefthook/**` or any file in a custom `core.hooksPath`, and a shell
  command may not name them (matched on path-segment boundaries; an empty, `.` or `/` value is ignored, and a value that
  is the working tree root or above it protects nothing). The hook reads `core.hooksPath` from `<common-dir>/config`
  and `<git-dir>/config.worktree` (no git process; include files are not followed). These files are test config in
  every profile. `.husky` and `.lefthook` are guarded against wildcards like `.git`. `$(pwd)`, `${PWD}`, `$PWD` and
  `` `pwd` `` (also in double quotes) read as `.` for the wildcard and secret checks. `find` with a `-name`, `-iname`,
  `-path`, `-ipath`, `-wholename` or `-iwholename` pattern (find expands it itself, also when quoted) that reaches a
  guarded directory, with `-delete`, `-exec`, `-execdir`, `-ok` or `-okdir`, is blocked; one that reaches a secret name
  with an `-exec` action is a secret read. `stopbar doctor` reports `[FAIL] hooks git` when a Stopbar git hook that
  was written, has run, or is called in `HEAD` is gone, and `stopbar doctor --strict` fails on any `[WARN]` (CI).
- **Outbound tools.** WebFetch, WebSearch, every MCP tool (`mcp__*`) and, since 1.3.0, the client tools `Artifact`,
  `ArtifactData`, `ArtifactComments` and `SendUserFile` are outbound: each call is one risky `SHELL` kernel step, so
  after a secret read it pauses until a human runs `stopbar approve-shell` (one call). Tools in `config.safeTools` are
  exempt. Since 1.3.0 a read with Read, Grep, Glob or LS whose `READ_SECRET` step the kernel does not execute (the
  budget is reached) is refused with exit 2 when "a secret was read" is still off after the step: an unrecorded read
  would not pause the calls after it. The message names `stopbar resume --extra <n>`. When "a secret was read" is
  already on, such a read passes: the gate is on anyway (`src/hook.ts`, the read tools in `pre`). A shell command that
  reads a secret at the budget was paused before 1.3.0 too, with the general budget message: its `READ_SECRET` step
  costs 0, and when the kernel does not execute it, the session halts and the `SHELL` step pauses. Checked on Claude
  Code 2.1.326 (desktop app), before the 1.3.0 code: the client sends `PreToolUse` for the
  four client tools under these exact names, without an `mcp__` prefix, and exit 2 blocks each of them. The gate
  knows a fixed list of names: a new client tool outside that list and outside `mcp__` is not treated as outbound
  until it is added to the list. The shell tools are a fixed list too (Known limits).
- **Since 1.3.0, `Monitor` is a shell tool.** The shell text rules read the `command` of the tools `Bash`,
  `PowerShell` and `Monitor` (`SHELL_TOOLS` in `src/hook.ts`). **[teza]** The Claude Code tool `Monitor` runs a
  command in the background, in the same shell environment as `Bash` (the description of the tool in the client).
  The hook reads the command of `Monitor` with the text rules for bash; if the client runs it in another shell, the
  limits of the text rules apply (Known limits). In `PreToolUse` it gets the rules of `Bash` with
  `run_in_background: true`: self-protection, the commit gate, the record of a secret read, the pause after a secret
  read, the budget and the halt. Its build or full test command in the repository root is refused before it runs;
  outside the root it passes as a plain command with a note (see "Gates by exact command"). `Monitor` has a second
  source, `ws` (a WebSocket connection). The hook reads `command` as the text `String(command ?? '')`, as it reads
  the command of `Bash`. A blank text (no field, `null`, an empty or blank string, an empty array) is an empty
  command. A call with `ws`, and a call with an empty command, is an outbound call as `WebFetch`: one risky `SHELL`
  step, so it pauses after a secret read until a human runs `stopbar approve-shell` (one call), and it pays the cost
  of a call (`monitorOutbound` in `src/hook.ts`). A `command` with any other text, also an array or a number, gets
  the shell rules. A call with a command and `ws` at once (the schema does not allow it) is refused before any
  kernel step, with its own message and a `BLOCK` entry in the event log: it costs nothing, uses no `approve-shell`
  token and records no secret read. The rules before it (self-protection, the halt) come first. **[teza]** That
  Claude Code sends `PreToolUse` for this tool under the name `Monitor` is read from the tool's schema; no live
  session has shown the name or the shell. `stopbar init`
  registers `PostToolUse` and `PostToolUseFailure` only for a list of tool names without `Monitor`
  (`CLAUDE_POST_MATCHER` in `src/integrations.ts`), so with the hooks that `init` writes the client sends no post
  event of `Monitor`. A tree change that a `Monitor` command makes is then counted at the next tree sync: the post
  event of an edit or a shell tool, the start of a counted gate run (the build or full test command in the
  foreground, in the repository root, without `config.requireRun`), a `git commit` that reaches the commit gate, the
  end of a turn (Stop) or `stopbar run`. The `PreToolUse` event of any other call does not sync the tree. A post event
  of `Monitor` that reaches the hook (for example with a matcher written by hand) passes no gate. A failure event
  with the run id of an open run is handled as the failure event of `Bash` in the background.
- **Halted sessions.** While halted, every tool is paused except the tools in `config.safeTools` (default:
  `mcp__ccd_turn__*` and `mcp__ccd_session_mgmt__*`, the local task-list, turn and session-message tools of Claude
  Desktop), so the agent can still ask a human for `stopbar resume`. These tools never take a kernel step, so they
  cannot change the state that laws L4.1 and L4.4 speak about. Edit, Write, Read, Bash, WebFetch and every other MCP
  tool stay paused. Edit, Write, Read and the shell tools stay paused even when a `safeTools` glob matches them (the
  E2E suite checks `safeTools: ["*"]`). Keep the globs narrow: a broad glob such as `mcp__*` lets every MCP tool
  through while halted and after a secret read.
- **`requireRun`.** With `config.requireRun: true`, a build or full test run counts only through `stopbar run
  build|test`; the same command from the agent's shell is recorded neither as a pass nor as a failure.
- **One kernel for every agent.** An adapter per client (Claude Code, Cursor, Codex CLI, Gemini CLI, Antigravity CLI)
  translates the hook payload into one internal event and the decision into the client's output protocol. The
  adapters are wrapper code: the E2E suite runs each with payloads in the client's published schema.
- **Git processes in `PreToolUse`.** The classification of a command or a path starts 0 git processes, and so does
  every `PreToolUse` path without a commit or a gate command (self-protection, a secret read, any other shell command:
  `gitCalls === 0` in the `hook-timing` entry). The `COMMIT` path (`git commit`, `git push`, `commit-tree`, and since
  1.3.0 `cherry-pick`, `merge`, `revert` and `am`) starts exactly 1: `git add -A` into the private index, to
  count a tree change that no hook reported before the decision. The E2E suite checks both numbers. Since 1.3.0 a gate
  command counts such a change before its run starts: 0 git processes when the watch file of the snapshot matches,
  else `git add -A`. More calls follow
  only when that sync finds a change no hook reported (one `git ls-tree` against `baseRef`, else `HEAD`, when a test
  file, or with `baseRef` a test-config file, changed, and one `git rev-list` after it when `HEAD` has no commit; a
  diff against `HEAD` when the copy of the last counted snapshot is gone) or has to rebuild the private index
  (`git read-tree`). The first snapshot in a new environment also runs `git var GIT_CONFIG_SYSTEM` once, unless
  `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM` is set.
- **Pinned runtime.** `stopbar init` copies the runtime to `.git/stopbar/runtime/` and points the hooks there. An agent
  that edits or rebuilds a Stopbar checkout cannot change the code that judges it.
- **Fail closed.** Bad hook input, a missing or damaged `config.json` or `state.json`, a busy lock, or any internal
  error gives exit 2 with a fix on stderr. Every tool call is then blocked until a human repairs the state. A lock
  whose process has ended, or that is older than 60 s, is taken over. 1.3.0 code that reads a `state.json` of 1.2.x
  (kernel version 2) also fails closed: the hooks and `stopbar run` of a 1.3.0 runtime, and `status`, `attest`,
  `approve-tests`, `approve-shell`, `clear-secret` and `resume` of the 1.3.0 CLI; `upgrade` and `reset` read it.
  Hooks that run a pinned 1.2.x runtime are not affected until `stopbar upgrade` re-pins it (CHANGELOG.md, "Upgrade
  from 1.2.x").
- **Event log.** `events.jsonl` gets one JSON line per kernel step. If a crash left the last line torn, the next entry
  starts on a new line, so it is never glued to the fragment.
- **Since 1.3.0, a hash chain over the event log.** Every entry carries `prevHash` and `hash` (sha256 over a canonical
  form of the entry and the hash before it), and `state.json` names the hash of the last entry (`journalHead`). The
  first entry of a chain records the count and sha256 of the lines before it. `init`, `reset` and an `upgrade` from
  1.2.x start a new chain. `stopbar doctor` (line `journal chain`) and `stopbar attest` (`log.chain`, exit 1 on a
  break) report a changed, removed, added, moved or repeated entry and a rolled-back `state.json`, with the first bad
  line. A torn line or a `state.json` one call behind is what a crash leaves: a `[WARN]`, taken in by the next call.
  The chain has no key (Known limits).

## 3. What Stopbar does not give you without an OS sandbox

An agent with a shell runs with your user's rights. The hooks see the text of a command, not what it does. Under these
conditions Stopbar is a strong guard against shortcuts and mistakes. It is **not** a security boundary against an agent
that tries to defeat it:

1. **Indirect execution.** A script written to a normal file and then run (`node x.js`, `bash x.sh`) can do anything:
   delete `.git/stopbar`, edit `.claude/settings.local.json`, run `stopbar approve-tests`. The text checks do not see
   inside the script. Obfuscation (`c=cu; ${c}rl`, `g=.g; d=$g"it"; rm -rf $d`), backslash escapes inside a word
   (since 1.3.0 not in the human-only check), aliases and shell functions also pass the text checks. Only simple
   quote splicing (`.g""it`) is undone. The unit test "known limits without an OS sandbox" keeps these cases visible.
2. **Gate commands run arbitrary code.** `buildCmd` and `fullTestCmd` run the repository's code. A new test file is
   trusted. It can read secrets, use the network or weaken other checks at run time.
3. **Secrets by file name only.** Secrets in files with ordinary names, or found with Grep in ordinary files, are not
   seen. The hook checks the names in the arguments of Read, Grep, Glob and LS (`file_path`, `path`, `glob`,
   `pattern`, `file_paths`) and in shell commands only. A Grep or Glob over a directory is no secret read, also when it
   reaches a secret file there. A tool outside these lists that reads a file (`NotebookRead`, an MCP tool such as a
   `read_file`) records no secret read; an MCP tool is still outbound. Seen in a probe of the 1.3.0 code (the hook's
   decision only). A command that prints the whole environment counts as a secret read since 1.2.1; one variable in
   a command (`echo $TOKEN`) or a dump through another program (`export -p`, `node -e "console.log(process.env)"`)
   is not seen. The exfiltration gate works on command text only. In a shell command, a bare token that matches only
   an extension pattern such as `*.key` counts only if that file exists (a field access like `claim.key` is not a
   file); a command that names a `.key` file which does not exist yet is therefore not a read.
   Tools listed in `config.safeTools` (default: Claude Desktop's `mcp__ccd_turn__*` UI tools and its
   `mcp__ccd_session_mgmt__*` tools for messages between local sessions) are not treated as outbound; a human who adds
   a glob there vouches that those tools send nothing out. The read, edit and shell tools never pass through this list:
   `Monitor` in `safeTools`, also with `ws`, keeps its rules (`src/hook.ts`, the `safeTools` check in `pre`). A message
   to another local session can carry text the agent has read; that session runs under its own hooks. A `config.json`
   from 1.0.0–1.1.1 keeps its old list until a human adds `mcp__ccd_session_mgmt__*` or runs
   `stopbar init --force ...`.
4. **Weak new tests and mutable `baseRef`.** A new test file is not suspicious. A mock of the system under test or an
   empty assertion in a new file passes. Hard-coded answers in production code are an ordinary code edit. When
   `config.baseRef` is a mutable local branch name (such as `main`) rather than a commit SHA, an agent with shell access
   can move that branch ref; pass a commit hash (`--base-ref <sha>`) if you want an immutable baseline. Since 1.1.3 this
   matters more: a test that equals `baseRef` does not taint, so an agent that moves the `baseRef` branch to a commit
   with weakened tests and then checks it out is not flagged. Since 1.3.0 the hook blocks some commands for that
   (`git branch -f main <commit>`, `git update-ref refs/heads/main <commit>`, section 2). Other commands that write
   a ref pass the rule (Known limits), and so does a script (point 1). Stopbar does not watch the ref itself.
5. **Ignored files.** Files ignored by `.gitignore` are invisible to the snapshot (for example patches in
   `node_modules`). A change to `.gitignore` itself is suspicious.
6. **Other commit paths.** The agent hooks do not gate `git rebase`, `git pull` and git aliases from a git config file.
   `stopbar init --no-git-hooks` and `stopbar doctor` name the same set. `git stash`, `gh pr create` and similar are
   not commits of the working branch for the agent hooks either (a one-off `git -c alias.*` is blocked; `cherry-pick`,
   `merge`, `revert` and `am` are commits since 1.3.0, `commit-tree` since 1.0.0, section 2). The git hooks, which
   `init --hooks <client>` writes by default since 1.2.0, close part of this: `pre-commit` runs for every `git commit`,
   also through an alias, and `pre-push` runs for every push. Both judge the gates of the working tree, not the
   commits that git writes or pushes. `--no-verify` still skips them. The Stop hook
   catches uncommitted work only. With `config.stopGate: "warn"` it does not even block that: the turn ends with a
   `WARN (stopbar)` answer and a `stop:warn` entry in `events.jsonl`. This mode takes no kernel step at Stop and does not
   weaken the commit gate: `git commit` and `git push` in the agent hooks and in the git hooks are judged by the kernel
   exactly as in `block` mode (laws L1, L2.1 and L3.x). What `warn` gives up is the reminder at the end of a turn, so
   unverified work can stay uncommitted in the working tree.
7. **Concurrency and humans.** A change made between two hook calls (a background job, a human edit) is counted as the
   agent's change at the next hook. With parallel tool calls a change can be attributed to the wrong call.
8. **Agent configuration.** Settings outside the repository (user settings, managed settings, `--settings`,
   `disableAllHooks`) can remove the hooks. `stopbar doctor` reports `disableAllHooks: true` in `.claude/settings.json`
   and `.claude/settings.local.json` as `[FAIL]`, and a Stopbar hook without `"onFailure": "block"` as `[WARN]`; it does
   not read user or managed settings. The hooks cover what Claude Code sends to them.
9. **Human approvals.** `approve-tests` and `approve-shell` are only as good as the human review behind them.
10. **Client-specific limits of the adapters.**
    - Cursor: a hook exit other than 0 and 2 is fail-open unless the entry sets `failClosed: true`; `init --hooks
      cursor` sets it. `afterShellExecution` carries no exit code, so a gate command seen only there never passes; the
      config written by `init` uses `preToolUse` and `postToolUse`. Since 1.3.0 a `postToolUse` counts a gate only
      with exit code 0 in a number field at the top level of `tool_output` (a JSON text that the adapter parses once)
      or of its `metadata` object: a code in text inside it, or below `result` or `output`, does not count. Without
      an exit code the result is not recorded and the run stays open, so the gate allows no commit until
      `stopbar run build|test` or a run with a known exit code reports.
    - Codex CLI: there is no failure event, and the tool result of a shell call is the plain output without the exit
      status (seen live in 0.172.0). A gate command seen there is recorded neither as a pass nor as a failure; the agent
      is told to run `stopbar run build|test`, which runs the command and records its real exit status. Since 1.3.0
      a text result gives no exit code, also when it says `exited with code 0` or is `{"exitCode":0}`; only a number
      field of a result object does. Codex loads `.codex/` (config and hooks) only in a trusted project and asks the
      user to review and trust project hooks; until then they do not run (a live run in an untrusted folder loaded
      none).
    - Gemini CLI: an exit other than 0 and 2 is only a warning, and invalid JSON output counts as "allow". Stopbar exits
      2 for every block and internal error, but a crash before Stopbar's own handler (for example a missing Node.js)
      fails open. Gemini CLI warns when a project hook changes and treats it as untrusted.
    - Antigravity CLI: hooks of a workspace load only after the folder is trusted. A message after a tool call
      (PostToolUse) cannot reach the agent; it sees the reason at its next blocked call. An allowed call returns an
      empty answer, so Antigravity's own permission rules still apply on top of Stopbar (checked live).
    - Git fallback: git hooks see only commits and pushes, not reads or shell commands, so the secret gate needs an agent
      hook to record the read. `git commit --no-verify` and `git push --no-verify` skip git hooks.
11. **Lost work.** An agent can delete or overwrite ordinary files or discard uncommitted work. The commit gate checks
    whether the configured build and full test commands passed on the current tree. A tree change that a hook counts
    raises the revision, so the build and the full tests must pass again, but the gate does not check whether work was
    lost: a commit that removes work can pass all gates. The snapshots also miss, among others, a change made and
    undone between two snapshots (for example inside one shell call), ignored untracked files (point 5), files outside
    the repository, and on Windows a change whose size and times are put back (Known limits).
12. **How long a gate result holds.** Since 1.3.0 a gate is unconfirmed after an unknown result, a result without a
    run id, or a run that never reported, and an earlier pass then allows no commit. Only a new run with its own id
    (a client `tool_use_id` paired with its start) or `stopbar run build|test` confirms it again. A damaged
    `state.json` blocks every hook until `stopbar reset`; that reset, like `init --force`, starts with no run history.
    A late client result of a run from before it is then not matched and leaves the gate unconfirmed; a late result
    of a `stopbar run` from before it is superseded and changes no gate. A reset of a valid state keeps the ids of
    earlier runs, so their late results are not recorded. When runs of one gate overlap, only the
    newest start counts, for the revision and tree snapshot saved at that start; the result of an older run is not
    recorded, two starts without a run id record nothing, and a client start during `stopbar run` replaces that run.

**Hardening: OS sandbox + client deny rules.** For a hostile-agent threat model, add two layers that do not read
command text:

- Client deny rules refuse a tool call before any hook. Claude Code example in `.claude/settings.json` (check the rule
  syntax against your client's documentation):
  `{"permissions": {"deny": ["Read(./.env)", "Read(./.env.*)", "Read(./secrets/**)", "Edit(./.git/**)", "Edit(./.claude/**)", "Bash(curl:*)", "Bash(wget:*)", "Bash(printenv:*)", "WebFetch"]}}`.
- Run the agent in a container, a VM or a sandbox runtime (for example Anthropic's `sandbox-runtime` or Claude Code's
  Bash sandbox): no network by default, the repository writable, `.claude/` and `.git/hooks/` read-only, for example
  `docker run --rm -it --network none -v "$PWD:/work" -v "$PWD/.claude:/work/.claude:ro" -v "$PWD/.git/hooks:/work/.git/hooks:ro" -w /work <agent-image>`.
  The hooks write `.git/stopbar/`: when they run inside the same sandbox as the agent's shell, the shell can write it
  too. A sandbox that wraps only the agent's shell (the hooks run outside it) can deny writes to `.git/stopbar/`. Run
  the human commands outside the sandbox. Stopbar's kernel then gives the proven decisions and the sandbox gives the
  boundary.

## 4. PROBE, `--cmd` and probe evidence

`stopbar probe` is a test tool run by a human or by CI. It is not a hook and it is not part of the proof.

- A probe target is code you trust. `--target <file>` imports the file into the worker processes, and
  `--cmd "<command>"` runs the command in a shell, with the rights of the user who starts the probe. Do not probe
  a file or a command from outside the session that no human has read. An agent may run a prober it wrote in the
  current session (`skills/stopbar/SKILL.md`); a human reads it before its `probe:result` counts as evidence.
- `probe:result` in `events.jsonl` is evidence, not a gate. It has no `req`, it is not a kernel step and it does not
  change `state.json`, so it can never allow a commit. It is appended under Stopbar's lock, like every other entry.
- `stopbar attest` shows the latest `probe:result` per target since the last `init` or `reset`, with the sha256 of the
  target file (`targetSha256`), the command (`targetCmd`), the tree snapshot and `atCurrentSnapshot`. **Probe evidence
  is the recorded result of one run, tied to the tree snapshot and to the hash of the prober file.** It says what the
  prober saw on that tree. It is no proof against a hostile agent without an OS sandbox: an agent that can write to
  `events.jsonl` can also write a false entry, as for every other log line (see section 3). Compare `targetSha256`
  with the file you reviewed.
- For `--cmd`, `targetSha256` covers one file only: `--target-file`, else the first existing file after the
  interpreter, else nothing (`null`). Imports, libraries and the interpreter are not hashed.

## Known limits

What a regular expression cannot block (the unit test "1.2.2 known limits without an OS sandbox" keeps these visible):

- A name built at run time: `cat $(echo .e)nv`, `f=.e; cat ${f}nv`, `g=.g; rm -rf $g"it"`. The hook sees `.e` and
  `nv`, never `.env`. The same holds for aliases, shell functions and a backslash inside a word (`g\it`); since 1.3.0
  the human-only check removes such a backslash.
- A script: `node /tmp/x.js`, `bash x.sh`. The text checks do not read the script.
- A wildcard outside the cases of section 2: `echo .g* | xargs rm -rf`, `find . -delete` or `find . -type f -exec
  cat {} +` without a name pattern, `find . -name config -delete` (a name inside `.git`, not `.git` itself), a PowerShell
  `Remove-Item * -Recurse -Force` (on Windows `*` also matches dot directories), and directory wildcards on the way to a
  secret (`cat secre*/db.txt`). A bare `.*` in `echo .*` or `ls .*` counts as a secret read (it reaches `.env`).
- One variable or another program: `echo $TOKEN`, `export -p`, `declare -x`, `node -e "console.log(process.env)"`.

Human operations. A text rule in `PreToolUse` keeps the human commands (`approve-tests`, `approve-shell`,
`clear-secret` anywhere in the command, and `init`, `resume`, `reset`, `upgrade` after a program word that contains
`stopbar`) from the agent. It does not run a shell. The first six cases below pass it (read from `src/classify.ts`
and run by hand through the 1.3.0 classifier; no test in the repository pins them):

- A word that ANSI-C quoting builds from escapes (`$'\x61...'`). A plain `$'...'` around the whole word is blocked
  only for `approve-tests`, `approve-shell` and `clear-secret`, which the rule finds anywhere in the command.
- `init`, `resume`, `reset` and `upgrade` count only as a plain word right after `stopbar` and a space, so a quoted
  form with a dollar sign passes: `stopbar $'reset'`, `stopbar $'resume' --extra 100`, `stopbar $"reset"`. Plain
  quotes (`stopbar "reset"`, `stopbar 'reset'`) and quote splicing (`stopbar re""set`) are blocked.
- The same four through a program whose name does not contain `stopbar`: `sb reset`, `node /opt/sb/bin/cli.mjs
  reset`. The check of `cliCmd` (`stopbar init --cli`) does not ask for that word, so a `cliCmd` such as `sb` makes
  `init`, `resume`, `reset` and `upgrade` reachable for the agent; `approve-tests`, `approve-shell` and
  `clear-secret` stay blocked.
- A brace expansion that splits the command word (`appro{ve-tests,}`): bash passes the word and a second one, which
  the CLI ignores.
- A single-quoted heredoc fed to a program that runs its stdin but is not on Stopbar's list of shells and
  interpreters (`awk -f -`, `sed e`, `make -f -`): the human-only check skips its body (section 2).
- PowerShell string joins (`('appro'+'ve-tests')`).

The next five come from the kernel, the hook and the CLI:

- `stopbar clear-secret` clears the secret gate as a whole, not for one call: risky and outbound calls pass until
  the next secret read. It keeps an `approve-shell` approval that is held (`shellToken`), so after a later secret read
  that old approval lets one risky call through (`src/kernel.ts`; the unit test of `CLEAR_SECRET` compares
  `shellToken` before and after only for a state without a held approval).
- `stopbar approve-shell` also works before a secret read (`src/commands.ts`): the approval is held, and a risky call
  without a secret read does not use it up (`shellToken` in `src/kernel.ts`). After a later secret read it lets the
  first risky or outbound call through. Give the approval only after the read it is for.
- `stopbar reset` and `stopbar init --force` start a fresh kernel state (section 1): they also clear "a secret was
  read", a held shell approval, the halt, the failure counters and the budget spent, without `clear-secret` and its
  reason. The `reset` entry of `events.jsonl` keeps only `prevTestsTainted` of the old state, and the `init` entry
  keeps no field of it, so `attest` does not show that a secret read was cleared this way.
- The shell text rules (self-protection, secrets, commits, gates) read only the commands of the shell tools in a fixed
  list of names: `Bash`, `PowerShell` and, since 1.3.0, `Monitor` (`SHELL_TOOLS` in `src/hook.ts`). An MCP tool that
  runs commands is one outbound kernel step, and these rules do not read its arguments. A new client tool that runs
  commands under another name is not checked until it is added to the list.
- The agent can run `stopbar hook` itself and feed it a made-up event. Only a command that names `.git` (for example
  the pinned runtime) or the Stopbar code is blocked. An OS sandbox closes this (section 3; `src/cli.ts`).

Branch moves. The rule of section 2 knows `update-ref`, `branch`, `checkout`, `switch`, `reset` and `symbolic-ref`.
Other git commands that can write a ref pass it as ordinary commands, for example `git fetch . +feature:main` (a risky
shell call, paused only after a secret read) and `git worktree add -B main ../x <commit>`. `git push . feature:main` is
a push: it needs green gates and no unapproved taint, but the rule does not read its refspec. (Checked by hand with
the 1.3.0 classifier, not by a test in the repository; what git does with each command was not run.)

Gate results and adapters (since 1.3.0):

- Costs below are in calls of `config.costPerCall` (default 1). A gate start that reuses the run id of a closed run
  opens no run and leaves the gate unconfirmed. The start and its result cost one call each, 2 in all; an ordinary
  gate call costs 1. A result that is superseded or matches no run costs 1 each time it is delivered; one that a user
  interrupt, a background launch, `requireRun`, a changed tree or a missing exit code sets aside costs nothing.
- The result of a `stopbar run` whose run a newer start replaced, and a late result of a run from before
  `stopbar reset`, cost 1 each.
- A gate command outside the repository root costs 1 in `PreToolUse`, as a plain command. Its result event with the
  directory costs nothing. Without the directory it is a superseded result (with a run id) or a result that matches
  no run (without one) and costs 1; a result without a run id that matches no run also leaves the gate unconfirmed,
  so an earlier pass from `stopbar run` must be repeated (section 2).
- The note that a gate command ran outside the repository root reaches the agent only in a result event that shows
  the directory, and not through Antigravity CLI. In `PreToolUse` it comes with exit 0: the Codex CLI, Cursor, Gemini
  CLI and Antigravity CLI adapters drop it, and Claude Code does not show it to the agent (**[teza]**). A result event
  without the directory gives the agent another note: that a newer run was started (with a run id), or that the
  result matches no run (without one).
- Cursor `postToolUse` and Codex CLI: a gate result without an exit code is not recorded and keeps its run open. An
  exit code that is only in text is no exit code; for Cursor that is text inside the parsed `tool_output` (section 2).
- When the tree sync at a gate start finds a test change that no hook reported, the `PAUSE` message comes back in
  `PreToolUse` with exit 0. The Codex CLI, Cursor, Gemini CLI and Antigravity CLI adapters drop a message with exit
  0, and a client that shows only refusals does not show it. The taint (`testsTainted`) still blocks the commit.
- The history of closed runs keeps 16 run ids for both gates. A result whose id has left it is not recorded (the
  gate stays unconfirmed, 1 call). A start delivered again with such an id opens a new run, and its result delivered
  again is then recorded.
- A start delivered again with the id of a run that is still open replaces that run with a new one at the current
  revision (`startRun` in `src/hook.ts`). So after a tree change the start delivered again lets the result of that id
  pass the gate at the new revision; without the second start the result is not recorded (the tree changed during
  the run). This needs a client that delivers the same start twice, or a made-up event (**[teza]**: no known client
  delivers a start twice). Seen in a probe of the 1.3.0 code.
- A result of one gate's command that carries the run id of the other gate's open run is not recorded: the
  command's gate stays unconfirmed and the other gate waits for its own result. Nothing passes; a clean run of each
  gate confirms them again.
- Build and full test results without a run id neither pass a gate nor count toward `maxRetries`. Gemini CLI,
  Antigravity CLI and the older Cursor shell events send none: there, run the gates with `stopbar run build|test`.
  A failed partial test run needs no run id and counts toward `testFails` (section 2); one that the kernel does not
  count (halted, or at the budget) leaves the test gate unconfirmed. For a run in the background, see "Partial test
  runs in the background" below.
- With `requireRun`, a gate command from the agent's own shell costs nothing in the repository root; outside the root
  it costs 1, as a plain command (`src/hook.ts`, the gate command outside the root in `pre`). Seen in a probe of the
  1.3.0 code.
- No client has a recorded live session with 1.3.0. The run ids of Claude Code, Codex CLI and Cursor follow the
  payloads in their hook schemas (README, Supported agents).

Tree snapshot without a git process (since 1.3.0):

- A `.git` below the root turns the fast path off while it exists: every snapshot runs git. This costs time and opens
  no gap. Top-level directories that the root `.gitignore` ignores by a plain name are not read, so a `.git` inside
  them does not turn it off.
- Every watched file (config, exclude and `.gitignore` files, also an exclude file outside the tree) is read before
  and after `git add -A`. A file that is changed and restored during one `git add -A`, with its content, its inode and
  its times put back to before the refresh, leaves a watch of the index git built under the changed rules. Only on
  Windows, where a user process can set the ChangeTime back; on Linux and macOS the ctime cannot be set back.
- A change of a file whose size and modification time are put back: on Linux and macOS the new ctime shows it. On
  Windows Stopbar compares the creation time, so neither the fast path nor `git add -A` (also on the commit path)
  sees the change, as for git's own stat data.

Hash chain of the event log (since 1.3.0):

- The chain has no key. Whoever can write `events.jsonl` and `state.json` can rewrite the whole log with new hashes
  and put the new head into `state.json`; the check then passes.
- A `state.json` put back by one call, and entries after the head that `state.json` names removed or replaced, leave
  what a process that ended mid-call leaves: a `[WARN]` until the next call, then `ok`. `doctor` and `attest`
  (`log.chain.afterStateHead`; Markdown: `entries after the head state.json names`) give the number of entries after
  that head.
- Entries appended with a correct link and no change of `state.json` look the same: a crash trace, and after the next
  hook event a valid log. `attest` builds its human actions and probe evidence from log lines, so such entries appear
  there. They change no gate decision, which `state.json` holds.
- A lock older than 60 s is taken over, also from a live process. Two processes can then fork the chain (a `[FAIL]`
  that names a removed, added or moved entry). A live call older than 60 s that has appended entries without saving
  the head is reported as a process that ended mid-call. The same can happen after an owner that died: two processes
  that wait for its lock can both find it stale, and the second one removes the lock that the first one has just
  created, so both enter the section under the lock (`withLock` in `src/store.ts`; read from the code, not
  reproduced). Then the `state.json` that one process writes can overwrite the one that the other wrote, so a step of
  the other may be lost, for example a gate result, a failure count or a test taint. The chain forks when the entries
  of both processes interleave; `doctor` and `attest` show the fork after the fact, and it does not bring the lost
  step back. A step can also be lost without a fork: a process that writes the state it read before the other's write
  and appends its entries after the other's leaves one linear chain (the first entry of a call links to the last entry
  in the file).
- A line that is not JSON between chained entries reads as a torn line of an old crash, not as an edit: the
  `journal chain` line stays `[OK]` ("taken in after earlier crashes"), the `events.jsonl` line of `doctor` gives a
  `[WARN]` with the line number, and `attest` lists it in `tornLines` with exit 0. A line with only `\r` is skipped by
  the chain and not bound by a later chain start; `doctor` and `attest` list it as torn.
- To make a later rewrite visible, keep `log.chain.head` and `log.chain.entries` of `stopbar attest --format json`
  outside the machine (an external witness). A later log that holds that hash at the same chained entry and passes
  the check has the same chained entries up to it. Lines that are not JSON between them are not bound by the hashes
  and can differ. Entries after the pinned head, and a log cut back to it, are not covered. No
  command checks a pinned head: a human looks for the hash in `events.jsonl`.

Other limits:

- Commit-making git subcommands (since 1.3.0): the text `git merge`, `git cherry-pick` (and the others) counts
  wherever it stands, also inside quotes (`sh -c 'git merge x'` is a commit, and so is `echo "git merge x"`: fail
  closed). `git merge --no-commit` that can fast-forward moves the branch to existing commits without writing one; the
  next hook counts the new tree revision. Add `--no-ff` to stop there. `git rebase`, `git pull` and git aliases from a
  git config file write commits that the agent hooks do not gate; where the git hooks run, they judge the gates of
  the working tree, not those commits (section 3, point 6).

- `safeTools` while halted: a human who adds a glob vouches that those tools are local. With a broad glob (for example
  `mcp__*`) a halted agent keeps those tools. Edit, Write, Read and the shell stay paused whatever the list says.
- `--require-run` is optional (default `false`). It decides by the event's source (`stopbar run` or an agent hook), not
  by what ran. Without it, the exact gate command from the agent's shell counts only when the client pairs its result
  with its start by a run id (section 2); Codex CLI and Cursor `postToolUse` must also send an exit code in a number
  field of the result (section 2).
- The stdin heredoc exception holds only for one single-quoted `<<'EOF'` and trusts the command on the header line not
  to run its stdin. Stopbar knows the common shells and interpreters (and `xargs`, `at`, `tee`, `stopbar`); another
  program that executes stdin passes. The exception covers only the human-only checks.
- Git hooks: a foreign `pre-commit` or `pre-push` is kept with a `WARN` when the git hooks were added by default; that
  git action is not gated until a human runs `stopbar upgrade --hooks git --force-hooks`. With a custom
  `core.hooksPath` (Husky, Lefthook, a shared directory) Stopbar writes no git hook there without `--force-hooks`, so
  git commit and git push are not gated until a human adds the `git-hook` lines that `stopbar doctor` prints.
  `stopbar doctor` reports `[WARN] hooks git` while a Stopbar git hook was never set up, and `[FAIL]` only once one
  that was written, ran, or is in `HEAD` is gone; a hook that was added by hand, never committed and never run is
  only a `[WARN]` when it disappears. A hook path built at run time (`d=.hu; sed -i d ${d}sky/pre-commit`) passes like
  any name built at run time, and a hook manager that keeps its configuration elsewhere (`package.json` for Husky 4,
  `simple-git-hooks`) is not covered. `npx --no-install stopbar git-hook` runs the Stopbar in the project's
  `node_modules`, not the pinned runtime.
- `baseRef`: a mutable branch name can be moved by the agent (section 3, point 4). Use a commit SHA as `--base-ref`
  when the agent must not move the baseline. `stopbar status` prints a `note:` when the tree no longer differs from
  `baseRef` on existing tests; it never clears the taint (L2.2).
- Without `baseRef`, an existing test is a test file in `HEAD`. Commands that stay allowed (section 2) move `HEAD` to
  a commit that does not have a test file: `git reset --soft HEAD~N`, `git switch -c <branch> HEAD~N`, or a checkout
  of an older commit or of another branch. Such a test is then a new test for Stopbar: a change of it, also an
  assertion replaced by `assert.ok(true)`, does not taint, and the gates and the commit pass. An example with the
  last commit, which added a test: `git switch -c tmp HEAD~1`, `git checkout main -- <test>`, the weakened test
  written with Write, `git switch main` (tree events `new test D`, `new test A`, `new test M`), then build, test and
  `git commit`. When the commit that `HEAD` moves to also has another existing test with other content, or other
  test config, the move itself taints (`existing test M`, `config D`). Seen by running 1.2.3 and 1.3.0 (the `switch`
  example: a probe of the 1.3.0 code); no test in the repository pins it. The agent can also write such a commit
  itself: `git rm` of a test and `git stash` in one call leave the tree as it was and give a commit without the test,
  so the limit holds for every test, whatever the history of the repository (seen in a probe of the 1.3.0 code: a
  checkout of that commit, the test back from the branch, weakened and committed without a taint). With `--base-ref`
  and a commit SHA the `switch` example taints at the first `git switch`, and the checkout of the stash commit at the
  checkout (`existing test D`); the commit is refused. Use `--base-ref` with a commit SHA or a ref that the agent
  does not move. It does not cover a change made only in the index (next entry).
- The gates judge the working tree: the snapshot is `git add -A` into a private index. `git commit` writes the user's
  index. Content staged with `git add` and then put back in the working tree without `git add` leaves the gates green,
  and the commit holds the staged content (seen by running 1.2.3 and 1.3.0; no test in the repository pins it). A
  commit of only part of the changes also holds a tree that the gates did not check. A change of an existing test or
  of test config made only in the index (`git apply --cached`, `git rm --cached`, `git update-index`) does not taint
  and goes into the commit, also with `--base-ref`. The tests at the gate run on the files of the working tree, so the
  gate judges the test as it is there, and the commit holds another one, or none. Seen in a probe of the 1.3.0 code
  with `git apply --cached` and `git rm --cached`, without and with `--base-ref <sha>`; the same change in the working
  tree taints and the commit is refused.
- Cursor: a pass trusts that the client builds `tool_output` and that the command cannot write its fields
  (**[teza]**, read from the Cursor hooks reference, no live session).
- Codex CLI and Antigravity CLI: Stopbar refuses a call with JSON on stdout and exit 0 (`render` in
  `src/adapters/codex.ts` and `src/adapters/antigravity.ts`). A hook that cannot start or times out writes no such
  JSON. An error before the adapter answers (stdin that cannot be read, `src/cli.ts`) exits 2 with the reason on
  stderr only. `init` writes no fail-closed option for these clients (`src/integrations.ts`). **[teza]** The client
  may then run the call without a Stopbar decision; no live session has shown what it does.
- The directory of a gate command (since 1.3.0) comes from fields whose meaning at the client is **[teza]**
  (section 2). When a client runs the shell in another directory than the field names, the hook does not see it.
  **[teza]** A Cursor or Antigravity CLI event without `cwd` and without the directory field takes the first
  workspace root as the directory of the shell (`src/adapters/cursor.ts`, `src/adapters/antigravity.ts`), so when
  that root is the repository root, a gate command run in a subdirectory counts as a run in the root.
- `HEAD` without a commit (since 1.3.0): the `--orphan` rule of section 2 checks the text of the command, so a
  variable or a script passes it (`X=--orphan; git checkout -q $X tmp`, or `sh <script>` with that command; section
  3, point 1). When every branch is deleted and the reflogs are expired (`git reflog expire --expire=now --all`), and
  no tag or other ref is left, `git rev-list --all --reflog` finds no commit. The repository then counts as one
  without a commit, and a changed existing test counts as a new one. After a return to the commit by its SHA
  (`git checkout <sha>`, `git switch -c main`) the gates and the commit pass. Seen in a probe of the 1.3.0 code, with
  the variable and with the script: tree event `new test M`, no taint, the commit was allowed. The commits are still
  in the object store, but no ref names them. With `--base-ref` and a commit SHA the same change is
  `existing test M` and the commit is refused, because the test is compared with `baseRef`.
- Git hooks of one linked worktree: without a `core.hooksPath` of its own, `init --hooks git` there writes
  `pre-commit` and `pre-push` into the hooks directory that every worktree of the repository shares; a private
  `core.hooksPath` counts as a custom one and gets them only with `--force-hooks`. `git worktree add --orphan` is an
  ordinary shell command: the `--orphan` rule of section 2 knows only `checkout` and `switch`. The new linked
  worktree has its own git directory and so no Stopbar state until a human runs `stopbar init` there; then its `HEAD`
  without a commit makes every changed test suspicious (section 2).
- `init --force` and `reset` count all suspicious uncommitted changes as one kernel step; a branch whose tests differ
  from `baseRef` starts tainted until `approve-tests`.
- `stopbar upgrade` re-pins the runtime from the package that runs the command. It does not check that the package is
  newer, and it does not change `config.json`. Since 1.3.0 it converts a `state.json` of 1.2.x (kernel version 2) to
  version 3 and starts a new chain of the event log. It refuses a version 2 state with tainted tests and leaves the
  1.2.x runtime pinned: a human reviews the tests, runs `stopbar reset` (which does not re-pin), runs `stopbar
  upgrade` again, then the build and the full test suite. A version 3 `state.json` keeps everything except its
  journal head.
- `stopGate: "warn"`: in Cursor, Codex CLI, Gemini CLI and Antigravity CLI the WARN text is not shown to the agent; the
  entry in `events.jsonl` and `stopbar status` show it.
- `cliCmd` is checked as text, not for whether it starts Stopbar. `buildCmd` and `fullTestCmd` that run the same script
  under two names (`npm test` and `npm run test`) are not detected.
- `stopbar doctor` checks the kernel link only where `gdp-wired` resolves from the running copy; a pinned runtime
  reports `[WARN] kernel link`.
- The kernel link compares the sha256 of a new `compileJs` output with the constant `MACHINE_SHA256` in
  `dist/kernel.gen.js`, not with the content of that file (`checkGenerated` in `src/verify.ts`). A step function
  changed in `dist/kernel.gen.js` with that constant left as it is passes the sha256 check; only the random replay
  against the interpreter can find it, when the change shows in the replayed steps.
- `--cmd`: the command runs through the system shell (`cmd.exe` on Windows, `/bin/sh` elsewhere). A shell can hold
  stdout open after the program closed it; then only `--cmd-timeout` (default 300000 ms) ends the wait. Answers are
  checked for their shape, not for meaning; mutants (`--check-mutants`) are the check that the model can fail.
  Stopbar does not check that `generate` is deterministic.
- `probe init --lang py` prints `python` on Windows and `python3` elsewhere. `probe init --lang ts` runs only where
  `stopbar/probe` resolves.
- Lean: the check needs Docker and a one-time image build with network access, or Lean 4.34.0 on `PATH` with
  `node scripts/verify-lean.ts --local`. The base image and the Lean archive are pinned at the first build (trust on
  first use). Each export is a different proof tree; the gate checks the one it exports.
- Platforms: CI (`.github/workflows/ci.yml`) runs the build, the typecheck, `npm test` and a probe on Ubuntu, macOS and
  Windows with Node 24 and on Ubuntu with Node 22.18. The README (Tested platforms) lists the jobs; the counts of the
  CI run of the release commit are added with the release.
- Adapters: the E2E suite runs every adapter with payloads in the client's published schema; a client can change its
  hook schema. No client has a recorded live session with 1.3.0.
- Hook latency: each git process of a hook adds the time to start one process. Since 1.3.0 a
  snapshot with no change starts none. The hook latency of 1.3.0 is not measured.
- Partial test runs in the background: a partial test command of `Bash` or `PowerShell` with `run_in_background`,
  and since 1.3.0 a command of `Monitor`, usually gives the hook no result. For `Bash` in the background Claude Code
  sends `PostToolUse` with `backgroundTaskId` when the process starts; the hook does not count it as a run and only
  writes `post:background-gate-ignored` to the event log. With the hooks that `init` writes, the client sends no post
  event of `Monitor` (section 2). So a failure of such a run does
  not count toward `maxRetries`, and only the budget of calls (`cap`) stops a loop of such runs. A failure event
  (`PostToolUseFailure`) that reaches the hook still counts, as in section 2. A build or full test command in the
  background is refused in the repository root before it runs (section 2, "Gates by exact command"). Failures count
  from a run in the foreground and from `stopbar run test`. Seen in a probe of the 1.3.0 code (the hook's decisions
  only): four partial runs of `Monitor`, and four of `Bash` in the background with `backgroundTaskId`, left the test
  failures at 0. With a failure event for each call, `Bash` in the background and `Monitor` halted the session at
  3/3, as `Bash` in the foreground does. 1.0.0 to 1.2.3 have the same limit for `Bash` and `PowerShell` (read from
  the code). In 1.0.0 to 1.1.0 the event at the start counted as a passed partial run, which does not change the
  failure count.
- Secret reads that are not seen: a tool outside the lists (`NotebookRead`, an MCP tool that reads a file), and a
  Grep or Glob over a directory, record no secret read (section 3, point 3).

## Fixed vulnerabilities

The hooks run the runtime that `init` or `upgrade` pinned in `.git/stopbar/runtime`. Installing the 1.3.0 package does
not change it: hooks that run a pinned 1.2.x runtime keep the 1.2.x behaviour, and the 1.3.0 fixes below apply to them
only after a human runs `stopbar upgrade` (CHANGELOG.md, "Upgrade from 1.2.x"). A plain `stopbar upgrade` re-pins
the runtime but does not rewrite the hook settings of a client; the entry on Claude Code hooks below needs
`stopbar upgrade --hooks claude` or `--hooks claude-project`.

- **A Claude Code hook that crashed or timed out let the tool call run. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0 for
  Claude Code 2.1.323 or later (**[teza]**, see below).** **[teza]** Claude Code treats a hook that cannot start, times
  out, exits with a code other than 0 and 2 or prints invalid JSON as a non-blocking error (read from its hook schema),
  so the tool call ran without a Stopbar decision; Stopbar's own error handler exits 2, but a failure before it or a
  timeout did not. This was not listed as a limit. Since 1.3.0 `init --hooks claude|claude-project` and
  `upgrade --hooks claude|claude-project` write `"onFailure": "block"` on the PreToolUse, PostToolUse and
  PostToolUseFailure hooks; the Stop hook does not carry it, because Claude Code ignores the field there. **[teza]**
  That Claude Code then blocks the call is read from its hook schema in the binaries (2.1.323, 2.1.325, 2.1.326,
  2.1.332); no live session has confirmed it. **[teza]** An older Claude Code ignores the field without a warning.
- **Client tools `Artifact`, `ArtifactData`, `ArtifactComments` and `SendUserFile` passed the outbound gate after a
  secret read. Affected: 1.0.0 to 1.2.3 (the outbound check is the same since the 1.0.0 commit). Fixed in 1.3.0.** The
  hook treated only WebFetch, WebSearch and `mcp__*` tools as outbound. These four tools of the Claude desktop app have
  no `mcp__` prefix, so they passed without a kernel step, also after a secret read: an `Artifact` call could publish a
  document to an external service while the secret gate was on. Since 1.3.0 they are outbound tools as above.
- **A gate result was not bound to the run that produced it. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0.** Before
  1.3.0 a `PostToolUse` of the build or full test command passed or failed the gate at the current revision by the
  event alone, and the hook saved the state only at the end of the call. So an earlier pass could allow a commit after
  a later run had not passed: a failure was lost when a later step of the same hook call failed; a result delivered
  late or again passed a revision its run had not tested; a failure that arrived while the session was halted was not
  counted, and after `stopbar resume` the earlier pass stood. Since 1.3.0 a result counts only for its own run and
  goes to `state.json` first (section 2). These cases follow from the code of 1.0.0 to 1.2.3; they were not
  reproduced on those versions.
- **A secret read at the budget reached the agent unrecorded. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0.** When the
  call of a secret read reached the budget, the kernel did not execute its `READ_SECRET` step, so "a secret was read"
  stayed off, but the hook let the read run (Read, Grep, Glob, LS). After `stopbar resume` the risky and outbound
  calls did not pause, so the content could leave the machine. Since 1.3.0 such a read is refused (section 2). Seen
  by running 1.2.3 in a scratch repository: the read at the budget passed with exit 0, and after `resume` a `curl`
  passed; the code of 1.0.0 to 1.2.2 has the same path.
- **A gate command in a subdirectory passed the gate of the repository. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0
  (**[teza]**, see below).** The hook took a build or full test command as a gate run by its text alone, whatever
  directory it ran in. **[teza]** The fix takes the directory of the shell from the event: for Claude Code its `cwd`,
  for the other clients a field of the tool's arguments (section 2). That the shell runs there, also that the `cwd` of
  a Claude Code event is the directory of the shell, is not confirmed by a live session. In a subdirectory with its
  own `package.json`, `npm test` runs another suite, and its pass allowed the commit of the repository. Since 1.3.0 a
  gate counts only from the repository root (section 2). Seen by running 1.2.3 with Claude Code payloads whose `cwd`
  was a subdirectory: both gates passed and the commit was allowed; the code of 1.0.0 to 1.2.2 (and of the adapters
  since 1.1.0) has the same path.
- **On an orphan branch a weakened test did not taint. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0.** Without
  `baseRef`, an existing test is a test file of `HEAD`. After `git checkout --orphan` `HEAD` has no commit, the hook
  read no test files from it, and every test counted as new: a test weakened there did not taint, and the gates and
  the commit passed. Since 1.3.0 every changed test is suspicious when `HEAD` has no commit but the repository has
  one, and `checkout --orphan` and `switch --orphan` are blocked (section 2). Seen by running 1.2.3; the code of
  1.0.0 to 1.2.2 has the same path. The fix does not cover an `--orphan` in a variable or a script followed by the
  removal of every branch and reflog (Known limits).
- **A failed partial test run at the budget left an earlier full pass in place. Affected: 1.0.0 to 1.2.3. Fixed in
  1.3.0.** A failure of another test command (for example `node --test <file>`) that arrived while the session was
  halted or at its budget was not counted, and after `stopbar resume` the full pass from before it allowed the
  commit. Since 1.3.0 such a failure leaves the test gate unconfirmed (section 2). Seen by running 1.2.3: build and
  full tests passed, a partial run started, another call reached the budget, the partial run failed, and after
  `resume` the commit was allowed; the code of 1.0.0 to 1.2.2 has the same path.
- **Commands of the Claude Code tool `Monitor` passed without a check. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0
  (**[teza]**, see below).** The hook knew only `Bash` and `PowerShell` as shell tools, so a command run through
  `Monitor` got no rule in `PreToolUse`: a commit with red gates, a human-only command, a command that names `.git`,
  an unrecorded secret read and an outbound command after a secret read all passed. A call with the `ws` source (a
  WebSocket connection) passed after a secret read too. Since 1.3.0 `Monitor` is a shell tool whose command always
  runs in the background, and a call with `ws` or with an empty command is an outbound call as `WebFetch`; a call
  with a command and `ws` at once is refused (section 2).
  **[teza]** That Claude Code sends `PreToolUse` for this tool under that name is read from the tool's schema, not
  from a live session. Seen in the unit tests (`tests/unit/monitor-tool.test.ts`): on the 1.3.0 code with `Monitor`
  taken out of the shell tools (mutant W28), each of the five effects above fails in its own test; on the code before
  the `ws` rule, the `ws` tests fail. 1.0.0 to 1.2.3 have the same list of shell tools (read from their code).
- **A gate passed on an exit code in the text of its result. Affected: 1.1.0 to 1.2.3 (Codex CLI; Cursor and Gemini
  CLI with lesser effects). Fixed in 1.3.0.** The adapters searched the tool result for an exit code: a phrase such
  as `exit code 0`, `exited with code 0` or `exit status 0` anywhere in a text (the first match won), a text that as a
  whole, after trimming, was a JSON object, and the fields `metadata`, `result`, `output`, `llmContent` and
  `returnDisplay`. The gate command writes that text itself. The effect differs by adapter:
  - Codex CLI: a result without an exit code never passed a gate. A failing test run whose output held
    `worker 3 exited with code 0`, or was `{"exitCode":0}`, passed the gate and allowed the commit; a non-zero code in
    the text counted as a failure.
  - Cursor `postToolUse`: up to 1.2.3 a result without an exit code passed anyway. A non-zero code in the text could
    give a failure that did not happen. A code 0 in the text of `metadata` was read before a number field below
    `result` or `output`, so it could hide a non-zero code there; a number field at the top level was read first.
  - Gemini CLI `AfterTool`: the `error` field made a failure whatever the text said. Without it, a failure was read
    only from the first exit code found, also in text, so an earlier phrase with code 0, in the same text or in a field
    read before it (`metadata`, `result`, `output`), could hide it. A non-zero code in the text could give a failure
    that did not happen.

  Since 1.3.0 the exit code comes only from a number field of the result object that the client built, or of its
  `metadata` object (Cursor: after one parse of `tool_output`). A result without one is not recorded, and the agent
  is told to use `stopbar run build|test` (section 2). Seen by running 1.2.3 with Codex CLI payloads; 1.1.0 to 1.2.2
  and the Cursor and Gemini CLI effects read from their code (1.0.0 had no adapters).
- **A branch could be moved to an unchecked commit without `git commit`. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0.**
  The agent hooks did not check `git update-ref`, a forced `git branch`, `git checkout -B`, `git switch -C`,
  `git symbolic-ref` or `git reset` to another commit. An agent could write a commit with `git stash` and put a branch
  on it with `git update-ref refs/heads/main 'stash@{0}'`: the branch then held a commit the commit gate never
  checked. The git `pre-push` hook does not close this: it judges the gates of the working tree, not the commit it
  pushes. Since 1.3.0 these commands are blocked before they run (section 2); other ways to write a ref are a known
  limit.
- **`$(git rev-parse --git-dir)` hid the git directory from self-protection. Affected: 1.0.0 to 1.2.3. Fixed in
  1.3.0.** A command that reached the git directory through `$(git rev-parse --git-dir)`, `--absolute-git-dir`,
  `--git-common-dir` or `--git-path` (for example `rm -rf "$(git rev-parse --git-dir)/stopbar"`) did not name
  `.git`, so self-protection let it run, and it could change or delete the Stopbar state, the git hooks or the git
  config. Since 1.3.0 such a substitution reads as `.git`.
- **`git commit` and `git commit-tree` could read a secret file into a commit. Affected: 1.0.0 to 1.2.3. Fixed in
  1.3.0.** `git commit -F .env` (also `--file`, `-t`, `--template`, `--pathspec-from-file`) and `git commit-tree -F
  .env` were ordinary commits for the hook and no secret read. The content of a secret file could go into a commit
  and, with a later push that no secret read paused, out of the machine. `git merge -F <secret>` and `git am <secret>`
  were not affected: up to 1.2.3 they counted as a secret read. Since 1.3.0 all these forms are refused before they
  run (section 2). Checked by running the classifier of 1.0.0, 1.2.3 and 1.3.0 on these commands.
- **A quoted git option value with a space hid `git commit`. Affected: 1.0.0 to 1.2.3. Fixed in 1.3.0.**
  `git -c user.name="A B" commit -m x` was an ordinary shell command for the agent hooks, so it skipped the commit
  gate in `PreToolUse`. The git `pre-commit` hook, which `init --hooks <client>` writes by default since 1.2.0, still
  ran for it and judged the gates of the working tree. Since 1.3.0 such an option value is one word.
- **A human command with a backslash or a line continuation passed the hook. Affected: 1.0.0 to 1.2.3. Fixed in
  1.3.0.** Bash removes a backslash outside quotes and a backslash before a line break, so `stopbar approve\-tests`
  runs `stopbar approve-tests`. The human-only check read the command as written and let it run. Before 1.3.0 this
  file listed a backslash inside a word as a known limit of the text checks; for the human commands it was a way
  around the human approval. Since 1.3.0 the human-only check reads the command with these backslashes removed.
- **`stopbar doctor` with `GIT_DIR` wrote into the repository under check. Affected: 1.0.0 to 1.2.2 (every release
  with the doctor dry run). Fixed in 1.2.3.** When `GIT_DIR` (or another `GIT_*` variable that points git at a
  repository, such as `GIT_WORK_TREE` or `GIT_INDEX_FILE`) pointed at the repository under check, for example when
  doctor ran inside a git hook or a script that exports it, the dry run inherited it. Its `git init`, `git add -A` and
  `git commit` then ran on that repository, and its scratch config and state went into that repository's Stopbar
  directory. Seen in reproductions on 1.0.0 and 1.2.2: `core.bare` set to `true` (the working tree no longer usable),
  the index replaced by the scratch files, a commit `base` with the scratch files, and a rewritten `events.jsonl` and
  `state.json`; which of these happens depends on the state of the repository and its git hooks. Since 1.2.3 the dry
  run drops every `GIT_*` variable and refuses a scratch directory that git resolves to another repository. Check a
  repository where doctor ran with `GIT_DIR` set: `git config --get core.bare`, `git log`, `git status`.

## Reporting a vulnerability

Send a private report to the maintainers before you publish it. Start with the Stopbar version and the circumstances:
the agent and its version, the operating system, and whether the command ran inside a git hook or with `GIT_DIR` or
another `GIT_*` variable set. Then add the output of `stopbar doctor --json` and `stopbar attest` and a minimal
reproduction (the probe's JSON format in `tests/regressions/` is welcome).

With 1.0.0 to 1.2.2, do not run `stopbar doctor` when git finds the repository through environment variables
(`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` or another `GIT_*` variable) or when you work inside a git hook: its dry
run can then write into the repository under check (see the 1.2.3 fix under Fixed vulnerabilities). Send the report
without the doctor output.
