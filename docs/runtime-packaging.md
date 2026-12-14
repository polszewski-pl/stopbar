# Splitting the Stopbar runtime from the verifier

The 1.5.1 tarball still declares gdp-wired 0.60.0 as a production dependency. The hooks can use the generated kernel on their own. Building Stopbar, checking the generated step against the interpreter, running the wrapper probe and producing Lean exports still require the verifier.

## Reproduce the packaging checks

Start at the Stopbar repository root with its locked development dependencies already available, Node.js 22.18 or newer, Git, npm and tar. Use a trusted checkout. This test runs the contents of the archive and creates real commits in throwaway Git repositories. It never pushes.

~~~powershell
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
npm pack --offline --pack-destination $work.FullName
if ($LASTEXITCODE -ne 0) { throw 'Pack failed' }
$archive = Join-Path $work.FullName ('stopbar-' + (node -p "require('./package.json').version") + '.tgz')
node tests/packed-runtime.mjs $archive
~~~

~~~sh
work=$(mktemp -d) &&
npm pack --offline --pack-destination "$work" &&
archive="$work/stopbar-$(node -p "require('./package.json').version").tgz" &&
node tests/packed-runtime.mjs "$archive"
~~~

The two cases extract separate copies of the same archive. In the first, the package must be unable to resolve the prover. A real Git pre-commit hook rejects a staged change after passing checks. The commit succeeds after rebuilding and rerunning the test on the changed code. The verifier commands must report the missing package, and strict diagnostics must report the incomplete kernel check.

The second case copies the exact local prover into the extracted package. It runs strict diagnostics, bundled wrapper regressions, prove and its verify alias, including mutation checks and a Lean export. The Lean compiler runs separately in the existing verify:lean workflow.

Extraction deliberately separates the runtime contract from npm dependency resolution. The normal install-and-test CI job remains necessary. The extra argument **--require-minimal** adds the forward-looking acceptance check. It should fail on 1.5.1 because npm installs gdp-wired by default. Keep the two existing functional checks when changing the manifest.

## Trial the optional peer without changing the release

Run the following command on the same trusted archive. This is a separate offline experiment. It leaves the published manifest and the repository lockfile intact.

~~~sh
node tests/peer-install.mjs "$archive"
~~~

The script uses a private, disposable copy of the package. It moves the exact verifier version into devDependencies and declares the same version as an optional peer. It packs the installed verifier locally and creates a fresh consumer lockfile for each install. Scripts are disabled throughout. The test checks the following expectations for each consumer.

| Consumer | Expected result |
| --- | --- |
| npm ci with Stopbar only | The engine imports and the lock contains zero verifier copies. |
| npm ci with an explicit verifier | Exactly one copy has the pinned version and the kernel module loads. |
| npm exec with Stopbar only | The CLI runs from a fresh cache and cannot resolve the verifier. |
| npm exec with both packages | The CLI runs from another fresh cache and the kernel module loads. |

The npm exec check uses the npm 11 cache layout. This is a packaging test, not a dependency of any hook. It assumes the standard bundled npm layout on Windows. Local archives do not establish registry resolution, global installation behavior or compatibility with other package managers. Recheck all three before changing the default. Do not publish the temporary tarball.

## Verifier diagnostics

Run `npm run build` and then `node --test tests/verifier-diagnostics.mjs tests/verifier-pin.mjs`. These local tests exercise the normal package and the copy installed under `.git/stopbar/runtime`. The latter contains generated JavaScript and build metadata. Its source tree and verifier are not copied.

| Verifier in the current CLI's resolution path | prove / verify | probe wrapper | doctor | doctor --strict |
| --- | --- | --- | --- | --- |
| Missing (`VERIFIER_MISSING`) | 2 | 1 | WARN | 1 |
| Different version (`VERIFIER_MISMATCH`) | 2 | 1 | FAIL | 1 |
| Unreadable metadata or incomplete entry points (`VERIFIER_INVALID`) | 2 | 1 | FAIL | 1 |
| Exact release with all three entry points | Run proofs | Run probe | Compare kernel | Compare kernel and run canary |

The table describes the kernel link check. Other failures can independently make doctor exit 1. The wrapper is the default target when no file or command is supplied. Git hooks, project file targets and command probes do not require the verifier.

Run proof commands from a trusted complete installation of Stopbar with `gdp-wired@0.60.0` available to that installation. Check the dependency tree with `npm ls stopbar gdp-wired` from the directory of a local installation. Restore the locked dependencies if needed. The CLI does not download the verifier. Its version check is a compatibility check. It cannot authenticate code supplied by the operator.

## Upgrade path

1. Keep the current installation contract in 1.5.x. Run the package comparison manually against release candidates.
2. In a trial branch, keep the exact version as a development dependency and evaluate an optional peer dependency. Check resolution in local and global installs and npm exec. A missing verifier must produce actionable diagnostics for prove, verify and wrapper probes. A mismatched verifier must never count as a successful check. Do not fetch code in a hook.
3. If resolution is ambiguous, distribute a separate public verifier with explicit compatibility checks. Keep the DSL, generator, induction, mutants, interpreter and Lean verification public and mandatory in release CI.
4. Before a breaking default change, publish upgrade instructions and require the extra manifest check plus clean npm installs with and without the verifier. Target 2.0 for any change that removes commands from the default installation.
