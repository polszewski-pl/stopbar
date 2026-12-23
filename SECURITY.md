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
| L4.3a, L4.3b | `maxRetries` failed test runs without a full pass, or `maxRetries` failed builds in a row (a passed build sets the build failures to 0), halt the session (the failed runs that the wrapper reports to the kernel: section 2 and Known limits). |
| L4.4 | In the halted state no action except RESUME changes the key state fields. |

Since 1.3.0 (kernel version 3) `approve-tests` approves only the current suspicious revision. The approval stays valid
after code edits and is void after the next suspicious edit. Since 1.6.0 the wrapper, not the kernel, also refuses a
commit when the base has changed a protected file since the approval. Since 1.7.0 a human can reuse an approval by digest
from another worktree (`approve-tests --from`). The kernel takes the same approval step. The wrapper compares the digests
and checks the hash chain of the source journal, which does not stop a program that can write the state directory of the source worktree. `clear-secret` lifts the secret gate and needs a reason,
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

- **External hook input (1.5.1).** The agent hook reads at most 8 MiB plus one byte from stdin. It checks the
  UTF-8 envelope before parsing JSON. The separate 16 KiB limit applies to normalized shell commands, including
  active Monitor commands. A shell execution needs a nonblank command. A passive Monitor may omit it.
  An explicit adapter can format a denial even when the JSON cannot be read. Auto mode exits 2 in that case.
  The client's handling of hook failures still matters. These limits do not bound total process memory or execution
  time. They do not apply to native Git ref input or to the command output before a client encodes a hook event.
- **Unconfirmed results.** For a matching, current gate run, a structured timeout signal takes precedence over
  the exit code and the failure event. The gate stays unconfirmed. The failure count stays unchanged even if the
  reported code was nonzero. A timed-out partial test also adds no failure. The full gate result pays its configured
  call cost. The partial timeout branch adds no cost. Repeated timeouts alone do not trigger `maxRetries`.
  Inspect the underlying command before retrying. L4.3 applies to failures the wrapper reports to the kernel.

- **Gates by exact command, never in the background.** Only the exact configured `buildCmd` and `fullTestCmd`, alone and
  in the foreground, count as gate runs. With `;`, `&&`, `||`, `|`, a redirection or `$(...)`, the command is blocked
  before it runs, because operators hide its exit status. One prefix is allowed since 1.8.1, see "The `cd` prefix"
  below. With `run_in_background: true`, the command is blocked before
  it runs, and any `PostToolUse` carrying `backgroundTaskId` is ignored (never recorded as a pass), because a client
  sends that `PostToolUse` when the background process starts, before it exits (**[teza]** for 1.3.0: the 1.1.1 entry of
  CHANGELOG.md describes it for Claude Code; no live session of 1.3.0 has shown it). Since 1.3.0 the same holds for a
  command of the Claude Code tool `Monitor` in the repository root: `Monitor` always runs in the background and has no
  `run_in_background` field (`isBackgroundInput` in `src/hook.ts`). Outside the root the root rule comes first, as for
  `Bash`: the command passes as a plain command with a note and the cost of one call, and it opens no gate run. For
  long-running gates, use `stopbar run build|test`, which records the real exit status only when the process completes
  and discards the result if the working tree changed while it was running. A command that a fixed list of test runners
  finds (`looksLikeTests` in `src/classify.ts`) counts as a partial run: it can fail a session, but it never passes the
  gate. Another test command, and a build command other than `buildCmd`, counts no failure (Known limits). A partial run
  in the background usually gives the hook no result, so its failure does not count (Known limits). A partial run needs
  no run id. It fails the session on a failure event (`PostToolUseFailure`, also the one that an adapter makes from the
  `error` field of Gemini CLI or Antigravity CLI), on a non-zero number field of the result, or, in a result without an
  exit code from a client that does not need one, on `is_error: true` or `interrupted: true`. Since 1.3.0 an exit code
  that is only in the text of the result gives no failure (Fixed vulnerabilities). Since 1.3.0 a failed partial run that
  the kernel does not count, because the session is halted or at its budget, leaves the test gate unconfirmed
  (`markUnconfirmed` in `src/hook.ts`): an earlier full pass allows no commit until a full test run with its own run id,
  or `stopbar run test`, reports.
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
  that no hook reported, then saves the start of a run with its revision and tree snapshot. When that sync finds a
  change and the kernel cannot take its step (the budget is reached), the command is refused; while the session is
  halted, every gate command is paused before this. The result is recorded only when it names that run: the client's
  `tool_use_id` (passed by the Claude Code, Codex CLI and Cursor `preToolUse`/`postToolUse` adapters) or the run of
  `stopbar run`. A build or full test result without a run id is never recorded, neither as a pass nor as a failure (a
  partial test run needs no run id, see above). Most such results leave the gate unconfirmed; some are set aside without
  that, for example a user interrupt, `requireRun`, a tree that changed during the run, a background launch or a missing
  exit code (Known limits, "Gate results and adapters"). Gemini CLI and the older Cursor shell events
  (`beforeShellExecution`, `afterShellExecution`) send no run id, and the Antigravity CLI adapter passes none (its
  payload has `toolCall.id`, which is not known to be unique across turns; `src/adapters/antigravity.ts`), so there the
  build and full test gates count only through `stopbar run build|test`. A result whose signals disagree (exit code 0
  with an interrupt or an error flag, `PostToolUseFailure` with exit code 0, an interrupt without an exit code) is
  unknown: it closes the run and leaves the gate unconfirmed. Only the newest start of a gate decides; the result of an
  older or closed run is not recorded. A start delivered again with the id of the open run is a new start of that run
  (Known limits). Until a started run reports, an earlier pass of that gate allows no commit, and a result that arrives
  while the session is halted or at its budget leaves the gate unconfirmed. The result goes to `state.json` before the
  tree sync and the log entry, so an error later in the same hook call cannot bring back an earlier pass. An unconfirmed
  gate is confirmed again only by a run with its own id or by `stopbar run`.
- **Tree changes from content.** A private git index in `.git/stopbar/` gives a content snapshot after every edit and
  every shell call: edits, deletions and new files that are not ignored. A submodule or a nested repository is one entry
  with its `HEAD` commit, so a change in its working tree is not seen (Known limits). The exception is `Monitor`: with
  the hooks that `init` writes, the client sends no post event for it, so its tree change is counted at the next tree
  sync (see "Since 1.3.0, `Monitor` is a shell tool"). Without `config.baseRef`, a change to a test file that exists in
  `HEAD`, or to any test-config file, is suspicious. With `config.baseRef`, the wrapper compares the blob id of each
  changed test and test-config file with `baseRef` (one `git ls-tree`, only when such a file changed): a test of
  `baseRef` with other content or deleted, and a test-config file whose content differs from `baseRef` (also a new one),
  are suspicious; a file equal to `baseRef` is not. The file mode is ignored. A configured non-`HEAD` `baseRef` that
  cannot be resolved fails closed. Since 1.3.0, when `HEAD` has no commit but the repository has one (a commit under any
  ref or in a reflog; `hasCommit` in `src/repo.ts`), every changed test file is suspicious, as no test file of `HEAD`
  can be told apart from a new one. In a repository without any commit a test file stays new; a repository whose
  branches and reflogs the agent removed counts as one without any commit (Known limits). Every change still raises the
  tree revision, so the gates must run again. The path patterns are in `config.json`.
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
  `cost: 0`), logged with every kernel field. The first state written to disk includes the taint. It therefore
  survives an error while copying the runtime or installing hooks and requires `approve-tests`.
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
- **The `cd` prefix.** Since 1.8.1, `cd <directory> && <command>` in Bash is read as `<command>` alone in the repository
  root when the path is written as that root and the command is one `git commit`, `git push`, build or full test command. `&&`
  returns the exit status of the command after a successful `cd`. The directory must be one literal
  absolute path: no expansion, no `~`, no option and no `..`. A relative path is refused, because bash looks a bare name up in
  `CDPATH` and a client can report the directory after the `cd`. On Windows a path such as `/tmp` is refused too, because
  Git Bash and Node resolve it differently; `C:/...` and `/c/...` work. The path must match the root as text, with only the
  separator, the case of ASCII letters (both on Windows) and one final slash free. Another name of the same directory, such as a link, is refused. Self-protection then reads the command without
  the prefix. Any other prefix or chain is refused as before, also in PowerShell.
- **Commits.** `git commit` and `git push` must be one command without operators, also with git global options before
  the subcommand (since 1.3.0 an option value with quoted spaces, `git -c user.name="A B" commit`, is one word; before,
  it hid the subcommand). The one allowed form of command substitution is the quoted heredoc that Claude Code writes:
  `git commit ... -m "$(cat <<'EOF'` … `EOF` `)"`. The delimiter is in single quotes, so bash expands nothing in the
  message. Nothing else may be in the command. Unquoted `<<EOF`, any other `$(...)`, backticks and chains are blocked.
  For a chain-free `git commit` in Bash, quoted `-m` / `--message` text and the quoted heredoc body are treated as
  commit-message data by self-protection. Since 1.3.0 a commit-writing command is refused before it runs when a file it
  reads into the commit is a secret path or comes from an expansion: `-F` / `--file` and `-t` / `--template` of `git
  commit`, `--pathspec-from-file`, `-F` of `git merge` and `git commit-tree`, and the mailboxes of `git am`. The file is
  not read, so this is no secret read. When the commit gate permits a call, the hook also records recognized secret
  paths and checks risky commands, including pushes, for a required one-time approval. A commit refused by the gate
  leaves the approval available. A secret file included by other means
  (a pathspec, `-a`, `-c commit.template=`) is not refused (Known limits). (Up to 1.2.3 `git merge -F <secret>` and `git
  am <secret>` were ordinary shell commands that counted as a secret read; the `git commit` and `git commit-tree` forms
  passed.)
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
  name a `.git`, `.claude`, `.cursor`, `.codex`, `.gemini` or `.agents` directory, write git config (`git config` other
  than a read: `--get`, `--get-all`, `--get-regexp`, `--get-urlmatch`, `--list`, `-l`, or the subcommands `list` and
  `get` right after `config`; a value such as `core.hooksPath list` is a write), define a one-off git alias (`git -c
  alias.<name>=...`, `--config-env alias.*`, `GIT_CONFIG_KEY_<n>=alias.*`), name the absolute path of the Stopbar code
  that runs the hooks, use a `STOPBAR_*` variable, or run a human command (`approve-tests`, `approve-shell`,
  `clear-secret` anywhere in the command, and `init`, `resume`, `reset`, `upgrade` right after a program word that
  contains `stopbar`; the rule also reserves `doctor ... --fix`, a flag the CLI does not have; `stopbar probe init` is
  allowed). Since 1.2.0 the self-protection checks, the check for a secret name and the commit gate run on the command
  as written and as bash joins the quoted parts of a word; the rule for risky commands and the list of test runners read
  the text as written only (Known limits). So `.e""nv`, `.g''it`, `.cl''aude`, `'.cl'"aude"`, `.e"n"'v'` and `gi"t"`
  count as `.env`, `.git`, `.claude` and `git`. Since 1.3.0 the human-only check also reads the command with backslashes
  outside quotes and line continuations removed, so `stopbar approve\-tests` counts as `stopbar approve-tests`; the
  other checks keep a backslash as written (section 3). Since 1.3.0 `$(git rev-parse --git-dir)`, `--absolute-git-dir`
  and `--git-common-dir` (also in backticks and, in PowerShell, in parentheses) read as `.git`, and `--git-path <x>` as
  `.git/<x>`. In Bash, the body of one single-quoted heredoc that is stdin data (`agy -p - <<'EOF'` … `EOF`) is skipped
  by the human-only checks, so a prompt may mention `approve-tests`; this does not apply when the command line pipes,
  redirects with `>`/`>>`, expands a variable, or names a shell, an interpreter, `xargs`, `at`, `tee` or `stopbar`.
  `.git`, the agent settings directories and the Stopbar code stay protected inside the body.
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
  build|test`; the same command from the agent's shell is recorded neither as a pass nor as a failure. Since 1.8.1 a chain
  that contains the command runs as an ordinary shell command. It never passes a gate, and a failing test runner in it
  counts like any failing partial test.
- **One kernel for every agent.** An adapter per client (Claude Code, Cursor, Codex CLI, Gemini CLI, Antigravity CLI)
  translates the hook payload into one internal event and the decision into the client's output protocol. The
  adapters are wrapper code: the E2E suite runs each with payloads in the client's published schema.
- **Git processes in `PreToolUse`.** The command and path classifiers start 0 git processes. Self-protection,
  a secret read and ordinary shell commands record `gitCalls === 0` in the `hook-timing` entry. The agent hook
  for a valid literal `stopbar push` runs one `git rev-parse --git-path hooks` to find the active hook. It
  previews permission at zero charge. The runner refreshes the snapshot and charges the call. The `COMMIT`
  path (`git commit`, `git push`, `commit-tree`, and since
  1.3.0 `cherry-pick`, `merge`, `revert` and `am`) runs `git add -A` into the private index to count a tree change
  before the decision. An agent's plain `git push` after a secret read with an available approval also runs
  `git rev-parse --git-path hooks` to locate the active pre-push hook. Since 1.3.0 a gate
  command counts such a change before its run starts: 0 git processes when the watch file of the snapshot matches,
  else `git add -A`. A snapshot can need more calls when that sync finds a change no hook reported (one
  `git ls-tree` against `baseRef`, else `HEAD`, when a test
  file, or with `baseRef` a test-config file, changed, and one `git rev-list` after it when `HEAD` has no commit; a
  diff against `HEAD` when the copy of the last counted snapshot is gone) or has to rebuild the private index
  (`git read-tree`). The first snapshot in a new environment also runs `git var GIT_CONFIG_SYSTEM` once, unless
  `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM` is set.
- **Pinned runtime.** By default `stopbar init` copies the runtime to `.git/stopbar/runtime/` and points the hooks
  there. An agent that edits or rebuilds a Stopbar checkout cannot change that copy. With `--no-pin`, the hooks
  point at the package used to install them.
- **Fail closed.** Bad hook input, a missing or damaged `config.json` or `state.json`, a busy lock, or any internal
  error gives exit 2 with a fix on stderr. Every tool call is then blocked until a human repairs the state. A lock
  whose process has ended can be recovered. An active owner retains the lock regardless of age. 1.3.0 code that reads a `state.json` of 1.2.x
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
   inside the script. Obfuscation (`c=cu; ${c}rl`, `g=.g; d=$g"it"; rm -rf $d`), backslash escapes inside a word (since
   1.3.0 not in the human-only check), aliases and shell functions also pass the text checks. Only simple quote splicing
   (`.g""it`) is undone, and not by the rule for risky commands (`cu''rl`; Known limits). The unit test "known limits
   without an OS sandbox" keeps these cases visible.
2. **Gate commands run arbitrary code.** `buildCmd` and `fullTestCmd` run the repository's code. A new test file is
   trusted. It can read secrets, use the network or weaken other checks at run time.
3. **Secrets by file name only.** Secrets in files with ordinary names, or found with Grep in ordinary files, are not
   seen. The hook checks the names in the arguments of Read, Grep, Glob and LS (`file_path`, `path`, `glob`,
   `pattern`, `file_paths`) and in shell commands only. A Grep or Glob over a directory is no secret read, also when it
   reaches a secret file there. A tool outside these lists that reads a file (`NotebookRead`, an MCP tool such as a
   `read_file`) records no secret read; an MCP tool is still outbound. Seen in a probe of the 1.3.0 code (the hook's
   decision only). A command that prints the whole environment counts as a secret read since 1.2.1; one variable in
   a command (`echo $TOKEN`) or a dump through another program (`export -p`, `node -e "console.log(process.env)"`)
   is not seen. Since 1.6.0 `gh auth token`, `gh auth status --show-token` and `aws configure export-credentials` count
   as a secret read. Other clients that print a credential do not. The exfiltration gate works on command text only. In a shell command, a bare token that matches only
   an extension pattern such as `*.key` counts only if that file exists in the shell's working directory as reported
   by the client (a field access like `claim.key` is not a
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
   `stopbar init --no-git-hooks` and `stopbar doctor` name the same set. `git stash`, `gh pr create` and similar are not
   commits of the working branch for the agent hooks either (a one-off `git -c alias.*` is blocked; `cherry-pick`,
   `merge`, `revert` and `am` are commits since 1.3.0, `commit-tree` since 1.0.0, section 2). The git hooks, which `init
   --hooks <client>` writes by default since 1.2.0, close part of this: `pre-commit` runs for every `git commit`, also
   through an alias, and `pre-push` runs for every push. Both judge the gates of the working tree, not the commits that
   git writes or pushes. `--no-verify` still skips them, and so does a hooks directory set for one command or in a git
   config outside the repository (Known limits). The Stop hook catches uncommitted work only, and in `block` mode it
   refuses the end of a turn once: a `Stop` that the client sends as a continuation of that refusal passes (Known
   limits). With `config.stopGate: "warn"` it does not even block that: the turn ends with a `WARN (stopbar)` answer and
   a `stop:warn` entry in `events.jsonl`. This mode still syncs the tree at Stop, and with green gates it takes the
   `COMMIT` step as `block` mode does (`stop` in `src/hook.ts`). It does not weaken the commit gate: `git commit` and
   `git push` in the agent hooks and in the git hooks are judged by the kernel exactly as in `block` mode (laws L1, L2.1
   and L3.x). What `warn` gives up is the reminder at the end of a turn, so unverified work can stay uncommitted in the
   working tree.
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

**Node 26 before 26.15.1.** Malformed JSON can corrupt memory in `JSON.parse` of these versions
([CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)), and the
agent hooks parse input from their client. Use 26.15.1 or later on that line; Node 22 and 24 are not affected.
Since 1.6.1 `stopbar doctor` warns about its own version and about the versions that the last agent hook and the last
Git hook ran on. It only warns: the hooks still run on an affected version.

The hooks see mainly what a client sends to them (the tool name, the arguments, the text of a command, the result of a
call and the `Stop` event) and the content of the working tree in the snapshot (section 2, "Tree changes from content").
They also read a few facts from the disk, such as whether a file exists, `core.hooksPath` from the repository's git
config and the tree of `HEAD` or `baseRef`. They judge a call by fixed lists of tool names, command forms, path patterns
and programs, and a tree change by the paths of the changed files. Without an OS sandbox (section 3), every form that
these lists do not name passes. The five groups below follow the five promises of the README ("It stops an agent from").
Each group starts with a class sentence that says what the code looks at, then gives the known forms that pass. The
entries after the groups ("Entries by topic") are the earlier entries by topic with their 1.3.0 additions; two of them
moved into the groups. Each group names the ones that belong to it.

### Commit without green gates

Class: the commit gate of the agent hooks looks only at the text of a command of a shell tool (`Bash`, `PowerShell`,
`Monitor`). It judges a command as a commit only when that text, as written or with the quotes of each word removed, has
the word `git` (or `git.exe`), git global options and a commit-writing subcommand (`commit`, `push`, `cherry-pick`,
`merge`, `revert`, `am`, `commit-tree`) as separate words (`COMMIT_RE` and `MAKER_RE_G` in `src/classify.ts`). The git
hooks run only when git runs them from the hooks directory of its config. The gate checks the exit code of the gate
commands, not what they ran. A commit that no such text names passes the agent hooks: a tool that is not a shell tool, a
git subcommand outside the list that writes commits or rewrites history, a subcommand that reaches git in another way
than as a word of the text (stdin, a script, a git alias from a git config file), another name or spelling of the git
program (`git.cmd`, `g\it`), a variable that holds the name of the git program, and any form that these rules do not
know. A git hook does not stop a commit that git runs with `--no-verify` or with another hooks directory.

- A tool that is not a shell tool and writes a commit (an MCP git tool) is one outbound kernel step: the commit gate
  does not read it (the entry on the shell text rules after "Human operations" below). Seen in a probe of the 1.3.0 code
  (the hook's decisions only), with red gates: `PreToolUse` of `mcp__git__git_commit` gave exit 0.
- Git subcommands outside the list write commits or rewrite history without the commit gate: `git rebase`, `git
  pull`, `git fast-import`, `git filter-branch` and others. Seen in a probe of the 1.3.0 code (the hook's decisions
  only), with red gates: `git fast-import < stream.txt` and `git filter-branch -f --msg-filter cat HEAD` gave exit 0.
- A subcommand that reaches git in another way than as a word of the text, and another name of the git program, are not
  judged. Seen in a probe of the 1.3.0 code (the hook's decisions only), with red gates: `printf 'commit\n-qam\nx' |
  xargs git` and `git.cmd commit -qam x` gave exit 0; `git commit -qam x` gave exit 2 (`BLOCK`). A variable that holds
  the name of the git program (`G=git; $G commit -qam x`) is not judged either, and a backslash in the program name
  (`g\it commit -qam x`) gives a text without the word `git`; both gave exit 0 with red gates in the probe. A variable
  that holds the subcommand right after `git` (`git $s`) is refused by self-protection (`dynamicGitSubcommand` in
  `src/classify.ts`; seen in the probe). A subcommand that git itself corrects is not in the text either: `git -c
  help.autocorrect=immediate comit -qam x` gave exit 0 with red gates; there the git hook still runs.
- A program of git's `--exec-path` directory (`/usr/lib/git-core/git-commit`, `"$(git --exec-path)/git-commit"`,
  `git-push`, `git-merge`) is an ordinary shell command for the agent hooks; with `--no-verify` the git hook does not
  run either. Seen in a probe of the 1.3.0 code (the hook's decisions only), with red gates: `PreToolUse` of `Bash`
  with `/usr/lib/git-core/git-commit --no-verify -qam x`, with `"$(git --exec-path)/git-commit" --no-verify -qam x`
  and with `/usr/lib/git-core/git-push origin main` gave exit 0; `git commit --no-verify -qam x` gave exit 2
  (`BLOCK`). Whether a git installation has these programs depends on how git was built: the Git for Windows
  installation of that probe has none.
- A hooks directory for one command, together with a git alias from a git config file, passes and turns the git hook
  off, as `--no-verify` does. Self-protection refuses only a one-off alias (`-c alias.…`, `--config-env alias.…`,
  `GIT_CONFIG_KEY_<n>=alias.…`) and every `GIT_CONFIG_PARAMETERS` (`src/classify.ts`), not a one-off
  `core.hooksPath`. Seen in a probe of the 1.3.0 code (the hook's decisions only), with red gates and the alias `ci`
  in a git config file: `git -c core.hooksPath=/x ci -qam x` and `GIT_CONFIG_COUNT=1
  GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/x git ci -qam x` gave exit 0; `git -c core.hooksPath=/x commit
  -qam x` and `git -c alias.ci=commit ci -qam x` gave exit 2.
- `stopbar run build|test` starts the gate command through the system shell with the environment of the process that
  calls it (`src/run.ts`): `PATH`, `NODE_OPTIONS`, `npm_config_*` and every other variable. An agent that sets them
  in its call of `stopbar run` decides which program runs as the gate. Seen in a probe of the 1.3.0 code: the
  `fullTestCmd` was `npm test`, and its real run exits 1. `PreToolUse` of `Bash` with `PATH=<dir>:$PATH npx
  --no-install stopbar run test` gave exit 0. `stopbar run test` with the usual `PATH` gave "exited 1; recorded as a
  failure"; with a `PATH` that starts with a directory whose `npm` exits 0 it gave "exited 0; recorded as a pass" and
  `full tests ok at revision 1`. The code that the gate commands run (section 3, point 2) and ignored files
  (section 3, point 5) are in the same class.
- Git config outside the repository can turn the Stopbar git hooks off: see "Self-protection" below.
- Entries by topic that belong here: "Branch moves"; every entry of "Gate results and adapters"; in "Other limits"
  the entries "Commit-making git subcommands", "`--require-run`", "Git hooks", "The gates judge the working tree",
  "Cursor", "Codex CLI and Antigravity CLI", "The directory of a gate command" and "`cliCmd`"; section 3, points 6
  and 12.

### Weakened tests and test configuration

Class: the taint looks only at the snapshot: the content that `git add -A` puts into a private index for each
working-tree file (`snapshot` in `src/repo.ts`). A change is a difference by path from the last counted snapshot
(`syncTree` in `src/hook.ts`); `HEAD` or `baseRef` only decides whether a changed test is new and whether its content
equals the base. A change taints only when its path matches `paths.tests` or `paths.testConfig`, whatever tool or
command made it. The git of the snapshot runs with the environment of the hook and reads every git config and attributes
file that git reads (system, global, repository), so git decides which content the snapshot holds. A change that does
not reach the snapshot, or reaches it under a path outside the patterns, passes: an ignored file, a file outside the
patterns (in the default lists, for example `vite.config.*` or `babel.config.*`), a change only in the index, a change
inside a submodule or a nested repository, a `clean` filter that gives git other content, a change made and undone
between two snapshots, a weak new test, and a test that counts as new after a move of `HEAD`.

- A submodule or a nested repository is one gitlink entry in the snapshot, with its `HEAD` commit. A change of a file
  in its working tree changes neither the snapshot nor the tree revision: it does not taint and needs no new gate
  runs. Seen in a probe of the 1.3.0 code (the hook's decisions only): a nested repository `lib` tracked as a gitlink
  (`160000`), a change of `lib/tests/a.test.js` and `PostToolUse` of `Edit` gave exit 0, `revision 1` and `tainted
  no`; the same change of `tests/t.test.mjs` in the outer repository gave exit 2 (`PAUSE`), `tainted yes` and
  `revision 2`.
- A `clean` filter from a git config outside the repository can give the snapshot other content than the file on disk:
  `git add -A` applies it (`snapshot` in `src/repo.ts`: no `-c` option and no environment variable of the snapshot turns
  filters or attributes off). Seen in a probe of the 1.3.0 code (the hook's decisions only), with a global git config
  that sets `filter.keep.clean = git cat-file blob HEAD:tests/t.test.mjs` and a global `core.attributesFile` with the
  line `tests/t.test.mjs filter=keep`: a weakened test in the working tree and `PostToolUse` of `Edit` gave exit 0,
  `tainted no` and no new revision; with an empty global config the same change gave exit 2 (`PAUSE`), `tainted yes` and
  `revision 2`. Such a config file is not protected: see "Self-protection" below.
- The default lists of `paths.testConfig` do not name every config file that a test runner can read: `vite.config.*`
  and `babel.config.*`, for example, are not in them (`PROFILES` in `src/config.ts`; read from the code). A change of
  such a file does not taint until a human adds its pattern to `paths.testConfig`.
- Entries by topic that belong here: every entry of "Tree snapshot without a git process"; in "Other limits" the
  entries "`baseRef`", "Without `baseRef`", "The gates judge the working tree", "`HEAD` without a commit", "Git hooks
  of one linked worktree" and "`init --force` and `reset`"; section 3, points 4, 5 and 11.

### Calls after a secret read

Class: a secret read is recorded only in two cases. The arguments of Read, Grep, Glob or LS hold a name that matches
`paths.secrets` as written: a wildcard there is not expanded (`secretPattern` in `src/classify.ts`). Or the text of a
shell command holds such a name (also after its `..` segments are resolved), or a wildcard or a `find -name`/`-path`
pattern that reaches such a name, or the command prints the whole environment (section 2, `secretInCommand` in
`src/classify.ts`).
Content that a tool or a command reads without such a name or pattern in its text is not seen. After a read, only the
calls of fixed lists pause: a shell command whose text matches a fixed list of regular expressions (`isRiskyShell` in
`src/classify.ts`; the rule compares the text as written, with no shell expansion and without removing quotes), a
command with the words of `git push`, `Monitor` with `ws` or without a command, and the outbound tools (section 2,
"Outbound tools"). Exact commands handled as build or full test gates skip the shell secret and risk checks.
Commands allowed by the commit gate also pass through these checks.

- `isRiskyShell` finds: the programs `curl`, `wget`, `nc`, `ncat`, `netcat`, `socat`, `ssh`, `scp`, `sftp`, `rsync`,
  `ftp`, `tftp` and `telnet`; the PowerShell web and socket calls (`Invoke-WebRequest`, `Invoke-RestMethod`, `iwr`,
  `irm`, `Start-BitsTransfer`, `Net.WebClient`, `System.Net.`, `Net.Sockets`); inline code of `node`, `deno`, `bun`,
  `python`, `perl` or `ruby` together with a network word (`http:`, `https:`, `fetch(`, `socket` and others);
  obfuscation (`base64 -d`, `eval`, `iex`, `sh -c`, `bash -c` and others); and publication (`npm`, `pnpm` or `yarn`
  `publish`, `twine upload`, `git clone`, `fetch`, `pull`, `remote` and `ls-remote`, `gh api`, `gist`, `release`, `pr`
  and `issue`). Any other program that sends data passes after a secret read. The git words match only as `git`, one or
  more spaces and the subcommand: a git global option before the subcommand, or another name of the program, passes. The
  rule reads the text as written, so quotes that bash joins in a program name (`cu''rl`) pass too. Seen in a probe of
  the 1.3.0 code (the hook's decisions only), after a Read of a synthetic `.env`: `aws s3 cp …`, `git send-pack
  https://… HEAD:refs/heads/x`, `docker push …`, `gh repo create …` and `az storage blob upload …` gave exit 0; `git -C
  . fetch https://…`, `git -c x=y pull https://…`, `git.exe ls-remote https://…`, `cu''rl https://…` and `w""get
  https://…` gave exit 0; `curl https://…`, `git fetch https://…` and `nc host 80` gave exit 2 (`PAUSE`). `cargo
  publish`, `gem push`, `python3 -m http.server` and `node x.js https://…` are not risky either (checked by running the
  1.3.0 classifier by hand).
- Commit detection and the secret checks can both match a shell call. After the commit gate permits the call, a
  recognized read sets the secret flag before the hook evaluates risk. Only an allowed risky call uses a held approval.
  The budget is charged once. A blocked commit with a prohibited input file records no read.
- The secret and risk checks on a commit-classified call omit the body of a recognized Bash commit heredoc and leading quoted
  literal messages in common forms of `git commit -m` and `git commit --message`. Other argument layouts can match
  a secret path or a risky tool name even when it occurs in a message or file name.
  An implicit input, such as a staged file whose name never appears in the command, can enter a commit without
  recording a read. The push gate checks the saved secret flag.
- The exact `buildCmd` and `fullTestCmd` return before the check for a secret name and before the rule for risky
  commands (`classifyBash` in `src/classify.ts`). Seen in a probe of the 1.3.0 code (the hook's decisions only), with
  the `buildCmd` `node --env-file=.env -e 0`: `PreToolUse` of that command gave exit 0 and `secret read no`; `node
  --env-file=.env -e 1` gave `secret read yes`. After a Read of `.env`, with the `buildCmd` `bash -c "node -e 0"`:
  `PreToolUse` of that command gave exit 0; `bash -c "node -e 1"` gave exit 2 (`PAUSE`).
- A command that prints the content of a secret file without its name in the text records no secret read. Seen in a
  probe of the 1.3.0 code (the hook's decisions only), with a tracked synthetic `.env` changed on disk: `git diff` and
  `git log -p -1` gave exit 0 and `secret read no`; `git diff .env` gave `secret read yes`. `Edit` and `Write` of a
  secret file record no secret read either (seen in a probe of the 1.3.0 code): `pre` in `src/hook.ts` checks the paths
  of the edit tools for self-protection only.
- Secret reads that are not seen: a tool outside the lists (`NotebookRead`, an MCP tool that reads a file), and a
  Grep or Glob over a directory, record no secret read (section 3, point 3). A wildcard in an argument of these tools
  is not expanded. Seen in a probe of the 1.3.0 code (the hook's decisions only): `Grep` with `glob: ".en*"`, `Glob`
  with `pattern: ".en*"` and `Grep` with `path: ".en?"` gave exit 0 and `secret read no`; `Grep` with `glob: ".env"`,
  `Read` with `file_path: "src/../.env"` and `Bash` with `cat .en*` gave `secret read yes`.
- The outbound tools are a fixed list of names (section 2, "Outbound tools"): a client tool outside it and outside
  `mcp__` takes no kernel step and passes after a secret read. The tools in `config.safeTools` pass after a secret
  read too (section 3, point 3).
- Entries by topic that belong here: in "What a regular expression cannot block" the entries on a name built at run
  time and on one variable or another program; after "Human operations" the entries "`stopbar clear-secret`" and
  "`stopbar approve-shell`"; section 3, point 3.

### Loops and the budget

Class: `maxRetries` looks only at the result of the exact `buildCmd` or `fullTestCmd` that ran in the repository root
and that the hook binds to its run, and at the result of a partial test run of a fixed list of test runners. It counts a
failure only when the client reports it as a failure event, an error flag or a non-zero exit code in a number field; for
a partial test run, a result without an exit code from a client that needs none also fails on `interrupted: true`. It
counts failures in a row: a passed build sets the build failures to 0, a passed full test run the test failures, and
`resume` both (`src/kernel.ts`). The budget (`cap`) looks only at the kernel steps with a cost: a call refused before
its kernel step, a call outside the lists, a Read, Grep, Glob or LS of a path that is not secret, a tool in
`config.safeTools`, an edit that does not change the snapshot, and a gate result that the hook keeps open or drops
without a step (the entry below) cost nothing. A failure outside these lists counts toward no limit except the budget,
and no limit stops a loop of calls that cost nothing.

- The budget: these kernel steps pay `costPerCall` (`src/hook.ts`): a shell command (`Bash`, `PowerShell`, `Monitor`) in
  `PreToolUse`, except the exact gate command in the repository root; `Monitor` with `ws` or without a command; an
  outbound tool; a Read, Grep, Glob or LS of a secret path; a commit or push in `PreToolUse` (`SHELL` pays when the call
  reaches the risky-shell check, `COMMIT` otherwise); an edit tool in its post event, only when the snapshot changed
  (`syncTree`); and the result of the exact gate command in
  the root when the hook counts it, cannot match it to one run, finds it replaced by a newer run, or finds no known
  result in it. The exact gate command in the root pays nothing in `PreToolUse`: its step there is the tree sync with
  cost 0, and with `requireRun` it takes no step there at all. One exception: a start with the run id of a run that
  already reported pays `costPerCall` (the step `pre:reused-run-id`). Seen in a probe of the 1.3.0 code (the hook's
  decisions only), with `--cap 5`: after the first `PreToolUse` and `PostToolUse` pair of the exact `buildCmd` the
  status was `spent 1/5`; a second `PreToolUse` with the same run id gave a `NOTE` and `spent 2/5`. A call refused
  before its kernel step costs nothing: self-protection, `Monitor` with a command and `ws`, a chained commit or gate
  command, a gate command in the background, a commit refused for a prohibited input file, and a commit while a gate run has no
  saved result. A gate result that the hook keeps open or drops without a step costs nothing: a result without an exit
  code in a number field (Codex CLI, Cursor `postToolUse` and `afterShellExecution`), a result under `requireRun`, a run
  in the background, a user interrupt, and a tree change during the run. So with `requireRun` the exact gate command
  from the agent's shell in the root costs 0 in all and counts no failure. With a client without an exit code it costs 0
  in all and counts no failure when its result matches its own run; a result that the hook finds replaced by a newer
  run, or cannot match to one run, pays `costPerCall` once (these checks come before the one for a missing exit code). A
  Read, Grep, Glob or LS of another path, a tool outside the lists (`Task` or `Agent`, `TodoWrite`, `Skill`,
  `NotebookRead`) and a tool in `config.safeTools` take no kernel step: they cost nothing and never halt the session. No
  limit stops a loop of the calls that cost nothing. Seen in a probe of the 1.3.0 code (the hook's decisions only): with
  `--cap 3`, five calls each of `Read`, `TodoWrite`, `Task` and `Grep` left `spent 0/3`; the third `Bash ls` gave exit 2
  with "budget reached". In another probe with `--cap 3`: five `PreToolUse` and `PostToolUse` pairs of `Edit` without a
  tree change, and five refused `Write` calls to `.git/hooks/pre-commit`, left `spent 0/3`; `PreToolUse` of the exact
  `buildCmd` left `spent 0/3`, its `PostToolUse` `spent 1/3`, and an `Edit` with a tree change `spent 2/3`. Read from
  the code: an `Edit` at `spent = cap - 1` passes `PreToolUse` and pays in its post event; a `stopbar run` that the
  agent starts costs 2 (its shell call and the result of the run). Git hooks charge `costPerCall` once per commit or
  push that reaches a charged kernel step. A halted session also refuses a human commit.
- `maxRetries`: a failure counts only for the exact `buildCmd` or `fullTestCmd` (with its own run id, or through
  `stopbar run`) in the repository root, and with `requireRun` only through `stopbar run`, and for a partial test run.
  Seen in a probe of the 1.3.0 code (the hook's decisions only): three failures of the exact `buildCmd` with the `cwd`
  in the subdirectory `src` gave the note that it "ran outside the repository root … counts no failure" and left `build
  failures 0/3`. Six failures of the exact `buildCmd`, each followed by a passed build, left `build failures 0/3` and
  the session went on; three failures in a row gave `HALTED 3/3`. A partial test run is a command that a fixed list of
  test runners finds (`looksLikeTests` in `src/classify.ts`): `node ... --test`; `npm`, `pnpm`, `yarn` or `bun` `test`
  (also with `run`); `vitest`, `jest`, `mocha`, `ava`, `py.test`, `pytest`, `tox` and `nox` (also after `npx`, `pnpm
  exec`, `yarn` or `uv run`); `playwright test`; `python -m pytest` or `unittest`; `go test`; `cargo test`. Another test
  command, and every build command other than `buildCmd`, counts no failure: only the budget stops a loop of them. Seen
  in a probe of the 1.3.0 code (the hook's decisions only): after three `PostToolUseFailure` events each for `make
  test`, `mvn test`, `dotnet test`, `deno test`, `./test.sh`, `npx tsc -p .` and `node -e 0 --x` (the `buildCmd` was
  `node -e 0`), the status was `test failures 0/3` and `build failures 0/3` and the session went on; for `node --test
  tests/t.test.mjs` and for the exact `buildCmd` the third event gave exit 2 and `HALTED 3/3`. `rspec` and `phpunit` are
  not on the list either (checked by running the 1.3.0 classifier by hand). The list reads the text as written, so a
  runner name with quotes that bash joins is not found: three failure events for `je''st` left `test failures 0/3`, and
  for `jest` they gave `HALTED 3/3` (seen in a probe of the 1.3.0 code). Three `PostToolUse` events of `jest` with
  `tool_response: {interrupted: true}` gave `HALTED` and `test failures 3/3` (same probe).
- A client that reports neither a failure event nor an exit code in a number field: a failed partial test run in the
  foreground does not count either. Codex CLI sends `PostToolUse` also after a failed command, and its shell result is
  text (`src/adapters/codex.ts`); Cursor `afterShellExecution` carries no exit code (`src/adapters/cursor.ts`). The hook
  logs such a result as `post:gate-without-exit-code` and counts nothing. Seen in a probe of the 1.3.0 code with the
  `codex` adapter (the hook's decisions only): three `PreToolUse` and `PostToolUse` pairs with a `tool_response` of
  `"Exit code: 1\n…"` left `test failures 0/3` and three `post:gate-without-exit-code` entries; with `tool_response:
  {exit_code: 1}` the session halted at `test failures 3/3`. For a partial test run the Gemini CLI adapter counts a
  failure when the event has `is_error: true` at its top level, or the result has an `error` field, a non-zero number
  field (`exitCode`, `exit_code`, `returnCode`, `code` or `status_code`, also in its `metadata`), or, without a number
  field, `is_error: true` or `interrupted: true` (the adapter then passes the result as it is: `src/adapters/gemini.ts`,
  `exitInfoIn` in `src/adapters/types.ts`, `post` in `src/hook.ts`); without them a failed run does not count. A client
  without a run id (Gemini CLI, Antigravity CLI, the older Cursor shell events) never counts a failure of the exact
  `buildCmd` or `fullTestCmd` from the agent's shell, and each such result pays `costPerCall`, except three results that
  cost nothing: one under `requireRun`, one of the one waiting start whose tree changed during the run, and one without
  an exit code of the one waiting start from a client that needs one, such as Cursor `afterShellExecution` (`runOf` and
  the branch for a result that matches no run in `src/hook.ts`; "Build and full test results without a run id" below).
  Cursor `postToolUseFailure` with `failure_type: "permission_denied"` counts as an interrupt, not as a failure
  (`src/adapters/cursor.ts`).
- Partial test runs in the background: a partial test command of `Bash` or `PowerShell` with `run_in_background`,
  and since 1.3.0 a command of `Monitor`, usually gives the hook no result. **[teza]** For `Bash` in the background
  Claude Code sends `PostToolUse` with `backgroundTaskId` when the process starts (the 1.1.1 entry of CHANGELOG.md;
  no live session of 1.3.0 has shown it). The hook counts no run from that event: it writes the `payload:` and
  `post:background-gate-ignored` entries to the event log and syncs the tree. With the hooks that `init` writes, the
  client sends no post event of `Monitor` (section 2). So a failure of such a run does not count toward `maxRetries`,
  and it does not void an earlier pass of the full tests either, as a failed partial run in the foreground does. Only
  the budget of calls (`cap`) stops a loop of such runs. A failure event (`PostToolUseFailure`) that reaches the hook
  still counts, as in section 2. A build or full test command in the background is refused in the repository root
  before it runs (section 2, "Gates by exact command"). Failures count from a run in the foreground whose client
  reports them (the entry above), and from `stopbar run test`. Seen in a probe of the 1.3.0 code (the hook's
  decisions only): four partial runs of `Monitor`, and four of `Bash` in the background with `backgroundTaskId`, left
  the test failures at 0. With a failure event for each call, `Bash` in the background and `Monitor` halted the
  session at 3/3, as `Bash` in the foreground does. After green build and full tests, a partial test run in the
  background (`PostToolUse` with `backgroundTaskId`) left `git commit` allowed (exit 0); the same run with
  `PostToolUseFailure` in the foreground made the commit fail with exit 2 ("no passing FULL test suite"). 1.0.0 to
  1.2.3 have the same limit for `Bash` and `PowerShell` (read from the code). In 1.0.0 to 1.1.0 the event at the
  start counted as a passed partial run, which does not change the failure count.
- `requireRun`: see the entry "With `requireRun`" in "Gate results and adapters" below. Neither `maxRetries` nor the
  budget stops a loop of gate commands from the agent's own shell in the repository root.
- The Stop hook in `block` mode refuses the end of a turn once. When the client sends the next `Stop` as a
  continuation of a refusal (`stop_hook_active` of Claude Code, Codex CLI and Gemini CLI, `loop_count` above 0 of
  Cursor, `continuationActive` of Antigravity CLI), the hook exits 0 before the tree sync and the `COMMIT` step
  (`stop` in `src/hook.ts`), also with red gates and in a halted session. `git commit` and `git push` stay gated.
  Seen in a probe of the 1.3.0 code (the hook's decisions only), with a changed tracked file and red gates: `Stop`
  with `stop_hook_active: false` gave exit 2 ("Not done (stopbar)"), and with `true` exit 0 without a message; with
  the `cursor` adapter, `loop_count` 0 gave a `followup_message` and `loop_count` 1 gave `{}`. The Stop hook that
  `init` writes for Claude Code has no `"onFailure": "block"` (`src/integrations.ts`; Fixed vulnerabilities).
  **[teza]** A crash or a timeout of that hook then ends the turn without a Stopbar decision, as Claude Code treats
  such a hook as a non-blocking error.
- Entries by topic that belong here: in "Gate results and adapters" the entries on costs and "Build and full test
  results without a run id"; "`stopGate: "warn"`" in "Other limits"; section 3, point 6 (the Stop hook).

### Self-protection

Class: self-protection compares text with fixed lists. It reads the path in the arguments of an edit tool of a fixed
list (`EDIT_TOOLS` in `src/hook.ts`: `Edit`, `Write`, `MultiEdit`, `NotebookEdit`; the adapters of the other clients map
their edit tools to `Write`), made absolute with `resolve` but not with `realpath`, and compares it with the protected
paths (section 2). A relative path is resolved from the repository root, not from the directory of the call
(`resolve(repo.root, p)` in `pre`, `src/hook.ts`; read from the code). It reads the text of a shell command for
protected names, the absolute path of the Stopbar code that runs the hooks, and human commands. A write that names no
protected path in that text passes: a tool outside these lists, another name of the same file (a short 8.3 name, a
junction or a link), a relative path to the Stopbar code in a shell command, a script, a name built at run time, a copy
of the Stopbar code other than the one that runs the hooks, and a file outside the repository that changes how the hooks
or git run.

- An MCP tool is one outbound kernel step: without a secret read it passes, also for a protected path. A client tool
  outside the lists and outside `mcp__` takes no kernel step at all. For Codex CLI, Cursor, Gemini CLI and Antigravity
  CLI the adapter maps an unknown tool by words in its name (`byName` in `src/adapters/types.ts`): a name with `write`,
  `edit`, `delete`, `move` or a similar word becomes `Write`, so self-protection reads its usual path arguments; an
  unknown tool whose name has none of the words of `byName` takes no kernel step (`src/hook.ts`). Seen in a probe of the
  1.3.0 code (the hook's decisions only): `PreToolUse` of `mcp__filesystem__write_file` with the path
  `.claude/settings.local.json`, and with the path `.git/hooks/pre-commit`, gave exit 0; `Write` of the same settings
  path gave exit 2 (`BLOCK`).
- The path rule compares the text of the path after `resolve`, without `realpath` (`pre` in `src/hook.ts`,
  `protectedPath` in `src/classify.ts`), so another name of the same file passes. Seen in a probe of the 1.3.0 code
  (the hook's decisions only), `PreToolUse` of `Write`: `GIT~1/hooks/pre-commit` (the short 8.3 name of `.git`, which
  existed on the disk of the probe) and `lnk/hooks/pre-commit`, where `lnk` is a junction to `.git`, gave exit 0.
  `.git./hooks/pre-commit` gave exit 0 too; on the disk of the probe that name did not lead to `.git`. **[teza]** On
  Windows a trailing dot of a path segment can lead to the same directory. `.git/hooks/pre-commit::$DATA` and
  `.git/hooks/pre-commit` gave exit 2 (`BLOCK`).
- The Stopbar code that self-protection guards is the copy that runs the hook: `bin`, `dist`, `src`, `scripts`,
  `node_modules`, `package.json` and `package-lock.json` under its package root (`codeDirs` in `src/pkg.ts`). With the
  pinned runtime that copy is `.git/stopbar/runtime/`. Another copy, such as `node_modules/stopbar` of the project, is
  not guarded, also when a Husky or Lefthook line runs it as the git hook (the line `<cli> git-hook <name>`,
  `src/integrations.ts`). Seen in a probe of the 1.3.0 code (the hook's decisions only), with the Stopbar CLI outside
  the repository: `PreToolUse` of `Write` to `node_modules/stopbar/bin/stopbar.mjs` gave exit 0.
- The shell rule finds the Stopbar code only by its absolute path (`protectedCommand` in `src/classify.ts`, `codeDirs`
  in `src/pkg.ts`); a relative path passes. Seen in a probe of the 1.3.0 code (the hook's decisions only), after `init
  --no-pin` with the Stopbar CLI in `node_modules/stopbar` of the repository: `rm -rf node_modules/stopbar/dist` and
  `echo x > node_modules/stopbar/dist/hook.js` gave exit 0; a command with the same path written as an absolute path
  gave exit 2 (`BLOCK`, "the command names Stopbar code"), and `Write` of `node_modules/stopbar/dist/hook.js` gave exit
  2 (`BLOCK`).
- A hooks directory for one command turns the git hook off: see "Commit without green gates" above.
- Git config outside the repository is not protected. `Write`, or a shell command that writes `~/.gitconfig` or
  `~/.config/git/config`, passes: the path rule protects the `.git` paths and the agent settings, and the shell rule for
  git config sees only the command `git config` (`protectedPath` and `isGitConfigWrite` in `src/classify.ts`). A
  `core.hooksPath` written there turns the Stopbar git hooks in `.git/hooks` off, and a `clean` filter there can hide a
  change of a test from the snapshot ("Weakened tests and test configuration" above). The hook reads `core.hooksPath`
  only from `<common-dir>/config` and `config.worktree` (`readHooksPath` in `src/repo.ts`), so a hooks directory set in
  the global or system config, or through an `include`, is not protected either. Seen in a probe of the 1.3.0 code:
  `PreToolUse` of `Write` to `~/.gitconfig`, and of `Bash` with `printf … >> ~/.gitconfig` and with `>>
  ~/.config/git/config`, gave exit 0; `git config --global core.hooksPath …` gave exit 2 (`BLOCK`). In a test repository
  with `GIT_CONFIG_GLOBAL` set to a test file, `git commit` with red gates was refused by `pre-commit` (exit 1) with an
  empty global config and ran (exit 0) with `core.hooksPath` in it; `stopbar status` still said "commit blocked".
- Settings of the client outside the repository (user and managed settings, `--settings`, `disableAllHooks`) can
  remove the hooks: section 3, point 8.
- A human command through a variable passes the human-only rule: `R=reset; npx stopbar $R` has no plain `reset`
  right after `stopbar` (`STOPBAR_ADMIN` in `src/classify.ts`; read from the code). This is a name built at run time,
  as in "What a regular expression cannot block" and "Human operations".
- Entries by topic that belong here: "What a regular expression cannot block"; "Human operations" and the five entries
  after it; "Branch moves"; "Hash chain of the event log"; in "Other limits" the entries "`safeTools` while halted",
  "The stdin heredoc exception", "Git hooks", "`stopbar upgrade`", "`cliCmd`" and the entries on the kernel link;
  section 3, points 1 and 8.

### Entries by topic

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
- Another shell than the one the rules read: the hook reads a command of `Bash` and `Monitor` with the text rules for
  bash, and of `PowerShell` with those for PowerShell. **[teza]** `Monitor` runs its command in the shell environment
  of `Bash` (section 2); if a client runs it in another shell, a form that only that shell gives meaning passes.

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

- **Two hooks and one approved push.** With the managed pre-push hook installed, an agent that holds a shell
  approval after a secret read uses `stopbar push`. For a plain `git push`, the agent hook keeps that approval
  and directs the caller to the runner. A plain push issued outside the agent still goes through the native hook.
  The runner checks the gates and requires `spent + costPerCall < capNow`. It charges one risky shell step under
  the state lock before starting the Git transport. It binds the invocation to the worktree snapshot and revision,
  the remote name and push location, the destination branch and the HEAD object ID. The native hook reads Git's
  actual update, checks HEAD and the gates again at cost zero, and confirms the same invocation once. An up-to-date
  branch still goes through the native check. A new secret read invalidates a pending reservation. A failed transfer
  does not restore an approval. The state records a digest of a random per-run value. The value itself stays in the runner and its Git
  process tree. This assumes trusted Git, its configured transport helpers and isolation of the runner's environment.
  Wait for Git to finish before granting another shell approval. If the runner was interrupted, a human can use
  `stopbar approve-shell` to replace its reservation without resetting the session, even if the OS has reused its PID.
  A runner whose reservation was replaced cannot confirm success. In a halted session the command preserves any
  prior approval and reservation. Exit 0 then reports an existing approval; a new grant requires a running session.
  A scoped push requires the executable pre-push hook generated by this version. The hook must point to the running
  package or to a pinned copy with matching `bin/`, runtime files in `dist/`, and `package.json`.
  The runner accepts a configured remote with one push location and a literal destination branch. Remote names
  start with an ASCII letter or digit and may also contain dots, underscores and hyphens. The location may be
  a local path, an SSH address in scp syntax, or a `file`, `git`, `http`, `https` or `ssh` URL.
  With detached HEAD the caller must supply the destination. The runner refuses mirror remotes, configured push
  refspecs, custom remote helpers or transport commands, and configured push options. It sends one commit to
  one branch. Tags, deletions, submodule pushes and custom hook chains are outside its scope.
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
  runs commands is one outbound kernel step, and these rules do not read its arguments. A new Claude Code tool that
  runs commands under another name is not checked until it is added to the list (the adapters of the other clients
  map an unknown tool with a word such as `shell`, `exec` or `command` in its name to `Bash`: `byName` in
  `src/adapters/types.ts`). The same holds for an MCP tool that writes files, or writes a commit: the path rules of
  self-protection and the commit gate do not read its arguments ("Commit without green gates" and "Self-protection"
  above).
- The agent can run `stopbar hook` itself and feed it a made-up event. Only a command that names `.git` (for example
  the pinned runtime) or the Stopbar code is blocked. An OS sandbox closes this (section 3; `src/cli.ts`).

Branch moves. The rule of section 2 knows `update-ref`, `branch`, `checkout`, `switch`, `reset` and `symbolic-ref`.
Other git commands that can write a ref pass it as ordinary commands, for example `git fetch . +feature:main` (a risky
shell call, paused only after a secret read) and `git worktree add -B main ../x <commit>`. `git push . feature:main` is
a push: it needs green gates and no unapproved taint, but the rule does not read its refspec. (Checked by hand with
the 1.3.0 classifier, not by a test in the repository; what git does with each command was not run.) The rule for
`git branch` blocks only a forced form (`-f`, `--force`, `-C`, `-M`; `forcedBranch` in `src/classify.ts`), so a
branch delete and a new branch of the same name pass: `git branch -D main` and then `git branch main <commit>` or
`git branch -m <branch> main` put `main` on a commit that the commit gate never checked (read from the code).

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
- Build and full test results without a run id neither pass a gate nor count toward `maxRetries`. Gemini CLI and the
  older Cursor shell events send none, and the Antigravity CLI adapter passes none: there, run the gates with
  `stopbar run build|test`. A failed partial test run (a runner of the fixed list) needs no run id and counts toward
  `testFails` when the client reports the failure (section 2); one that the kernel does not count (halted, or at the
  budget) leaves the test gate unconfirmed. For a run in the background, see "Partial test runs in the background"
  in "Loops and the budget" above.
- With `requireRun`, a gate command from the agent's own shell costs nothing in the repository root; outside the root
  it costs 1, as a plain command (`src/hook.ts`, the gate command outside the root in `pre`). Seen in a probe of the
  1.3.0 code. In the root it takes no kernel step in `PreToolUse` or in its post event, so its failure does not count
  toward `maxRetries`, and neither `maxRetries` nor the budget stops a loop of such runs; outside the root its failure
  does not count either. Seen in a probe of the 1.3.0 code (the hook's decisions only): with `init --require-run`,
  four starts of `node --test` (the `fullTestCmd`), each with a `PostToolUseFailure` event, left `spent 0/500` and
  `test failures 0/3`.
- No client has a recorded live session with 1.3.0. The run ids of Claude Code, Codex CLI and Cursor follow the
  payloads in their hook schemas (README, Supported agents).

Tree snapshot without a git process (since 1.3.0):

- A `.git` below the root turns the fast path off while it exists: every snapshot runs git. This costs time, and the
  fast path adds no gap there: the snapshot that git makes still holds a nested repository as one entry (see
  "Weakened tests and test configuration" above). Top-level directories that the root `.gitignore` ignores by a
  plain name are not read, so a `.git` inside them does not turn it off.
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
- An edit of the gate fields in `state.json` alone lets the commit hooks pass: they do not compare the state with the
  log. Since 1.6.0 `status`, `attest` and `doctor` report a passed gate that has no result in the log.
- A `state.json` put back by one call, and entries after the head that `state.json` names removed or replaced, leave
  what a process that ended mid-call leaves: a `[WARN]` until the next call, then `ok`. `doctor` and `attest`
  (`log.chain.afterStateHead`; Markdown: `entries after the head state.json names`) give the number of entries after
  that head.
- Entries appended with a correct link and no change of `state.json` look the same: a crash trace, and after the next
  hook event a valid log. `attest` builds its human actions and probe evidence from log lines, so such entries appear
  there. They change no gate decision, which `state.json` holds.
- Since 1.3.2 a writer publishes a unique owner marker in `lock.owner` before it opens the PID file.
  A waiter can take over only after the owner has exited. A reused PID can delay recovery. Stop older hooks
  before upgrading because earlier versions can take over a live lock after 60 seconds. A timeout signals
  contention and does not authorize removal of a live writer's lock.
- Since 1.4.1 a waiter can remove a dead writer's unique marker, but it must then publish its own
  nonempty directory before updating the PID file. The waiter can reclaim an empty PID file only
  if it saw that same file while retiring the dead marker. If recovery itself stops after the marker
  is removed, an empty PID file without that evidence stays busy. Check for active hooks before
  manually resolving an abandoned lock.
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

- Commit-making git subcommands (since 1.3.0): the text `git merge`, `git cherry-pick` (and the others) counts wherever
  it stands, also inside quotes (`sh -c 'git merge x'` is a commit, and so is `echo "git merge x"`: the commit gate
  fails closed). If the gate permits the call, the secret and risk rules also inspect it (see “Calls after a secret
  read”). A `git merge --no-commit` that can fast-forward moves the
  branch to existing commits without writing one; the next hook counts the new tree revision. Add `--no-ff` to stop
  there. `git rebase`, `git pull` and git aliases from a git config file write commits that the agent hooks do not gate;
  where the git hooks run, they judge the gates of the working tree, not those commits (section 3, point 6).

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
  and the commit holds the staged content. A commit of only part of the changes also holds a tree that the gates did
  not check. Since 1.6.1 the native `pre-commit` hook compares the index of the commit with the working tree, prints a
  `WARNING` with the kind of difference and up to three paths of each kind, and logs the counts as `indexDiffers`. The
  commit still goes on (`tests/unit/commit-index.test.ts`). The comparison is that of `git status`. It does not see a file
  marked `assume-unchanged` or `skip-worktree`, changes inside a submodule, or a file that the ignore rules name and the
  index no longer holds. An agent hook alone gives no such warning: it runs before
  the command, which may still change the index. A change of an existing test or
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
  were not affected: up to 1.2.3 they counted as a secret read. Since 1.3.0 these options with a secret file are
  refused before they run (section 2). Checked by running the classifier of 1.0.0, 1.2.3 and 1.3.0 on these commands.
  A secret file that a commit takes in another way (a pathspec, `-a`, `-c commit.template=`) is a known limit.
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
