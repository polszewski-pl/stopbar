# Changelog

## [1.8.1] (2026-12-23)

- Accept `cd <absolute path of the repository root> && ` before one `git commit`, `git push`, build or full test command in Bash. The command is checked and recorded as if it stood alone. Before, it was refused also after both gates had passed. Every other chain and every other name of the directory stay refused.
- Say in the refusal of a chained commit to run `git add` as its own command, and name `git -C <directory>` for another directory.
- With `requireRun`, name only `stopbar run build` and `stopbar run test` in the hints. The configured commands in the agent's shell do not count there. A chain with such a command now runs as an ordinary shell command with a note, instead of a refusal. It never passes a gate.
- Count `test.py`, `tests.py` and the script files that the full test command names as tests in new setups, so a change to them needs a review. In an existing setup, `doctor` warns about an unguarded script of the full test command. A human adds it to `paths.tests` in `config.json`. The warning fails `doctor --strict`.
- Run `stopbar upgrade` after you update the package, because the hooks run a pinned copy. The decision kernel is unchanged.

## [1.8.0] (2026-12-23)

- Report each kind of `probe` failure once, with the number of sequences, their seeds and the different values behind the same check. Before, every failing seed was shrunk and reported on its own. `summary.json` has the groups in `failures`, and `failed` still counts sequences.
- Keep the action of a failure while shrinking. Before, a reproduction could end with another action that fails at the same check.
- Keep the reproductions in `--out` until they pass. The next run replays them first, and a case that passes moves to `fixed/`. Before, every run deleted the files of the run before. A CI job that shares `--out` between runs now fails until the failure is fixed or the file is removed.
- Add `stopbar probe keep <repro.json> --regressions <dir>`, which moves a case to the permanent regressions.
- Report a saved case that the target refuses, or that makes it throw or crash, as a failure of that case. Before, it stopped the whole run.
- Recognize `--regressions` and `--out` as one directory also through a link or another case of the name. Before, the run could delete the regressions.
- Say why a mutant survived: the lengths of its sequences, the actions that never followed each other, with `defineModel` the actions that never ran, and, when the model reports it with `reached`, whether the changed code ran.
- Add `stopbar probe --max-time <seconds>`. A run that the limit cut short never passes, and `attest` shows it as `INCOMPLETE`.
- Count the directory `probes` at the repository root and `*.probe.*` files as tests in new setups, so a change to a probe model needs a review. `probe` and `doctor` name a model that `paths.tests` does not cover. The `doctor` warning fails `doctor --strict`.
- Explain on Windows how to write a relative program path in `--cmd`.

## [1.7.0] (2026-12-23)

- Add `stopbar approve-tests --from <worktree>`. A human reuses an approval by digest from another worktree of the same clone when the base and every protected change are identical. The journal names the source entry. An approval by revision alone is never carried, and no approval is carried without this command.
- Show a passed gate as `stale` in `stopbar status` while the working tree holds changes that no gate run has counted. The `commit` line of a running session now lists every blocker, including a changed test that will need a review.
- Say what to do after `review changed`: the changed files, or the moved base, and the commands to run. Outputs meant for sharing (`attest`, `status --agent`) leave the file names out.
- Point to `stopbar review-tests` and an approval with `--digest` when a changed test blocks a commit. Set `stopbar init --require-digest` to refuse approvals by revision alone.
- Report `added`, `removed` and `onlyAdded` lines per file in `review-tests`. The digest is unchanged. A change that only adds lines can still disable a test.
- Add `stopbar attest --require-allow`, which exits 1 unless the decision is `ALLOW`. Without it, exit 0 only means that log and state agree.
- Write the `attest` report to stdout for every exit code. Before, a report with exit 1 went to stderr, so a redirected file was empty.
- Refuse unknown options of `attest` with exit 1. Before, a misspelled option was ignored.
- Correct the `init` warning about test changes that are already committed in the branch. The decision kernel is unchanged.

## [1.6.1] (2026-12-22)

- Warn in the native `pre-commit` hook when the commit differs from the working tree that the gates checked: other content, files left out, or files deleted only in the working tree. The commit still goes on, because a partial commit is normal work. The comparison is that of `git status`, with its limits (SECURITY.md).
- Run `stopbar upgrade` after you update the package. The hooks run a pinned copy and keep the old behavior until then. `doctor` now warns when that copy is of another version, also with the same kernel. This fails `doctor --strict`.
- Warn in `doctor` about Node 26 before 26.15.1, which has a critical `JSON.parse` vulnerability (CVE-2026-143945). Upgrade Node on that line. Node 22 and 24 are not affected.
- Show the Node version of the last agent hook and the last Git hook in `doctor`, apart from the version that runs `doctor`. A hook that ran on an affected version is a warning, which fails `doctor --strict`.
- Add 24 commit trials with and without Stopbar, and a shell-gate exercise for Claude Code with lost, late and cancelled results, to the release checks. The decision kernel is unchanged.

## [1.6.0] (2026-12-22)

- Use `git config --local stopbar.required true` with the new `stopbar shared-hook` entry point to require initialization in every linked worktree. Existing `git-hook` installations remain unconditional.
- Review a repository with `stopbar worktrees --json`. Preview a batch migration using `stopbar worktrees upgrade --dry-run` before applying it. Unreviewed copies stay untouched. Adding a base ref or requiring recorded gate runs expires earlier passes.
- Reject unsupported options to the single-worktree `upgrade` command before writing anything. See [the worktree rollout guide](docs/worktrees.md) before upgrading older installations.
- Bind `approve-tests` without a digest to the test changes it covered. A later change of a protected file in the base, or a base that cannot be read, needs a new review. Approvals saved by older releases need one more review while their test changes are still uncommitted or differ from the base ref.
- Report a gate that `state.json` calls passed without a result in the event log. `status` asks for a new run, `attest` returns `BLOCK` and `doctor` warns. The commit hooks do not make this comparison.
- Count `gh auth token`, `gh auth status --show-token` and `aws configure export-credentials` as a secret read. A later push or network call in the same session then needs `approve-shell`.

## [1.5.2] (2026-12-16)

- Run `stopbar inspect-agents --repo <path>` before starting an agent. Inspect declared project hooks, tasks, MCP launchers and instruction files without running them. Compare file digests with a previous JSON inventory using `--compare`.
- Flag Claude Code PreToolUse HTTP hooks for review. In a Windows test with Claude Code 2.1.326, an empty HTTP 200 response allowed a write. Stopbar continues to install command hooks.
- Compare repository changes with client results in isolated fixtures. Check legal writes, refusal of protected changes and recovery after an unavailable runtime.
- Replay the same requests through the generated JavaScript, the rule interpreter and the executable Lean model in CI. The proof covers the decision kernel. Client enforcement remains an integration test.

## [1.5.1] (2026-12-15)

- Limit hook input to 8 MiB before parsing. Limit normalized shell commands to 16 KiB before classification. Both limits use UTF-8 bytes.
- Reject malformed shell commands and invalid UTF-8. Keep file contents separate from the shell limit.
- Ask the operator to investigate a timeout before retrying. An uncertain result still leaves the gate unconfirmed and does not change the failure count.
- Clarify revision-only and digest-bound approvals in CLI help. Include the command reference in the package.
- Use the same Stopbar version for the CLI and pinned hooks before relying on a review digest. Version 1.4.x cannot check it. See [Upgrades and rollbacks](https://github.com/polszewski-pl/stopbar/blob/v1.5.1/docs/reference.md#recover-after-a-blocked-turn).
- Check dated release notes before npm publication and use the same parser for GitHub releases.

## [1.5.0] (2026-12-13)

- Add `status --agent` with all commit blockers, one next action, its owner and the last observed refusal surface.
- Add `review-tests` and digest-bound human approval. A changed review or unresolved base blocks the commit.
- Report gate outcomes and sources separately for builds, full tests and partial tests. Add a path-free GitHub step summary.
- Break down local hook time into lock wait, snapshot, decision and persistence. The decision kernel is unchanged.

### Changed

- Match a wrapper result to its own recorded start. Timeout signals leave the outcome unknown and do not spend a failure retry.
- Reject duplicate, misspelled or incomplete approval arguments. Revision-only approval remains available without the digest check.

### Security

- Ignore private Stopbar run metadata supplied by external Claude Code events.

## [1.4.2] (2026-12-13)

- Require a complete set of test reports and preserve diagnostics for failed fixture copies.
- Add a manual stability workflow for concurrent journal recovery and repeated macOS test runs.

## [1.4.1] (2026-12-12)

Let active hooks finish before upgrading the pinned runtime. This update includes the changes from 1.3.1 through 1.4.0. The v1.4.0 tag failed Windows verification before publication.

- Retry temporary Windows file access errors when recovering and releasing journal locks. Recheck ownership before retrying removal. A retry never runs the writer twice. Persistent errors still stop the operation.
- After a crash, each contender must win a fresh directory claim before changing the PID file. Removing the dead writer’s marker grants no ownership. This prevents two recovering writers from entering the journal at once on Windows.
- Ship both built-in PROBE regressions and reject missing, empty or malformed sets. Preserve the original input when shrinking failures and keep separate files for colliding seeds.
- Show the active runtime and inspect Git hook delegation without invoking the hook. Include versioned evidence in `stopbar attest --format json`. PASS requires both gates on the current counted snapshot.
- Test the installed npm archive and verify its SHA-256 before publication. Include Node 26 in CI.

## [1.4.0] (2026-12-12)

- Show the active runtime in operator diagnostics and inspect local hook delegation without running the hook.
- Add a versioned evidence record to attest. PASS requires both gates on the current counted snapshot.
- Measure build and test hook latency, lock contention and peak memory. Exercise Node 26 and test the npm tarball before publishing it.

## [1.3.2] (2026-12-12)

- Keep the journal writer exclusive until it exits or releases the lock. Serialize recovery, check file ownership and retry transient Windows open failures. Finish active hooks before upgrading the pinned runtime.

## [1.3.1] (2026-12-12)

- Reject missing, empty and malformed regression sets. Ship both built-in wrapper cases in the npm archive.
- Preserve the original sequence during execution and shrink only reproducible failures. Keep separate files for colliding seeds.

## [1.3.0] (2026-12-05)

The kernel changed (kernel version 3, `src/kernel.ts` sha256 `85935d5738d30a1c...`): a human `CLEAR_SECRET` step, and
`approve-tests` approves the current suspicious revision (the count of suspicious edits) instead of a tree revision.
Laws L2.1, L3.1, L4.2 and L4.4 and lemma I4 changed, and L2.3 is new (SECURITY.md section 1); `stopbar prove` kills
13 mutants (10 in 1.2.x). `proofs/` keeps three files of the Lean project of the kernel (`StopbarKernel.lean`,
`lean-toolchain`, `lakefile.lean`) and `PROJECT.sha256` with the sha256 of every file of the export, gdp-wired's
library included. No new dependency. The command and path classifiers start no Git processes (SECURITY.md section 2).
A gate command uses the snapshot watch file if it matches and otherwise runs `git add -A`. A commit check runs
`git add -A` into the private index. The agent hook looks up the active pre-push hook with `git rev-parse --git-path hooks`
for a valid literal `stopbar push` or for a plain `git push` after a secret read with an available approval.
Finding a change that no hook reported, rebuilding the private index, or the first snapshot in a new environment (`git var
GIT_CONFIG_SYSTEM`) can take more git calls.

### Security

By default the hooks run the runtime pinned in `.git/stopbar/runtime`. Hooks installed with `--no-pin` run the
Stopbar package selected at installation. The fixes below reach a repository whose hooks run a
pinned 1.2.x runtime only after `stopbar upgrade` (see "Upgrade from 1.2.x"). **[teza]** marks a statement read from a
client's schema, binaries or documentation that no live session has confirmed: a thesis, not a verified behaviour.

- **One approval for a push through both default hooks.** After a secret read, use `stopbar push` to send HEAD to
  one branch of a named remote. A plain `git push` from the agent preserves the available approval. The runner
  charges one call and spends the approval before starting the Git transport. The native hook checks HEAD,
  the destination and the current build and test results before Git transfers the update.
  Update older managed Git hooks with `stopbar upgrade --hooks git`.
- **Session initialization.** The first state saved by `init --force` and `reset` includes pending changes to
  existing tests. The change remains recorded if copying the runtime or installing a hook fails.
- **Client hooks.** Claude tool events require a tool name and a `tool_input` object. Shell file checks resolve
  names in the command's working directory supplied by the adapter.
- **Secret checks also apply to commands that pass the commit gate.** The hook records recognized secret paths and
  checks whether a risky action has the required one-time approval. A commit refused by its build or test gate keeps
  the approval. The hook charges the usual cost once.

- **Security fix: a gate result counts only for its own run (affected: 1.0.0–1.2.3).** In the code of 1.0.0–1.2.3 a pass
  from the event alone set the gate, also when it belonged to a run of an older tree (read from the code, not reproduced
  on those versions). Since 1.3.0 `PreToolUse` saves the start of each build or full test run with its revision and
  snapshot, after it synced the tree; the result counts only when it pairs with that start by the client's run id or the
  `stopbar run` attempt. A build or full test result without a run id is never recorded, neither as a pass nor as a
  failure; a failed partial test run (a test runner of a fixed list) needs no run id and counts toward `testFails` when
  the client reports the failure (SECURITY.md, Known limits). A result Stopbar cannot place keeps the gate unconfirmed,
  and an open run blocks the commit. The state is written before the log and the tree sync. Details in SECURITY.md.
- **Security fix: an exit code in the text of a result is no exit code (affected: 1.1.0–1.2.3).** The Codex CLI,
  Cursor and Gemini CLI adapters searched a tool result for an exit code: a phrase such as `exited with code 0` or
  `exit status 0` anywhere in a text, a text that as a whole was a JSON object, and the fields `metadata`, `result`,
  `output`, `llmContent` and `returnDisplay`. The gate command writes that text itself. Codex CLI: a failing test run
  whose output held `worker 3 exited with code 0`, or was `{"exitCode":0}`, passed the gate and allowed the commit.
  Cursor `postToolUse`: a result without an exit code passed anyway up to 1.2.3; a code 0 in the text of `metadata`
  could hide a non-zero code below `result` or `output`. Gemini CLI: without the `error` field a failure was read only
  from the first exit code found, also in text, so an earlier phrase with code 0 could hide it. In both, a non-zero
  code in text could give a failure that did not happen. Now the exit code comes only from a number field of the result
  object that the client built, or of its `metadata` object (Cursor: after one parse of `tool_output`). A result
  without one is not recorded, and the agent is told to use `stopbar run build|test`. Seen with Codex CLI payloads on
  1.2.3; 1.1.0–1.2.2 and the Cursor and Gemini CLI effects read from the code (1.0.0 had no adapters). SECURITY.md,
  Fixed vulnerabilities.
- **Security fix: branch moves without a commit are blocked (affected: 1.0.0–1.2.3).** `git update-ref` (also `-d`
  and `--stdin`), `git branch -f|--force|-C|-M`, `git checkout -B`, `git switch -C`, `git symbolic-ref` and a
  `git reset` to another commit could point a branch at a commit that never passed the commit gate. `git reset
  --soft HEAD~N|HEAD^`, a reset to `HEAD`, index and path resets and `-p` stay allowed. Without `--base-ref`, a test
  file that is not in the commit `HEAD` moves to (`git reset --soft HEAD~N`, `git switch -c <branch> HEAD~N`, a
  checkout of another commit, also one the agent wrote itself with `git stash`) is a new test for Stopbar, and a
  change made only in the index does not taint, also with `--base-ref` (SECURITY.md, Known limits).
- **Security fix: `$(git rev-parse --git-dir)` and similar substitutions read as `.git` (affected: 1.0.0–1.2.3).**
  `rm -rf "$(git rev-parse --git-dir)/stopbar"` passed the self-protection; it is blocked like `rm -rf .git/stopbar`.
- **Security fix: a commit that reads a secret file as its message or pathspec list is blocked (affected:
  1.0.0–1.2.3).** `git commit -F|--file|-t|
  --template|--pathspec-from-file` and `git commit-tree -F` with a secret file passed as ordinary commits. They are
  refused before the file is read, so no secret read is recorded. `git merge -F` and `git am` with a secret file, which
  up to 1.2.3 counted as a secret read, are commits now and refused the same way. A secret file that a commit takes
  in another way (a pathspec, `-a`, `-c commit.template=`) is not refused (SECURITY.md, Known limits).
- **Security fix: a quoted git option value with a space no longer hides the subcommand (affected: 1.0.0–1.2.3).**
  `git -c user.name="A B" commit -m x` was an ordinary shell command for the agent hooks; it is a commit now (also for
  push, config and `-c alias.`).
- **Security fix: a human command with a backslash or a line continuation is blocked (affected: 1.0.0–1.2.3).**
  `stopbar approve\-tests` and a command split by a backslash-newline passed the self-protection. The human-only check
  now removes such backslashes; up to 1.2.3 this was a documented limit. Other checks keep them (SECURITY.md section 3).
- **Security fix: `Artifact`, `ArtifactData`, `ArtifactComments` and `SendUserFile` are outbound (affected:
  1.0.0–1.2.3).** The hook treated only WebFetch, WebSearch and `mcp__*` tools as outbound. These client tools of the
  Claude desktop app have no `mcp__` prefix, so they passed without a kernel step, also after a secret read: an
  `Artifact` call could publish a document to an external service while the secret gate was on. They now take a risky
  `SHELL` step like the other outbound tools: `PAUSE` after a secret read until `stopbar approve-shell` (one call);
  `config.safeTools` can still exempt them. Checked on Claude Code 2.1.326 (desktop app), before the 1.3.0 code.
  The list of names is fixed: a new client tool outside it and outside `mcp__` is not outbound until it is added.
- **Security fix: commands of the Claude Code tool `Monitor` are checked (affected: 1.0.0–1.2.3; [teza]).** The hook
  knew only `Bash` and `PowerShell` as shell tools, so a command run through `Monitor` passed `PreToolUse` without
  any rule: a commit with red gates, a human-only command, a command that names `.git`, an unrecorded secret read and
  an outbound command after a secret read all passed, and so did a call with the `ws` source (a WebSocket
  connection) after a secret read. `Monitor` is now a shell tool whose command always runs in the background: it gets
  the rules of `Bash` with `run_in_background: true`, and its build or full test command in the repository root is
  refused. A call with `ws`, or with an empty `command` (missing, `null` or blank), is an outbound call as
  `WebFetch`; a call with a command and `ws` at once is refused. **[teza]** That Claude Code sends `PreToolUse` for
  this tool under that name is read from the tool's schema. Seen in the unit tests: with `Monitor` taken out of the
  shell tools (mutant W28), each of the five effects fails in its own test; on the code before the `ws` rule, the
  `ws` tests fail. 1.0.0–1.2.3 have the same list of shell tools (read from the code). The list stays a list of
  names (SECURITY.md, Known limits).
- **Security fix: Claude Code hooks fail closed (affected: 1.0.0–1.2.3; [teza]).** Up to 1.2.3 a Claude Code hook
  that could not start or timed out let the tool call run (read from the hook schema; SECURITY.md, Fixed
  vulnerabilities). `init --hooks claude|claude-project` and `upgrade --hooks ...` write
  `"onFailure": "block"` on the Stopbar PreToolUse, PostToolUse and PostToolUseFailure hooks (Claude Code command hook
  schema; needs Claude Code 2.1.323 or later, checked in 2.1.323, 2.1.325, 2.1.326 and 2.1.332; **[teza]** an older
  version drops the field without a warning, to be confirmed in a live session): **[teza]** a hook that cannot start,
  times out, exits with a code other than 0 and 2 or prints invalid JSON counts as exit 2 (read from the hook schema in
  the binaries, to be confirmed in a live session). Claude Code ignores the field on Stop, so the Stop hook does not
  carry it. Other entries of the settings file stay as they are. `claude-hooks.example.json` carries the field too.
- **Security fix: a secret read at the budget is refused (affected: 1.0.0–1.2.3).** When the call of a secret read
  (Read, Grep, Glob, LS) reached the budget, the kernel did not record the read, but the hook let it run; after
  `stopbar resume` risky and outbound calls did not pause. Such a read is now refused with exit 2 when "a secret was
  read" is still off after its step, and the message names `stopbar resume --extra <n>`. A shell command that reads a
  secret at the budget was paused before too, with the general budget message. Seen by running 1.2.3; SECURITY.md,
  Fixed vulnerabilities.
- **Security fix: a gate command counts only from the repository root (affected: 1.0.0–1.2.3; [teza]).** A build or
  full test command in a subdirectory passed the gate of the repository. The directory comes from the tool's
  arguments (Codex CLI `workdir`, Cursor `working_directory`, Gemini CLI `dir_path`, Antigravity CLI `Cwd`), else the
  event's `cwd` (Cursor: else `workspace_roots[0]`; Antigravity CLI: else `workspacePaths[0]`), else the hook
  process. **[teza]** That the shell runs in that directory, also in the `cwd` of a Claude Code event, is not
  confirmed by a live session. Outside the root the command passes no gate and counts no failure. The note to run it
  from the root or to use `stopbar run build|test` reaches the agent in a result event that shows the directory
  (not through Antigravity CLI); in `PreToolUse` it comes with exit 0, which the other adapters drop and which Claude
  Code does not show to the agent (**[teza]**; SECURITY.md, Known limits).
  Seen by running 1.2.3 with Claude Code payloads.
- **Security fix: a test changed on an orphan branch taints (affected: 1.0.0–1.2.3).** Without `--base-ref`, after
  `git checkout --orphan` every test counted as new, so a weakened test did not taint. When `HEAD` has no commit but
  the repository has one, every changed test is now suspicious; `git checkout --orphan` and `git switch --orphan` are
  blocked. A repository without any commit behaves as before. Seen by running 1.2.3. The block checks the text of the
  command: an `--orphan` in a variable or a script, followed by the removal of every branch and reflog, still makes a
  changed test new; `--base-ref` with a commit SHA closes this (SECURITY.md, Known limits).
- **Security fix: a failed partial test run at the budget leaves the test gate unconfirmed (affected: 1.0.0–1.2.3).**
  A failure of another test command that arrived while the session was halted or at its budget was not counted, and
  after `stopbar resume` the earlier full pass allowed the commit. Seen by running 1.2.3.
- **Redacted secret trigger in `events.jsonl`.** A `READ_SECRET` entry carries `taintTrigger` (`pattern` from
  `config.json` or `env:*`, `target`, `tool`, `via` file/command/env, the input `field`). The target, also in the
  `secret` field read by `status` and `attest`, is redacted: a path in the repository relative to it, any other path or
  URL by its last segment (`…/id_rsa`), token shapes (`sk-…`, `ghp_…`, `AKIA…`, JWT), `=values` and long runs of letters
  and digits as `[REDACTED]`, at most 120 characters. Entries of earlier versions are read as before.
- **`git cherry-pick`, `git merge`, `git revert` and `git am` are commits** (`git commit-tree` was one already). They
  write a commit outside `git commit`, so `PreToolUse` gives them the commit gate of `git commit`, also with git global
  options and quoted words. The block names the subcommand and points to `--no-commit`. Only the command's own
  arguments make it a non-commit: `--no-commit` / `-n` (`cherry-pick`, `revert`, also `-xn`), `--no-commit`
  (`merge`), `--abort`, `--quit`. An unknown or abbreviated flag, a flag that is the value of the option before it,
  `--commit`, an expansion in the arguments, `--continue` and `--skip` keep it a commit. A chain with one
  commit-writing part is blocked.
- **`find` and the git hook files.** `find` with a `-name` or `-path` pattern that reaches `pre-commit`, `pre-push`
  or `hooks/pre-commit|pre-push`, together with `-delete`, `-exec`, `-execdir`, `-ok` or `-okdir`, is blocked
  (`find . -name pre-commit -delete`).
- **Hash chain over the event log.** Every `events.jsonl` entry carries `prevHash` and `hash` (SHA-256 over the hash
  before it and the other fields), and `state.json` names the head (`journalHead`). A chain starts at the first chained
  write and again at `init`, `reset` and `upgrade` from kernel version 2; its first entry carries `chainStart`, which
  binds the lines before it. `stopbar doctor` prints a `journal chain` line, and `stopbar attest` reports `log.chain`
  and exits 1 when the chain is broken; a last line cut off by an ended process is a warning. The chain has no key
  (SECURITY.md, Known limits).

### Fixed

- **`stopbar doctor` scratch repositories ignore the user's git config (affected: 1.0.0–1.2.3).** The global and
  system git config could set `core.hooksPath`, hook templates and filters, so the scratch repository of the dry run
  ran the user's `pre-commit` and such commands. The git of the dry run and of the new canary reads no global and no
  system config and runs no hooks.
- **`stopbar doctor` and `$CLAUDE_PROJECT_DIR`.** A hook command that names its script through `$CLAUDE_PROJECT_DIR`
  (as in `claude-hooks.example.json`) no longer gives a false `[FAIL] hook ... script not found`.

### Changed

- **`stopbar clear-secret --reason "<why>"`** lifts the secret gate (kernel `CLEAR_SECRET`). Without `--reason` it
  refuses; the reason goes to `events.jsonl` and `attest` (`humanActions`). In the halted state it exits 1
  (`refused: the session is halted`), the kernel state stays as it was, and the attempt is logged in `events.jsonl`.
- **`stopbar approve-tests --rev N` names the suspicious revision**, which `stopbar status` prints (default: the
  current one). The approval stays valid after code edits and is void after the next suspicious edit. Any other N is
  refused (`refused: revision N is not the current suspicious revision M`), so a tree revision from 1.2.x no longer
  works.
- **Gate results need a run id.** Claude Code (`tool_use_id`), Codex CLI and the Cursor `preToolUse`/`postToolUse`
  events pass one. Gemini CLI and older Cursor shell events pass none, and the Antigravity CLI adapter passes none
  (its `toolCall.id` is not known to be unique across turns), so their build and full test gates pass only through
  `stopbar run`. The `stopbar doctor` dry run says so: a pass without a start is not
  recorded.
- **Cursor `postToolUse` needs an exit code.** A gate passes only with exit code 0 in `tool_output`; a result without
  one is not recorded and keeps the run open, as for Codex CLI.
- **Exit code fields that disagree.** When several number fields of a result carry an exit code (`exitCode`,
  `exit_code`, `returnCode`, `code`, and in the adapters also `status_code` and the `metadata` object), any non-zero
  one is the exit code: a field with 0 cannot hide a failure in another.
- **`stopbar run` after an interrupt.** Ctrl+C (SIGINT, on Windows `STATUS_CONTROL_C_EXIT`) records no result and no
  failure, and the CLI exits 130: the gate is as it was before the run (unconfirmed if it was unconfirmed then). It
  exits 2 when the hook call that should set the interrupt aside fails; the gate then stays unconfirmed. A command
  that could not start or ended by another signal records nothing either and exits 2.
- **New fields.** `stopbar status --json`: `kernelVersion`, `unconfirmed` (gate and revision of a run without a saved
  result), `commitAllowedNow` and `commitBlockedBy`. `stopbar attest`: `kernel.version`,
  `repository.suspiciousRevision`, `gates.unconfirmed`, `log.kernelVersions` and `log.chain`. Every `events.jsonl`
  entry carries `kernelVersion: 3`.
- **`stopbar prove --write-proofs`** writes `proofs/` from a new Lean export after a change of `src/kernel.ts`.
- **A tree snapshot without a git process.** After each `git add -A` into the private index, `snapshot.watch.json`
  records the times and names of the working-tree directories and the stat data and content of every config, exclude
  and `.gitignore` file git may read. When all of it is unchanged, a gate start reads the private index without a git
  process. A nested `.git`, a submodule, a watched file over 1 MiB, more than 1000 directories or 5000 entries, a
  state directory on another device, `GIT_DIR` and similar variables, or a change while git ran give no watch, and the
  next snapshot runs git. The commit decision always runs `git add -A`.
- **`stopbar doctor`**: `[WARN] hook onFailure` (a `[FAIL]` result with `--strict`) for a Stopbar hook without
  `"onFailure": "block"`, with the fix `stopbar upgrade --hooks claude|claude-project`; `[FAIL] hooks disabled` for
  `disableAllHooks: true` in `.claude/settings.json` or `.claude/settings.local.json`. The `state.json` line shows the
  kernel version and the suspicious revision.
- **`stopbar doctor --canary` (also run by `--strict`).** The installed hook command (the script of the Claude Code
  PreToolUse hook; without one, the pinned runtime, else the package) runs as a separate process on a scratch
  repository in the temp dir (removed afterwards) with an unverified change: `git commit` and the removal of
  `.git/hooks/pre-commit` must get `BLOCK` (exit 2). Exit 0 is reported as a silent ALLOW, any other answer as a
  crash. A plain `stopbar doctor` skips it (`[SKIP] canary  skipped, run with --canary (or --strict)`); `--json` has
  `canary`: `skipped`, `ok` or `fail`.
- **`init --no-git-hooks` and `doctor` name what the agent hooks do not gate:** `git rebase`, `git pull` and git
  aliases from a git config file (the git hooks run for them, but judge the gates of the working tree, not those
  commits), the same set as SECURITY.md (one constant, `UNGATED_BY_AGENT_HOOKS`); they no longer list
  `merge`, `cherry-pick`, `am` and `commit-tree`. A unit test runs both commands and compares them with SECURITY.md.

### CI and release

- `release.yml` publishes only when the tagged commit is on `main`, the tag matches the `package.json` version and
  every job of `ci.yml` (test matrix, `prove`, `lean`) is green on that commit.
- Every action is pinned by commit SHA; Dependabot keeps the pins current. The `lean` job installs elan from the
  v4.4.0 release archive and checks its SHA-256 before it unpacks it.
- `ci.yml` runs on pushes to `main`, `feat/**`, `fix/**` and `ci/**` and on pull requests: Node 24 on Ubuntu, macOS
  and Windows, and Node 22.18 on Ubuntu.

### Tests

- The suite is rebuilt by behaviour. 31 wrapper mutants (W01–W31) each re-create a bug found in an earlier review,
  and the test each one names must fail on it (`tests/wrapper-mutants.ts`).
- A unit test checks that for `COMMIT` the kernel output `decision` is `ALLOW` exactly when `commitExecuted` is true
  (`tests/unit/kernel-v3.test.ts`): the laws L1 and L2.1 speak of `commitExecuted`, the hooks act on `decision`.
- GuardFall regression suite (`tests/unit/guardfall.test.ts`): quote splicing, global options, one-off aliases,
  dynamic subcommands, chains and substitutions, the no-commit flags, and git commands that only name `merge` or
  `cherry-pick` as data.
- `tests/model/` runs every sequence of gate events up to a depth through the built product and checks it against an
  oracle taken from the gate contract, not from the wrapper's code.
- E2E S35: `git cherry-pick` with stale gates is blocked in `PreToolUse` and not run; the tree moves of S35 now run
  after green gates.

### Upgrade from 1.2.x

The hooks run the runtime that `init` or `upgrade` pinned in `.git/stopbar/runtime`. Installing the 1.3.0 package does
not change it: the pinned 1.2.x hooks keep running with the 1.2.x rules and the 1.2.x `state.json`, and none of the
1.3.0 changes applies to them until a human runs `stopbar upgrade`. 1.3.0 code that meets a `state.json` of 1.2.x
(kernel version 2) fails closed: `stopbar run`, `status`, `attest`, `approve-tests`, `approve-shell`, `clear-secret`
and `resume` of the 1.3.0 CLI, and a hook that runs the package instead of the pinned runtime (for example a
`npx --no-install stopbar git-hook` line). `upgrade` and `reset` read it.

`stopbar upgrade` re-pins the runtime, converts the state to kernel version 3 (revision, gates, secret gate and budget
kept, suspicious revision 0) and writes the first entry of a new journal chain (`chainStart`). It refuses a version 2
state with tainted tests and changes nothing, so the pinned runtime stays 1.2.x. Then: a human reviews the changed
tests, runs `stopbar reset` (it writes a version 3 state but does not re-pin the runtime), runs `stopbar upgrade`
again, and runs the build and the full test suite. After the upgrade, `stopbar doctor` shows the kernel version and
the suspicious revision in its `state.json` line and a new `journal chain` line. Run `stopbar upgrade --hooks
<client>` as well, so the Claude Code hooks get `"onFailure": "block"`. With Gemini CLI, Antigravity CLI or older
Cursor shell events, run the build and full test commands through `stopbar run`.

After every `stopbar upgrade`, also one that went through at once, run the build and the full test suite again: the
passes that the converted state keeps were recorded under the rules of 1.2.x.

The time saved by the snapshot without a git process and the cost of the extra writes of `state.json` (a gate start,
a kernel step saved before its log entry) are not measured in this release.

Not in 1.3.0: a protection of the human operations that does not depend on the command text (planned for 1.3.1), a
list of the changed tests in the block messages and a preview before `approve-tests`, git hooks of one linked worktree
(without a `core.hooksPath` of its own, `init --hooks git` there writes `pre-commit` and `pre-push` into the hooks
directory that every worktree of the repository shares; a private `core.hooksPath` counts as a custom one and gets
them only with `--force-hooks`), and a Windows example.

## [1.2.3] (2026-11-28)

The kernel and dependencies are unchanged.

- **Security fix: `stopbar doctor` with `GIT_DIR` no longer writes into the repository under check (affected:
  1.0.0–1.2.2).** With `GIT_DIR` or another `GIT_*` variable pointing at that repository (for example inside a git
  hook), the dry run's `git init`, `git add -A` and `git commit` ran on it and its scratch config and state went into
  its Stopbar directory: `core.bare` could be set to `true`, the index replaced, a commit `base` with the scratch files
  added, and `events.jsonl` and `state.json` rewritten. The dry run now runs without the `GIT_*` variables and refuses
  a scratch directory that git resolves to another repository. Details in SECURITY.md (Fixed vulnerabilities).

## [1.2.2] (2026-11-27)

`src/kernel.ts` is unchanged (sha256 `c602fc4bcf8ffb2e...`); every kernel law holds as in 1.2.1. No new dependency.
`PreToolUse` still starts no git process. A `config.json` and a `state.json` from 1.0.0–1.2.1 work without migration;
the new test-config patterns below reach an existing repository with `stopbar init --force`.

- **Husky, Lefthook and a custom `core.hooksPath` are protected.** Edit and Write of `.husky/**`, `lefthook*.yml`,
  `.lefthook*.yml` (also `.yaml`, `-local`), `.lefthook/**` and of every file in the custom `core.hooksPath` are
  blocked; so are shell commands that name them (`sed -i '/git-hook/d' .husky/pre-commit`, `rm -rf .husky`), matched on
  path-segment boundaries (an empty, `.` or `/` value protects nothing). The hook reads `core.hooksPath` from
  `<common-dir>/config` and `config.worktree` itself (`readHooksPath`), without a git process. `.husky` and `.lefthook`
  join the wildcard guard (`rm -rf .hu*`), and `pre-commit`, `pre-push` and `_` the names checked inside a guarded
  directory. The same files are test config in every profile, so a change made outside the agent hooks taints.
- **`stopbar doctor` reports `[FAIL] hooks git` when a Stopbar git hook is gone**: written by the last `init` or a later
  `upgrade` (the events now record `gitHooksWritten`), run since the last `init` or `reset` (`hook-timing` records
  `gitHook`), called by the tracked hook file in `HEAD`, or the other hook is still in place and the log does not say
  that Stopbar left this one out. A hook that was never set up stays `[WARN]`. Doctor only reads `events.jsonl`.
- **Portable hook line.** The `WARN` of `init`, the refusal of `--hooks git` and `doctor` print
  `npx --no-install stopbar git-hook pre-commit|pre-push` (from `--cli`) first and, without a local `node_modules`,
  `node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs" git-hook <name>`; no absolute path into `.git`.
- **Wildcards after `$(pwd)`.** `$(pwd)`, `"$(pwd)"`, `${PWD}`, `$PWD`, `` `pwd` `` (also quoted, `pwd -L|-P`) read as `.`
  before the command is split, so `rm -rf $(pwd)/.g*` is blocked as `rm -rf $PWD/.g*` was, and `cat $(pwd)/.e*` is a
  secret read.
- **`find` with a pattern.** `find` with `-name`, `-iname`, `-path`, `-ipath`, `-wholename` or `-iwholename` whose
  pattern reaches `.git`, an agent settings directory, `.husky`, `.lefthook`, a Lefthook file or the custom
  `core.hooksPath`, together with `-delete`, `-exec`, `-execdir`, `-ok` or `-okdir`, is blocked; a pattern that reaches a
  secret name (`.e*`, `*.pem`, `*.key`, `*/.env*`) with an `-exec` action is a secret read. `find . -name "*.ts" -exec
  wc -l {} +` and `find . -name "*.test.ts" -delete` stay allowed.
- **`stopbar doctor --strict`**: a `[WARN]` fails too (exit 1, `RESULT: FAIL (strict: N warning(s))`, `--json`
  `ok: false, strict: true`). Without the flag nothing changes.
- **`init` notes.** Without `--require-run`, `init` names `--require-run` and `doctor --strict` for CI; with
  `--hooks codex` it recommends `--require-run`, because Codex CLI passes no exit status to its hooks. The default stays
  `requireRun: false`.
- **`init --force` keeps `safeTools`**, and `--safe-tools "<glob>,<glob>"` sets them. A damaged previous `config.json`
  never blocks `--force` (then the default list).
- **`--help` / `-h` in every subcommand** prints the help and runs nothing (`stopbar reset --help` no longer resets). A
  `--help` that is the value of a flag (`--cmd --help`) is not taken as a request for help.
- **`stopbar run` on Windows** starts the gate command without the `PWD` inherited from Git Bash, so a bash inside
  the gate sets its own (`PATH="$PWD/node_modules/.bin:$PATH"` broke at the colon of `C:`, exit 127). `stopbar doctor`
  warns when a gate starts with a bare `bash` and the first bash on `PATH` is WSL's.
- **`import 'stopbar/probe'` without `stopbar` in the project's `node_modules`.** `stopbar probe --target <file>`
  resolves that specifier to its own SDK with a module resolve hook (`registerHooks`, `node:module`), in the runner and
  in each worker.
- **Docs.** The PROBE guide moved from `README.md` to [`docs/probe.md`](docs/probe.md) (in the npm package). The README
  starts with one statement of what is proven, what is tested and what needs an OS sandbox, without the repeated
  paragraph. `SECURITY.md`: Known limits of 1.2.2.
- No `any` in `integrations.ts` and `store.ts` (typed JSON and event entries). Version 1.2.2.

## 1.2.1 (2026-11-27)

`src/kernel.ts` is unchanged (sha256 `c602fc4bcf8ffb2e...`); every kernel law holds as in 1.2.0. No new dependency.
A `config.json` and a `state.json` from 1.0.0–1.2.0 work without migration.

- **Custom `core.hooksPath` is not written.** When `core.hooksPath` points outside `.git/hooks` (Husky, Lefthook, a
  shared or tracked hooks directory), `init --hooks <client>` writes no git hook there and prints a `WARN` with the
  manual `node "<runtime>/bin/stopbar.mjs" git-hook pre-commit|pre-push` lines; explicit `--hooks git` without
  `--force-hooks` fails closed (exit 2) before any hook file is written; `--force-hooks` writes the hooks and keeps a foreign
  one as `<name>.stopbar-backup`. `stopbar doctor` reports `[WARN] hooks git`: it says that git commit and git push are
  not gated, and prints the exact line for each missing hook. A `stopbar git-hook <name>` line chained by hand counts.
- **`stopbar status` after `baseRef` advanced.** With `testsTainted` and a non-`HEAD` `baseRef`, `status` prints
  `note: no existing test or test-config file currently differs from <baseRef>; ...` when that is so, and
  `status --json` has `taintedDiffersFromBaseRef` (`true`, `false`, or `null` when untainted or without `baseRef`).
  The taint stays (L2.2): `status` never writes `state.json`.
- **`stopbar probe --cmd`: no silent exit.** A target that printed a banner or a non-JSON answer to `info` ended the
  CLI with exit 0 (and `await probe()` with exit 13) on Linux: `close()` waited for an `exit` event of a killed,
  unref'd child against an unref'd timer. `close()` now returns at once for a killed or exited process, and its timers
  hold the event loop and are cleared. Regression test: banner, non-JSON and crash on `info` give exit 1 from the CLI
  and a `ProbeError` from `probe()` and `loadCmd()`; exit 0 comes only with `PROBE PASS`.
- **Four bypasses closed in `src/classify.ts`.** `printenv`, a bare `env`, `Get-ChildItem Env:` and
  `/proc/self/environ` are a secret read (`env VAR=1 cmd` and `set` are not). Tokens with `..` are normalised
  (`cat src/../.env`), and a live wildcard that reaches a secret name is a read (`cat .en*`, `cat .en?`). `rm`, `mv`,
  `del`, `Remove-Item` and the like with a wildcard on `.git` or an agent settings directory are blocked (`rm -rf .g*`,
  `rm -rf .cl*`), and so is a wildcard followed by a path inside (`cp x .g*/hooks/pre-commit`). A git subcommand from
  an expansion is blocked (`git $f -m x`, `p=push; git $p --no-verify`, `git "${cmd}"`). Unit tests also record the
  known limits (`cat $(echo .e)nv`, `f=.e; cat ${f}nv`, `node /tmp/x.js`).
- **`stopbar doctor` names the gate mode** on the `config.json` line: `gates: hook command text (use --require-run for
  exit-code-only gates)` or `gates: stopbar run only (--require-run)`. `--require-run` stays optional.
- **Tests:** HALT with `safeTools: ["*"]` still pauses Bash, Edit, Write and Read; the heredoc exceptions hold only
  for `<<'EOF'` (not `<<EOF`, `<<"EOF"`, `bash -s <<'EOF'` or `sh <<'EOF'`).
- **Types:** no `any` left in `src/hook.ts`, `src/verify.ts`, `src/doctor.ts`, `src/probe/` and `src/adapters/`.
  In the probe SDK, `ActionSpec.run` takes `args: unknown` (was `any`); destructured arguments such as
  `run: (s, {x}, check)` still compile. `npm run typecheck` builds first, so it works on a fresh clone.
- **Release:** `.github/workflows/release.yml` publishes to npm with provenance (Trusted Publishing, OIDC) when a `v*`
  tag that matches `package.json` is pushed.
- **Docs:** README and SECURITY open with what is proven, what is tested and what needs an OS sandbox, add
  "Hardening: OS sandbox + client deny rules", list the default `safeTools` with a warning about broad globs, and say
  what probe evidence in `attest` is. SECURITY has one "Known limits of 1.2.1" section.

## 1.2.0 (2026-11-26)

`src/kernel.ts` is unchanged (sha256 `c602fc4bcf8ffb2e...`); every kernel law holds as in 1.1.3. A `config.json` and a
`state.json` from 1.0.0–1.1.3 work without migration. `stopbar probe --target wrapper` (the default) runs as before.
This release joins 1.2.0-rc.1 (PROBE for TS/JS) with PROBE for any language and `stopbar probe init`. No new runtime
dependency: `gdp-wired` 0.60.0 is still the only one.

Selftest fixes (8 findings of the 1.2.0 audit, each with a regression test):

- **F1 (P1) `git config` with the word `list` or `get` in a value is a write.** Only the words right after `config`
  decide a read: the subcommands `list` and `get <name>`, or `--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`,
  `--list`, `-l` before the arguments, with scope and format flags around them. `git config core.hooksPath list` and
  `git config alias.ci "commit -m list -q"` were taken for reads and are now blocked.
- **F2 (P1) git global options with a value.** `--attr-source <tree>` (also `=`), `--super-prefix`, `--list-cmds` and
  any other `--opt=value` before the subcommand no longer hide `commit`, `push`, `config` or `-c alias.*`.
- **F3 (P2) `stopbar probe init` is not blocked.** The human-only check now looks for `init`, `resume`, `reset`,
  `upgrade` and `doctor --fix` right after the `stopbar` program word (`stopbar`, `stopbar.mjs`, `stopbar@<version>`,
  quoted or not). `stopbar init` and `npx stopbar init` stay blocked.
- **F4 (P2) `stopbar attest` with a long `events.jsonl`.** The last kernel step is found with a loop, not with
  `Math.max(...events)`, which overflowed the stack at about 130 000 lines.
- **F5, F6 (P2) mixed and word-final quotes.** New `unquoteShellWords`: the text checks also read each word with its
  quote pairs removed, so `'.cl'"aude"`, `.g"i"'t'`, `.e"n"'v'` and `gi"t"` are `.claude`, `.git`, `.env` and `git`
  for self-protection, the secret check and the commit and push classification.
- **F7 (P2) `stopbar probe` with large `--runs` or `--mutant-runs`.** A worker gets its share in a file
  (`--worker-file <path>` in the work directory, removed when the worker ends) instead of one JSON argument, which
  failed with `spawn ENAMETOOLONG`. `--worker <json>` still works.
- **F8 (P2) `stopbar status` on an uncounted working tree.** `status` compares the working tree with the counted
  snapshot. After a change that no hook has counted, it says so on the `revision` line and shows `commit blocked:
  uncommitted working-tree changes not yet counted` instead of `allowed`. `status --json` has the new fields
  `workingTreeSnapshot` and `workingTreeCounted`.
- `skills/stopbar/SKILL.md`: who runs which prober (agrees with SECURITY.md section 4), `--cmd-timeout` under CPU
  load, what to do after the first finding, and when `--no-record` is allowed.
- Tests: unit tests for F1–F7 (`classify`, `attestation` on 140 000 log lines, `probe()` with 40 000 mutant seeds) and
  E2E scenario S41 (F8).

Launch hardening:

- **`stopbar probe --cmd` never hangs after a failed kill.** `taskkill` reports a failure (no rights, a sandbox, not on
  `PATH`) by its exit status, not by an exception; Stopbar now checks it and then kills the direct child. The pipes of
  the process are always destroyed and the child is unref'd, also after the grace period of `close()`, so a process that
  survives can no longer keep Stopbar's event loop open.
- **Git hooks by default.** `init --hooks <clients>` also writes `pre-commit` and `pre-push` (they close git aliases,
  and before a push `merge`, `cherry-pick`, `am` and `commit-tree`). `--no-git-hooks` skips them. A foreign git hook is
  kept with a `WARN` that names `--hooks git --force-hooks`; with `git` named in `--hooks` it is still an error.
  `init` without `--hooks` writes nothing outside `.git/stopbar/`. `stopbar doctor` reports `[WARN] hooks git` while
  one of the two Stopbar git hooks is missing, with the fix `stopbar upgrade --hooks git`.
- **`git -c alias.<name>=...` is blocked** (also `-calias.`, quoted, `--config-env alias.*` and
  `GIT_CONFIG_KEY_<n>=alias.*`): a one-off alias hid the real git subcommand from the commit and push gates.
- **Quote splicing.** The secret and self-protection checks also read the command as bash joins the quoted parts of a
  word: `cat .e""nv` is a read of `.env`, `rm -rf .g""it` and `cat .cl''aude/...` are blocked.
- **`--require-run`** (`config.requireRun`, default `false`): the build and full test gates count only through
  `stopbar run build|test`; the same command from the agent's shell is not recorded and the hook names `stopbar run`
  (`post:require-run` in the log). `status`, `doctor` and `attest` show it.
- `scripts/*test*` is a test pattern in every profile (new `config.json` files).
- **`safeTools` while halted** (telemetry): the tools in `config.safeTools` (default `mcp__ccd_turn__*`,
  `mcp__ccd_session_mgmt__*`) pass in `HALT`, so the agent can ask a human for `stopbar resume`. They take no kernel
  step. Read, Edit, Write, Bash, WebFetch and every other MCP tool stay paused.
- **A single-quoted heredoc as stdin is data** (telemetry): `agy -p - <<'EOF'` … `EOF` whose prompt mentions
  `approve-tests` is no longer blocked as a human-only command. A shell or interpreter on the command line, a pipe, a
  `>`/`>>` redirection, a variable or a command that stores or runs stdin (`xargs`, `at`, `tee`, `stopbar`) keeps the
  full check; `.git`, agent settings and Stopbar code stay protected in the body.
- **No false `[WARN] kernel link`** (telemetry): `stopbar doctor` finds `gdp-wired` with `import.meta.resolve`, so a
  hoisted install (`npm install stopbar`) is checked. The WARN stays for a copy where it cannot be resolved.
- `stopbar doctor` reports missing Claude Code hooks also when only the git hooks are present, if the last `init` or
  `upgrade` wrote Claude Code hooks (`human:init` now logs the hook targets).
- **Typecheck.** `npm run typecheck` (`tsc --noEmit`, strict, over `src/`, `scripts/`, `tests/`, `bench/`) with
  `typescript` 5.9.3 and `@types/node` 24 as devDependencies only. `src/hook.ts` has no `any` left. The build writes
  `dist/*.d.ts` files that point at `src/*.ts` for the typecheck; they are not in the npm package and not in the pinned
  runtime.
- **CI.** `.github/workflows/ci.yml`: build, typecheck, tests and a PROBE of `examples/bounded-queue.probe.ts` with
  mutants on Ubuntu, Windows and macOS; `npm run prove`; `lake build` with Lean 4.34.0 from elan through the new
  `node scripts/verify-lean.ts --local` (no Docker). The Docker mode is unchanged.
- README and SECURITY.md say in their first lines what is proven (the kernel) and what is tested (the wrapper), and
  that without an OS sandbox Stopbar is no security boundary against a hostile agent.
- **Agent skill.** `skills/stopbar/SKILL.md` (Agent Skills format) tells an agent how to work under the gate and how to
  write Zero-FP probes. It is in the npm package (`files`) and linked from the README.
- Tests: unit tests for the kill fallback (a stuck target with no `taskkill` on `PATH`), `git -c alias.*`, quote
  splicing, the stdin heredoc and the documented limits; E2E scenarios S38 (`safeTools` in `HALT`), S39
  (`--require-run`, `.e""nv`, `.g""it`, `git -c alias.*`, a heredoc prompt) and S40 (git hooks by default, foreign hooks,
  `--no-git-hooks`, `[WARN] hooks git`, kernel link).

- **PROBE for any language: `stopbar probe --cmd "<command>"`.** Each worker starts the command once (in a shell) and
  speaks NDJSON with it on stdin/stdout: `{"op":"info"}` (name, description, optional mutants),
  `{"op":"generate","seed":N}` (a run of pure JSON actions) and `{"op":"execute","run":...,"dir":...,"mutant"?}` (an
  `Outcome`). Shrinking, `--regressions` / `--regressions-only`, `--check-mutants` / `--mutant-runs`, `summary.json`,
  `repro-<seed>.json`, `probe:result` and the probe evidence of `attest` work as with `--target <file>`. A reproduction
  names the target by the `name` from `info`; `summary.json`, `repro-<seed>.json`, `probe:result` and `attest` also
  have `targetCmd`. A `--cmd` target replays only the regressions in `--regressions <dir>`.
- `--target` and `--cmd` together exit 1 with the reason. `--target-file <path>` names the file for `targetSha256`;
  without it, the first word after the interpreter that is an existing file is hashed, else `targetSha256` is `null`.
- Errors of the external process do not hang a worker: a process that exits, closes stdout, prints a line that is not
  JSON, answers `{"error": ...}` or an answer of the wrong shape, or gives no answer within `--cmd-timeout` ms (default
  300000) stops the probe with exit 1 and the end of its stderr. At the end Stopbar closes stdin and kills the process
  tree after 2 s.
- **`stopbar probe init [--lang ts|py] [--name sample] [--out probes] [--force] [--repo <dir>]`:** writes
  `<name>.probe.ts` (`defineModel` from `stopbar/probe`) or `<name>_probe.py` (the NDJSON protocol, Python standard
  library only) with 2 actions, 1 invariant, 2 mutants and the rules for zero false positives, and prints the command
  that runs it. An existing file stays without `--force`; an unknown `--lang` and a `--name` with anything other than
  letters, digits, `-` and `_` (for example `../`) exit 1.
- Example: `examples/bounded_queue_probe.py`, the Python counterpart of `examples/bounded-queue.probe.ts` (the same
  queue model, invariants and mutants `M1_dropCap` and `M2_lifoInsteadOfFifo`).
- Tests: unit tests `tests/unit/probe-stdio.test.ts` (the NDJSON client, mutants, chunked shrinking over stdio, a
  process that crashes, closes stdout, prints garbage, hangs or answers with an error, `probe init`); E2E scenario S37
  (`--cmd` with a Node NDJSON target, so it runs without Python: mutants, `probe:result`, `attest` json and md, minimal
  reproduction and replay, `--target` with `--cmd`, a crashing process, `probe init --lang ts|py`; with `python3` or
  `python` on the machine also `examples/bounded_queue_probe.py` and the `--lang py` template).

From 1.2.0-rc.1:

- **PROBE for any TS/JS project.** `stopbar probe --target <file>` loads a `.ts`, `.mts`, `.js` or `.mjs` file and
  runs its `default` export (or the export `target`) as a probe target. A missing file or an export that is not a
  target exits 1 with the reason. The sha256 of the file goes into the log and into `summary.json` (`targetSha256`).
  A file target replays regressions only from `--regressions <dir>`, never Stopbar's own.
- **SDK `stopbar/probe`** (`exports["./probe"]`, types from `src/probe/sdk.ts`): `defineModel` (actions with
  `gen(r)` and `run(state, args, check)`, invariants, `setup` / `teardown`, mutants), `createRng` (xorshift32, the
  same numbers on every platform), `MismatchError` and the types `ModelSpec`, `Rng`, `Check`, `ActionSpec`,
  `ProbeTarget`, `ProbeRun`, `Outcome`, `Mismatch`. A failed check or an exception of the code under test is a
  mismatch with the step and the action. The worker does not crash.
- **`--check-mutants [--mutant-runs 50]`:** the original runs first. If it passes, each mutant runs seeds from
  `--seed` in order until the first failure (`KILLED`, with seed, step, check and action) or `--mutant-runs` seeds
  (`SURVIVED`). Exit 0 only if the original passes and no mutant survives. `summary.json` has
  `mutants: {total, killed, survived, details}`. A target without mutants is refused (exit 1).
- **Faster shrinking:** after the cut at the failing step, blocks of half, a quarter, ... of the run (at least 2
  steps) go first, then single steps to a fixed point. On a 200-step run with two relevant steps: 25 executions
  instead of 147 (measured by the unit test). The order is fixed, so the minimal run is the same on every platform.
- **`probe:result` in `events.jsonl`:** in a repository with a valid Stopbar `config.json` and `state.json`, every
  probe run appends one entry under the lock (target, target path and sha256, tree snapshot, runs, regressions,
  passed, failed, steps, ok, mutants, sha256 of `summary.json`). It has no `req`: it is not a kernel step,
  `state.json` is not touched and `attest` stays consistent. `--no-record` skips it. Without Stopbar nothing is
  recorded and the prober works on its own. The test suite's own probe run passes `record: false`.
- **`stopbar attest`: probe evidence.** JSON `probes: [...]` (the latest `probe:result` per target since the last
  `init` / `reset`, with `atCurrentSnapshot`); Markdown `## Probe evidence` (or `- none`).
- Smaller fixes in the runner: `summary.json` and other files without a run in a regression directory are skipped;
  when `--regressions` and `--out` are the same directory, the reproductions in it are kept for the replay; a failing
  regression writes its own run as the reproduction; results are sorted by seed; every execution starts in an empty
  directory; the default work directory follows `--repo` (in a repository without Stopbar it is a temporary
  directory, so the prober creates no `.git/stopbar`); the last line of the output names `summary.json`.
- Example: `examples/bounded-queue.probe.ts` (a FIFO queue with a fixed capacity, mutants `M1_dropCap` and
  `M2_lifoInsteadOfFifo`).
- Tests: unit tests `tests/unit/probe-sdk.test.ts` (`createRng`, `defineModel`, checks, teardown, mutants, chunked
  `shrink`, `loadTarget`); E2E scenario S36 (file target with mutants, `probe:result`, `attest` before and after an
  edit, minimal reproduction and replay, a surviving mutant, a target without mutants, `--no-record`, a repository
  without Stopbar).

## 1.1.3 (2026-11-26)

`src/kernel.ts` is unchanged (sha256 `c602fc4bcf8ffb2e...`); every kernel law holds as in 1.1.2. A `config.json` and a
`state.json` from 1.0.0–1.1.2 work without migration.

- **Security fix (`init --force` and `reset` on a dirty tree):** both start a fresh kernel on the current working tree.
  Before 1.1.3, uncommitted changes of existing tests or of test config vanished with the old state, so a commit after
  green gates needed no `approve-tests`. Now both commands compare the working tree with `baseRef` (else `HEAD`) by the
  same rule as the hooks. When a change is suspicious, they take one kernel step `EDIT_TEST` (`suspicious: true`,
  `cost: 0`), save it in `state.json` and log it in `events.jsonl` (`init:dirty-tests` / `reset:dirty-tests`, with
  `req` and every kernel field, so `stopbar attest` stays consistent). The output starts a `WARN:` line with the files.
  The session then starts with `testsTainted = true` at the next revision (the kernel's first revision is 1, so 2)
  until a human runs `stopbar approve-tests`. On a clean tree nothing changes.
- **`stopbar upgrade [--hooks <targets>] [--force-hooks]`:** re-pins the hook runtime (`.git/stopbar/runtime`) from the
  installed package and, with `--hooks`, rewrites the hook configuration. It does not touch `state.json`,
  `config.json` or the snapshot indexes: revision, gates, taint and budget stay. It needs a valid `config.json` and
  `state.json` (else it fails closed with the fix), validates `--hooks` before it writes, and logs `human:upgrade`
  (version, runtime, kernel; no `req`, so `attest` stays consistent and lists `upgrade` in `humanActions`). The agent
  cannot run it (self-protection). `stopbar doctor` now names `stopbar upgrade` in `[WARN] pinned runtime`.
- **No false taint after `checkout` / `rebase` / `cherry-pick` from `baseRef`:** with `--base-ref`, the hooks compare
  the blob id of each changed test and test-config file with `baseRef` (`refEntries`, one `git ls-tree` call, only when
  such a file changed). A file with the same content as in `baseRef` is not suspicious, so tests and `package.json`
  taken over from a newer `main` no longer taint. A test of `baseRef` with other content, or deleted, and a test-config
  file that differs from `baseRef` (also a new one) are suspicious. The file mode is ignored (Windows). The tree
  revision still grows with every change (the gates must run again), and a taint is never cleared by putting a file
  back (law L2.2).
- **Without `--base-ref` the rule of 1.1.2 stays:** every change of an existing test (in `HEAD`) and of test config is
  suspicious, also when the file equals `HEAD`. The agent's own git commands move `HEAD` (for example
  `git stash && git checkout stash@{0}` in one call), so a content match with `HEAD` is no evidence.
- `repo.ts`: `changesSinceRef(r, ref, now)` (a non-`HEAD` ref that does not resolve fails closed), `refEntries`,
  `oidOf`; `changesSinceHead`, `inRef` and `inHead` stay as before.
- Tests: unit tests for the blob-id rule, for `refEntries` / `changesSinceRef` and for blocking `stopbar upgrade`;
  E2E scenarios S33 (`init --force` / `reset` on a dirty tree), S34 (`stopbar upgrade`) and S35 (`checkout`,
  `cherry-pick` and `rebase` with `--base-ref main`, and the `HEAD` rule). The probe model follows both changes; half
  of the seeds now run with a base ref, and a new action puts a file back to its base content.

## 1.1.2 (2026-11-26)

`src/kernel.ts` is unchanged (sha256 `c602fc4bcf8ffb2e...`); every kernel law holds as in 1.1.1. A `config.json` from
1.0.0–1.1.1 with two different gate commands works without migration.

- **`buildCmd` and `fullTestCmd` must differ.** The classifier matches `buildCmd` first, so with two equal commands
  (after trimming) every run was recorded as a build and the full test gate could never pass. `validateConfig` now
  refuses such a config with a `ConfigError` that says how to fix it; `stopbar init` exits 1 before it writes a file;
  for an existing `config.json` with equal commands the hooks fail closed and `stopbar doctor` reports
  `[FAIL] config.json` with the fix.
- **Claude Desktop session tools are local.** `DEFAULT_SAFE_TOOLS` is now `["mcp__ccd_turn__*",
  "mcp__ccd_session_mgmt__*"]`, so a message to another local session after a secret read no longer causes a false
  `PAUSE`. Other MCP tools stay outbound. An existing `config.json` keeps its own `safeTools`: add
  `"mcp__ccd_session_mgmt__*"` or run `stopbar init --force ...`; `stopbar doctor` shows a `[WARN] safeTools` while a
  default entry is missing.
- **`stopbar init --cli "<cmd>"` (`config.cliCmd`).** The hints in the commit refusal, in the block of a background gate
  command (`PreToolUse` and `PostToolUse`) and in the note for a gate run without an exit status (Codex CLI) name
  `<cliCmd> run build|test`. Without `--cli` they name `npx --no-install stopbar run build|test`, which never downloads
  the package from the npm registry (1.1.1 said `npx stopbar`). `cliCmd` must be one command without shell operators
  and must not name `.git` or an agent-settings directory; with `--no-pin`, `init` also refuses a `cliCmd` that points
  at the hook runtime. `<cliCmd> run test` passes the hooks; `<cliCmd> approve-tests`, `approve-shell`, `resume`,
  `reset` and `init` stay blocked.
- **`stopbar init --stop-gate block|warn` (`config.stopGate`, default `block`).** `warn` changes only the `Stop` hook:
  with uncommitted changes that are not verified (no green build or full tests at the current revision, tainted tests,
  or a halted session) it answers exit 0 with `WARN (stopbar): ...` and logs a `stop:warn` entry (reason, revisions,
  taint, halt) in `events.jsonl`, without a kernel step. `git commit` and `git push` in the agent hooks and in the git
  hooks stay gated by the kernel. All five adapters render this answer without blocking the turn. `status` (text and
  `--json`), `doctor` and `attest` (`config.stopGate` in JSON, a `Stop gate` row in Markdown when `warn`) show the mode.
- Tests: unit tests for the new config rules and for the non-blocking Stop answer in every adapter; E2E scenarios S31
  (equal gate commands, session tools, `--cli` with a pinned runtime) and S32 (`--stop-gate warn` with the agent hooks,
  the git hooks and every adapter).

## 1.1.1 (2026-11-26)

- **Security fix (background gate commands):** Claude Code fires `PostToolUse` immediately with `backgroundTaskId` when
  a command runs with `run_in_background: true`, before the process finishes. Previously Stopbar treated that immediate
  event as a passing gate. Now `PreToolUse` blocks `buildCmd` and `fullTestCmd` invoked with `run_in_background: true`
  (guiding long-running gates to `npx stopbar run build|test`), and `PostToolUse` refuses to record any gate result that
  carries `backgroundTaskId` or `run_in_background: true` (defense in depth, fail closed).
- **`stopbar run build|test` stale-tree check:** `stopbar run` captures the tree snapshot before starting the command
  and discards the result if the working tree changes while it runs (for example during a background `stopbar run`), so
  a gate started on an older revision never passes a newer one.
- **No secret false alarm on source code (`secrets.ts`):** `PROFILES.strict` replaces bare `secrets.*` with explicit
  secret data/config extensions, and the matcher skips source-code extensions (`.ts`, `.js`, `.py`, `.go`, `.rs`, ...)
  for legacy `secrets.*` patterns in existing `config.json` files. Explicit entries and data files (`secrets.json`,
  `secrets.yaml`, `secrets.env`) still trigger the secret gate.
- **`--base-ref <ref>` on `stopbar init` (default `HEAD`):** marks which git ref defines an "existing" test file.
  Agents on a multi-commit feature branch (e.g. `--base-ref main`) can iterate on new tests added on that branch across
  commits without triggering `testsTainted`, while existing tests in `baseRef` and all test-config files remain
  protected. `inRef` fails closed if a configured non-`HEAD` ref cannot be resolved; `status`, `doctor` and `attest`
  report `baseRef`.
- **Plain `git commit -m` messages:** for a verified chain-free `git commit` command in Bash, self-protection strips
  quoted `-m` / `--message` strings (matching the safe heredoc commit behaviour), so commit messages mentioning
  `.git/stopbar`, `.claude` or `approve-tests` are not falsely blocked.

## 1.1.0 (2026-11-26)

- Adapters for Cursor, Codex CLI, Gemini CLI and Antigravity CLI next to Claude Code. One internal event, one kernel;
  each adapter renders the decision in the client's own protocol.
- `stopbar hook --adapter auto|claude|cursor|codex|gemini|antigravity`. `auto` (the default) detects the client from
  the payload; v1.0 Claude Code settings keep working; an unknown or damaged payload fails closed.
- `stopbar init --hooks` takes `claude` (`local`), `claude-project` (`project`), `cursor`, `codex`, `gemini`,
  `antigravity` (`agy`) and `git`, comma separated, and merges into existing config files.
- Git fallback: `stopbar git-hook pre-commit|pre-push`, installed by `init --hooks git` (an existing user hook is kept
  unless `--force-hooks`), and `stopbar run build|test` to record gate runs for tools without hooks.
- Self-protection also covers `.cursor/hooks.json`, `.codex/hooks.json`, `.codex/config.toml`, `.gemini/*settings*.json`,
  `.gemini/**/hooks.json` and `.agents/hooks.json`.
- `stopbar doctor` checks the hooks of every client it finds and the git hooks.
- `stopbar status`, `status --json` and `stopbar attest` say why the secret gate is on (pattern, file or token, tool,
  revision); `events.jsonl` records the pattern and the token of every secret read, never the content.
- No secret false alarm on code: a bare token that matches only an extension pattern (`*.key`, `*.pem`) counts only if
  the file exists (`claim.key` in inline code is not a read; `cat server.key` and `cat certs/server.key` are).
- `safeTools` in `config.json` (default `["mcp__ccd_turn__*"]`): local tools that are not treated as outbound.
- Antigravity CLI tool names from a live session (`write_file`, `sed_file`, `call_mcp_tool`, `list_dir`, ...).
- A gate command whose post event carries no exit status (Codex CLI) is recorded neither as a pass nor as a failure,
  and the agent is told to use `stopbar run build|test`; blocked commits name `stopbar run` as the other way.
- Package metadata: repository, homepage and bugs links.

## 1.0.0 (2026-11-26)

First public release.

- Four pillars in one CLI:
  - PROVE: `stopbar prove` (alias `verify`) runs the inductive proof of the kernel and refutes 10 mutants with
    concrete counterexample runs. `npm run verify:lean` checks the Lean export with `lake build` in a pinned
    Lean 4.34.0 container without network.
  - PROBE: `stopbar probe --target wrapper` runs stateful sequences of hook events, human commands and damaged files on
    real git repositories and compares every step with the proven kernel.
  - GATE: `init`, `hook`, `status`, `approve-tests`, `approve-shell`, `resume`, `reset`, `doctor`.
  - ATTEST: `stopbar attest --format json|md` gives a deterministic attestation of the session with the sha256 of the
    event log.
- The hooks run a step function generated from the proven kernel with gdp-wired `compileJs`; they never load the prover.
- Self-protection: no edits of `.git/**`, `.claude/*settings*.json` or the Stopbar code; the runtime is pinned in
  `.git/stopbar/runtime`.
- The quoted heredoc commit `git commit -m "$(cat <<'EOF' ... EOF)"` is allowed; every other command substitution and
  chain in a commit is blocked.
- Fail closed on a damaged `config.json` or `state.json`. A torn last line of `events.jsonl` never swallows the next
  entry.
- Path patterns for tests, test config and secrets in `config.json`; profiles `default`, `ts`, `python`, `strict`.
- Hook latency: no git process in `PreToolUse`, one in `PostToolUse`.
