# Protect every worktree in a repository

These commands require Stopbar 1.6.0. Use a reviewed copy of the CLI outside the worktrees you plan to update. Check `stopbar --version` first. Older versions can **write state** when passed an unknown option such as `stopbar upgrade --dry-run`. The batch command starts with `worktrees`.

Each worktree keeps its own configuration, runtime, budget, approvals, gate results and log. The repository can require all worktrees to be initialized. A passing test in one worktree never unlocks a commit in another.

## Require initialization

Keep existing unconditional `git-hook` calls in place. A hook installed by `stopbar init --hooks git` already refuses an uninitialized worktree. The following instructions cover a shared hook manager that also serves repositories without Stopbar.

1. In the shared hook manager, call a trusted Stopbar installation **before any branch that returns success for a missing config**. Preserve all other checks. These are separate examples for POSIX shell hooks. Replace `/opt/tools/stopbar` with the absolute path of your protected launcher. It must work before the new checkout has dependencies.

   ```sh
   # Inside pre-commit
   /opt/tools/stopbar shared-hook pre-commit || exit $?
   ```

   ```sh
   # Inside pre-push, preserving Git's original arguments and input
   /opt/tools/stopbar shared-hook pre-push -- "$@" || exit $?
   ```

   Keep the original ref records available to every pre-push check that needs them. A custom hook does not qualify as the exact managed shim required by `stopbar push`. Keep the managed shim if you use scoped pushes.
2. In a trusted checkout, enable the requirement once per clone. Verify the common setting and the effective location of the hooks.

   ```sh
   git config --local stopbar.required true
   git config --local --get-all stopbar.required
   git rev-parse --git-path hooks
   stopbar worktrees --json
   ```

   The shared entry point reads one boolean from the common config without includes. An invalid or repeated setting blocks the operation. Global, per-worktree and injected values cannot cancel the common setting. Without the requirement, a checkout with no Stopbar state can proceed. A partial installation still blocks. An initialized checkout runs the existing commit or push checks even if the setting is false.
3. Prove the hook actually runs in a disposable clone with the same manager. Add a linked worktree without `init`. Attempt a local commit. Check for the `stopbar init` hint, the failed exit status and an unchanged HEAD. Then have a human initialize that worktree with its real build and full test commands, run both gates and verify a valid commit. Do not initialize over unresolved reviews.

Git decides whether it invokes the hook. The setting alone cannot install a hook, fix an early return in a wrapper or enforce policy against an actor who can bypass Git hooks. Keep the hook manager, common config and trusted CLI under operator control. Repeat the check after changing `core.hooksPath`. See [Git hooks](https://git-scm.com/docs/githooks) and [linked worktrees](https://git-scm.com/docs/git-worktree).

## Inventory and batch upgrade

Pause agents, Git operations and editors that can change the checkouts. Run in a normal operator shell with no overrides for `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR` or `GIT_INDEX_FILE`. An optional `--repo <dir>` names one checkout of this clone. Keep JSON reports private and outside all worktrees. They include local paths.

```sh
stopbar worktrees --json
stopbar worktrees upgrade --dry-run --base-ref main --require-run --json
# Review the proposed changes, then use the same options
stopbar worktrees upgrade --apply --base-ref main --require-run --json
stopbar worktrees --json
```

Omit the two policy options to update only eligible runtimes and migrate eligible 1.2.x states. `--base-ref main` fills a missing base after checking it. It never replaces a different base. `--require-run` only enables the stricter policy. Either policy change expires prior gate passes. Rerun `stopbar run build` and `stopbar run test` in each affected worktree. No automatic approval, reset, budget grant, hook rewrite or installation occurs.

Inventory and preview read the registered worktrees. They do not run the worktree's pinned program or gate commands. `--apply` repeats the checks under each selected worktree's lock. The lock coordinates Stopbar processes only. Each worktree is a separate update. There is no global transaction or reservation between preview and apply. Keep an operator-controlled backup and use the final inventory to verify the result.

### Reading the report

- `required` reports the common setting. `gitHooks.preCommit` and `gitHooks.prePush` record static inspection of the effective hook files. Literal `git-hook` and `shared-hook` calls can be recognized. A conditional wrapper, an unfamiliar absolute command or a complex manager may read `unresolved`. Inspect those manually. Neither a static match nor `required: true` proves enforcement.
- Each row describes the **pre-update** state when readable. Check the pinned version, kernel format, profile, config SHA-256, base ref, `requireRun`, revision, build and test gate records and `testsTainted`. A missing base uses HEAD. `STALE` means the worktree changed. A recorded pass is never authorization to commit. The live hook decides.
- `ready` shows proposed changes. `current` needs no change. `upgraded` records a completed update. `skipped` carries a reason. **Exit 0 may include skipped rows.** Review every one. A write failure yields `error` and exit 2. Stop using the affected checkout, check its runtime and journal, and recover it under operator review before retrying.
- `unapproved-tests` means the saved kernel requires review. `uncounted-tests` covers pending file or index changes. `review-changed` and `new-base-needs-review` require a fresh comparison. An approval from before 1.6.0 also gives `review-changed` while its test changes are uncommitted. Inspect the diff and the protected base manually. Do not use a reset to make a run appear clean.
- Uninitialized, locked, busy, unavailable, filtered or damaged worktrees stay out of the batch. So do inactive or unverifiable pins, newer versions, conflicting or missing bases, active runs and shared state files. Check filters and installation paths separately. A stopped or interrupted run may leave different worktrees on different versions. Reconcile before resuming agents.
