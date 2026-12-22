import {createHash} from 'node:crypto'

export type AgentView = {
  treeRev: number
  suspRev: number
  testsOkRev: number
  buildOkRev: number
  testsTainted: boolean
  halted: boolean
}
export type AgentInput = {
  view: AgentView
  saved: string
  current: string
  open: readonly ('build' | 'test')[]
  allowed: boolean
  uncertain?: readonly ('build' | 'test')[]
  attempts?: readonly string[]
  /** Gates that state.json calls passed without a result in the event log. */
  unrecorded?: readonly ('build' | 'test')[]
  reviewIssue?: string
  comparison?: string
}
export function agentStatus(input: AgentInput) {
  const {view: v, current, saved, allowed} = input
  const counted = current === saved
  const open = [...input.open].sort()
  const uncertain = input.uncertain ?? [], unrecorded = input.unrecorded ?? []
  const pending = open.filter(g => !uncertain.includes(g))
  const freshness = (gate: 'build' | 'test', rev: number) => !counted ? 'uncounted'
    : uncertain.includes(gate) ? 'unconfirmed' : open.includes(gate) ? 'pending' : rev === v.treeRev && !unrecorded.includes(gate) ? 'current' : 'missing'
  const blockers: string[] = []
  if (v.halted) blockers.push('halted')
  if (open.length) blockers.push('open')
  if (!counted) blockers.push('uncounted')
  if (!counted || v.buildOkRev !== v.treeRev || open.includes('build') || unrecorded.includes('build')) blockers.push('build')
  if (!counted || v.testsOkRev !== v.treeRev || open.includes('test') || unrecorded.includes('test')) blockers.push('test')
  if (v.testsTainted || input.reviewIssue) blockers.push('review')
  if (input.reviewIssue === 'review unavailable') blockers.push('unknown')
  if (!allowed && !blockers.length) blockers.push('unknown')
  // An open run has no confirmed result. It may have stopped. Never duplicate it on a status read.
  const action = v.halted ? 'human_resume'
    : input.reviewIssue === 'review unavailable' ? 'inspect'
    : pending.length ? 'check_run'
    : blockers.includes('build') ? 'run_build'
    : blockers.includes('test') ? 'run_test'
    : blockers.includes('review') ? 'request_review'
    : allowed ? 'ready' : 'inspect'
  const actor = action === 'request_review' || action === 'human_resume' ? 'human' : 'agent'
  // Only for correlating repeated observations. This digest conveys no approval authority.
  const stateId = createHash('sha256').update(JSON.stringify([
    1, saved, current, v.treeRev, v.suspRev, v.buildOkRev, v.testsOkRev, open, blockers, allowed,
    uncertain, input.attempts, input.comparison
  ])).digest('hex')
  return {
    schemaVersion: 1, stateId, action, actor, blockers, open, counted, revision: v.treeRev,
    reviewRevision: blockers.includes('review') ? v.suspRev : null,
    freshness: {build: freshness('build', v.buildOkRev), fullTests: freshness('test', v.testsOkRev)},
    commitAllowedNow: allowed && blockers.length === 0
  }
}
