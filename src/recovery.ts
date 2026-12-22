import {agentStatus} from './agent-status.ts'
import type {Config} from './config.ts'
import {decode} from './engine.ts'
import {classifyChanges, commitVerdict, openRuns} from './hook.ts'
import {gatesWithoutResult, missingResult, readGateOutcomes} from './outcomes.ts'
import {changesSinceHead, countedEntries, diffEntries, type Repo, type Snap} from './repo.ts'
import {reviewIssue, testReview} from './review-tests.ts'
import {type EventEntry, readEvents, type Saved} from './store.ts'

const surfaces = ['end_of_turn', 'command_precheck', 'native_git', 'wrapper'] as const
function lastRefusal(events: readonly EventEntry[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.source === 'human:init' || e.source === 'human:reset') break
    if (e.source === 'hook-timing' && e.exit === 2) return surfaces.find(x => x === e.blockedAt) ?? 'unknown'
  }
  return null
}

/** Caller holds the state lock. No simulated transition is written to the journal. */
export function recovery(repo: Repo, cfg: Config, s: Saved, now: Snap) {
  const view = decode(s.kernel)
  const {treeRev, suspRev, testsOkRev, buildOkRev, testsTainted, halted} = view
  const open = openRuns(s)
  let issue: string | undefined
  let comparison: string | undefined
  try {
    if (now.id !== s.snapshot) {
      const base = countedEntries(repo, s.snapshot)
      const changes = base ? diffEntries(base, now.entries) : changesSinceHead(repo, now.entries)
      if (classifyChanges(repo, cfg, changes, now.entries).suspicious) issue = 'review changed'
    }
    if (s.review || view.testsTainted || issue) {
      const report = testReview(repo, cfg, now, s.snapshot, view.suspRev)
      comparison = report.digest
      issue = reviewIssue(repo, cfg, s, now, report) ?? issue
    } else issue = reviewIssue(repo, cfg, s, now)
  } catch { issue = 'review unavailable' }
  let lastBlock: ReturnType<typeof lastRefusal> = null
  const gateOutcomes = readGateOutcomes(repo, s, now.id, cfg, events => { lastBlock = lastRefusal(events) })
  const unrecorded = gatesWithoutResult(readEvents(repo).events, s)
  const status = agentStatus({
    view: {treeRev, suspRev, testsOkRev, buildOkRev, testsTainted, halted},
    saved: s.snapshot, current: now.id, open,
    attempts: open.map(g => s.runs![g]!.id),
    uncertain: open.filter(g => s.runs![g]!.via === 'uncertain'),
    unrecorded, reviewIssue: issue, comparison, allowed: commitVerdict(s, cfg, now.id, issue ?? missingResult(unrecorded)).allowed,
  })
  return {...status, reviewRevision: status.counted ? status.reviewRevision : null,
    lastBlock, stopGate: cfg.stopGate === 'warn' ? 'warn' : 'block', gateOutcomes}
}

/** Only fixed labels, enums and counters. No journal text, commands, file names or workflow directives. */
export function githubSummary(s: ReturnType<typeof recovery>) {
  const safe = (value: string) => /^[a-zA-Z_-]+$/.test(value) ? value : 'unknown'
  const gate = (g: typeof s.gateOutcomes.build) => safe(g.outcome) + ' (' + safe(g.source) + ')'
  const {build, fullTests, partialTests} = s.gateOutcomes
  return [
    '### Stopbar · ' + (s.commitAllowedNow ? 'ALLOW' : 'BLOCK'),
    '',
    'Build ' + gate(build) + ' · Full tests ' + gate(fullTests) + ' · Partial tests ' + gate(partialTests),
    '',
    'Blockers ' + (s.blockers.map(safe).join(', ') || 'none') + ' · Next ' + safe(s.action) + ' (' + safe(s.actor) + ')',
  ].join('\n')
}
