# Mapping of the gate test cases (stage 3T)

The cases of `tests/unit/gate-persist*.test.ts` (one file per revision of 1.3.0) now live in files by behaviour. Every case
keeps its name; the table gives its old and its new file (218 cases, generated from the TAP output of a run before and
after the split). The case code moved section by section without a change; the helpers of each old file are one kit in
`tests/unit/gate-helpers.ts`.

## What changed besides the place

| What | Where | Change |
| --- | --- | --- |
| CLI reads of the gate cases | `gate-helpers.ts`: `cli` of every kit, used by `fresh`, `decideCli`, `restart`, `kern`, `again`, `resume`, `reset`, Stop and the codex adapter calls | `stopbar <args>` runs in this process (`cliInProcess`: the same command functions as `src/cli.ts`, the same stdout/stderr split and exit code, an exception as exit 2 with its FAIL-CLOSED message) instead of a new process. Each call reads state.json and events.jsonl again from disk; the product keeps no state in memory between calls. The assertions on these reads are unchanged. `tests/unit/cli-contract.test.ts` compares `cliInProcess` with the real process on every surface, allowed and refused. |
| Diagnostic lines | the cases | `T?.diagnostic(...)` → `diag(...)`, `T = t` → `setT(t)` (the TestContext lives in the kit). Output only, no assertion. |
| Directory names | `gate-persist.test.ts` case 4 (`mark-${n}`), `gate-persist-rev3.test.ts` (`rec-${n}-${cmd}`) | `n` → `repoCount()` (the repository counter lives in the kit). |
| Comments | kits and cases | "by a new process" → "through the CLI in this process" where the read moved into this process. |
| Directories | every gate file | one `mkdtemp` in `os.tmpdir()` per file (`tempDir`), removed after the file (`removeDir`), instead of `.e2e-tmp/unit-gate-persist*`. |
| E2E S37 `probe init --name ../evil` | `tests/e2e.ts` | `!existsSync(join(TMP, 'evil.probe.ts'))` → `!existsSync(join(dirname(idir), 'evil.probe.ts'))`: the same directory (the parent of `--out`), which is now a mkdtemp under `.test-out/` (P3) instead of `TMP`. |
| E2E S40 repository `s40-default-git-hooks` | `tests/e2e.ts` (was line 1536, now 1595–1596) | `setupRepo('s40-default-git-hooks')` in `TMP` → `setupRepo(..., PKG_TMP)` in a mkdtemp under `.test-out/` (P3), removed in `finally`. The check "doctor from the pinned runtime has no false [WARN] kernel link while gdp-wired resolves" needs gdp-wired to resolve from the repository, as it did under `.e2e-tmp` inside the package; in `os.tmpdir()` the WARN would be true, not false. The checks are unchanged. |
| J build / J test (#2), stage 3A2 (O-26) | `gate-counters.test.ts` | renamed from "… a repeated event and a superseded run are neither" to "… are not counted, each call pays its cost": a repeated event of a counted result and the result of a superseded run pay the cost of a call (`spent` +1 each), as an unmatched result does; the failure counters are unchanged. |

## New cases

| Case | File | Why |
| --- | --- | --- |
| H build / H test, fault in the interrupt entry: an interrupted retry of an unconfirmed gate closes its run on disk before the log, so a late pass of that run confirms nothing | gate-durability.test.ts | kills W02 (state written after the log entries) |
| self-protection: a quote escaped in a double-quoted text that a shell reads again (eval, bash -c) hides no human-only command | classify.test.ts | kills W15 |
| CLI contract: 4 cases (status, attest, git-hook, PreToolUse, Stop, codex, bad input, resume, reset; PostToolUse and PostToolUseFailure with and without a run id, also delivered again) | cli-contract.test.ts | the real process for the CLI surfaces the gate cases read in this process |
| withLock, a hook process killed between the state write and its log entry, atomicWrite retry: 3 cases | lock-crash-rename.test.ts | the real process for the dead lock owner, the crash between state and log, the rename retry on Windows |
| E2E: group k (…) ran all its scenarios | tests/e2e.ts | one check per scenario group of the parallel run |
| E2E: group k: exit code … is that of its result | tests/e2e.ts | one check per group process: an error after it wrote group-k.json is no pass |
| kernel: for COMMIT, decision ALLOW holds exactly when commitExecuted; no other op executes a commit | kernel-v3.test.ts | the laws L1 and L2.1 speak of commitExecuted, the hooks act on decision: every sequence of up to 4 steps from a set of 16 requests (two parameter sets) and 2000 random sequences of 12 steps from a fixed seed |
| budget: a secret read (Read file_path) that the kernel does not record is refused, and logged | kernel-v3-wiring.test.ts | kills W22 (a secret read at the budget reaches the client unrecorded) |
| codex: a full test run outside the repository root passes no gate, with or without a run id and a directory in the post event | adapter-ids.test.ts | kills W23 (a gate command counts whatever directory it runs in) |
| a test weakened while HEAD has no commit but the repository has one taints; in a repository without a commit a test file stays new | repo-snapshot-hook.test.ts | kills W24 (with HEAD without a commit every changed test is new) |
| budget: a failed partial test run that the kernel does not count leaves the test gate unconfirmed, so the earlier full pass allows no commit | kernel-v3-wiring.test.ts | kills W25 (a failed partial run at the budget leaves the full pass in place) |
| codex: a full test run in the repository root passes the gate; a failure outside the root then counts nothing | adapter-ids.test.ts | kills W26 (the run id of a gate command outside the root is not closed, so its result without the directory leaves the gate unconfirmed); 31 wrapper mutants in all (W01–W31) |
| HEAD without a commit and a failing `git rev-list` (a broken ref): the history counts as existing, so a new test file is suspicious | repo-snapshot-hook.test.ts | kills W27 (a failing `git rev-list` counts as no history) |
| Monitor: git commit with red gates is refused as through Bash, also with --no-verify | monitor-tool.test.ts | kills W28 (Monitor is no shell tool, so its command passes PreToolUse without any rule) |
| Monitor: the build or full test command is refused as a background gate command, opens no run, and its post events (with or without a run id) pass and fail no gate | monitor-tool.test.ts | kills W29 (a Monitor command does not count as a background run, so its gate command opens a run that its post event passes) |
| Monitor: 7 more cases (a human-only command, a command that names .git, secret read, outbound after a secret read, budget, safeTools while halted, tree change in a post event) | monitor-tool.test.ts | the rules of Bash with run_in_background for Monitor, each with a Bash control; on mutant W28 each of the five effects (commit, human-only command, .git, secret read, outbound) fails in its own test |
| Monitor: while halted an id-less gate command adds no awaited id-less report (runs.anon); Bash does (control) | monitor-tool.test.ts | a guard of W29 (the background rule for Monitor), not a test that fails on the code before 1.3.0: there Monitor is no shell tool and adds no awaited report either |
| Monitor with the ws source is an outbound call: after a secret read it pauses as WebFetch, approve-shell lets one call through, and it pays the cost of a call | monitor-tool.test.ts | kills W30 (Monitor with ws or with an empty command is no outbound call); a WebFetch control |
| Monitor without a ws source and without a command (no field, null, an empty or a blank string) is taken as an outbound call | monitor-tool.test.ts | the command text is read as for Bash (String(command ?? '') is blank), and an empty command of Monitor is an outbound call; a WebFetch control |
| Monitor with a command that is not a string gets the shell rules as Bash, and with a ws source it is refused | monitor-tool.test.ts | a command that is not a string and whose text is not blank: `['git commit --no-verify -qam x']` refused with the message of Bash (control), `['cat .env']` records the secret read; `['ls']` and `7` with ws refused |
| Monitor with a non-empty command and a ws source is refused before any kernel step | monitor-tool.test.ts | no cost, the approve-shell token kept, no secret read recorded, a commit refused, a BLOCK entry in the event log; each with a control without ws |
| Monitor: a post event with the run id of a run that Bash opened passes no gate; a failure event counts as for Bash in the background | monitor-tool.test.ts | kills W31 (the post side does not take Monitor as a background call); the failure event is a characterization |

## Cases

| Old file | Case | New file |
| --- | --- | --- |
| gate-persist.test.ts | case 1: a failed full test run after a pass, then the tree sync fails: red, testFails + 1, commit refused | gate-durability.test.ts |
| gate-persist.test.ts | case 1: a failed build after a pass, then the tree sync fails: red, buildFails + 1, commit refused | gate-durability.test.ts |
| gate-persist.test.ts | case 1: each failed run with a later fault counts once toward maxRetries and halts at the limit | gate-durability.test.ts |
| gate-persist.test.ts | case 1: `stopbar run test` exits 1 and the tree sync after it fails: recorded as a failure, CLI keeps exit 1 | gate-durability.test.ts |
| gate-persist.test.ts | case 2: the write of a failed result fails: the run stays unconfirmed after a restart, the old pass allows nothing | gate-durability.test.ts |
| gate-persist.test.ts | case 2: the write of a passing result fails: unconfirmed, the older pass of the same tree allows nothing | gate-durability.test.ts |
| gate-persist.test.ts | case 2: Stop sees the unconfirmed run (stopGate block refuses, stopGate warn warns) | gate-durability.test.ts |
| gate-persist.test.ts | case 2: `stopbar run test` whose result cannot be saved: CLI exit 2, "not saved", unconfirmed, commit refused | gate-durability.test.ts |
| gate-persist.test.ts | case 2: the start of a run cannot be saved: PreToolUse refuses the gate command, `stopbar run` does not start it | gate-durability.test.ts |
| gate-persist.test.ts | case 3: only the hook-timing entry fails after the result was saved: the result stands, CLI says so apart | gate-durability.test.ts |
| gate-persist.test.ts | case 3: a client post event whose hook-timing entry fails keeps the saved failure | gate-durability.test.ts |
| gate-persist.test.ts | case 4: an older result never closes a newer run; a passing re-run restores the normal path | gate-attribution-runs.test.ts |
| gate-persist.test.ts | case 4: `stopbar run test` started before a newer run of the agent: its pass is not recorded; a re-run passes | gate-attribution-runs.test.ts |
| gate-persist.test.ts | case 4: after an unsaved result a passing `stopbar run` of the current tree restores the normal path | gate-attribution-runs.test.ts |
| gate-persist.test.ts | kept: a user interrupt closes the run without a result; the pass of the same tree stands | gate-attribution-runs.test.ts |
| gate-persist.test.ts | kept: requireRun: a gate command from the agent shell starts no run and changes nothing | gate-attribution-runs.test.ts |
| gate-persist.test.ts | kept: a run whose tree changed meanwhile records nothing and leaves no open run at the new revision | gate-attribution-runs.test.ts |
| gate-persist.test.ts | state format: a v2 state.json of 1.2.x (no runs) reads; a damaged runs field fails closed | gate-attribution-runs.test.ts |
| gate-persist-rev2.test.ts | A: overlapping runs without tool_use_id: neither result is matched to a run, the gate stays unconfirmed, nothing is counted | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | A: a post event delivered again after its tool_use_id left the history of closed runs records nothing and counts nothing | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | A: an id-less client result that arrives while `stopbar run test` runs does not close its run | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | A: an id-less client pass that arrives after a failed `stopbar run test` does not pass the gate | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | B: the confirmation of a background launch for an open run keeps the gate unconfirmed (with and without tool_use_id) | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | B: a client post without the required exit status (codex adapter) keeps an open run unconfirmed; `stopbar run` recovers | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | B kept: stopGate warn only warns at Stop for the unconfirmed run; commits stay refused | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | B boundary: a post event without a start (a client without PreToolUse, as in 1.2) and without an exit status changes nothing | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | C: `stopbar run test` exits 1 and only the event entry after the saved result fails: exit 1, recorded, counted once | gate-durability.test.ts |
| gate-persist-rev2.test.ts | C: `stopbar run test` exits 0 and only the event entry after the saved result fails: the pass stands, the CLI reports the error apart | gate-durability.test.ts |
| gate-persist-rev2.test.ts | C: a client failure whose event entry fails after the save: the failure is on disk and counted once | gate-durability.test.ts |
| gate-persist-rev2.test.ts | D: a pass saved for the snapshot before a change that the failed sync did not count: status and attest refuse like the hooks | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | D: a change outside any hook after a pass: attest and status refuse the commit before the next hook counts it | gate-attribution-idless.test.ts |
| gate-persist-rev2.test.ts | post only: after an interrupt, the first failure without a start on the next revision counts nothing (revision 7, N3); delivered again neither | gate-counters.test.ts |
| gate-persist-rev2.test.ts | post only, fresh state: a failure without a start that arrives during `stopbar run test` is not counted and does not close its run | gate-counters.test.ts |
| gate-persist-rev2.test.ts | post only, fresh state: after a failed `stopbar run test` a pass without a start restores nothing; a new failure without a start counts nothing (revision 7, N3) | gate-counters.test.ts |
| gate-persist-rev2.test.ts | post only: a client that sends only post events records no pass and no failure (revision 7, N2, N3); nothing delivered again counts | gate-counters.test.ts |
| gate-persist-rev2.test.ts | state format: a state.json of revision 1 (runs without via and anon) reads; its open run stays unconfirmed; damaged new fields fail closed | gate-reset-migration.test.ts |
| gate-persist-rev3.test.ts | E build: a late id-less pass equal to an earlier one, after a new id-less start, passes nothing; a run with an id recovers | gate-attribution-idless.test.ts |
| gate-persist-rev3.test.ts | E build: two identical id-less failures with max-retries 2 count nothing (revision 7, N3); no halt | gate-attribution-idless.test.ts |
| gate-persist-rev3.test.ts | E test: a late id-less pass equal to an earlier one, after a new id-less start, passes nothing; a run with an id recovers | gate-attribution-idless.test.ts |
| gate-persist-rev3.test.ts | E test: two identical id-less failures with max-retries 2 count nothing (revision 7, N3); no halt | gate-attribution-idless.test.ts |
| gate-persist-rev3.test.ts | F build: the 16th distinct id-less result is not recorded either (revision 7, N3), the 17th stays unconfirmed; repeats take no place | gate-counters.test.ts |
| gate-persist-rev3.test.ts | F build: a failure delivered again after it left the full history, by a new process: not counted, no halt | gate-counters.test.ts |
| gate-persist-rev3.test.ts | F build: a full history saved by the previous revision reads; the next id-less result stays unconfirmed | gate-counters.test.ts |
| gate-persist-rev3.test.ts | F test: the 16th distinct id-less result is not recorded either (revision 7, N3), the 17th stays unconfirmed; repeats take no place | gate-counters.test.ts |
| gate-persist-rev3.test.ts | F test: a failure delivered again after it left the full history, by a new process: not counted, no halt | gate-counters.test.ts |
| gate-persist-rev3.test.ts | F test: a full history saved by the previous revision reads; the next id-less result stays unconfirmed | gate-counters.test.ts |
| gate-persist-rev4.test.ts | G build client, halted: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G build stopbar run, halted: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G build client, budget: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G build stopbar run, budget: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G build: a pass the kernel does not take confirms nothing; an event log fault after it keeps the gate unconfirmed | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G test client, halted: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G test stopbar run, halted: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G test client, budget: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G test stopbar run, budget: the CLI reports the unconfirmed gate apart from a result, exit 2; resume then needs a fresh run | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | G test: a pass the kernel does not take confirms nothing; an event log fault after it keeps the gate unconfirmed | gate-recovery.test.ts |
| gate-persist-rev4.test.ts | H build, fault log:payload:: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H build, fault log:post:unmatched-gate-run: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H build, fault sync: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H build post only, fault in the payload entry: a failure without a start counts nothing and leaves the gates unconfirmed (revision 7, N2, N3) | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H build: the state write itself fails: a counted start stays unconfirmed; a result without a start is lost (boundary) | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H test, fault log:payload:: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H test, fault log:post:unmatched-gate-run: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H test, fault sync: a repeated id-less result leaves the gate unconfirmed on disk | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H test post only, fault in the payload entry: a failure without a start counts nothing and leaves the gates unconfirmed (revision 7, N2, N3) | gate-durability.test.ts |
| gate-persist-rev4.test.ts | H test: the state write itself fails: a counted start stays unconfirmed; a result without a start is lost (boundary) | gate-durability.test.ts |
| gate-persist-rev4.test.ts | I build (#6): a repeated event and a late pass of the earlier run do not confirm a newer run on a newer tree | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I build (#5): an id-less start without a result; recovery by stopbar run and by a run id; its late result confirms no newer run | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I build (#5 + repeated event): after a recovery the late pass of an earlier run does not confirm a newer run | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I build (#10): stopbar reset during an id-less run on a changed tree: its late pass confirms nothing | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I build (#9): the late id-less failure of a run that stopbar run replaced leaves the gate unconfirmed (revision 7, F2), also with a new event text | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I build (#7): a late failure of an older tree only makes the gate red | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#6): a repeated event and a late pass of the earlier run do not confirm a newer run on a newer tree | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#5): an id-less start without a result; recovery by stopbar run and by a run id; its late result confirms no newer run | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#5 + repeated event): after a recovery the late pass of an earlier run does not confirm a newer run | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#10): stopbar reset during an id-less run on a changed tree: its late pass confirms nothing | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#9): the late id-less failure of a run that stopbar run replaced leaves the gate unconfirmed (revision 7, F2), also with a new event text | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | I test (#7): a late failure of an older tree only makes the gate red | gate-attribution-runs.test.ts |
| gate-persist-rev4.test.ts | J build (#2): a result is counted and paid once; a repeated event and a superseded run are not counted, each call pays its cost | gate-counters.test.ts |
| gate-persist-rev4.test.ts | J build (#2): id-less failures, repeated or not, are not counted (revision 7, N3), the gate unconfirmed | gate-counters.test.ts |
| gate-persist-rev4.test.ts | J test (#2): a result is counted and paid once; a repeated event and a superseded run are not counted, each call pays its cost | gate-counters.test.ts |
| gate-persist-rev4.test.ts | J test (#2): id-less failures, repeated or not, are not counted (revision 7, N3), the gate unconfirmed | gate-counters.test.ts |
| gate-persist-rev5.test.ts | K build, halted, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, halted, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, budget, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, background, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, background, id retry, stopGate=warn (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, background, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, no-exit-status, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, uncertain, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, uncertain, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build, uncertain, id-less retry, stopGate=warn (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build (#1 control): an interrupt after a valid pass with nothing pending keeps the pass | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K build (#1): stopbar run after an unconfirmed gate: a run that dies without a result keeps it unconfirmed, a later run decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, halted, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, halted, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, budget, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, background, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, background, id retry, stopGate=warn (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, background, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, no-exit-status, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, uncertain, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, uncertain, id-less retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test, uncertain, id-less retry, stopGate=warn (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test (#1 control): an interrupt after a valid pass with nothing pending keeps the pass | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | K test (#1): stopbar run after an unconfirmed gate: a run that dies without a result keeps it unconfirmed, a later run decides | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | L build, background refusal (#3): the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | L build, halted refusal (#3): the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | L build, unmarked (#3): boundary: an id-less post event without a start and without a mark shifts the pairing, so no id-less pass confirms the gate | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | L test, background refusal (#3): the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | L test, halted refusal (#3): the report of a call that PreToolUse refused does not let a late result of the older run confirm the newer one | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | L test, unmarked (#3): boundary: an id-less post event without a start and without a mark shifts the pairing, so no id-less pass confirms the gate | gate-attribution-idless.test.ts |
| gate-persist-rev5.test.ts | M build (#7): after repeated id-less interrupts stopbar run confirms the gate without init --force; a repeated event counts no failure | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | M build (#7): after repeated id-less interrupts run id confirms the gate without init --force; a repeated event counts no failure | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | M test (#7): after repeated id-less interrupts stopbar run confirms the gate without init --force; a repeated event counts no failure | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | M test (#7): after repeated id-less interrupts run id confirms the gate without init --force; a repeated event counts no failure | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N build, halted: the state and the event log name the cause the kernel did not take the result | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N build, budget: the state and the event log name the cause the kernel did not take the result | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N build: a pass the kernel does not take at the revision of an earlier pass confirms nothing after resume | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N test, halted: the state and the event log name the cause the kernel did not take the result | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N test, budget: the state and the event log name the cause the kernel did not take the result | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | N test: a pass the kernel does not take at the revision of an earlier pass confirms nothing after resume | gate-recovery.test.ts |
| gate-persist-rev5.test.ts | O (#1): the model derives an interrupted retry of an unconfirmed gate from its inputs | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | O (#3, #7): a full id-less history (16 events) and stopbar reset on a valid state | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | P: a state without runs (1.2.x) and runs of revisions 1-4 read as before; `unconfirmed` is optional and only true | gate-reset-migration.test.ts |
| gate-persist-rev5.test.ts | Q build (#1): an id-less result during a run with an id marks that run, so its interrupt keeps the gate unconfirmed | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | R build (#3): a background gate command refused while halted is not counted as a report that may still arrive | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | Q test (#1): an id-less result during a run with an id marks that run, so its interrupt keeps the gate unconfirmed | gate-interrupt.test.ts |
| gate-persist-rev5.test.ts | R test (#3): a background gate command refused while halted is not counted as a report that may still arrive | gate-interrupt.test.ts |
| gate-persist-rev6.test.ts | S build, L unmarked, recovery by stopbar run: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S build, L unmarked, recovery by run id: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S build, L unmarked, stopGate=warn, recovery by stopbar run: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S build, honest history with the same events: the id-less pass of run B leaves the gate unconfirmed | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S build, one tree: a post event without a start while id-less run A waits does not confirm the gate | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S test, L unmarked, recovery by stopbar run: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S test, L unmarked, recovery by run id: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S test, L unmarked, stopGate=warn, recovery by stopbar run: the late id-less pass of run A does not confirm run B at a newer tree | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S test, honest history with the same events: the id-less pass of run B leaves the gate unconfirmed | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | S test, one tree: a post event without a start while id-less run A waits does not confirm the gate | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | T build (control): runs with their own ids at a newer tree confirm the gate; a late result of an older id does not | gate-attribution-runs.test.ts |
| gate-persist-rev6.test.ts | T test (control): runs with their own ids at a newer tree confirm the gate; a late result of an older id does not | gate-attribution-runs.test.ts |
| gate-persist-rev6.test.ts | U build (review r6): an id-less failure without a start after an id-less pass counts nothing (F2) and allows no commit | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | U test (review r6): an id-less failure without a start after an id-less pass counts nothing (F2) and allows no commit | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | V build, background refusal (review r6): the late id-less failure of run A is not counted for run B | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | V build, halted refusal (review r6): the late id-less failure of run A is not counted for run B | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | V test, background refusal (review r6): the late id-less failure of run A is not counted for run B | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | V test, halted refusal (review r6): the late id-less failure of run A is not counted for run B | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | W build (control): an id-less failure after its own start counts nothing (F2); an interrupt after an id-less pass keeps the gate unconfirmed | gate-counters.test.ts |
| gate-persist-rev6.test.ts | W test (control): an id-less failure after its own start counts nothing (F2); an interrupt after an id-less pass keeps the gate unconfirmed | gate-counters.test.ts |
| gate-persist-rev6.test.ts | X (#3): the model derives an id-less pass that confirms nothing (anonPassUnconfirmed) | gate-attribution-idless.test.ts |
| gate-persist-rev6.test.ts | Y build (#7): the reset of a damaged state starts a fresh id-less history; the reset of a valid state keeps it | gate-reset-migration.test.ts |
| gate-persist-rev6.test.ts | Y test (#7): the reset of a damaged state starts a fresh id-less history; the reset of a valid state keeps it | gate-reset-migration.test.ts |
| gate-persist-rev6.test.ts | Z build, background (review r6): after an id-less start reported in the background, an id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z build, no exit status (review r6): after an id-less start reported without an exit status, an id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z build, halted refusal (review r6): the report of a gate call refused while halted counts nothing (F2, revision 7), also after an id-less pass | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z build, halted refusal without a post event (review r6, regression): a later id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z test, background (review r6): after an id-less start reported in the background, an id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z test, no exit status (review r6): after an id-less start reported without an exit status, an id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z test, halted refusal (review r6): the report of a gate call refused while halted counts nothing (F2, revision 7), also after an id-less pass | gate-counters.test.ts |
| gate-persist-rev6.test.ts | Z test, halted refusal without a post event (review r6, regression): a later id-less failure without a start counts nothing (F2) | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N2 build, fresh state: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by stopbar run) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 build, reset of a damaged state: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by run id) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 build, init --force: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by stopbar run) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 build: a pass with an id that has no saved start leaves the gate unconfirmed | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 build: an id-less pass after an id-less start leaves the gate unconfirmed, after a green gate too | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 test, fresh state: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by stopbar run) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 test, reset of a damaged state: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by run id) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 test, init --force: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by stopbar run) | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 test: a pass with an id that has no saved start leaves the gate unconfirmed | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N2 test: an id-less pass after an id-less start leaves the gate unconfirmed, after a green gate too | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N3 build: an id-less failure without a start after a green gate leaves it unconfirmed and counts nothing | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 build: an id-less failure after an id-less start after a green gate leaves it unconfirmed and counts nothing | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 build: an id-less failure does not close the open run of a client with an id | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 build: a failure of the current run with an id is counted once, also when delivered again after a restart | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 build: id-less failures never halt the session; maxRetries recognized failures halt it | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 test: an id-less failure without a start after a green gate leaves it unconfirmed and counts nothing | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 test: an id-less failure after an id-less start after a green gate leaves it unconfirmed and counts nothing | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 test: an id-less failure does not close the open run of a client with an id | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 test: a failure of the current run with an id is counted once, also when delivered again after a restart | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N3 test: id-less failures never halt the session; maxRetries recognized failures halt it | gate-counters.test.ts |
| gate-persist-rev7.test.ts | N5: endedOf tells an exit code, a confirmed interrupt and an unknown end apart | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by SIGINT after a valid pass: no result, no failure counted | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by SIGINT after an unconfirmed gate: no result, no failure counted | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by SIGKILL after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by SIGKILL after an unconfirmed gate: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by SIGTERM after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by spawn error after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` ended by no status, no signal after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: an exit code of the command is a result (control) | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by SIGINT after a valid pass: no result, no failure counted | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by SIGINT after an unconfirmed gate: no result, no failure counted | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by SIGKILL after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by SIGKILL after an unconfirmed gate: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by SIGTERM after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by spawn error after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` ended by no status, no signal after a valid pass: nothing recorded, the earlier pass does not come back | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: an exit code of the command is a result (control) | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N2 doctor: the dry run passes the gates by a start and the result of the same run, and refuses a pass without a start | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | N5: endedOf reads 0xC000013A as an interrupt on Windows only, SIGINT on every platform | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` with spawnSync ending by exit 0 after a valid pass: pass | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` with spawnSync ending by exit 1 after a valid pass: failure | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` with spawnSync ending by exit 0xC000013A after a valid pass: interrupt | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` with spawnSync ending by spawn error after a valid pass: unknown | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 build: `stopbar run` with spawnSync ending by SIGKILL after a valid pass: unknown | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` with spawnSync ending by exit 0 after a valid pass: pass | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` with spawnSync ending by exit 1 after a valid pass: failure | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` with spawnSync ending by exit 0xC000013A after a valid pass: interrupt | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` with spawnSync ending by spawn error after a valid pass: unknown | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | N5 test: `stopbar run` with spawnSync ending by SIGKILL after a valid pass: unknown | gate-interrupt.test.ts |
| gate-persist-rev7.test.ts | R7b N2 build: a pass with an unknown id while run a is open, then a user interrupt of a: the gate stays unconfirmed | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b N4 build: a result that names no saved run (no exit status, no start, no id) leaves the gate unconfirmed and pays the cost | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b N4 build: a result that names no saved run (background, unknown id) leaves the gate unconfirmed and pays the cost | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b Y build: the reset of a valid state keeps the id-less history; the reset of a damaged state starts it empty | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b N2 test: a pass with an unknown id while run a is open, then a user interrupt of a: the gate stays unconfirmed | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b N4 test: a result that names no saved run (no exit status, no start, no id) leaves the gate unconfirmed and pays the cost | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b N4 test: a result that names no saved run (background, unknown id) leaves the gate unconfirmed and pays the cost | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b Y test: the reset of a valid state keeps the id-less history; the reset of a damaged state starts it empty | gate-attribution-runs.test.ts |
| gate-persist-rev7.test.ts | R7b fuzzer: the model covers results without a start, with and without an id (noStartWithId, noStartWithoutId) | gate-attribution-runs.test.ts |
