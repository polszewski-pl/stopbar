// ATTEST: a deterministic attestation of the session from the current state and the event log. The same state and log
// give the same report byte for byte (no clock, no machine name). The sha256 of events.jsonl is the anchor for signing in
// a later version. Probe evidence: the latest `probe:result` per target, and whether its tree is the current one.
// Read-only for Stopbar state: it refreshes only the private snapshot index to see the working tree.
import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import {decode, initKernel, MACHINE, type View} from './engine.ts'
import {secretReason} from './commands.ts'
import {reviewProblem} from './review-tests.ts'
import {commitVerdict, openRuns} from './hook.ts'
import {gateOutcomes, gatesWithoutResult, missingResult} from './outcomes.ts'
import {findRepo, git, snapshot} from './repo.ts'
import {type JournalChain, KERNEL_VERSION, kernelVersionOf, paths, readConfig, readState, VERSION, verifyJournal, withLock} from './store.ts'

/** One line on the hash chain of events.jsonl, for `stopbar attest` and `stopbar doctor`: the count and the head, then the
 *  first problem with its line (manipulation), or what a process that ended mid-call left (no manipulation). */
export function chainDetail(c: JournalChain): string {
  const after = c.afterStateHead === null ? '' : c.afterStateHead === 0 ? '; state.json names that head' : `; ${c.afterStateHead} entr${c.afterStateHead === 1 ? 'y' : 'ies'} after the head state.json names`
  const recovered = c.recovered.tornLines || c.recovered.stateBehind ? `; taken in after earlier crashes: ${c.recovered.tornLines} torn line(s), ${c.recovered.stateBehind} call(s) that began with state.json behind the journal` : ''
  const size = (c.entries ? `${c.entries} chained entr${c.entries === 1 ? 'y' : 'ies'} from line ${c.firstLine}, head ${c.head}${after}` : 'no chained entry yet (the next entry starts the chain)') + recovered
  const notes = c.notes.length ? `; note: ${c.notes.join('; ')}` : ''
  if (c.status === 'broken') {
    const first = c.problems.find((p) => p.line === c.firstBadLine) ?? c.problems[0]
    const more = c.problems.filter((p) => p !== first)
    return `${c.problemCount} problem(s), the first at line ${c.firstBadLine} (${first.rule}): ${first.detail}` +
      `${more.length ? `; also at line ${more.slice(0, 5).map((p) => `${p.line} (${p.rule})`).join(', ')}${c.problemCount > 6 ? ', ...' : ''}` : ''}; ${size}${notes}. ` +
      'No crash leaves this: a human compares events.jsonl with a copy; `stopbar reset` starts a new chain and keeps these lines as evidence'
  }
  // read while a live process held the lock: what looks unfinished may be that call, and no process has ended
  if (c.status === 'crash' && c.busy) return `${size}; a call is in progress (a live process holds the lock, or state.json changed during the read): the end of the journal and the head in state.json were not compared; run the command again${notes}`
  if (c.status === 'crash') return `${size}; no manipulation, a process ended mid-call: ${c.crash.join('; ')}${notes}`
  return `${size}${notes}`
}

const FIELDS = ['treeRev', 'suspRev', 'buildOkRev', 'testsOkRev', 'spent', 'capNow', 'testFails', 'buildFails', 'halted', 'testsTainted', 'secretTainted', 'shellToken'] as const

export function attestation(repoDir: string) {
  const repo = findRepo(repoDir)
  return withLock(repo, () => {
    const cfg = readConfig(repo), s = readState(repo), v = decode(s.kernel)
    const f = paths(repo).events
    const raw = existsSync(f) ? readFileSync(f) : Buffer.alloc(0)
    const events: {line: number; e: Record<string, any>}[] = [], torn: number[] = []
    // a line that is JSON and no object (null, a number, a list) is an entry with no field: the chain check reports it
    const entryOf = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {value: v})
    raw.toString('utf8').split('\n').forEach((l, i) => { if (!l) return; try { events.push({line: i + 1, e: entryOf(JSON.parse(l))}) } catch { torn.push(i + 1) } })
    let head: string | null = null, headTree: string | null = null
    try { head = git(repo.root, ['rev-parse', '-q', '--verify', 'HEAD']); headTree = git(repo.root, ['rev-parse', 'HEAD^{tree}']) } catch { /* no commit yet */ }
    const now = snapshot(repo)

    const steps = events.filter(({e}) => e.req && typeof e.req.op === 'string')
    const human = events.filter(({e}) => typeof e.source === 'string' && e.source.startsWith('human:'))
    const approvals = human.map(({line, e}) => ({line, ts: e.ts, action: e.source.slice('human:'.length),
      ...(e.req?.approveRev !== undefined && e.source === 'human:approve-tests' ? {revision: e.req.approveRev} : {}),
      ...(e.source === 'human:approve-tests' && e.carriedFrom ? {carriedFrom: {entry: e.carriedFrom.entry, ts: e.carriedFrom.ts}} : {}),
      ...(e.req?.extra !== undefined && e.source === 'human:resume' ? {extra: e.req.extra} : {}),
      ...(e.source === 'human:clear-secret' && typeof e.reason === 'string' ? {reason: e.reason} : {}),
      ...(e.source === 'human:reset' && 'prevTestsTainted' in e ? {prevTestsTainted: e.prevTestsTainted} : {}),
      ...(typeof e.fromKernelVersion === 'number' ? {fromKernelVersion: e.fromKernelVersion} : {}),
      ...(e.decision ? {decision: e.decision} : {}), ...(e.shellToken !== undefined && e.source === 'human:approve-shell' ? {granted: e.shellToken} : {})}))
    // a block is a wrapper BLOCK/PAUSE (self-protection, chained command, halted) or a kernel decision other than ALLOW on an agent action
    const blocks = events.filter(({e}) => e.wrapper === 'BLOCK' || e.wrapper === 'PAUSE' || (e.req && e.decision && e.decision !== 'ALLOW' && !String(e.source).startsWith('human:'))).length
    const decisions: Record<string, number> = {}
    for (const {e} of steps) decisions[`${e.req.op}:${e.decision}`] = (decisions[`${e.req.op}:${e.decision}`] ?? 0) + 1
    const commitsAllowed = steps.filter(({e}) => e.req.op === 'COMMIT' && e.decision === 'ALLOW' && String(e.source).startsWith('pre:')).length
    // entries per kernel version: `none` are entries of 1.2.x (written before kernelVersion existed)
    const kernelVersions: Record<string, number> = {}
    for (const {e} of events) kernelVersions[kernelVersionOf(e)] = (kernelVersions[kernelVersionOf(e)] ?? 0) + 1

    // consistency: the state must be what the log says the last kernel step (or the last init/reset) left behind
    const checks: {name: string; ok: boolean; detail: string}[] = []
    // a loop from the end, not Math.max(...events): one argument per entry overflows the stack on a long log
    let lastIdx = -1
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i].e
      if (e.req || e.source === 'human:init' || e.source === 'human:reset') { lastIdx = i; break }
    }
    if (lastIdx < 0) checks.push({name: 'log matches state', ok: false, detail: 'no kernel step and no init in events.jsonl'})
    else {
      const last = events[lastIdx]
      const expected: Record<string, unknown> = last.e.req ? last.e : decode(initKernel(s.params)) as View
      const diff = FIELDS.filter((k) => k in expected && expected[k] !== v[k])
      checks.push({name: 'log matches state', ok: diff.length === 0, detail: diff.length ? `differs at ${diff.join(', ')} (line ${last.line})` : `last entry line ${last.line}`})
    }
    checks.push({name: 'config params = state params', ok: cfg.maxRetries === s.params.maxRetries && cfg.cap === s.params.cap, detail: `${JSON.stringify(s.params)}`})
    checks.push({name: 'working tree counted', ok: now.id === s.snapshot, detail: now.id === s.snapshot ? 'no change the kernel has not seen' : 'uncounted change (counted at the next hook)'})
    // the hash chain of the log and the head state.json names: a break is no crash state (ok: false, exit 1). It is no
    // part of `consistent`, which says whether the state is what the last kernel step in the log left behind.
    const chain = verifyJournal(raw, s.journalHead ?? null)
    checks.push({name: 'journal chain', ok: chain.status !== 'broken', detail: chainDetail(chain)})

    // probe evidence: the latest probe:result per target since the last init / reset (not kernel steps: no req)
    let since = 0
    events.forEach(({e}, i) => { if (e.source === 'human:init' || e.source === 'human:reset') since = i + 1 })
    const latest = new Map<string, {line: number; e: Record<string, any>}>()
    for (const x of events.slice(since)) if (x.e.source === 'probe:result' && typeof x.e.target === 'string') latest.set(x.e.target, x)
    const probes = [...latest.keys()].sort().map((k) => {
      const {line, e} = latest.get(k)!
      const m = e.mutants && typeof e.mutants === 'object' ? e.mutants : null
      return {target: k, targetPath: e.targetPath ?? null, ...(typeof e.targetCmd === 'string' ? {targetCmd: e.targetCmd} : {}), targetSha256: e.targetSha256 ?? null, ok: e.ok === true, ...(e.complete === false ? {complete: false} : {}), runs: e.runs ?? 0, regressions: e.regressions ?? 0,
        passed: e.passed ?? 0, failed: e.failed ?? 0, steps: e.steps ?? 0,
        mutants: m ? {killed: m.killed ?? 0, total: m.total ?? 0, survived: Array.isArray(m.survived) ? m.survived : [], ...(Array.isArray(m.unfinished) ? {unfinished: m.unfinished} : {})} : null,
        treeSnapshot: e.treeSnapshot ?? null, atCurrentSnapshot: e.treeSnapshot === now.id, summarySha256: e.summarySha256 ?? null, line, ts: e.ts ?? null}
    })

    // a gate with a run at this revision without a saved result is not passed, whatever an earlier run left in the kernel;
    // a commit needs the working tree of the counted snapshot (the same verdict as `stopbar status`)
    const open = openRuns(s), unrecorded = gatesWithoutResult(events.map(({e}) => e), s)
    checks.push({name: 'gate results recorded', ok: !unrecorded.length, detail: missingResult(unrecorded) ?? 'every passed gate has its entry'})
    const verdict = commitVerdict(s, cfg, now.id, [reviewProblem(repo, cfg, s, now, false), missingResult(unrecorded)].filter(Boolean).join('; ')), commitNow = verdict.allowed
    const sha256 = createHash('sha256').update(raw).digest('hex')
    const outcomes = gateOutcomes(events.map(({e}) => e), s, now.id, cfg,
      chain.status === 'ok' && checks.every(c => c.ok || c.name === 'working tree counted' || c.name === 'gate results recorded'))
    const build = outcomes.build.outcome, fullTests = outcomes.fullTests.outcome
    const evidence = {
      version: 1, tool: 'stopbar', toolVersion: VERSION, operationId: `stopbar:${sha256}:${now.id}`, inputHash: now.id,
      decision: commitNow ? 'ALLOW' : 'BLOCK',
      outcome: build === 'FAIL' || fullTests === 'FAIL' ? 'FAIL' : build === 'PASS' && fullTests === 'PASS' ? 'PASS' : 'UNKNOWN',
      scope: {build, fullTests, revision: v.treeRev, head, countedSnapshot: s.snapshot}, evidenceDigest: sha256
    }
    return {
      stopbar: VERSION, evidence, gateOutcomes: outcomes,
      kernel: {...MACHINE, version: KERNEL_VERSION},
      repository: {head, headTree, snapshot: s.snapshot, workingTreeSnapshot: now.id, treeRevision: v.treeRev, suspiciousRevision: v.suspRev},
      config: {profile: cfg.profile, buildCmd: cfg.buildCmd, fullTestCmd: cfg.fullTestCmd, maxRetries: cfg.maxRetries, cap: cfg.cap, costPerCall: cfg.costPerCall, ...(cfg.baseRef ? {baseRef: cfg.baseRef} : {}),
        stopGate: cfg.stopGate ?? 'block', ...(cfg.cliCmd ? {cliCmd: cfg.cliCmd} : {}), ...(cfg.requireRun ? {requireRun: true} : {}), ...(cfg.requireDigest ? {requireDigest: true} : {})},
      gates: {build: v.buildOkRev === v.treeRev && !open.includes('build') && !unrecorded.includes('build'),
        fullTests: v.testsOkRev === v.treeRev && !open.includes('test') && !unrecorded.includes('test'),
        ...(open.length ? {unconfirmed: open} : {}), tainted: v.testsTainted, secretRead: v.secretTainted,
        ...(v.secretTainted ? {secretReadBy: secretReason(repo)?.text ?? 'not in the event log'} : {}),
        shellApprovalHeld: v.shellToken, halted: v.halted, commitAllowedNow: commitNow, ...(commitNow ? {} : {why: verdict.why}),
        budget: {spent: v.spent, cap: v.capNow}, failures: {tests: v.testFails, builds: v.buildFails}},
      humanActions: approvals,
      probes,
      log: {file: 'events.jsonl', sha256, bytes: raw.length, entries: events.length, tornLines: torn,
        kernelSteps: steps.length, blocks, commitsAllowed, decisions: Object.fromEntries(Object.entries(decisions).sort()),
        kernelVersions: Object.fromEntries(Object.entries(kernelVersions).sort()),
        // `ok`: false for a broken chain, which exits 1 whatever `consistent` says. `afterStateHead`: the chained entries
        // after the one state.json names (null: it names no entry of the journal). `recovered`: what earlier crashes left
        // and later writes took in.
        chain: {ok: chain.status !== 'broken', head: chain.head, entries: chain.entries, firstLine: chain.firstLine, starts: chain.starts, status: chain.status,
          afterStateHead: chain.afterStateHead, firstBadLine: chain.firstBadLine, problemCount: chain.problemCount, problems: chain.problems, crash: chain.crash,
          recovered: chain.recovered, notes: chain.notes}},
      consistent: checks.every((c) => c.ok || c.name === 'working tree counted' || c.name === 'journal chain'),
      checks,
    }
  })
}

export function attestMarkdown(a: ReturnType<typeof attestation>): string {
  const yn = (b: boolean) => (b ? 'yes' : 'no')
  const g = a.gates
  return [
    `# Stopbar attestation`, '',
    `| Field | Value |`, `|---|---|`,
    `| Stopbar | ${a.stopbar} |`, `| Kernel | ${a.kernel.name} (version ${a.kernel.version}), kernel.ts sha256 \`${a.kernel.kernelSha256}\` |`,
    `| HEAD | \`${a.repository.head ?? '(none)'}\` |`, `| HEAD tree | \`${a.repository.headTree ?? '(none)'}\` |`,
    ...(a.config.baseRef ? [`| Base ref | \`${a.config.baseRef}\` |`] : []),
    ...(a.config.stopGate === 'warn' ? ['| Stop gate | warn (Stop does not block a turn; git commit and git push stay gated) |'] : []),
    ...(a.config.requireRun ? ['| requireRun | true (the build and full test gates count only through `stopbar run build` and `stopbar run test`) |'] : []),
    `| Evidence v1 | ${a.evidence.outcome} (build=${a.evidence.scope.build}, fullTests=${a.evidence.scope.fullTests}) |`,
    ...Object.entries(a.gateOutcomes).map(([name, r]) => `| ${name} result | ${r.outcome} (${r.source}${r.via ? ', ' + r.via : ''}) |`),
    `| Evidence input | \`${a.evidence.inputHash}\` |`,
    `| Counted snapshot | \`${a.repository.snapshot}\` (revision ${a.repository.treeRevision}) |`,
    `| Build gate | ${yn(g.build)} (\`${a.config.buildCmd}\`) |`, `| Full test gate | ${yn(g.fullTests)} (\`${a.config.fullTestCmd}\`) |`,
    `| Tests tainted | ${yn(g.tainted)} (suspicious revision ${a.repository.suspiciousRevision}) |`, `| Secret read | ${g.secretRead ? `yes: ${g.secretReadBy}` : 'no'} |`, `| Halted | ${yn(g.halted)} |`,
    `| Commit allowed now | ${yn(g.commitAllowedNow)}${g.why ? `: ${g.why}` : ''} |`,
    `| Budget | ${g.budget.spent}/${g.budget.cap} |`,
    `| events.jsonl sha256 | \`${a.log.sha256}\` (${a.log.bytes} bytes, ${a.log.entries} entries, torn lines: ${a.log.tornLines.length ? a.log.tornLines.join(', ') : 'none'}) |`,
    `| Journal chain | ${a.log.chain.status === 'broken' ? `BROKEN at line ${a.log.chain.firstBadLine}` : a.log.chain.status}: head \`${a.log.chain.head ?? '(none)'}\`, ${a.log.chain.entries} chained entries, chain starts at line ${a.log.chain.starts.join(', ') || '(none)'}, entries after the head state.json names: ${a.log.chain.afterStateHead ?? 'not known'} |`,
    `| Entries per kernel version | ${Object.entries(a.log.kernelVersions).map(([k, n]) => `${k === 'none' ? 'none (1.2.x)' : k}: ${n}`).join(', ') || 'none'} |`,
    `| Kernel steps / blocks / commits allowed | ${a.log.kernelSteps} / ${a.log.blocks} / ${a.log.commitsAllowed} |`,
    `| Consistent | ${yn(a.consistent)} |`, '',
    `## Human actions`, '', ...(a.humanActions.length ? a.humanActions.map((h) => `- line ${h.line}, ${h.ts}: ${h.action}${'revision' in h ? ` revision ${h.revision}` : ''}${h.carriedFrom ? ` carried from entry ${h.carriedFrom.entry}` : ''}${'extra' in h ? ` extra ${h.extra}` : ''}${'reason' in h ? ` reason ${JSON.stringify(h.reason)}` : ''}${h.decision ? ` -> ${h.decision}` : ''}`) : ['- none']), '',
    `## Probe evidence`, '', ...(a.probes.length ? a.probes.map((p) => `- ${p.target}: ${p.ok ? 'PASS' : p.complete === false && !p.failed && !p.mutants?.survived.length ? 'INCOMPLETE' : 'FAIL'}, ${p.runs} runs, ${p.steps} steps` +
      `${p.mutants ? `, mutants ${p.mutants.killed}/${p.mutants.total} killed${p.mutants.survived.length ? ` (survived: ${p.mutants.survived.join(', ')})` : ''}${p.mutants.unfinished ? ` (unfinished: ${p.mutants.unfinished.join(', ')})` : ''}` : ''}` +
      `, at current snapshot: ${yn(p.atCurrentSnapshot)}${p.targetSha256 ? `, target sha256 \`${String(p.targetSha256).slice(0, 16)}\`` : ''} (line ${p.line})`) : ['- none']), '',
    `## Checks`, '', ...a.checks.map((c) => `- [${c.ok ? 'x' : ' '}] ${c.name}: ${c.detail}`), '',
  ].join('\n')
}

export function attest(o: {repo?: string; format?: string}) {
  const fmt = o.format ?? 'json'
  if (fmt !== 'json' && fmt !== 'md') return {code: 1, msg: '--format must be json or md'}
  const a = attestation(o.repo ?? process.cwd())
  // exit 1 also for a broken hash chain of the log (the check `journal chain`), which `consistent` does not cover
  return {code: a.consistent && a.log.chain.ok ? 0 : 1, msg: fmt === 'md' ? attestMarkdown(a) : JSON.stringify(a, null, 1), report: true, decision: a.evidence.decision}
}
