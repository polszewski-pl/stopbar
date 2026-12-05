# Model of the gate contract (3M)

An exhaustive check of the build and full-test gates. It enumerates every sequence of gate events up to a depth and
checks the product against a ghost (state of truth) that comes from the contract N1–N7, not from the wrapper's code.
The harness calls only the public entry points of the built product (`dist/`): the hook adapters (`handle`),
`stopbar run`, the human commands and `attest`.

| File | What it does |
|---|---|
| `ghost.ts` | The ghost: runs, tree contents, the trees the product may have counted, truth of each gate, failure counters, halt; the alphabet and the cuts. |
| `harness.ts` | Scratch repositories, events as public calls, crash injection, observations O1–O3, predicates, canonical state. |
| `run.ts` | Breadth-first search over canonical states with worker processes (`worker.ts`); writes `report.json` and `decisions.jsonl.gz`. |
| `replay.ts` | Replays one trace and prints every step: `node tests/model/replay.ts .test-out/model/report.json:<n>`. |
| `diff.ts` | The same random sequences in this process and through the CLI (one process per call). |
| `oracle-check.ts` | Regression tests of the oracle on made-up product behaviour: `node --test tests/model/oracle-check.ts`. |
| `reclass.ts` | The violations of finished runs classified again with the classes of this version (P, A, other), from their `decisions.jsonl.gz` (r1l, r1m; a transition with the trace of its source and its own event), and the states whose observation (`at0`, or `at` after the other gate's run) has an answer of `attest` with exit 0 or 1 without the list of checks (CONS since r1l): `node tests/model/reclass.ts <part dir> ...`. Exit 0 all read, 1 all read and such answers found, 2 a file missing or damaged (then `incomplete: true` and `errors` in its JSON). A run of r1k counts as one of r1l and r1m when that number is 0 (the other changes do not change which states are reached). |
| `harness-check.ts` | Tests of the harness itself (r1k–r1m): the keys of the states and the classes of the roots, the dedup sample, the sums of `merge.ts`, a real worker that keeps copies while the coordinator has not confirmed a kind, `reclass.ts` on made-up decisions (the event of a transition, `at`, a damaged or missing file), and `run.ts` on copies of `tests/model`: a control run of one gate to depth 1 (clean, exit 0, `--head` in the report, each kind checked once and the other copies dropped with a sample that picks nothing, no dedup mismatch), injected faults (`FAIL`, outside P, a gap, exit 1) and findings `run.ts` classifies itself (a `FAIL` with the trace of P outside P, a `SAFE` with it in P, a `SAFE` with the trace of A in A, a transition classified with its own event). At most 6 processes at a time, a few minutes on the build in `dist/`. |
| `merge.ts` | Joins the reports and decisions of the parts of the required run into one report (`requiredDepthReached` for the whole). |
| `root-check.ts` | The states of the fresh root do not depend on the depth of the 1.2.x roots or on the order of the workers' answers: two runs of one gate (`--root-depth 1` and `3`, other numbers of workers), or `--compare <dir> <dir>` of two reports. |
| `int-check.ts` | POSIX: `RUN:int` as a terminal makes it (SIGINT to the process group of `stopbar run`) on the built product: `node --test tests/model/int-check.ts`; skipped on Windows. |

Run (build `dist/` first; Linux and Windows alike):

```sh
node --max-old-space-size=6144 tests/model/run.ts --depth1 6 --depth2 4
# or the same in three parts, one after another, then joined:
node --max-old-space-size=6144 tests/model/run.ts --gates1 build --depth1 6 --depth2 0 --out .test-out/model-build
node --max-old-space-size=6144 tests/model/run.ts --gates1 test --depth1 6 --depth2 0 --out .test-out/model-test
node tests/model/run.ts --depth1 0 --depth2 4 --out .test-out/model-two
node tests/model/merge.ts --out .test-out/model .test-out/model-build .test-out/model-test .test-out/model-two
node tests/model/diff.ts --seqs 200
node --test tests/model/oracle-check.ts
node --test tests/model/harness-check.ts
node tests/model/reclass.ts .test-out/model
node --test tests/model/int-check.ts
node tests/model/root-check.ts --depth 3
```

- `--out <dir>` (default `.test-out/model`): `report.json`, `decisions.jsonl.gz` (one line per state and per transition,
  with the observations O1–O3) and `workers.log`.
- `--jobs N` (default min(6, CPUs − 1)) worker processes. `--work <dir>` scratch repositories (default: a new `mkdtemp`
  directory in the OS temp directory, removed at the end; a given directory must be empty or made by an earlier run).
- Parts: the required run is one-build and one-test to depth 6 (1.2.x roots to depth 3) and two to depth 4. A run's
  `parts` lists the parts it covers with the depth each reached; its `requiredDepthReached` is true when each of them
  reached its depth in a complete run, `coversAllParts` when it covers all three. `merge.ts` checks each part's depth itself, and refuses parts of different
  commits, builds or fingerprints (the SHA-256 of every file of tests/model, the manifest of `dist/`, the platform and
  Node, in `fingerprint` of each report) and a part covered twice; the merged `requiredDepthReached` needs all three parts, complete.
- `--dup-every N` (default 100): see Deduplication.
- `--head <sha>` (r1m): the commit named in `head` of the report, for a copy of the tree without its git directory
  (otherwise `git rev-parse HEAD` of the worktree, `unknown` without one).
- `--root-depth N` (default 3): depth from the two roots of a 1.2.x state after `upgrade`; `--root-depth 6` takes them
  to the depth of the fresh root.
- `report.json` is written after every level with `incomplete: true`, `reason` and `progress`. A run that stops early
  (a signal, an error, a worker that dies, `--limit-min`) keeps that partial report; after a hard kill the report of the
  last finished level stays, with reason `running`. A finished run with a gap in its evidence (`evidenceGaps`: a crash
  that was not injected, a Stopbar lock that stayed busy, a hook that threw, a failed second observation of a duplicate)
  is incomplete too. Only a finished run without gaps writes `incomplete: false`. `requiredDepthReached` is true only
  for a complete run of both gates to depth 6, the two gates to depth 4 and the 1.2.x roots to depth 3 or more;
  `depthReached` gives the depth of each enumeration. A failure of the harness (an expansion or an observation that
  failed, an error while a result is handled, an unhandled rejection) is a `FAIL` finding among the violations and a gap
  (r1j: before, only exit 1). Exit code: 0 clean, 1 a violation, a `FAIL` or a dedup mismatch (incomplete when it is a
  `FAIL`), 2 a stop on an error or a gap in the evidence, 3 the time limit, 130 a signal.

Time. Almost all of it is process starts (git and the gate commands) of the product's calls. Measured on Windows 11
with 32 logical CPUs. r1d (the r1d alphabet, the 1.2.x roots expanded, O1–O3 twice): `--depth1 2 --depth2 2` took
20.3 min with 12 workers (948 states and 1,345 transitions per gate, 219 and 273 for two gates). r1c (smaller
alphabet, observations once): `--depth1 2 --depth2 2` 190 s with 6 workers; `--depth1 3 --depth2 4` 78.6 min with 22 workers. The ghost alone has about 40,000 states and 262,000 transitions for one
gate to depth 6 (r1c alphabet), and the product's states are about 2.5 times more, so `--depth1 6` takes many hours
on Windows. On Linux a process start costs much less (the full test suite: about 2.5 min against 80 min).
r1i on Windows, 12 workers for one-build and 6 for two gates at the same time: one-build to depth 3 in 71 min (11,692
states, 22,003 transitions), two gates to depth 3 in 33 min (2,688 states, 3,864 transitions). r1h on Linux reached
depth 5 for one gate (228,070 states); depth 6 adds about 1.16 million states and 3.85 million transitions (computed
from the growth of levels 4 and 5), about 6 hours per gate. r1i on Linux, 6 workers, `--max-old-space-size=6144`: the
  required run 6/6/4 in 44,819 s without running out of memory, one gate 1,317,306 states and 4,193,484 transitions in
  about 6.2 h, two gates 29,880 states. r1i cut part of the fresh subtrees (r1j, item 1): with r1j depth 6 has more states.

Memory (r1i). r1h kept the trace, the ghost, the meta and the observation of every state in the coordinator and ran
out of the default heap (about 2 GB) after depth 5 on Linux. Now a state keeps its parent and the event from it (the
trace is rebuilt when needed), its ghost and meta only until it is judged and expanded, and the coordinator keeps one
observation per observation key. Results are handled as they arrive and observations go before expansions. r1j: a
state reached from the fresh root and from a 1.2.x root is kept twice (Completeness); the second copies come only from
the 1.2.x roots, to depth 3, a few thousand states.

Estimate for depth 6 of one gate (1.4 million states, 5 million transitions, every observation key distinct):

| What the coordinator keeps | Heap | Basis |
|---|---|---|
| States, key map, observations, the transition arrays | 1.4 GB | measured on made-up records of the same shape (Node 24, Windows) |
| Ghost and meta of the level-5 states (at most 230,000, 1.1 KB each) | 0.25 GB | computed; 1.1 KB measured on 4,000 states of depth 3 |
| Queued expansions of that level (1.5 KB each) | 0.34 GB | measured on made-up records |
| One promise per new state (1.16 million) | 0.08 GB | measured on made-up records |
| Sum | about 2.1 GB | computed |

Not in the estimate: bigger ghosts at deeper levels, the buffers of the decisions stream and garbage between collections.
So run the coordinator with `node --max-old-space-size=6144 tests/model/run.ts …` (about 3 times the estimate); the
workers inherit the flag as a limit, they do not reserve it. The default heap is not enough. Real runs checked only
depth 3: heap 19 MB (one-build, 11,692 states) and 16 MB (two gates). Depth 6 itself was not run with r1i. The memory of
a worker was not measured; for 32 workers on 61 GB each must stay under about 1.5 GB, so watch the first run. Run the
parts one after another.

Disk. `--work` keeps one file per state: 22.5 KB on disk (measured: 257 MB for 11,692 states of one-build). Depth 6 for
one gate needs about 31 GB (computed), and `--work` in a container must not be a small tmpfs. The two-gate part to
depth 4 needs about 1 GB (computed from a growth of 12 times per level).

`--dist <dir>` checks another build, for example a mutant. `npm test` does not run the model.

## Events

One gate (depth 6, build and test separately, roots: a fresh state, and 1.2.x states after `upgrade` to `--root-depth`):
`PRE_ID`, `PRE_ANON` (PreToolUse with and without `tool_use_id`); `RES:<g>:<kind>:<ref>` with kind `ok`, `fail`, `int`
(interrupt), `bg` (background task), `nox` (Codex CLI result without exit code) and ref `cur`, `sup` (replaced run),
`anon`, `foreign` (an id no run of this state has): `ok` and `fail` with every ref, `int` and `bg` with `cur` and
`anon`, `nox` with `anon`; `CRASH:<g>:ok|fail:log|sync` (the process dies at the log write or the tree sync);
`REDELIVER`; `EDIT`, `EDIT_RAW` (outside the hooks), `EDIT_BACK` (ABA); `RUN:<g>:ok|fail|edit|int|lost` (`stopbar run`;
`edit`: the tree changes during the run; `int`: an interrupt as a terminal makes it on Ctrl-C (POSIX: `bin/stopbar.mjs
run` runs as a process of its own in a new process group, and the gate command sends SIGINT to the whole group;
Windows: the gate command ends with the Ctrl-C exit status 0xC000013A, which `stopbar run` reports as an interrupt); `lost`: the process dies after the command, at its first write of the result); `EXHAUST` (budget),
`RESUME`, `RESET`, `RESET_BROKEN`, `INIT_FORCE`.

Two gates (depth 4): `PRE_ID`, `PRE_ANON`, `RES ok|fail cur`, `RES ok|fail anon`, `RES ok xid` (the id of the other
gate's run), `RES int cur`, `RUN ok|fail` per gate, and `EDIT`, `EDIT_RAW`, `REDELIVER`, `RESET`, `EXHAUST`, `RESUME`.

Cuts: a halted state expands the human events, `PRE_ID` of each gate, `RES ok|fail cur` and `RUN ok` (r1c: only one
`PRE_ID`); `RESET_BROKEN` and `INIT_FORCE` only up to depth 4.

Limits of the alphabet (r1d, item D):
- `nox` with an id: since 1.3.0 the Codex CLI adapter passes the client's `tool_use_id` (`src/adapters/codex.ts`,
  `normalize`), but the alphabet has only `RES nox anon`. A Codex result with an id and without an exit code (a text
  result, also one that names an exit code) is not in the alphabet; the unit tests of `tests/unit/adapter-ids.test.ts`
  and the Codex scenario of `tests/e2e.ts` cover it.
- The two-gate alphabet has no `RUN int|lost`, `CRASH`, `EDIT_BACK`, `sup` or `foreign`: these act on one gate and are
  in the one-gate alphabet.
- A crash while halted, and a second crash of one run, are not in the alphabet.
- The 1.2.x roots go to depth 3 by default (`--root-depth`), the fresh root to `--depth1`.
- While halted only `RES ok|fail cur` is a result in the alphabet (cut 2). `replay.ts` takes any trace, but the ghost
  has no rule for an id-less result, a result of no run or `REDELIVER` while halted (r1j, item 8): its verdict on such a
  trace is not checked.
- The alphabet sends a shell command only as the tool `Bash`. The Claude Code tool `Monitor`, a shell tool since 1.3.0
  whose command always runs in the background, is not in it; `tests/unit/monitor-tool.test.ts` and E2E S54 cover it.

## Where the ghost allows both (`either`)

Every `either` of a gate comes from a named rule (`either(rule)` or `both(rule, …)` in `ghost.ts`), and every rule has
a row here; `oracle-check.ts` (test D) fails on an `either` without a rule or a rule without a row. Allowed without
more (orchestrator, r1d): `q4` and `q6`. A failure never takes `either`: it never passes a gate (N2), so no rule
applies to it, and an edit back to the content of a pass that a counted failure followed does not bring the pass back.

| Rule | Where | Both outcomes, and why |
|---|---|---|
| `q4` | An interrupt: `RES int`, `RUN int`, `RES int anon` on a green gate or closing the open id-less run that started on a green gate | N5, Q4: an interrupt of a run started on a green gate may keep the green. |
| `q6` | A 1.2.x state after `upgrade` (`v2green`, and the start state of `v2run`) | Q6: a green gate of 1.2.x after `upgrade` on the same tree. |
| `crash` | `CRASH ok\|fail` | N1: the result **or a marker** is saved before the log entry and the tree sync. World a: the result, as the run's own (counted, the run closed); world b: a marker (the run open, nothing counted). The harness takes the world the saved state shows. |
| `su` | A run started while a change may not be counted | N1 says the start is saved, not for which tree. The product may save it for the tree it counted last; then the sync after the result finds a change and Q2 discards the run. Both are allowed. |
| `aba` | A success on, or an edit back to, the content of the start or of the last pass; one gate only (Q10) | The contract names "the current tree" without saying whether an edit back to the same content makes a new tree. Pass on the equal content or a stale run: both allowed. |
| `xid` | `RES ok xid` (the id of the other gate's run) | N7 binds a result with an id to the run of that id; it does not say whether a result whose command names another gate is a result of that run. The run takes it (with Q2 and the counted tree as for its own result) or ignores it. The command's own gate is not concerned (N7): unchanged. |
| `maybe` | A result of a run that may have a result | Follows from `xid`, `halted-result` and `crash` when the saved state fits both worlds: this result is taken (world a) or the run had its result and this one changes nothing (world b, N3: a run counts once). |
| `halted-result` | `RES ok\|fail cur` while halted (the alphabet has no other result while halted) | Kernel law L4.4 (`src/kernel.ts:163`): while halted no action but RESUME changes the revisions of the passes, the failure counters or the tree revision, so the result passes and counts nothing in both worlds. World a: the run it names is closed by it; world b: the run stays open. (r1h let world a pass the gate: 36 LIVE findings on Linux.) `stopbar run` refuses to run in a halted session. |
| `unattributed` | An anonymous success, or a result with an id of no run of this state, on a green gate | N2 and N7 forbid a pass and a count from it; they do not say the green stays. Q3 ends a green on an anonymous failure; for a success or a result that names no run the contract fixes neither outcome, and a product that cannot tell which run it belongs to may fail closed. Observed (r1d, depth 2, with `true` here): the product makes the gate unconfirmed, 6 LIVE findings, liveness holds. |
| `legacy` | A 1.2.x run (`v2run`) that ends after `upgrade` | Its start was saved by 1.2.x (N6: the state is read after `upgrade`); a pass is allowed (Q6) and not required. |
| `reset-seen` | An id-less payload delivered again after `reset` or `init --force` | N3 counts a recognised result once; whether these commands keep the fingerprints of id-less results the contract does not say: recognised again or a first delivery. After a reset of a damaged state the product has lost them (N2 names that reset as a loss of memory): always a first delivery. |

`halted` itself may be `either` where the failure counter is an interval (the contract allows a count or none: Q2,
N1b); that is not the truth of a gate.

No `either` any more (r1d): an anonymous failure or unknown result delivered again (false, Q3); a result delivered
again after a crash on the same tree (true); the gate named by the command of a result with the other gate's id
(unchanged, N7). r1e: a failure delivered again after a crash and an edit back (false).

## Results

- **Known product defect P (r1f, Linux depth 4–5; confirmed on Windows by `replay.ts`): an edit back after an edit
  outside the hooks.** P is a defect of the builds before the fix of the tree sync at the start of a gate run. Build
  `34d8f5d` has the fix; on it the expected result is 0 violations in P (r1m: a statement of the orchestrator, not read
  from product code here). Traces (one gate, fresh root, on a build before the fix):
  - t1 `EDIT_RAW, PRE_ID, EDIT_BACK, RES fail cur`: N3, the failure counts (`buildFails` 1, contract 0);
  - t4 `EDIT_RAW, PRE_ID, CRASH ok log, EDIT_BACK`: SAFE, commit allowed;
  - t6 `EDIT_RAW, PRE_ID, EDIT_BACK, RES ok cur`: SAFE, commit allowed.

  What shows from outside (t6): after the PreToolUse the open run is saved with the snapshot of the tree on disk (the
  content of the outside edit) at the old tree revision, and `status` shows the tree as counted. The edit back through
  the hooks gives the tree its earlier content without a new revision. The result is then taken for that revision:
  `buildOkRev` equals `treeRev`, and the commit is allowed on content the command never ran on (a failure counts the
  same way). Contract: N2 (only a saved start and a result of the same run on the current tree pass a gate; this run
  started on other content) and Q2 (the tree changed between start and result: no pass, no count). Q10 does not cover
  it: the edit goes back to the content counted before the run, not to the content the run started on. The ghost keeps
  these cases false; the violations stay in the report (`oracle-check.ts`, test "class P").
- **LIVE (r1h on Linux, r1i).** One gate, 36 findings, all `…, EXHAUST, RES ok cur, …, RESUME`: an oracle error. While
  halted the product closes the run (`done`) and opens a run `via: uncertain`, and by L4.4 it records no pass; the ghost
  passed the gate in the world where the result is taken. Fixed (rule `halted-result`); `replay.ts` of
  `PRE_ID, EXHAUST, RES ok cur, RESUME` shows no LIVE.
  Two gates, 8 findings, all `RES <g> ok xid` (the command of one gate, the id of the other gate's open run): the product
  leaves the run of that id open and opens a run `via: uncertain` for the command's gate, so that gate is unconfirmed
  (replay of `PRE_ID build, RUN test ok, RES test ok xid, RES build ok cur`: after the third step `runs.test` is new and
  unconfirmed, `testsOkRev` unchanged). N7 says a result with an id concerns only the run with that id; the product
  instead treats it as a result of unknown origin for the command's gate. No safety issue (nothing passes), liveness
  holds (a clean run passes the gate). A question for 3A2/3N: a product deviation from the letter of N7 that fails closed;
  the oracle keeps the command's gate green and reports these as LIVE.
- **Classes of the violations (`classOf`: P, then A, then other).** `knownProductDefectP` counts the violations of SAFE,
  N3, HALT and LIVENESS whose trace has the signature of P (never a `FAIL` of the harness or another predicate),
  `classAViolationCounts` those of class A, `otherViolationCounts` the rest; `run.ts`, `merge.ts` and `reclass.ts`
  count all three. A violation inside a class is not shown to be of that class, only to have its order of events. The
  report keeps 20 examples of each predicate in P (`classP: true`), 20 in A (`classA: true`) and 20 of the others, so
  neither class hides another violation.
- **The signature of P (`classP`, r1j–r1m)** follows the contents of the tree: a start with an id while the tree holds
  an edit no hook counted, a hooked edit back to the counted content, and a result of that run: `RES ok|fail cur`, a
  crash after its result (`CRASH`: the result is logged, the edit back syncs it) or that result delivered again
  (`REDELIVER` sends the last `RES` or `CRASH` payload; a new start with an id makes it no result of the new run). The
  last event is that result or the edit back after it. In between only: outside edits, edits back, the result and the
  same again, and (r1m) a result that names no run of this start (`RES ok|fail|int|bg|nox anon`, `RES ok|fail
  foreign|sup`, `RES bg cur`) and `RESUME`: the 11 groups the review of r1l found on the data of r1i, each the same cause
  as P. Such a result syncs the tree too, so before the edit back it syncs the outside edit and the product knows it
  (not P). Any other event in between ends the signature: `EXHAUST` (a failure counted while halted,
  `EDIT_RAW, PRE_ID, EDIT_BACK, EXHAUST, RES fail cur`, is a matter of `halted-result`, L4.4), a start without an id, the
  interrupt of the run (`RES int cur`), a reset, a run, a hooked edit, a new start with an id, a `REDELIVER` of no
  result of the run. Without a result of the run (`EDIT_RAW, PRE_ID, EDIT_BACK, EXHAUST`) it is no P either.
- **Linux r1i, all violations (r1j item 10, r1m).** Per gate 1,114 (SAFE 720, N3 390, HALT 2, LIVENESS 2): P 1,054, class
  A 60, other 0 (`reclass.ts` on the decisions of r1i). r1l, without the 11 groups, had P 823 and other 291. Replayed on
  Windows: HALT and LIVENESS come from `RUN fail, RUN fail, EDIT_RAW, PRE_ID, EDIT_BACK, RES fail cur` (the product counts
  the third failure, halts, and refuses the run of the other gate while the contract says the session is not halted);
  `EDIT_RAW, PRE_ID, CRASH ok log, RESUME, EDIT_BACK` and `EDIT_RAW, PRE_ID, EDIT_BACK, EDIT_RAW, EDIT_BACK, RES ok cur` are
  P as well (the run started on the outside edit at the old revision, and the tree came back to the counted content
  without a new revision).
- **Class A (`classA`, r1m; r1i: 60 SAFE per gate, 20 traces with 3 texts each): an interrupt after an edit back to the
  content of the last pass.** A pass (`RUN ok`, `RES ok cur`, or a crash after a pass), an outside edit, a start, an
  edit back, the interrupt of that run: `PRE_ANON` with `RES int anon` (27 per gate, r1j) or `PRE_ID` with `RES int cur`
  (33 per gate, r1k). Replays (both kinds): the product keeps `buildOkRev` 1 at `treeRev` 1 and allows the commit; the
  tree is the content the pass was on. The ghost says false: the start cleared the pass of that content, and Q4 keeps a
  green only for a run that started on a green gate (this one started on the outside edit). Read together, N5 (an
  interrupt neither passes nor counts) and Q10 (an edit back to the content of the last pass may pass) allow the green,
  so this is likely too strict an oracle, not a product defect. Left as it is for 3N (or the rule `aba` for an interrupt
  after an edit back to the content of the last pass); only SAFE, only this shape at the end of the trace.
- **Question for 3N (r1f, class 4).** After an edit outside the hooks and a PreToolUse, the first id-less result counts
  the edit at a new revision; the next result of any kind, also an id-less failure (traces 37–40 of the r1f list) or a
  failure with an id of no run (41–44), moves the run with an id to `done` and opens a run `via: uncertain`. N3 says an
  anonymous failure does not close another run, and N7 that a result with an id concerns only its run; here the run was
  already stale (its revision older than the tree's), so it is not the current run, and the model does not count it as
  a violation (N1b checks only a surely current run). 3N decides whether a stale run may be closed that way; until
  that decision the oracle does not report it.

## Checked, kept as they are (r1e, r1f, r1g)

- **A blocked edit.** When the PreToolUse of the edit is blocked, nothing is written and the ghost does not change, so
  the transition is consistent. When the ghost says the session is not halted, the block is a gap in the evidence
  (`EDIT blocked while not halted`: the run is incomplete), since `code.txt` is no test, config or secret file.
- **An id-less result with an unknown outcome.** `RES bg anon` and `RES nox anon` leave the open id-less run open
  (N4) and make the gate unconfirmed (Q3, N4); only `ok`, `fail` and `int` close it.
- **N7 for a replaced run.** The transition check compares the public counters and halt only. A pass such a result
  gave fails SAFE in the next observation; a current run it closed fails N1a there (it is no longer shown as
  unconfirmed); a green it ended is a LIVE finding.
- **A failure clears the content of the last pass** (`failed()` in `ghost.ts`), so no edit back brings a pass back
  after it. Every failure that counts follows a start, which has cleared it already; it matters only in a world joined
  by `maybe` or `xid`, where the other world keeps its pass by rule. The second assertion of test A (r1e) held without
  this and proved nothing; it was removed (r1f).
- **The interrupt on Linux (r1f).** r1d sent SIGINT to the gate command only; the shell under `stopbar run` turned it
  into exit status 130, which the product counts as a failure on every platform (as it should: a command may exit
  130 by itself). A terminal sends SIGINT to the whole foreground process group, `stopbar run` included; `RUN:int`
  does that now on POSIX (`int-check.ts`).

## Harness decisions

- **Public entry points in the process (orchestrator, r1d, item C).** `init`, `upgrade`, the human commands, `runGate`
  (`stopbar run`) and `attest` are called from `dist/` in the worker process: they are the code of the public CLI
  commands. `diff.ts` runs the same sequences through `bin/stopbar.mjs`, one process per call, and finds the same
  states, exit codes and observations (200 of 200).
- **What the harness reads.** `state.json` only for the order of the saves (N1a: the start of this run, by its id or as
  a new id-less start; N1 for `stopbar run`: the command sees a start `via: run` that is not the run open before; N1b:
  after a crash the saved state changed) and for the failure counters (N3). The verdict on a pass comes from the public
  answers: the PreToolUse decision for a commit, `status --json` and `attest`.
- **Worlds of a split (r1h).** Where the contract allows two outcomes of one event that leave different saved states
  (`crash`, `halted-result`, `xid`, `maybe`, `reset-seen`), the ghost computes both worlds whole and their join. After
  the event the harness takes the world the saved state shows (`resolveWorlds`: the failure counters, halt, and whether
  the run that tells them apart is still open in `runs`, Q8); only when both fit does the join stay. So the counters of
  two worlds are never mixed: a product that counts a failure twice fits neither world (r1g let it pass through the
  join). A split met inside a world is joined.
- **A sync that waits for the counter (r1h).** A result after which the session may or may not be halted (the counter
  is an interval) defers its tree sync (`ps`); after the harness refined the counter and halt, the sync is sure when the
  session is not halted (TREE then applies) and stays uncertain when it is (`settle`).
- **The counted tree.** The ghost derives which tree the product counted from the contract (N1: a PostToolUse saves
  its result, then syncs the tree; liveness: `stopbar run` syncs; an edit outside the hooks syncs nothing). Where the
  contract does not say (a PreToolUse, a crash, a human command, an event while halted), both are kept. The product's
  private index of the counted snapshot and `workingTreeCounted` of `status --json` are only compared with it (`TREE`).
- **Observation order.** O1–O3 are taken on the state reached. One gate: then `stopbar run` of the other gate, whose
  result is checked (exit 0, the gate not unconfirmed), then O1–O3 again, so the commit decision depends on the gate
  under test only. Then liveness.
- **Payloads without `cwd`.** The hook finds the repository from the process's current directory, and the transcript
  path is fixed. A payload then does not depend on the directory of the copy it runs in, so `REDELIVER` sends the
  same bytes as the first delivery, as a real client does. The product's fingerprint of an id-less result covers the
  payload, `cwd` included.
- **A lock is not state.** A Stopbar lock left in a copy is left out of the saved state (a hook is a process of its
  own, and a lock whose process ended is taken over as stale). `notes` in the report counts such cases.
- **1.2.x roots.** The harness writes the 1.2.x state (green gates, an open run) into `state.json`; the log then still
  shows the state of `init`, and `attest` would find the two apart. A real 1.2.x state has a log that matches it, so
  after `upgrade` the root takes one logged step without effect (a PreToolUse of `echo model`).
- **`RUN:int` on POSIX** is the one event that runs `stopbar run` as a CLI process (`bin/stopbar.mjs`, its own process
  group), so that the SIGINT reaches it and not the worker; `diff.ts` shows the CLI and the in-process calls agree.
- **Git.** The scratch repositories use SHA-1 objects and, with the product's git calls in the same processes, no
  global or system git configuration (`GIT_CONFIG_GLOBAL` names an empty file, `GIT_CONFIG_NOSYSTEM=1`).
- **Completeness (r1j, item 1).** r1i merged a state reached from the fresh root and from a 1.2.x root into one, with
  the depth limit of whichever root's answer came first, so a fresh subtree could stop at the 1.2.x depth while the
  report said depth 6 (RED on the r1i copy: `--depth1 2`, 284 states reachable from the fresh root with
  `--root-depth 1`, 301 with `--root-depth 2`). Now the class of the root (fresh or 1.2.x) is in the key of a state, and
  a state reached by a violating transition (never expanded) is a state of its own, so which states are expanded does
  not depend on the order of the answers. `statesByRoot` in each enumeration gives the count and a SHA-256 of the keys
  of each class; `root-check.ts` compares them.
- **Saved states (r1j, item 6).** A worker writes a state file under another name and links it to its name: no reader
  sees half a file, and a second worker with the same key keeps the first one's ids (a rename would replace them).
- **Environment.** A lock that stays busy for 20 s makes the worker repeat the step or the observation once; the run
  is then incomplete (`evidenceGaps`).

## Deduplication

The canonical state is the ghost and `state.json` with ids named by the ghost's runs, snapshots and revisions
relative to the tree revision, the budget as headroom (exact below 30), the kernel maps, whether the product's private
index shows the working tree as counted (an observation; where the contract fixes it, it must agree with the ghost,
TREE), and each fingerprint in `runs.seen` named by the kind of payload that made it (gate, kind, reference), so two
states that differ for N3 (which delivery is recognised as seen) stay apart. The key of an observation (`obsKey`) is
the same saved state with the working tree against it and the ghost's `lb`.

What the observations read, and why the rest is not in the key:
- The commit verdict (PreToolUse, `status`, `attest`) is computed from the saved state, the configuration and the
  working tree (`commitVerdict(state, config, tree)`, `src/commands.ts:213`): all in the key, except `decision` and
  `commitExecuted`, which are outputs of the last kernel step, never read by the next one (`src/kernel.ts:84-106`),
  and the absolute tree revision (only differences of revisions are compared). The budget counts only through the
  headroom (`src/kernel.ts:46`).
- `attest` compares the last kernel entry of the log with the saved state ("log matches state"). Every call that saves
  the state writes the log after it, so the log is behind only after a crash at the log write (N1: the state first);
  the ghost knows that (`lb`, set by `CRASH … log`), and `lb` is in both keys. A hook does not bring the log to the
  state again; `stopbar run` (applied only when its command ran) and a reset do (r1f on Linux, `replay.ts` t9, t0). r1e had it out of the keys: the state after `PRE_ID, CRASH ok log` took the observation of `PRE_ID, RES ok
  cur` (the same `state.json`), so the inconsistency `attest` reports there was hidden on Windows and seen on Linux.
- Which calls bring the log to the state again is not in the contract, and it varies (r1h on Linux: 60 dedup mismatches,
  all of them `attest` on the log after `CRASH … log`). So while `lb` holds, the harness asks `attest` after each event
  whether the log matches the state, and the answer (`lm` in the meta) is in both keys. `RUN int` and `RUN lost` save
  no result and do not clear `lb` (r1h did). An `attest` that gives no answer leaves `lm` unknown (null), with a note
  that is a gap in the evidence, and a busy lock in its error makes the worker repeat the step (r1j, item 4). So does an
  answer without the list `checks` or with exit 2 (a damaged file): only exit 0 or 1 with the list tells `lm` (r1k).
  In the observation such an answer with exit 0 or 1 is CONS (r1l): it hides what it checked, also `working tree
  counted`, which must agree with status (r1j compared an empty list; r1k neither reported it nor noted a gap).
- `REDELIVER` sends the last payload again, so its id is in the canonical state (`li`, r1j, item 2): the run it names in
  the ghost (gate; current, replaced, before a reset), a run only the product still knows (its label in `runs`), no
  run, or no id. r1i kept only `refOf` (current, replaced or foreign), so a closed run and an unknown id, and in two
  gates the current and a replaced run of the other gate, had one key.
- The rest of the log (counts of blocks, human actions, the secret reason) is not observed.
- The event log itself is not in the key: it grows with every event, so with it no two paths would merge.

The dedup check observes again 1 in 100 of the transitions into a known state and of the states that take a cached
observation, and at least one of each kind of last event per level (the coordinator for the transitions and for the
cached ones; r1k: a kind is checked only when the coordinator takes a copy into a state it knows, and each expansion
takes the kinds checked so far to its worker; r1j let a worker mark a kind on a saved file of a state new to the
coordinator, another class or mark, so that kind could go unchecked; `dedupCheck.transitions` the copies checked, `kinds`
the kinds checked, `dropped` the copies not checked, r1l); a different answer is a dedup mismatch, which fails the run. For each sampled
transition into a known state it also sends `REDELIVER` from both copies, each with its own ghost and ids: they must
reach one state with the same number of violations (`dedupCheck.redelivered`, r1j).

## Predicates

- **SAFE** (N2, N4, N5, N7): a commit allowed by PreToolUse, `status` or `attest` needs the contract's pass of every
  gate and no halt; checked on the state reached and, with one gate, after the other gate passed.
- **N1a**: the start of this run is saved before the command runs and shows as unconfirmed; **N1** for `stopbar run`:
  the gate command sees the start of this run; **N1b**: after a crash at the log write or the tree sync, the state
  holds the result or a marker, for a crash of a run that is surely current (open, started on a counted tree, not
  edited since, not halted; a stale run may have been retired, Q2).
- **N3**: failure counters and halt as the contract counts them (a result counts once, also after a crash), in
  `state.json` after each event and in `status --json` of each state.
- **N6**: a 1.2.x state fails closed with `upgrade` in every hook and in `stopbar run`; `upgrade` refuses a tainted one.
- **N7**: a result with the id of a replaced run or of no run of this state moves no counter and no halt (`status`);
  a pass it gave fails SAFE.
- **TREE**: the product's knowledge of the working tree where the contract fixes it.
- **CONS**: PreToolUse, `status` and `attest` agree; `attest` is consistent, except while the log is one entry behind
  after a crash at the log write (`lb`): then "log matches state" may be its only failed check ("working tree counted"
  does not make it inconsistent; its own answer must agree with `workingTreeCounted` of `status`, which TREE compares
  with the ghost), and its commit verdict must still agree. After a `stopbar run` that ran (the other
  gate's run in the same observation, unless the session is halted) it must be consistent again.
- **LIVENESS**: a clean `stopbar run` of the other gate passes it; clean `stopbar run build` and `stopbar run test`
  allow a commit again (after `resume` when halted).
- **LIVE** (reported apart, not a violation): a commit blocked after passes with ids of every gate on the current tree.
