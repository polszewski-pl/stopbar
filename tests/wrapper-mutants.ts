// Mutants of the wrapper: each Wnn re-creates, as a text patch, a bug found in an earlier review of the hooks, `stopbar
// run`, the state store, the command classifier, the human commands or the build. Each one must be killed by the test it
// names (the test fails on the mutant and passes on the original), not by any test.
// Usage: node tests/wrapper-mutants.ts [--jobs N] [--only W01,W02]   (exit 0 only if every mutant is killed)
//        node tests/wrapper-mutants.ts --apply Wnn <dir>                 (patch one copy of the tree; prints OK or an error)
// Every mutant runs on its own copy of the tree in os.tmpdir() (node_modules linked), built with scripts/build.ts. A
// control copy without a patch runs every named test first: a test that fails there kills nothing.
import {spawn} from 'node:child_process'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {availableParallelism, tmpdir} from 'node:os'
import {basename, dirname, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
type Edit = {file: string; find: string; replace: string}
type Mutant = {id: string; bug: string; edits: Edit[]; test: {file: string; name: string}}
const HOOK = 'src/hook.ts'
const UNMATCHED_STEP = "      step(ctx, {op: 'SHELL', risky: false, cost: cfg.costPerCall}, `post:unmatched-gate-run:${gate}`, {}, true)"
const ID_OLDER = "    return runs.done?.includes(id) ? {older: 'superseded'} : {older: 'uncertain'}"

export const MUTANTS: Mutant[] = [
  {id: 'W01', bug: 'a result the kernel refuses (halted or budget) does not leave the gate unconfirmed (notRun without markUnconfirmed)',
    edits: [{file: HOOK, find: '      if (notRun) {\n        markUnconfirmed(ctx, gate)\n', replace: '      if (notRun) {\n'}],
    test: {file: 'tests/unit/gate-recovery.test.ts', name: 'G test client, halted: a failure the kernel does not take keeps the gate unconfirmed after resume and a restart'}},
  {id: 'W02', bug: 'the unconfirmed mark is written after the event log entries instead of before them',
    edits: [{file: HOOK, find: '    if (ctx.dirty) { writeState(repo, ctx.s); ctx.dirty = false }\n    for (const e of logs) appendEvent(repo, e)\n',
      replace: '    for (const e of logs) appendEvent(repo, e)\n    if (ctx.dirty) { writeState(repo, ctx.s); ctx.dirty = false }\n'}],
    test: {file: 'tests/unit/gate-durability.test.ts', name: 'H test, fault in the interrupt entry: an interrupted retry of an unconfirmed gate closes its run on disk before the log, so a late pass of that run confirms nothing'}},
  {id: 'W03', bug: 'the result of a run started on another tree is recorded (no check of the run revision and snapshot)',
    edits: [{file: HOOK, find: '    const ownStale = !!own && (own.rev !== curRev || own.snapshot !== ctx.s.snapshot)\n', replace: '    const ownStale = false\n'}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'kept: a run whose tree changed meanwhile records nothing and leaves no open run at the new revision'}},
  {id: 'W04', bug: 'an interrupted retry after an unconfirmed gate brings back the old pass (startRun on the same revision without unconfirmed)',
    edits: [{file: HOOK, find: '  const pending = openRuns(ctx.s).includes(gate)\n', replace: '  const pending = false\n'}],
    test: {file: 'tests/unit/gate-interrupt.test.ts', name: 'K test, halted, id retry (#1): interrupted retries keep the gate unconfirmed; a result of a retry decides'}},
  {id: 'W05', bug: 'an uncertain result during an open run does not mark that run unconfirmed',
    edits: [{file: HOOK, find: '        if (o && !o.unconfirmed) {', replace: '        if (false && o && !o.unconfirmed) {'}],
    test: {file: 'tests/unit/gate-interrupt.test.ts', name: 'Q test (#1): an id-less result during a run with an id marks that run, so its interrupt keeps the gate unconfirmed'}},
  {id: 'W06', bug: 'an id-less pass with one waiting start passes the gate',
    edits: [{file: HOOK, find: "  if (single) return stale ? {own: open} : {own: open, older: 'uncertain', idless: true}\n", replace: '  if (single) return {own: open}\n'}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'N2 test: an id-less pass after an id-less start leaves the gate unconfirmed, after a green gate too'}},
  {id: 'W07', bug: 'path of 1.2: an id-less result with no start at all passes the gate (waiting === undefined)',
    edits: [{file: HOOK, find: "  return {older: 'uncertain', idless: true}\n}\n",
      replace: "  return waiting === undefined ? {own: {id: 'w07', rev: decode(ctx.s.kernel).treeRev, snapshot: ctx.s.snapshot}} : {older: 'uncertain', idless: true}\n}\n"}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'N2 test, fresh state: a pass reported without a start and without a run id leaves the gate unconfirmed (recovery by stopbar run)'}},
  {id: 'W08', bug: 'an id-less failure raises the failure counter',
    edits: [{file: HOOK, find: UNMATCHED_STEP, replace: UNMATCHED_STEP.replace("{op: 'SHELL', risky: false, cost: cfg.costPerCall}",
      "idless && failure ? (gate === 'build' ? {op: 'RUN_BUILD', passed: false, cost: cfg.costPerCall} : {op: 'RUN_TESTS', passed: false, fullSuite: true, cost: cfg.costPerCall}) : {op: 'SHELL', risky: false, cost: cfg.costPerCall}")}],
    test: {file: 'tests/unit/gate-counters.test.ts', name: 'N3 test: an id-less failure without a start after a green gate leaves it unconfirmed and counts nothing'}},
  {id: 'W09', bug: 'an id-less result without an exit status and without a start keeps the old pass',
    edits: [{file: HOOK, find: "    } else if (gate && older === 'uncertain' && !(idless && own && !failure && unknown)) {",
      replace: "    } else if (gate && older === 'uncertain' && !(idless && !failure && unknown)) {"}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'R7b N4 test: a result that names no saved run (no exit status, no start, no id) leaves the gate unconfirmed and pays the cost'}},
  {id: 'W10', bug: 'a background result with an unknown id keeps the old pass',
    edits: [{file: HOOK, find: "    } else if (!failure && bg && !(gate && older === 'uncertain' && !own) && (", replace: '    } else if (!failure && bg && ('}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'R7b N4 test: a result that names no saved run (background, unknown id) leaves the gate unconfirmed and pays the cost'}},
  {id: 'W11', bug: 'a result with an unknown id while another run is open is superseded instead of uncertain',
    edits: [{file: HOOK, find: ID_OLDER, replace: "    return runs.done?.includes(id) || open ? {older: 'superseded'} : {older: 'uncertain'}"}],
    test: {file: 'tests/unit/gate-attribution-runs.test.ts', name: 'R7b N2 test: a pass with an unknown id while run a is open, then a user interrupt of a: the gate stays unconfirmed'}},
  {id: 'W12', bug: '`stopbar run`: status === null without SIGINT counts as a failure (r.status ?? 1)',
    edits: [{file: 'src/run.ts', find: "  return {unknown: r.signal ? `was ended by ${r.signal}` : 'ended without an exit status or a signal'}", replace: '  return {exit: r.status ?? 1}'}],
    test: {file: 'tests/unit/gate-interrupt.test.ts', name: 'N5: endedOf tells an exit code, a confirmed interrupt and an unknown end apart'}},
  {id: 'W13', bug: 'a recognised failure delivered again is counted a second time',
    edits: [{file: HOOK, find: ID_OLDER, replace: "    return runs.done?.includes(id) ? {own: {id, rev: decode(ctx.s.kernel).treeRev, snapshot: ctx.s.snapshot}} : {older: 'uncertain'}"}],
    test: {file: 'tests/unit/gate-counters.test.ts', name: 'N3 test: a failure of the current run with an id is counted once, also when delivered again after a restart'}},
  {id: 'W14', bug: 'HUMAN_ONLY has no view with the backslashes dropped (`stopbar clear\\-secret`)',
    edits: [{file: 'src/classify.ts', find: "  const esc = shell === 'powershell' ? /`\\r?\\n?/g : /\\\\\\r?\\n?/g\n", replace: "  const esc = shell === 'powershell' ? /`\\r?\\n?/g : /(?!)/g\n"}],
    test: {file: 'tests/unit/kernel-v3.test.ts', name: 'K4 PreToolUse: a backslash outside quotes (bash drops it: \\x -> x) does not hide clear-secret, approve-tests or approve-shell'}},
  {id: 'W15', bug: "HUMAN_ONLY has no view after the quotes are read once the backslashes dropped (`echo \\'; stopbar a\\p\"p\"rove-tests`)",
    edits: [{file: 'src/classify.ts', find: 'unescaped, unquoteShellWords(unescaped), ', replace: 'unescaped, '}],
    test: {file: 'tests/unit/classify.test.ts', name: 'self-protection: a quote escaped in a double-quoted text that a shell reads again (eval, bash -c) hides no human-only command'}},
  {id: 'W16', bug: 'HUMAN_ONLY has no view without the PowerShell backticks (``clear`-secret``)',
    edits: [{file: 'src/classify.ts', find: "  const esc = shell === 'powershell' ? /`\\r?\\n?/g : /\\\\\\r?\\n?/g\n", replace: "  const esc = shell === 'powershell' ? /(?!)/g : /\\\\\\r?\\n?/g\n"}],
    test: {file: 'tests/unit/kernel-v3.test.ts', name: 'K4 PreToolUse: a backslash outside quotes (bash drops it: \\x -> x) does not hide clear-secret, approve-tests or approve-shell'}},
  {id: 'W17', bug: 'scripts/build.ts with a local OPS list without CLEAR_SECRET',
    edits: [{file: 'scripts/build.ts', find: "const {kernel, OPS} = await import(pathToFileURL(join(SRC, 'kernel.ts')).href)\n",
      replace: "const {kernel, OPS: OPS_ALL} = await import(pathToFileURL(join(SRC, 'kernel.ts')).href)\nconst OPS = OPS_ALL.filter((op: string) => op !== 'CLEAR_SECRET')\n"}],
    test: {file: 'tests/unit/kernel-v3-wiring.test.ts', name: 'W1: the op codec of dist/kernel.gen.js keeps codes 0-9 of 1.2.x and gives CLEAR_SECRET code 10; it is the OPS tuple of src/kernel.ts'}},
  {id: 'W18', bug: 'the hint for the human approval of tests names treeRev instead of suspRev',
    edits: [{file: HOOK, find: ' --rev ${v.suspRev}\\`', replace: ' --rev ${v.treeRev}\\`'}],
    test: {file: 'tests/unit/kernel-v3-wiring.test.ts', name: 'W2: with treeRev != suspRev the commit block, status and attest name `approve-tests --rev <suspRev>`'}},
  {id: 'W19', bug: 'the hook migrates a version 2 state on the fly instead of refusing it',
    edits: [{file: 'src/store.ts', find: "  if (isV2(parsed)) throw new FailClosed(`${V2_HINT}: ${f}`, 'a human runs `stopbar upgrade` (state with tainted tests: `stopbar reset`)')\n",
      replace: "  if (isV2(parsed)) { const old = validateStateV2(parsed), v2 = old.kernel.scalars as Record<string, number>, scalars: Record<string, number> = {}\n" +
        "    for (const c of CODEC.state) scalars[c.name] = c.name === 'suspRev' || c.name === 'gSuspRev' || c.name === 'gMaxAppr' ? 0 : v2[c.name]\n" +
        '    const s = validateState({...old, version: KERNEL_VERSION, kernel: {scalars, maps: old.kernel.maps}}); writeState(r, s); return s }\n'}],
    test: {file: 'tests/unit/kernel-v3.test.ts', name: 'K3 hook and doctor: a version 2 state.json fails closed, names `stopbar upgrade`, and nothing is written'}},
  {id: 'W20', bug: '`reset` overwrites events.jsonl instead of appending a boundary entry',
    edits: [{file: 'src/commands.ts', find: '      writeState(repo, s)\n      // the log is append-only', replace: '      writeState(repo, s); rmSync(paths(repo).events, {force: true})\n      // the log is append-only'}],
    test: {file: 'tests/unit/kernel-v3.test.ts', name: 'K3 reset: with testsTainted the event log is only appended to (human:reset, kernelVersion 3, prevTestsTainted true)'}},
  {id: 'W21', bug: 'path of 1.1.0-1.2.3: the adapters read the exit code from the text of the result (a phrase such as "exited with code 0", a JSON text)',
    edits: [{file: 'src/adapters/types.ts', find: 'export function exitInfoIn(r: unknown): ExitInfo | undefined {\n  if (!isObject(r)) return undefined\n',
      replace: 'export function exitInfoIn(r: unknown): ExitInfo | undefined {\n  if (typeof r === \'string\') {\n    const t = r.trim()\n' +
        '    if (t.startsWith(\'{\')) { try { return exitInfoIn(JSON.parse(t)) } catch { /* plain text */ } }\n' +
        '    const m = /(?:exit(?:ed with)?[ _]?code|exit status)\\s*[:=]?\\s*(-?\\d+)/i.exec(t)\n' +
        '    return m ? {code: Number(m[1]), interrupted: false, isError: false} : undefined\n  }\n  if (!isObject(r)) return undefined\n'}],
    test: {file: 'tests/unit/adapter-ids.test.ts', name: 'codex: a result with the exit code only in text, in a JSON text or below result or output gives no exit code'}},
  {id: 'W22', bug: 'path of 1.0.0-1.2.3: a secret read whose READ_SECRET step the kernel does not execute (the budget) reaches the client unrecorded',
    edits: [{file: HOOK, find: '          if (!after.secretTainted) return {code: 2, msg: SECRET_NOT_RECORDED}\n          break scan\n', replace: '          break scan\n'}],
    test: {file: 'tests/unit/kernel-v3-wiring.test.ts', name: 'budget: a secret read (Read file_path) that the kernel does not record is refused, and logged'}},
  {id: 'W23', bug: 'path of 1.0.0-1.2.3: a build or full test command is a gate run whatever directory it runs in',
    edits: [{file: 'src/repo.ts', find: '  try { return real(root) === real(dir) } catch { return false }\n', replace: '  return true\n'}],
    test: {file: 'tests/unit/adapter-ids.test.ts', name: 'codex: a full test run outside the repository root passes no gate, with or without a run id and a directory in the post event'}},
  {id: 'W24', bug: 'path of 1.0.0-1.2.3: with HEAD on a branch without a commit every changed test counts as new, also when the repository has commits',
    edits: [{file: 'src/repo.ts', find: '    if (hasCommit(root)) out.headWithoutCommit = true\n', replace: ''}],
    test: {file: 'tests/unit/repo-snapshot-hook.test.ts', name: 'a test weakened while HEAD has no commit but the repository has one taints; in a repository without a commit a test file stays new'}},
  {id: 'W25', bug: 'a failed partial test run that the kernel does not count (halted or at the budget) leaves the earlier full pass of the tree in place',
    edits: [{file: HOOK, find: "      if (notRun && !passed) {\n        markUnconfirmed(ctx, 'test')\n", replace: '      if (notRun && !passed) {\n'}],
    test: {file: 'tests/unit/kernel-v3-wiring.test.ts', name: 'budget: a failed partial test run that the kernel does not count leaves the test gate unconfirmed, so the earlier full pass allows no commit'}},
  {id: 'W26', bug: 'the run id of a gate command outside the repository root is not closed, so its result event without the directory is unmatched and leaves the gate unconfirmed',
    edits: [{file: HOOK, find: '      if (id !== undefined && !runs.done?.includes(id) && runs.build?.id !== id && runs.test?.id !== id) { ctx.s.runs = {...runs, done: keepDone(runs.done, id)}; ctx.dirty = true }\n', replace: ''}],
    test: {file: 'tests/unit/adapter-ids.test.ts', name: 'codex: a full test run in the repository root passes the gate; a failure outside the root then counts nothing'}},
  {id: 'W27', bug: 'with HEAD without a commit a failing `git rev-list` counts as no history, so a changed test counts as new',
    edits: [{file: 'src/repo.ts', find: "  try { return git(root, ['rev-list', '-n', '1', '--all', '--reflog']).trim() !== '' } catch { return true }\n",
      replace: "  try { return git(root, ['rev-list', '-n', '1', '--all', '--reflog']).trim() !== '' } catch { return false }\n"}],
    test: {file: 'tests/unit/repo-snapshot-hook.test.ts', name: 'HEAD without a commit and a failing `git rev-list` (a broken ref): the history counts as existing, so a new test file is suspicious'}},
  {id: 'W28', bug: 'path of 1.0.0-1.2.3: Monitor is no shell tool, so its command passes PreToolUse without any rule (commit gate, self-protection, secret read, budget)',
    edits: [{file: HOOK, find: "const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor'])\n", replace: "const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])\n"}],
    test: {file: 'tests/unit/monitor-tool.test.ts', name: 'Monitor: git commit with red gates is refused as through Bash, also with --no-verify'}},
  {id: 'W29', bug: 'Monitor is a shell tool whose command does not count as a background run, so its gate command opens a run and its post event passes the gate',
    edits: [{file: HOOK, find: "  return tool === 'Monitor' || ti.run_in_background === true", replace: '  return ti.run_in_background === true'}],
    test: {file: 'tests/unit/monitor-tool.test.ts', name: 'Monitor: the build or full test command is refused as a background gate command, opens no run, and its post events (with or without a run id) pass and fail no gate'}},
  {id: 'W30', bug: 'Monitor with the ws source (a WebSocket connection) or with an empty command is no outbound call, so it passes after a secret read',
    edits: [{file: HOOK, find: "  if (tool === 'Monitor' && monitorOutbound(ti)) {", replace: '  if (false) {'}],
    test: {file: 'tests/unit/monitor-tool.test.ts', name: 'Monitor with the ws source is an outbound call: after a secret read it pauses as WebFetch, approve-shell lets one call through, and it pays the cost of a call'}},
  {id: 'W31', bug: 'the post side does not take Monitor as a background call, so its post event with the run id of a run that Bash opened passes the gate',
    edits: [
      {file: HOOK, find: '    const bg = isBackgroundInput(tool, ti) || signals.background === true', replace: "    const bg = isBackgroundInput('Bash', ti) || signals.background === true"},
      {file: HOOK, find: '    const refusedBg = !!gate && isBackgroundInput(tool, ti) &&', replace: "    const refusedBg = !!gate && isBackgroundInput('Bash', ti) &&"},
    ],
    test: {file: 'tests/unit/monitor-tool.test.ts', name: 'Monitor: a post event with the run id of a run that Bash opened passes no gate; a failure event counts as for Bash in the background'}},
]

/** Applies the edits of one mutant to the tree in `dir`; each `find` must occur exactly once. */
export function applyMutant(m: Mutant, dir: string) {
  for (const e of m.edits) {
    const f = join(dir, e.file), text = readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
    const at = text.indexOf(e.find)
    if (at < 0) throw new Error(`${m.id}: the text to patch is not in ${e.file}`)
    if (text.indexOf(e.find, at + 1) >= 0) throw new Error(`${m.id}: the text to patch occurs more than once in ${e.file}`)
    writeFileSync(f, text.slice(0, at) + e.replace + text.slice(at + e.find.length))
  }
}

const SKIP = new Set(['node_modules', 'dist', '.git', '.test-out', '.e2e-tmp', '.fuzz-tmp', '.bench-tmp', 'results'])
/** A copy of the tree in os.tmpdir() with node_modules linked (a junction on Windows). */
function copyTree(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `stopbar-mutant-${tag}-`)))
  cpSync(ROOT, dir, {recursive: true, filter: (src) => { const rel = relative(ROOT, src); return rel === '' || !SKIP.has(rel.split(sep)[0]) }})
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  return dir
}
const clean = (dir: string) => rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50})

function exec(args: string[], cwd: string, timeoutMs: number): Promise<{code: number; out: string}> {
  return new Promise((ok) => {
    const ch = spawn(process.execPath, args, {cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
    let out = ''
    const t = setTimeout(() => ch.kill(), timeoutMs)
    ch.stdout.on('data', (d) => { out += d }); ch.stderr.on('data', (d) => { out += d })
    ch.on('close', (code) => { clearTimeout(t); ok({code: code ?? 1, out}) })
  })
}
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** TAP escapes `#` and `\` in a test name. */
const tapName = (s: string) => s.replace(/\\#/g, '#').replace(/\\\\/g, '\\')
/** Runs the named tests of one file in `dir`: which passed and which failed (by name). */
async function runNamed(dir: string, file: string, names: string[]): Promise<{passed: Set<string>; failed: Set<string>; out: string}> {
  const pattern = `^(?:${[...new Set(names)].map(reEscape).join('|')})$`
  const r = await exec(['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, file], dir, 20 * 60_000)
  const passed = new Set<string>(), failed = new Set<string>()
  for (const l of r.out.split('\n')) {
    const m = /^(not ok|ok) \d+ - (.*?)(?: # .*)?$/.exec(l.trimEnd())
    if (m && !/# SKIP/.test(l)) (m[1] === 'ok' ? passed : failed).add(tapName(m[2]))
  }
  return {passed, failed, out: r.out}
}
async function pool<T, R>(items: T[], jobs: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const res: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({length: Math.min(jobs, items.length)}, async () => { while (next < items.length) { const i = next++; res[i] = await f(items[i]) } }))
  return res
}

const argv = process.argv.slice(2)
const arg = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined }
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (argv[0] === '--apply') {
    const m = MUTANTS.find((x) => x.id === argv[1])
    try {
      if (!m || !argv[2] || !existsSync(argv[2])) throw new Error('usage: --apply <Wnn> <dir of a copy of the tree>')
      applyMutant(m, argv[2]); console.log('OK')
    } catch (e) { console.log(`ERROR: ${(e as Error).message}`); process.exitCode = 1 }
  } else {
    const jobs = Number(arg('jobs') ?? Math.max(1, Math.min(4, availableParallelism() - 1)))
    const only = arg('only')?.split(',')
    const chosen = MUTANTS.filter((m) => !only || only.includes(m.id))
    const t0 = Date.now()
    const runId = `mutants-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`
    const outDir = join(ROOT, '.test-out', runId); mkdirSync(outDir, {recursive: true})
    // control: every named test passes on the tree without a patch
    const byFile = new Map<string, string[]>()
    for (const m of chosen) byFile.set(m.test.file, [...(byFile.get(m.test.file) ?? []), m.test.name])
    const control = copyTree('control')
    let controlOk = true
    try {
      const b = await exec(['scripts/build.ts'], control, 5 * 60_000)
      if (b.code !== 0) throw new Error(`control build failed: ${b.out.slice(-500)}`)
      const res = await pool([...byFile], jobs, async ([file, names]) => ({file, names, r: await runNamed(control, file, names)}))
      for (const {file, names, r} of res) for (const n of new Set(names)) {
        if (!r.passed.has(n) || r.failed.has(n)) { controlOk = false; console.log(`CONTROL FAIL ${file} :: ${n}`); writeFileSync(join(outDir, `control-${basename(file)}.log`), r.out) }
      }
    } finally { clean(control) }
    const rows = await pool(chosen, jobs, async (m) => {
      const t = Date.now(), dir = copyTree(m.id.toLowerCase())
      try {
        applyMutant(m, dir)
        const b = await exec(['scripts/build.ts'], dir, 5 * 60_000)
        // a build that refuses the mutant is no kill by the named test
        if (b.code !== 0) return {m, result: 'error: build failed', s: (Date.now() - t) / 1000, out: b.out}
        const r = await runNamed(dir, m.test.file, [m.test.name])
        const result = r.failed.has(m.test.name) ? 'killed' : r.passed.has(m.test.name) ? 'SURVIVED' : 'error: the named test did not run'
        return {m, result, s: (Date.now() - t) / 1000, out: r.out}
      } catch (e) { return {m, result: `error: ${(e as Error).message}`, s: (Date.now() - t) / 1000, out: ''} } finally { clean(dir) }
    })
    for (const r of rows) {
      console.log(`${r.m.id}  ${r.result.padEnd(8)}  ${r.s.toFixed(0).padStart(4)} s  ${r.m.edits.map((e) => e.file).join(', ')}  <- ${r.m.test.file} :: ${r.m.test.name}`)
      if (r.result !== 'killed') writeFileSync(join(outDir, `${r.m.id}.log`), r.out)
    }
    const killed = rows.filter((r) => r.result === 'killed').length
    writeFileSync(join(outDir, 'mutants.json'), JSON.stringify({date: new Date().toISOString(), controlOk, killed, total: rows.length, seconds: Math.round((Date.now() - t0) / 1000),
      mutants: rows.map((r) => ({id: r.m.id, bug: r.m.bug, files: r.m.edits.map((e) => e.file), test: r.m.test, result: r.result, seconds: Math.round(r.s)}))}, null, 1) + '\n')
    const ok = controlOk && killed === rows.length
    console.log(`MUTANTS ${ok ? 'PASS' : 'FAIL'}: ${killed}/${rows.length} killed by their named tests${controlOk ? '' : ', control failed'} in ${((Date.now() - t0) / 1000).toFixed(0)} s (report ${relative(ROOT, outDir)})`)
    process.exitCode = ok ? 0 : 1
  }
}
