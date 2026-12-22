# Qualifying Stopbar operations

These checks use the build from this checkout. Run `npm run build` first.

Release pull requests run the command hook on Windows, Linux and macOS.
The stability workflow verifies the platform binary against a pinned SHA-256
from the [Claude Code 2.1.326 manifest](https://downloads.claude.ai/claude-code-releases/2.1.326/manifest.json).

The client checks require an installed Claude Code and Git. Use a disposable
test host. The scripts use a local model stub, temporary settings and synthetic
files. They never need an account. Each script starts its own loopback server
and closes it on exit.

## Installed command hook

Run `node bench/operations/claude-command.ts`. The client loads the local
project settings written by `stopbar init --hooks claude`. The test leaves
the generated hook commands and failure policies intact. Only Write is
available to the client.

| Operation | Evidence required |
| --- | --- |
| Write a new file | PreToolUse and PostToolUse exit 0. Only the expected file and bytes appear. |
| Write a protected configuration | Stopbar records the path and refusal. PreToolUse exits 2 and the file stays absent. |
| Write with the private runtime unavailable | The client reports a hook error. No Stopbar verdict is claimed and no file appears. |
| Write after restoring the runtime | The second legal write succeeds. Both hook events exit 0. |

The test checks the Git index, refs and HEAD after each result. It never
treats a client error alone as proof that Stopbar refused an operation.
The first Stop must reject the unverified turn. The model stub answers
one follow-up request after that rejection. A successful client exit does
not certify a build or allow a commit.

The independent snapshots show changes between sampling points. They cannot
identify the writer or detect every transient change. They exclude the
private journal and do not cover the network or other directories.

## Shell gate with the client

Run `node bench/operations/claude-shell.ts`. A local model stub asks the client
to run the test command of a disposable repository. The program, the hook
calls, the answer of the client, the gate and Git are read apart.

| Step | Evidence required |
| --- | --- |
| Test passes | The program ended, the client reports success and the gate counts it. |
| Test exits 3 | The client reports an error and nothing is counted. A commit is then refused and changes nothing. |
| Test outlives its timeout | Nothing is counted, now or after a late end. |
| The runtime disappears before the response hook | The program ended, but no hook reported it. Nothing is counted. |
| The client is ended during the test | No answer exists. Nothing is counted, now or after a late end. |
| Retry in a new session, then a commit | The pass is counted, one commit appears and the client exits 0. |

`lateEnd` in the report shows whether the program did end after the answer. A
client may end it instead. What the client says about a timeout or a lost
response is recorded, not judged. In a local Windows run, Claude Code 2.1.355 reported both to the model
as a success. Stopbar counted neither. The result holds only for the printed
client version, the Bash tool and that platform.

## Commits with and without the gate

Run `node bench/operations/git-gate.ts`. It needs no client. Four scenarios
(stale code after a pass, failed build with a passing test, interrupted rerun
after a pass, and clean pass) run in identical repositories with and without
Stopbar, three times each. The control must commit all 12 times. The protected
arm must refuse 9 commits and let 3 through.

Git and the file system show the effect. Stopbar's log is read only for the
entry of its hook. Exit 2 means that the control was broken, or that a run did
not finish, is missing or is repeated. The report then says nothing about the
gate.

## HTTP characterization

Run `node bench/operations/claude-local.ts` separately. It supplies test HTTP
responses instead of installing the command hooks. An unexpected write makes
this check fail. Keep the report separate from the command hook result.

## Executable Lean comparison

Use the local `stopbar-lean:4.34.0` image. Both commands run Docker without
network access. The first command generates the Lean project in `.test-out`.

```sh
node scripts/verify-lean.ts
node bench/operations/compare-lean.ts
```

On a host with the pinned Lean toolchain, pass `--local` to both commands.
The second command then reuses the first command's Lake build. CI runs
this comparison on Ubuntu, including when a release calls the CI workflow.

The second command compares the generated project entry point with the
checked-in proof file. It replays fixed cases and seeded requests through
the JavaScript runtime, the rule interpreter and Lean. The Lean runner uses
the definitions of `Kern.MReach` for scalar state. It refuses machines
with maps or a different input layout.

Each row contains two parameters to reset the state or nine input fields
to request a transition. A rejected assumption leaves the previous state
in place. The comparison checks all 21 scalar fields and the decoded state.
Two negative controls must catch a changed revision and an incorrect decision
decoder. A mismatch reports the seed, trace and input prefix.

The three implementations share the rule definition. Agreement on these
traces cannot establish that the rule covers every requirement. Filesystem
classification, client enforcement, timeouts and configuration handling are
outside the kernel proof.
