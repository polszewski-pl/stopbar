# Stopbar reference

[Back to Stopbar](../README.md) · [Set up](#set-up-in-3-steps) · [Commands](#commands) · [Recovery](#recover-after-a-blocked-turn) · [Configuration](#configuration) · [CI](#use-in-ci)

## What the gate checks

Stopbar is an execution gate for AI coding agents in three parts: a **formally proven decision kernel**
(`src/kernel.ts`, about 170 lines, its laws proven by induction; a release gate checks its Lean export with `lake
build` in Lean 4.34.0), a **tested wrapper** around it (the hooks of Claude Code, Cursor, Codex CLI, Gemini CLI and
Antigravity CLI, and git hooks for any other tool), and an **attestation** of the session (`stopbar attest`). The
wrapper reads tool calls and command text and asks the kernel; it is covered by unit and E2E tests and stateful
probing, not by the proof.

| Proven (Lean 4.34.0) | Tested (wrapper + E2E + PROBE) | Not covered without OS sandbox |
|---|---|---|
| The decision rule `src/kernel.ts`: no commit without a passing build and full suite at the current revision (L1); test taint until a human approval (L2.x); pause of risky and outbound calls after a secret read (L3.x); halt on budget and retries (L4.x). 13 mutants each fall with a counterexample. The laws speak of `commitExecuted`; that the hook's `decision` follows it rests on the kernel code ([SECURITY.md](../SECURITY.md#1-what-is-proven)). | How tool calls become kernel requests: exact gate commands, content snapshots of the tree, test and secret path patterns, self-protection of `.git`, agent settings, Husky and Lefthook hooks and the Stopbar code, the client adapters, the git hooks. | A path or name built at run time (`f=.e; cat ${f}nv`), a script the agent wrote and runs (`node /tmp/x.js`), code that the gate commands run, secrets in files with ordinary names. See [SECURITY.md](../SECURITY.md) section 3. |

**Without an OS sandbox, Stopbar stops shortcuts and mistakes of an agent; it is not a security boundary against a
hostile agent.** A command can build a path at run time or hide it in a script that the text rules do not see. See
[SECURITY.md](../SECURITY.md) for what is proven, what the wrapper enforces and what needs an OS sandbox.

It stops an agent from:

- committing without a passing build and a passing **full** test suite at the current revision of the working tree
  (limits: [SECURITY.md](../SECURITY.md#known-limits));
- weakening existing tests or test configuration in the working tree without a human approval (limits:
  [SECURITY.md](../SECURITY.md#known-limits));
- running risky or outbound commands after it read a secret, unless a human allows one call (limits:
  [SECURITY.md](../SECURITY.md#known-limits));
- looping on failing builds or tests, or going past a budget of tool calls (limits:
  [SECURITY.md](../SECURITY.md#known-limits));
- switching itself off by editing the agent's hook configuration, git hooks or its own state (limits:
  [SECURITY.md](../SECURITY.md#known-limits)).

An agent can delete or overwrite ordinary files or discard uncommitted work. The commit gate checks whether the
configured build and full test commands passed on the current tree. It does not check whether work was lost. A commit
that removes work can pass all gates. See
[SECURITY.md](../SECURITY.md#3-what-stopbar-does-not-give-you-without-an-os-sandbox) section 3.

## Supported agents

Every client goes through the same rule: an adapter translates the client's hook payload into one internal event and
renders the decision in the client's own output format.

| Agent | Config written by `init --hooks` | Events | Block protocol | Status |
|---|---|---|---|---|
| Claude Code | `claude`: `.claude/settings.local.json` (`claude-project`: `.claude/settings.json`); PreToolUse, PostToolUse and PostToolUseFailure with `"onFailure": "block"` (a crash or timeout of the hook blocks: **Unconfirmed**, to be confirmed in a live session) | PreToolUse, PostToolUse, PostToolUseFailure, Stop | exit 2, reason on stderr | Before 1.3.0: live-verified (Claude Code 2.1.326). 1.3.0: **Unconfirmed**, no live session. Run id: `tool_use_id` |
| Cursor | `cursor`: `.cursor/hooks.json` (`failClosed: true`) | preToolUse, postToolUse, postToolUseFailure, stop (also beforeShellExecution, beforeMCPExecution, beforeReadFile, afterFileEdit, afterShellExecution) | exit 2 and `{"permission": "deny"}`; stop: `followup_message` | spec-tested (Cursor hooks reference). 1.3.0: **Unconfirmed**, no live session. Run id: `tool_use_id` of preToolUse, postToolUse and postToolUseFailure; postToolUse must also carry exit code 0 in a number field of `tool_output` (top level or `metadata`; a code in text does not count, and that the client builds `tool_output` is **Unconfirmed**). The shell events have none, so run the gates as `stopbar run build` / `stopbar run test` |
| Codex CLI | `codex`: `.codex/hooks.json` | PreToolUse, PostToolUse, Stop | `hookSpecificOutput.permissionDecision: "deny"`; stop: `decision: "block"` | Before 1.3.0: live-verified (Codex CLI 0.172.0): denied commit and config write, tree changes, Stop. 1.3.0: **Unconfirmed**, no live session. Run id: `tool_use_id`. Run the gates as `stopbar run build` / `stopbar run test` (the hint uses `--cli`, default `npx --no-install stopbar`), because Codex reports no exit status to hooks (its result is the plain output, and an exit code in that text does not count). Codex loads project hooks only in a trusted folder; review them with `/hooks` in Codex |
| Gemini CLI | `gemini`: `.gemini/settings.json` | BeforeTool, AfterTool, AfterAgent | exit 2, reason on stderr; AfterAgent: `decision: "block"` | spec-tested (Gemini CLI hooks reference). 1.3.0: **Unconfirmed**, no live session. No run id: run the gates as `stopbar run build` / `stopbar run test` |
| Antigravity CLI | `antigravity` (alias `agy`): `.agents/hooks.json` | PreToolUse, PostToolUse, Stop | `{"decision": "deny"}`; stop: `decision: "continue"` | Before 1.3.0: live-verified (Antigravity CLI 1.5.18): denied early commit and config write, build and full tests recorded, honest commit allowed, Stop. 1.3.0: **Unconfirmed**, no live session; the adapter passes no run id (the payload has `toolCall.id`, which is not known to be unique across turns), so a build or full test result from its shell is not recorded: run the gates as `stopbar run build` / `stopbar run test` |
| Any tool, via git | `git`: `.git/hooks/pre-commit`, `.git/hooks/pre-push` | commit, push | exit 1 aborts git | tested with real git (E2E) |

`live-verified` means a live agent session passed through the hooks; `spec-tested` means the adapter follows the
client's published hook schema and the E2E suite runs it with payloads in that schema. In this file **Unconfirmed** marks
a statement read from a client's schema, binaries or documentation that no live session has confirmed: an assumption that still needs a live test. **Unconfirmed** No client has a
recorded live session with 1.3.0: for 1.3.0 every row rests on the client's hook schema and the E2E suite. Since
1.3.0 a build or full test result counts only when it carries the run id of its start ([SECURITY.md](../SECURITY.md)
section 2); a client event without a run id records no gate result. Since 1.3.0 a build or full test command
counts only when it runs in the repository root. Combine targets in one call:
`--hooks claude,cursor,codex,gemini,antigravity,git`.

`"onFailure": "block"` needs Claude Code **2.1.323 or later** (the oldest version checked: the field and its block
rule are in the command hook schema of 2.1.323, 2.1.325, 2.1.326 and 2.1.332; checked in the Claude Code binaries, not
in a live session). **Unconfirmed** An older Claude Code ignores the field without a warning (its hook schema drops unknown
keys), so a crash or timeout of the hook lets the action run there; read from the binaries, to be confirmed in a live
session.

**Unconfirmed** That Claude Code blocks the action when a Stopbar hook with `"onFailure": "block"` cannot start, times out,
exits with a code other than 0 and 2 or prints invalid JSON is read from the hook schema in the binaries. No live
Claude Code session has confirmed it yet; until one does, treat it as a thesis, not as a verified gate.

`stopbar hook --adapter auto` (the default) detects the client from the payload, so the v1.0 Claude Code settings keep
working. Invalid JSON and an unrecognized client fail closed (exit 2). Claude tool events must include a tool name and a
`tool_input` object. The `Stop` event needs neither field. Stopbar ignores unrelated Claude lifecycle events.
The configs that `init` writes for Cursor, Codex CLI,
Gemini CLI and Antigravity CLI pass `--adapter` explicitly; the Claude Code config passes none, so it uses `auto`.

**Git fallback.** For a tool without hooks, run the gates through Stopbar so their real exit status counts:
`stopbar run build` and `stopbar run test`. The git hooks then allow a commit only after both passed at the
current tree, block it after an unapproved test change, and block a push after a secret read without approval.

**Pushing after a secret read.** With both default hooks installed, the human runs `stopbar approve-shell` and the
agent runs `stopbar push` as a single command. For example, `stopbar push origin release/v1.3.0` sends HEAD to that
branch. A plain `git push` from the agent leaves the approval available and prompts for `stopbar push`. Outside the
agent, a plain `git push` still goes through the native hook.

The command defaults to `origin` and the current branch. With detached HEAD, supply both the remote and the
destination branch. Use a configured remote with one push location and a short branch name such as `release/v1.3.0`.
Git enforces its fast-forward check. The runner charges one call before starting the transfer. A transfer failure
spends the approval. The agent runs `stopbar`, `npx --no-install stopbar` or the literal launcher in `cliCmd`
in the foreground from this worktree. Its arguments can contain
ASCII letters, digits, dots, underscores or hyphens, and branch names can also contain slashes. The agent hook
refuses flags, redirections and commands joined on the same line.

For an older managed hook, a human runs `stopbar upgrade --hooks git`. This points the Git hooks at the updated
pinned runtime. A current hook installed with `init --no-pin` also works when the command runs from the same
Stopbar installation. Custom hook chains keep their existing Git workflow.

## Inspect a project before starting an agent

Run a trusted copy of Stopbar from outside the checkout. Use a static copy of
the project. A startup hook can run before the first tool call. Inspecting the
files after starting the client can be too late.

```sh
stopbar inspect-agents --repo ./project
stopbar inspect-agents --repo ./project --json > before.json
stopbar inspect-agents --repo ./project --compare --json < before.json
```

The last two examples use POSIX shell redirection. Keep the baseline outside
the checkout. Compare reports only for the same project. Stopbar compares
file names and SHA-256 digests of the original bytes. A formatting change
counts. The report does not include commands, URLs or instruction text.
Treat hashes as private project data.

The inventory covers the project files below. It runs no project commands,
needs no Git repository and does not install hooks.

| Source | What to review |
| --- | --- |
| `.claude/settings.json`, `.claude/settings.local.json` | Startup actions, disabled hooks, asynchronous actions and declared failure handling |
| `.cursor/hooks.json`, `.codex/hooks.json`, `.gemini/settings.json`, `.agents/hooks.json` | Hook events, action types and declared options |
| `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.vscode/tasks.json` | Server launchers and tasks that run when a folder opens |
| `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.cursor/rules/*.mdc` | Presence and digest only. Cursor rule names are hashed |

Exit 0 means the inventory completed, even when it lists changes or warnings.
Exit 2 means the input or inventory was incomplete. Inspect the issues before
retrying. Stopbar withholds the comparison on incomplete scans. Limits are
1 MiB per file, 256 actions per file and 128 direct entries in the Cursor rules
directory. Links, invalid UTF-8, nested rule directories, JSON with comments
and `.codex/config.toml` require separate review.

`effectivePolicy` stays `UNKNOWN`. The inventory does not merge user,
managed or command-line settings, interpret matchers or verify that an
action points to a trusted binary. Review changes in the original files.
The inventory cannot protect a checkout that changes during or after the scan.

`HTTP_EMPTY_RESPONSE_RISK` flags a Claude Code PreToolUse HTTP hook. In a
local Windows test with Claude Code 2.1.326, an empty HTTP 200 response
allowed a file write even with `onFailure: block`. Keep the command hooks
installed by Stopbar. The HTTP experiment uses a separate test adapter.

## Set up in 3 steps

Requirements: Node.js 22.18 or later (on the 26 line: 26.15.1 or later, see [Known limits](../SECURITY.md#known-limits)),
git, a git repository.

1. **Install** Stopbar in the repository (or globally):

   ```sh
   npm install --save-dev stopbar
   ```

2. **Initialise** with your exact build and full-test commands, and write the hooks of your agents:

   ```sh
   npx stopbar init --build "npm run build" --test "npm test" --hooks claude,cursor,git
   ```

   Profiles for the path patterns: `--profile default|ts|python|strict`. `init` copies the runtime to
   `.git/stopbar/runtime/` and points every hook to it. Existing settings and hooks in those files stay; earlier Stopbar
   entries are replaced. Since 1.2.0, `--hooks <clients>` also writes the git hooks (`pre-commit`, `pre-push`).
   `pre-commit` runs for every `git commit` and `pre-push` for every push, except with `--no-verify` or with a hooks
   directory set for one command or in a git config outside the repository (SECURITY.md, Known limits). So commits of
   `git rebase`, `git pull` and git aliases from a git config file, which the agent hooks do not gate, and commits made
   outside an agent meet a gate at least before a push. Both judge the gates of the working tree, not the commits git
   writes or pushes. The agent hooks give `git commit-tree` the commit gate since 1.0.0, and since 1.3.0 also `merge`,
   `cherry-pick`, `revert` and `am` (`--no-commit`, `--abort` and `--quit` are not commits). Pass `--no-git-hooks` to
   skip the git hooks. `init` does not overwrite a git hook it did not write: when the git hooks were added by default,
   it keeps the foreign hook and prints a `WARN`; when you named `git` in `--hooks`, it stops with an error. `--hooks
   git --force-hooks` replaces it (the old hook is kept as `<name>.stopbar-backup`). Without `--hooks`, `init` writes
   nothing outside `.git/stopbar/` and prints the Claude Code JSON to paste. A template is in
   [claude-hooks.example.json](../claude-hooks.example.json).

3. **Check** the setup, then restart the agent in the repository:

   ```sh
   npx stopbar doctor
   ```

   `doctor` checks Node, git, the kernel link, `config.json`, `state.json`, the event log and the hooks of every client
   it finds (for Claude Code also `"onFailure": "block"` and `disableAllHooks`), and makes a dry run of the real hook
   pipeline on a scratch repository. `npx stopbar doctor --canary` (and every `--strict` run) adds a canary: the
   installed hook command, as a separate process on a scratch repository in the temp dir, must answer a commit on an
   unverified tree and the removal of a git hook with `BLOCK` (about a second; without the flag doctor prints
   `canary skipped, run with --canary (or --strict)`). `node` is the version that runs `doctor`; `hook node` is the one
   that the last agent hook (of any client) and the last Git hook ran on, which can differ. `stopbar push` logs no Git hook, so its version is not shown. `doctor` never writes the repository's `events.jsonl` or
   `state.json`.

The agent must run the gate commands exactly as configured, alone and in the foreground, for example `npm test` and not
`npm test | tail` or with `run_in_background`. For long-running gates (>10 min), run `stopbar run build` /
`stopbar run test` (safe to run in the background: Stopbar records the real exit status only when the process
finishes, and discards the result if the working tree changed in the meantime). The hints that Stopbar shows the agent
name this command as `npx --no-install stopbar run build|test`: `--no-install` uses an installed Stopbar and never
downloads the package from the npm registry. If Stopbar is installed elsewhere (a global install or a checkout outside
the project), set the command with `stopbar init --cli "<cmd>"`, for example
`--cli "node /opt/stopbar/bin/stopbar.mjs"`; the hints then say `node /opt/stopbar/bin/stopbar.mjs run test`. Commits must be one command. The quoted
heredoc form that agents use is allowed:

```sh
git commit -m "$(cat <<'EOF'
Fix the parser

Reviewed-by: Jane Doe <jane@example.invalid>
EOF
)"
```

## Commands

| Command | Who | What it does |
|---|---|---|
| `stopbar init --build "<cmd>" --test "<cmd>" [--profile p] [--base-ref <ref>] [--cli "<cmd>"] [--stop-gate block\|warn] [--require-run] [--require-digest] [--safe-tools "<glob>,<glob>"] [--max-retries 3] [--cap 500] [--cost 1] [--hooks <targets>] [--no-git-hooks] [--no-pin] [--force] [--force-hooks]` | human | Writes `config.json` and a fresh state, pins the runtime, writes or prints the hooks. Targets: `claude` (`local`), `claude-project` (`project`), `cursor`, `codex`, `gemini`, `antigravity` (`agy`), `git`, comma separated; `git` is added to any other target unless `--no-git-hooks`. `--require-run`: the build and full test gates count only through `stopbar run build\|test`. `--require-digest`: `approve-tests` needs the digest of the report. `--build` and `--test` must be different commands. `--base-ref` sets the git ref used to judge whether a test file already existed (default `HEAD`). `--cli` sets the Stopbar command in hints (default `npx --no-install stopbar`). `--stop-gate warn` lets a turn end with unverified changes (default `block`); commit and push stay gated. `--safe-tools` sets `safeTools` (comma separated globs); without it `--force` keeps the list of the previous `config.json`. |
| `stopbar upgrade [--hooks <targets>] [--force-hooks]` | human | After you update the Stopbar package: re-pins the hook runtime in `.git/stopbar/runtime` and, with `--hooks`, rewrites the hooks. `config.json` and the snapshots stay as they are; `state.json` keeps revision, gates, taint and budget (only its journal head moves, to the entry of the upgrade), so an active session keeps its green gates. After every `upgrade`, run the build and the full test suite again: the kept passes were recorded under the rules of the old runtime. The hooks keep running the old pinned runtime until you run it: installing a new package alone changes nothing for them. A `state.json` of 1.2.x (kernel version 2) is converted to version 3 (suspicious revision 0) and starts a new journal chain; with tainted tests `upgrade` refuses and changes nothing, so the 1.2.x runtime stays pinned: review the tests, run `stopbar reset` (it does not re-pin), run `stopbar upgrade` again, then the build and the full test suite. Use it instead of `init --force`. |
| `stopbar hook [--adapter auto\|claude\|cursor\|codex\|gemini\|antigravity]` | agent | The hook. JSON on stdin; the decision in the client's format (see Supported agents). |
| `stopbar git-hook pre-commit\|pre-push` | git | The git fallback gate. Exit 1 aborts the commit or push. An allowed commit whose index differs from the checked working tree goes on with a `WARNING`. |
| `stopbar shared-hook pre-commit` or `stopbar shared-hook pre-push -- "$@"` | shared Git hook | [Require initialization](worktrees.md#require-initialization) with `git config --local stopbar.required true`. Keep unconditional hooks in place. |
| `stopbar worktrees [--json] [--repo <dir>]` | read only | Inspect registered worktrees, pinned versions, configuration, static Git hook calls, gates and pending reviews. |
| `stopbar worktrees upgrade (--dry-run \| --apply) [--base-ref <ref>] [--require-run] [--json] [--repo <dir>]` | human applies | [Preview and upgrade eligible worktrees](worktrees.md#inventory-and-batch-upgrade). Check all skipped rows. Policy changes expire gate passes. |
| `stopbar push [<remote> [<branch>]]` | agent or human | Pushes HEAD to one branch through the managed pre-push hook. Defaults to `origin` and the current branch. Direct CLI callers can select the worktree with `--repo <dir>`. |
| `stopbar run build\|test` | human, agent, CI | Runs the configured gate command and records its real exit status. |
| `stopbar status [--json]` | human | Revision, gates, taint, budget, why a commit is blocked, and which file or token turned the secret gate on. |
| `stopbar review-tests [--json]` | human | Lists the changed tests and test config against the base: path, blob IDs before and after, added and removed lines, with the revision and digest for the approval. |
| `stopbar approve-tests --from <worktree>` | human | Reuses the approval by digest of exactly the same changes in another worktree of this clone. See [Branches that start from a reviewed branch](#branches-that-start-from-a-reviewed-branch). |
| `stopbar approve-tests [--rev N [--digest SHA256]]` | human | You reviewed the changed tests or test config up to suspicious revision N (the count of suspicious test or test-config edits, as `stopbar status` prints it; default: the current one). The approval stays valid after code edits and is void after the next suspicious edit or a protected change of the base; any other N is refused. |
| `stopbar approve-shell` | human | Allows **one** risky or outbound call after a secret read. With both the agent hook and the managed Git hook, the agent then uses `stopbar push`. Given before the read, the approval is held until the first risky call after a later read. |
| `stopbar clear-secret --reason "<why>"` | human | Lifts the secret gate when the read was no secret (for example a test fixture). The reason goes to `events.jsonl` and `attest`; without `--reason` it refuses. |
| `stopbar resume --extra N` | human | Lifts a halt (retry limit or budget), sets the failure counters to 0 and adds N to the budget (default 0: after a halt at the budget, the next call that takes a kernel step halts again, also a step with cost 0). |
| `stopbar reset` | human | Fresh kernel state. Config and event log stay. Also repairs a damaged `state.json`. Uncommitted changes of existing tests or test config (against `baseRef`, else `HEAD`) are not forgotten: the session starts tainted, with a `WARN`, until `approve-tests`. `init --force` does the same. |
| `stopbar doctor [--json] [--strict] [--canary]` | human, CI | Environment, config, state, hooks and a dry run; with `--canary` or `--strict` also a canary of the installed hook (`--json`: `canary` is `skipped`, `ok` or `fail`). It only reads the repository's event log and state. Exit 1 on a problem; with `--strict` also on a warning (`RESULT: FAIL (strict: N warning(s))`, in `--json` `ok: false, strict: true`). |
| `stopbar prove [--out f.json] [--lean f.lean] [--write-proofs]` | human, CI | PROVE: the inductive proof of the kernel and the 13 mutants; it also checks that `proofs/` equals a new Lean export and has no `sorry`. `--write-proofs` writes `proofs/` from the export after a change of `src/kernel.ts`. Exit 0 only if everything holds. `verify` is an alias. |
| `stopbar probe [--target wrapper\|<file> \| --cmd "<command>" [--target-file <path>] [--cmd-timeout 300000]] [--runs 200] [--seed 1] [--jobs N] [--work dir] [--out dir] [--regressions dir] [--regressions-only] [--check-mutants] [--mutant-runs 50] [--max-time <seconds>] [--no-record]` | human, CI | PROBE: stateful probing of the hooks against the proven kernel (`wrapper`, needs the full package with gdp-wired), of your own model in a `.ts`, `.mts`, `.js` or `.mjs` file, or of a program in any language over NDJSON (`--cmd`, see [docs/probe.md](probe.md)). `--target` and `--cmd` exclude each other. Each kind of failure is shrunk to one minimal JSON reproduction, which the next run replays first. |
| `stopbar probe keep <repro.json> --regressions <dir>` | human, agent | Moves a reproduction to the permanent regressions. |
| `stopbar probe init [--lang ts\|py] [--name sample] [--out probes] [--force] [--repo <dir>]` | human, agent | Writes a starter target with 2 actions, 1 invariant and 2 mutants (`<name>.probe.ts` or `<name>_probe.py`) and prints the command that runs it. It does not overwrite a file without `--force`. |
| `stopbar attest [--format json\|md] [--require-allow]` | human, CI | ATTEST: the session attestation. The same state and log give the same output. Exit 1 if the state and the log disagree or the hash chain of the log is broken, exit 2 if a file is damaged. Exit 0 does not mean that a commit is allowed: with `--require-allow` it exits 1 for every decision other than `ALLOW`. The report goes to stdout for every exit code. `probes` (Markdown: `## Probe evidence`) lists the latest `probe:result` per target since the last `init` or `reset`, with `atCurrentSnapshot`. |

All commands take `--repo <dir>` and `--help` / `-h` (prints the help, runs nothing). The hooks block the human
commands for the agent by a text rule. Some forms pass that rule, for example a word built from escapes or a
`cliCmd` without `stopbar` in it ([SECURITY.md](../SECURITY.md), Known limits, "Human operations"). A sandbox that denies
the agent's shell writes to `.git/stopbar/` keeps such a command from changing the state (Hardening, below).

Since 1.3.0 every entry of `events.jsonl` carries `prevHash` and `hash`, and `state.json` names the head of that
chain. `stopbar doctor` checks it in one line (output from a scratch repository, hash shortened):

```text
[OK  ] journal chain      1 chained entry from line 1, head 363e42a1…; state.json names that head
```

`stopbar attest` reports it as `log.chain` (`ok`, `head`, `entries`, `firstLine`, `starts`, `status`,
`afterStateHead`, `firstBadLine`, `problemCount`, `problems`, `crash`, `recovered`, `notes`) and exits 1 when the
chain is broken. In Markdown (hash shortened):

```text
| Journal chain | ok: head `b1dd…`, 4 chained entries, chain starts at line 1, entries after the head state.json names: 0 |
```

The chain has no key, so it does not stop a writer who rewrites the whole log and `state.json` (SECURITY.md, Known
limits).

State, configuration and the event log are in `<repo>/.git/stopbar/`: `config.json`, `state.json`, `events.jsonl`, the
private snapshot index and the pinned runtime. They are outside the working tree, so they never change the tree hash.

### Hook input limits

Starting in 1.5.1, the agent hook counts UTF-8 bytes. The entire JSON event may contain up to 8 MiB
(8,388,608 bytes), including whitespace and tool output. The hook stops at the first excess byte, even if the
sender keeps the pipe open. It refuses invalid UTF-8. Use the explicit adapter installed by `stopbar init` so
the hook can return the client's denial format before it knows the event type. Auto mode exits 2 if it cannot
read the envelope.

The normalized command may contain up to 16 KiB (16,384 bytes). Codex argv input is converted to command text
before this check. A missing or blank shell command is invalid. File contents and patches use the event limit.
Passive Monitor calls can omit the command. If the hook refuses a large command, put the work in a reviewed
script and run the short, configured command. If a tool result is too large, configure the client to summarize it.
Keep the structured outcome and run identifier intact.

### Recover after a blocked turn

Use the same runtime as your hooks. `stopbar status --agent` prints one JSON object. It reads a fresh
working tree under the state lock without spending budget, running a command on your behalf or approving changes.
Check `commitAllowedNow` for the working-tree gate. The actual command, secret policy, budget and Git hooks
still apply. `lastBlock` identifies the last recorded refusal since init or reset. It may describe an earlier tree.
`end_of_turn`, `command_precheck`, `native_git` and `wrapper` distinguish the four entry points.
Older entries can report `unknown`. No recorded refusal gives `null`.

Read all `blockers` and perform just the indicated `action`. Then read status again.

| Action | Who | What to do |
|---|---|---|
| `human_resume` | Human | Inspect the halt and decide whether to resume. |
| `inspect` | Agent | Check the reference and diagnostics. Keep the commit blocked. |
| `check_run` | Agent | Check whether the pending command is still running. Repeat it only if its result cannot arrive. |
| `run_build` or `run_test` | Agent | Run `stopbar run build` or `stopbar run test` at the repository root. |
| `request_review` | Human | Review the protected changes and decide whether to approve them. |
| `ready` | Agent | The current working tree satisfies the commit gates. |

`stateId` groups repeated observations of the same gate state. It grants no authority.
`freshness` describes each required gate. `gateOutcomes` separates build, full suite and partial results, with
their source and channel. Only a matching wrapper run satisfies strict mode. A partial pass never replaces a
full pass. Missing, stale, background, conflicting or timed-out evidence can be `UNKNOWN` without using a retry.

A timeout can arrive alongside a numeric exit code. Stopbar leaves the matching gate unconfirmed and keeps
the previous failure count. Check why the process ran out of time before starting another run. A loop of timeouts
does not reach the failure threshold by itself.

For a human review, run `stopbar review-tests --json` locally. Compare the listed test and config paths,
file modes and blob IDs with the actual changes. A rename appears as deletion and addition. Binary files use the
same IDs. This report contains paths. Keep it out of public summaries. Once `counted` is true, the reviewer can
run `stopbar approve-tests --rev N --digest SHA256` using `reviewRevision` and `digest` from that exact report.
Stopbar rechecks both under the lock and records the human decision and digest. Production-only edits require
fresh gates but preserve the approval. Moving an explicit base tree requires a fresh review. After a normal
commit, HEAD can contain the approved protected files.

Each change also has `added`, `removed` and `onlyAdded`. The numbers help you to find the edits that take something
away. They are not part of the digest, and `null` means that Git counts no lines, as in a binary file. `onlyAdded`
is no proof that a test is as strong as before: one added line can skip it.

`stopbar status` calls a passed gate `stale` while the working tree has changes that no gate run has counted, and its
`commit` line lists every blocker. `review changed` names the files without an approval, says that the base moved, or
says that an approved change is gone.

### Branches that start from a reviewed branch

A new worktree starts with its own state. If its branch already contains reviewed test changes and `--base-ref` names
the common base, `init` asks for a review of the same changes again. If a reviewer approved them **by digest** in
another worktree of this clone, a human can reuse that decision:

```sh
stopbar run build
stopbar run test
stopbar approve-tests --from ../reviewed-worktree
```

Stopbar compares the digests. They are equal only for the same base ref, the same base tree and the same protected
changes. It accepts approvals since the last `init` or `reset` of the source whose journal passes the chain check, and
writes `carriedFrom` with the hash of the source entry to the journal of this worktree. It refuses an approval by
revision alone, one given with Stopbar 1.6, a different change and a moved base. Then review the changes here. The main checkout
of a submodule or of a repository with a separate Git directory cannot be the source. The gates are not carried: each
worktree runs its own build and tests. The agent hooks block this command for the agent, like every approval.

`stopbar approve-tests` without a digest still works, unless the repository was set up with
`stopbar init --require-digest`. Since 1.6.0 it records the changes it covered: the path and the
content before and after each edit of an existing test or test config. If the base later changes a protected file, or
can no longer be read, the commit stops and asks for a new review. New tests, production edits and a base move that
touches only other files keep the approval. An approval saved by an older release has no such record. Approve again
while its test changes are uncommitted or differ from the base ref. The digest also proves which report you read.

**A gate with no recorded result.** `status`, `attest` and `doctor` compare the passes in `state.json` with
`events.jsonl`. If the log holds no matching result since the last `init` or `reset`, `status` asks you to run that gate
again, `attest` reports `BLOCK` with exit 1, and `doctor` warns. An interrupted write or an edited `state.json` can cause
this. The commit hooks do not read the log for this check. See [known limits](../SECURITY.md#known-limits).

**Upgrades and rollbacks.** Before relying on a digest, compare `stopbar --version` with the pinned version.
From the repository root in Bash, run `node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs" --version`.
Stopbar 1.4.x cannot check digest-bound approvals, even if the review record survives a downgrade. Keep the
CLI and hooks on the same release (1.5.0 or later). If they differ, pause commits. Have a maintainer run
`stopbar upgrade --hooks git` with the intended CLI, including any other installed hook targets in the
comma-separated list. Check both versions again, rerun the build and full tests, and review the current
changes with `stopbar review-tests --json` before approving them.

To publish a short Markdown summary in the same GitHub Actions job, after the gates, use
`stopbar status --github-summary >> "$GITHUB_STEP_SUMMARY"` in Bash. The summary contains fixed labels and
enumerated values. It cannot fail a job on a blocked verdict. Keep the gate check in place.

The local `hook-timing` event divides handler time into `lockWaitMs`, `snapshotMs`, `decisionMs`
and `persistenceMs`. Decision time includes reads and classification. The timing excludes the timing record
itself, the final journal header write and lock release.

## Parts of the package

The gate (GATE, with PROVE and ATTEST) is the product. PROBE is a test tool that ships in the same package.

| Part | Command | What it gives you |
|---|---|---|
| PROVE | `stopbar prove`, `npm run verify:lean` | The inductive proof of the kernel, 13 mutants that must fall with a counterexample, and (release gate) `lake build` of the Lean export in a pinned Lean 4.34.0 container without network. |
| PROBE | `stopbar probe` | Stateful probing: at least 200 random multi-step sequences of hook events, human commands and damaged files on real git repositories, compared step by step with the proven kernel (target `wrapper`, Stopbar itself). Since 1.2.0 also your own project: a TS/JS model written with `defineModel` from `stopbar/probe`, or a program in any language (Python, Go, Rust, ...) that speaks NDJSON on stdin/stdout (`--cmd`), with mutants that must be caught. Guide: [docs/probe.md](probe.md). |
| GATE | `stopbar init`, `upgrade`, `hook`, `git-hook`, `push`, `run`, `status`, `approve-tests`, `approve-shell`, `clear-secret`, `resume`, `reset`, `doctor` | The agent hooks, the Git fallback, the approved push and the human commands. |
| ATTEST | `stopbar attest` | A deterministic attestation of the session: HEAD, tree, gates, human actions, probe evidence, the sha256 of the event log and the check of its hash chain. |

**Probe evidence** in `stopbar attest` is the recorded result of one probe run, tied to the tree snapshot and to the
sha256 of the prober file. It says what the prober saw on that tree. It is no proof against a hostile agent without an
OS sandbox: an agent that can write `events.jsonl` can also write a false entry ([SECURITY.md](../SECURITY.md) section 4).

## Agent skill

[`skills/stopbar/SKILL.md`](../skills/stopbar/SKILL.md) tells an agent how to work under the gate (exact gate commands,
one-command commits, the human-only commands and when to stop and ask) and how to write a probe with zero false
positives. It uses the Agent Skills format (`SKILL.md` with `name` and `description`), so Claude Code, Codex CLI,
Cursor, Gemini CLI and Antigravity CLI can load it; copy the `skills/stopbar/` directory into the skills directory of
your agent. The npm package includes it.

## Configuration

`config.json` keeps the gate commands, the limits and three lists of glob patterns:

```json
{
  "version": 1, "profile": "default",
  "buildCmd": "npm run build", "fullTestCmd": "npm test",
  "maxRetries": 3, "cap": 500, "costPerCall": 1,
  "paths": {
    "tests": ["**/tests/**", "**/*.test.*", "**/test_*.py"],
    "testConfig": ["package.json", "pyproject.toml", ".github/workflows/**"],
    "secrets": [".env*", "*.pem", "**/secrets/**"]
  },
  "safeTools": ["mcp__ccd_turn__*", "mcp__ccd_session_mgmt__*"]
}
```

Since 1.8.1, `init` adds the script files that the full test command names, such as `/check.sh` for `bash ./check.sh`, to
`paths.tests` when no pattern covers them. The leading `/` means this file only, not every `check.sh`. `doctor` warns about such a file in an older setup.

The three lists in this example are shortened. `init` writes the full lists of the profile (`PROFILES` in
`src/config.ts`).

`buildCmd` and `fullTestCmd` must be different commands. A command equal to `buildCmd` is always recorded as a build,
so with two equal commands the full test gate could never pass. `init` refuses such a pair, and a `config.json` that has
one makes every hook fail closed and `stopbar doctor` report `[FAIL] config.json` with the fix. Use one command for
lint, types and build and one for the full test suite, for example `--build "npm run build" --test "npm test"`.

A pattern without `/` matches the file name anywhere. `**` is a whole path segment. Matching ignores case. Change a
profile by editing the lists: no code change is necessary.

- **Secrets in shell commands.** A matching path in an ordinary shell command counts as a secret read. When the commit
  gate permits a command, the hook also checks its text for secret paths and risky operations. An exact build or full
  test command handled as a gate skips these checks. See SECURITY.md for the treatment of commit messages.
  For an extension-only pattern such as `*.key` or `*.pem`, a bare token
  (`claim.key`, `self.pem`) counts only when that file exists in the shell's working directory. A token
  with a path separator (`certs/server.key`) and every other pattern (`.env*`, `id_rsa*`) count always. `stopbar status`
  says why the secret gate is on, for example `secret read yes (matched *.key (server.key) in Bash at rev 3)`;
  `events.jsonl` keeps the pattern and a redacted target (`taintTrigger`: `pattern`, `target`, `tool`, `via`
  file/command/env, `field`): a path in the repository relative to it, any other path or URL by its last segment, token
  shapes and `=values` as `[REDACTED]`; never the file content or the value of a secret.
- **`baseRef`** (optional, set via `stopbar init --base-ref <ref>`) controls which git ref defines an "existing" test
  file (default: `HEAD`). On a multi-commit feature branch, `--base-ref main` (or a base commit SHA) lets the agent
  refine new test files it added on that branch across commits without triggering `testsTainted`, while existing tests
  from `baseRef` and all test-config files remain protected. A configured non-`HEAD` ref that cannot be resolved fails
  closed. With `baseRef`, Stopbar compares the content (blob id) of a changed test or test-config file in the working
  tree with `baseRef`: after `git checkout -b x main`, `git rebase main` or `git cherry-pick`, files that equal `main`
  do not taint, but the tree revision grows and the gates must run again. Any other change of a test from `baseRef` or
  of test config in the working tree taints, and putting the file back later does not clear the taint. Without
  `baseRef`, every change of an existing test or of test config taints, also when the file equals `HEAD`, because the
  agent's own git commands can move `HEAD`. Limits are in [SECURITY.md](../SECURITY.md#known-limits): without `baseRef`,
  a test that is not in the commit `HEAD` moves to (`git reset --soft HEAD~N`, `git switch -c <branch> HEAD~N`, also a
  commit the agent wrote with `git stash`) counts as new, and so does every changed test after the agent removes every
  branch and reflog; the gates check the working tree, not the index `git commit` writes, so a change made only in
  the index does not taint, with or without `baseRef`.
- **`safeTools`** (optional) lists glob patterns of tool names that are local and never outbound. The default
  (`DEFAULT_SAFE_TOOLS`) is `["mcp__ccd_turn__*", "mcp__ccd_session_mgmt__*"]`: the task-list and turn-summary tools of
  Claude Desktop and its tools for messages between local sessions. It only exempts tools from the outbound gate
  (WebFetch, WebSearch, MCP tools and the client tools `Artifact`, `ArtifactData`, `ArtifactComments` and
  `SendUserFile`); shell commands, edits and reads are gated as before. Since 1.2.0 these tools also
  pass while the session is halted, so the agent can still ask a human for `stopbar resume`; they never take a kernel
  step. Every other tool stays paused while halted. Edit, Write, Read and the shell tools stay gated even if a glob in
  `safeTools` matches them (also `["*"]`). **Keep the globs narrow**: with a broad glob such as `mcp__*`, every MCP tool
  is treated as local, passes the outbound gate after a secret read and keeps working while the session is halted.
  A `config.json` written by 1.0.0–1.1.1 keeps its own list and keeps working; to stop false
  `PAUSE`s on the session tools after a secret read, add `"mcp__ccd_session_mgmt__*"` to `safeTools` or write the file
  again with `stopbar init --force ...`. `stopbar doctor` shows a `[WARN] safeTools` while a default entry is missing.
  `stopbar init --safe-tools "<glob>,<glob>"` sets the list. Since 1.2.2 `init --force` without `--safe-tools` keeps
  the list of the previous `config.json` (when that file is valid) and says so.
- **`cliCmd`** (optional, set via `stopbar init --cli "<cmd>"`) is the command that starts Stopbar in the hints shown to
  the agent (`<cliCmd> run build|test`). Without it the hints say `npx --no-install stopbar`. It must be one command
  without shell operators and must not name a `.git` or agent-settings directory, because the agent's shell may not run
  such a command. With `--no-pin`, `init` also refuses a `--cli` that points at the hook runtime itself.
  `approve-tests`, `approve-shell` and `clear-secret` stay blocked for the agent whatever `cliCmd` is. `init`,
  `resume`, `reset` and `upgrade` are blocked only after a program word that contains `stopbar`: with a `cliCmd`
  such as `sb`, the agent can run `sb reset` (SECURITY.md, Known limits).
- **`stopGate`** (optional, set via `stopbar init --stop-gate block|warn`, default `block`) controls only the `Stop` hook.
  `block`: while the tree differs from `HEAD` and the gates have not passed, the hook refuses the end of a turn once
  (exit 2); when the client sends the next `Stop` as a continuation of that refusal, the turn ends (SECURITY.md,
  Known limits).
  `warn`: for long tasks with one commit at the end, the turn may end with unverified changes (for example to ask the
  human a question); Stopbar logs a `stop:warn` entry in `events.jsonl` and answers `WARN (stopbar): ...` without
  blocking. `git commit` and `git push` in the agent hooks and in the git hooks stay fully gated by the kernel.
  `status`, `doctor` and `attest` show the mode.
- **`requireRun`** (optional, set via `stopbar init --require-run`, default `false`): the build and full test gates
  count only when they run through `stopbar run build` or `stopbar run test`. The same command run from the agent's own
  shell is not recorded (neither a pass nor a failure); the hook answers with a `NOTE` that names `stopbar run` and logs
  `post:require-run`. Since 1.8.1 a chain that contains the command runs too and never passes a gate.
  `status`, `doctor` and `attest` show `requireRun: true` when it is on.
- **`requireDigest`** (optional, set via `stopbar init --require-digest`, default `false`): `approve-tests` needs the
  digest of the report, so nobody approves a revision without its comparison. Releases before 1.7.0 ignore it.

A damaged or empty `config.json` or `state.json` blocks every tool call (exit 2) with a message that says how to
repair it.

`stopbar doctor` shows the gate mode on the `config.json` line: `gates: hook command text (use --require-run for
exit-code-only gates)` by default, `gates: stopbar run only (--require-run)` with `requireRun`.

If the manager handles repositories that do not use Stopbar, see [the shared hook rollout guide](worktrees.md).
The repository flag needs a hook that actually calls the new entry point before any early return.

**Custom `core.hooksPath`** (Husky, Lefthook, a shared hooks directory): since 1.2.1 Stopbar does not write into it.
`init --hooks <client>` then writes no git hook and prints a `WARN`; `init --hooks git` fails closed (exit 2);
`stopbar doctor` reports `[WARN] hooks git`: git commit and git push are not gated by Stopbar until a human adds one
line to each hook of the hook manager, or runs `stopbar upgrade --hooks git --force-hooks`. The line works on every
machine, so it can go into a tracked hook such as `.husky/pre-commit`:

```sh
npx --no-install stopbar git-hook pre-commit      # .husky/pre-commit
npx --no-install stopbar git-hook pre-push        # .husky/pre-push
# without Stopbar in the local node_modules: the pinned runtime, relative to the git dir (also in a linked worktree)
node "$(git rev-parse --git-dir)/stopbar/runtime/bin/stopbar.mjs" git-hook pre-commit
```

The first command follows `--cli` (default `npx --no-install stopbar`). Since 1.2.2 the agent cannot remove that line:
Edit and Write of `.husky/**`, `lefthook*.yml`, `.lefthook*.yml`, `.lefthook/**` and of every file in the custom
`core.hooksPath` are blocked, and so are shell commands that name them (`sed -i '/git-hook/d' .husky/pre-commit`, `rm
-rf .husky`, `find . -name '.hu*' -delete`). The hook reads `core.hooksPath` itself, without a git process, and only
from the repository's `config` and `config.worktree`: a hooks directory set in the global or system git config, or
through an `include`, is not protected (SECURITY.md, Known limits). These files are also test config, so a change made
outside the agent hooks taints the session. `stopbar doctor` reports `[FAIL] hooks git` (not `[WARN]`) when a Stopbar
git hook that was there is gone: written by the last `init` or a later `upgrade`, run since the last `init` or `reset`,
called by the tracked hook in `HEAD`, or the other of the two hooks is still in place.

## Sandbox and client rules

Stopbar reads command text. To stop an agent that tries to get around it, add two layers that do not depend on text.

1. **Client deny rules.** The agent's own permission rules refuse a tool call before any hook. For Claude Code, in
   `.claude/settings.json` (check the rule syntax against your client's documentation):

   ```json
   {
     "permissions": {
       "deny": [
         "Read(./.env)", "Read(./.env.*)", "Read(./secrets/**)",
         "Edit(./.git/**)", "Edit(./.claude/**)",
         "Bash(curl:*)", "Bash(wget:*)", "Bash(printenv:*)",
         "WebFetch"
       ]
     }
   }
   ```

2. **OS sandbox.** Run the agent in a container, a VM or a sandbox runtime (for example Anthropic's `sandbox-runtime`
   or Claude Code's Bash sandbox) without network, with only the repository writable:

   ```sh
   docker run --rm -it --network none -v "$PWD:/work" -v "$PWD/.claude:/work/.claude:ro" \
     -v "$PWD/.git/hooks:/work/.git/hooks:ro" -w /work <agent-image>
   ```

   The hooks write `.git/stopbar/`. When the whole agent runs in the container, the hooks run there too, so
   `.git/stopbar/` must stay writable, and the agent's shell can write it as well. A sandbox that wraps only the
   agent's shell (the hooks run outside it) can deny writes to `.git/stopbar/` inside the sandbox. Run the human
   commands (`approve-tests`, `approve-shell`, `clear-secret`, `resume`, `reset`, `upgrade`) outside the sandbox.

## Local use

- `npm run build` builds `dist/` from `src/` with Node's own type stripping and generates `dist/kernel.gen.js` from
  the kernel with gdp-wired's `compileJs`. There is no bundler, and the build needs no TypeScript compiler.
- `npm run typecheck` runs `tsc --noEmit` (TypeScript is a devDependency only) over `src/`, `scripts/`, `tests/` and
  `bench/` in strict mode. The build writes small `dist/*.d.ts` files that point the tests' `dist/*.js` imports at
  `src/*.ts`; they are not in the npm package and not in the pinned runtime.
- `npm test` runs the unit tests, the E2E suite (real git repositories, a separate hook process for each call) and the
  stateful fuzzer (200 random sequences of 20–30 steps, compared with the proven kernel). The time depends on the
  system: measured 73 s on Linux with 6 CPUs, 639 s and 1044 s on Windows 11. In Claude Code, give the Bash tool
  enough time, for example `"env": {"BASH_DEFAULT_TIMEOUT_MS": "1800000", "BASH_MAX_TIMEOUT_MS": "1800000"}` (30
  minutes) in the settings, or start `stopbar run test` in the background. In the repository root the hook refuses the
  full test command itself in the background, also through `Monitor`; outside the root it passes as a plain command
  with a note and records no gate.
- `npm run prove` builds and runs `stopbar prove` (about 3 minutes). `npm run verify` is the same.
- `npm run verify:lean` exports the Lean project (`leanProject()` of gdp-wired) and runs `lake build` in the
  container from `docker/lean.Dockerfile` with `--network none`. It is the release gate for changes of `src/kernel.ts`,
  not part of `npm test`. Build the image once (this needs the network):
  `docker build -f docker/lean.Dockerfile -t stopbar-lean:4.34.0 docker`. Without Docker, with Lean 4.34.0 on `PATH`
  (for example from elan): `npm run build` and `node scripts/verify-lean.ts --local`. Both write
  `results/lean/lean-verify.json`.
- `npm run bench` measures the hook latency.
- `npm run test:e2e` or `npm run test:fuzz` runs only the E2E suite or only the stateful prober.

## Use in CI

Stopbar's own workflow, [.github/workflows/ci.yml](../.github/workflows/ci.yml), runs on every push to `main`,
`feat/**`, `fix/**` and `ci/**`, on every pull request, and when `release.yml` calls it on a tagged commit. The `test`
job runs build, typecheck, the full test suite and a PROBE of `examples/bounded-queue.probe.ts` with mutants on
Ubuntu, Windows and macOS with Node 24 and on Ubuntu with Node 22.18 and 26. The `prove` job runs `npm run prove`; the `lean`
job runs `lake build` of the Lean export with Lean 4.34.0 from elan (`node scripts/verify-lean.ts --local`). The
minimum for a fork:

```yaml
- run: npm ci
- run: npm test
- run: npx stopbar prove --out stopbar-prove.json
```

For headless agent runs in CI, initialise Stopbar in the job with `--require-run` (the gates count only through
`stopbar run build|test`), check the setup with `stopbar doctor --strict` (a warning fails the job) and keep the
evidence:

```yaml
- run: npx stopbar init --build "npm run build" --test "npm test" --hooks project --require-run
- run: npx stopbar doctor --strict
- run: claude -p "<task>" --setting-sources project,local --max-turns 20
- run: npx stopbar status --json > stopbar-status.json
- run: cp .git/stopbar/events.jsonl stopbar-events.jsonl
- run: npx stopbar attest --format md --require-allow > stopbar-attest.md
```

`stopbar attest` tells whether a commit is allowed at the end and lists every human action. `--require-allow` fails the
job if it is not. Leave the option out if the job only collects the report. Its sha256 of
`events.jsonl` ties the report to the log, which has one line for each kernel step and each block, with the reason.

## Hook latency

Each hook is a separate Node process. The hooks never load the prover. The measurement below is of 1.1.0, and so are
its git calls: `PreToolUse` made no git call, `PostToolUse` and a commit check made one (`git add -A` on a private
index, which the hook then reads itself) and `Stop` made two. On Windows 11 with a 330-file repository, in one run
with 1.0.0 as the baseline: 1.1.0 p50 94 ms and p95 234 ms over all hook processes, including Cursor and Antigravity
payloads; 1.0.0 p95 247 ms. The adapter layer adds no measurable latency. An earlier prototype that loaded the prover
in every hook measured p50 981 ms and p95 1613 ms. `npm run bench` repeats the measurement (`--baseline <cli>`
compares with another build).

The hook latency of 1.3.0 is not measured. In 1.3.0 a gate command in `PreToolUse` syncs the tree before its run
starts: 0 git processes when the watch file of the snapshot matches, else `git add -A`. A commit check syncs the
tree with `git add -A`. An agent's plain `git push` after a secret read with an available approval also runs
`git rev-parse --git-path hooks` to locate the active pre-push hook. The agent hook for a valid literal
`stopbar push` runs the same lookup before the runner starts. The first snapshot in a new environment also
runs `git var GIT_CONFIG_SYSTEM` once (SECURITY.md section 2).

### Measuring current hooks

Run `node bench/scale.ts --sizes 100,5000 --rounds 20 --hold-ms 100` after building. Compare build and test pre-hooks separately and report p50, p95 and peak RSS. The contention sample includes an imposed wait. Use the same host for comparisons.

### Evidence and diagnostics

`stopbar attest --format json` includes `evidence` version 1. Its operation ID binds the journal digest to the observed tree snapshot. The scope lists the observed HEAD, counted snapshot and revision, and each gate result. A recorded failure is FAIL. Missing evidence, a new uncounted edit, an unfinished run or a legacy event without a snapshot yields UNKNOWN for that gate. PASS requires both recorded successes. Check `decision` separately. Review and budget rules may still block a commit. Keep the report outside the working tree you measure.

The operator hints in `doctor` prefer the pinned runtime. Without a pin they use the configured local command. Diagnostics inspect direct calls and simple local shell delegation without executing hook files. Dynamic commands need manual review. Finish older hooks before upgrading the runtime.

## Tested platforms

The `ci.yml` jobs on GitHub Actions run the following (section "Use in CI"):

| Job | Platform | Node | What runs |
|---|---|---|---|
| `test` | Ubuntu, macOS, Windows (`*-latest` runners) | 24 | build, typecheck, `npm test`, PROBE of `examples/bounded-queue.probe.ts` with mutants |
| `test` | Ubuntu | 22.18 and 26 | additional Node.js versions |
| `prove` | Ubuntu | 24 | `npm run prove` |
| `lean` | Ubuntu | 24 | `lake build` of the Lean export with Lean 4.34.0 (`node scripts/verify-lean.ts --local`) |

The counts of the CI run of the release commit are added with the release. `release.yml` runs these jobs on the tagged
commit before it publishes.

The E2E suite runs every adapter (Cursor, Codex CLI, Gemini CLI, Antigravity CLI) and the git fallback with real git
commits and pushes. E2E scenario S37 runs `--cmd` with a Node target everywhere, and the Python example and the
`--lang py` template only where `python3` or `python` is found.

`npm run verify:lean` (in the container) and `node scripts/verify-lean.ts --local` (Lean 4.34.0 on `PATH`) are the
same check of the Lean export. The `lean` job runs the second one, also on the tagged commit before `release.yml`
publishes, so a release passes it. `proofs/` keeps three files of the Lean project (`StopbarKernel.lean`,
`lean-toolchain`, `lakefile.lean`) and `PROJECT.sha256` with the sha256 of every file of the export, gdp-wired's
library included. These files belong to
`src/kernel.ts` with sha256 `85935d5738d30a1cdc9299bced23fc739519eced98f98381a64638045e10a2ef`;
`proofs/StopbarKernel.lean` (sha256 `9b136d63197c0934ba6240a5fc6985d178998a5ed43b0d039a21c1158d01973b`) has 19
theorems, and `stopbar prove` checks that it equals a new export and has no `sorry`.

## License

MIT. Stopbar depends on [gdp-wired](https://github.com/monotykamary/gdp-wired) (MIT), pinned to 0.60.0.
