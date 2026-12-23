# Stopbar

**Catch the last edit a coding agent made after the tests passed.**

[![CI](https://github.com/polszewski-pl/stopbar/actions/workflows/ci.yml/badge.svg)](https://github.com/polszewski-pl/stopbar/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/stopbar)](https://www.npmjs.com/package/stopbar)
[Try it](#try-a-stale-test-result) · [Set up Codex](#set-up-your-repository) · [Agent hooks](docs/reference.md#supported-agents) · [Security limits](SECURITY.md) · [Releases](https://github.com/polszewski-pl/stopbar/releases)

An agent fixes a bug, runs the suite, then makes one last edit. The green result belongs to the previous code. Stopbar blocks commits and pushes until the required checks pass on the current Git working tree. It tells the agent what to run again and asks a human to review changes to protected tests.

| What happened | `stopbar status --agent` | Who acts next |
| --- | --- | --- |
| The working tree changed | `run_build` | The agent rebuilds. |
| The build passed but only a focused test ran | `run_test` | The agent runs the full suite. |
| Both passed but an existing test changed | `request_review` | A maintainer reviews the diff. |
| All commit checks passed for this tree | `ready` | The agent can try the commit. |

Use it with **Codex CLI**, Claude Code, Cursor, Gemini CLI, Antigravity CLI or just Git. Stopbar runs locally. It needs Git and Node.js 22.18 or newer (26.15.1 or newer on the 26 line).

## Try a stale test result

Use Bash or Git Bash. Start in a fresh temporary directory and stop if any setup step fails. This creates one local commit and installs Git hooks only in the demo repository.

```bash
work=$(mktemp -d) && git init "$work/stopbar-demo" && cd "$work/stopbar-demo"
npm init -y
echo node_modules/ > .gitignore
npm install --save-dev stopbar@1.8.0
echo 'module.exports = 42' > answer.cjs
echo "require('node:assert/strict').equal(require('./answer.cjs'), 42)" > answer.test.cjs
git add .gitignore package*.json answer*.cjs
git -c user.name=Demo -c user.email=demo@example.org commit -m "Start demo"
npx stopbar init --build "node --check answer.cjs" \
  --test "node --test answer.test.cjs" --require-run --hooks git
```

To try Codex in the demo, use `--hooks codex,git` in place of `--hooks git` during setup. Review `.codex/hooks.json` before trusting the hooks. Then check the decision before and after the build and test.

```bash
npx stopbar status --agent
npx stopbar run build
npx stopbar run test
npx stopbar status --agent
```

The first report asks for `run_build`. The second shows `"action":"ready"` and `"commitAllowedNow":true`. Now change the answer without touching the test.

```bash
echo 'module.exports = 43' > answer.cjs
npx stopbar status --agent
npx stopbar git-hook pre-commit
```

The report goes back to `run_build`. The same check Git runs before a commit exits **1**. That refusal is the expected result. The demo never pushes anything.

## Set up your repository

Start in a trusted checkout. Replace the two npm commands below with your actual build and **full** test commands. Check existing hooks first. This example installs Codex hooks and Git's pre-commit and pre-push hooks.

```sh
npm install --save-dev stopbar@1.8.0
npx stopbar init --hooks codex,git --require-run --build "npm run build" --test "npm test"
npx stopbar doctor --canary
```

Restart Codex in the trusted project and inspect `/hooks`. Use `--hooks git` for Git alone. Stopbar pins a runtime under `.git/stopbar/`. The canary tests the installed hook in a scratch repository. [Other clients, existing hooks and worktrees](docs/reference.md#supported-agents).

**Managing several worktrees?** [The 1.6.0 rollout guide](docs/worktrees.md) shows how to require initialization in a shared Git hook, preview configuration changes and skip worktrees awaiting test review. These commands require the new CLI.

With `--require-run`, use `npx stopbar run build` and `npx stopbar run test`. This lets Stopbar record actual exit codes. A line of terminal output saying “passed” cannot satisfy a gate.

### When a test changes

1. Ask the agent to read `npx stopbar status --agent` and follow the reported `action`. At `request_review`, the agent stops.
2. As the reviewer, inspect the Git diff and run `npx stopbar review-tests --json` locally. Compare the listed files with the changes you intended. Keep private paths out of public reports.
3. If you accept the changes and `counted` is true, use `npx stopbar approve-tests --rev N --digest SHA256`. Replace both placeholders with `reviewRevision` and `digest` from that report. Check status again.
4. Did you approve the same changes in another worktree of this clone? Run `npx stopbar approve-tests --from <worktree>` here instead. [When it applies](docs/reference.md#branches-that-start-from-a-reviewed-branch).

[All recovery actions](docs/reference.md#recover-after-a-blocked-turn) · [Instructions for agents](skills/stopbar/SKILL.md) · [GitHub Actions summaries](docs/reference.md#use-in-ci)

## What a maintainer can verify

- **A stale result cannot satisfy the commit rule.** Read the [decision kernel](src/kernel.ts), its [Lean model](proofs/StopbarKernel.lean) and the [scope of the proof](SECURITY.md#1-what-is-proven).
- **Review what actually ran.** `npx stopbar attest --format json` reports the snapshot, gate outcomes and event log digest. [Recovery tests](tests/unit/gate-recovery.test.ts) and [test review cases](tests/unit/review-native.test.ts) exercise the wrapper.
- **Reproduce a failure.** [PROBE](docs/probe.md) compares sequences of actions with a reference model. The [1.6.0 release checks](https://github.com/polszewski-pl/stopbar/actions/runs/51107986840) include Linux, macOS, Windows and Lean.

**Keep server-side CI and branch protection.** The hooks check the working tree, which can differ from the staged diff or the commits being pushed. The Git `pre-commit` hook warns when a commit differs, but does not stop it. Passing tests cannot tell you whether useful work was deleted. A hostile process with write access can bypass local controls. See [sandboxing](docs/reference.md#sandbox-and-client-rules) and [known limits](SECURITY.md#known-limits).

## Help improve Stopbar

[PR #9](https://github.com/polszewski-pl/stopbar/pull/9) shows how a timing test failed on Linux and [how the fix tied each delay to the right file operation](https://github.com/polszewski-pl/stopbar/commit/e7e17baf3588d29046f28e21ed147dc284b2d810).

Did a commit pass too early or stay blocked too long?

[Open an issue](https://github.com/polszewski-pl/stopbar/issues/new) with a minimal example. Include your OS, Node and client versions. Show the action you expected and the one Stopbar reported.

Remove private paths and payloads. [Report vulnerabilities privately](SECURITY.md#reporting-a-vulnerability).

[Command reference](docs/reference.md#commands) · [Configuration](docs/reference.md#configuration) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

For a different problem, see [Certal](https://github.com/polszewski-pl/certal). Its [Git receiver](https://github.com/polszewski-pl/certal/tree/main/tools/examples/git-receiver) checks Stopbar evidence against a proposed commit and advances a branch only if the expected base still matches.
