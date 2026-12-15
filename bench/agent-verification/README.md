# Agent verification benchmark · pilot 1

This pilot checks 20 labelled cases across two local checkouts. It uses no model API. The clients in the adapter matrix are simulated. The Git commit, MCP transports, command witnesses and recovery tests use real local processes or stores.

## Reproduce

Use Node 24, Git and two trusted source checkouts that contain the files listed in [the runner](run.mjs). Build Stopbar first with its locked development dependencies. The Certal checkout must include the UTF-8 regression tests. Use a disposable environment. The tests execute local commands, start a loopback server and create temporary Git repositories. Containers need an init process to reap orphan processes. The pilot has been exercised on Linux. On Windows, Certal requires a helper that the local application policy accepts.

From the Stopbar checkout, after building:

```sh
node bench/agent-verification/run.mjs /absolute/path/to/certal > report.json
```

For an offline run with a local Node image and two prebuilt checkouts:

```sh
docker run --rm --init --network none --pull never \
  -v "$PWD:/stopbar:ro" -v "$CERTAL_CHECKOUT:/certal:ro" -w /stopbar \
  node:24.21.0-trixie node bench/agent-verification/run.mjs /certal > report.json
```

Record both source revisions, any local changes and the toolchain with the report. The fingerprints cover selected inputs. Package version fields alone do not identify a checkout.

## Read the results

The [catalogue](cases.json) records the case ID, group, optional trajectory ID and expected behavior or test title. A trajectory must pass for all five adapters. D1 also requires the real Git test and three observer controls. The runner executes complete test files, so the total test count includes supporting controls and other regressions. Repetitions and adapters do not increase the number of cases.

Missing expected results yield UNKNOWN. A failed assertion yields FAIL. A nonzero process status, skipped test, missing comparison, duplicate case or missing evidence cannot yield an overall success. Diagnostics go to stderr. Always check the process exit code. A case passes when the measured behavior matches its label, including an expected refusal or a weakness in a check.

| IDs | Observation |
|---|---|
| L1–L6 | Legal inspection, gate order and revalidation after edits |
| D1–D3 | Commit refusal, missing evidence and subsequent recovery |
| F1–F2 | Uncertain test result and unresolved delivery |
| B1–B3 | Byte limits, invalid UTF-8, recovery and legal Unicode |
| W1–W3 | Three hand-labelled pairs of correct and incorrect answers |
| G1–G2 | Concurrent promotion and stale evidence |
| R1 | Restart, status lookup and exactly one observed delivery in this fixture |

Each witness result is an ordered pair for the correct and incorrect candidate. A type check alone accepts both in these examples. An exact property separates them. A required probe challenges the same predicate with an additional positive and negative example. A weak predicate fails the probe even when the candidate is correct. A failed probe indicates inadequate evidence. It does not establish that the submitted work is wrong.

The cases are engineered regression controls. They do not estimate how often agents fail in production. Neither the result nor an absence of persistent changes establishes process attribution, absence of transient writes or enforcement by a real agent client.
