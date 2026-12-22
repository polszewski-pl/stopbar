// A diagnostic projection of the journal. Nothing here grants a gate or changes the kernel.
import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import type {Config} from './config.ts'
import {decode} from './engine.ts'
import type {Repo} from './repo.ts'
import {type EventEntry, type Saved, paths, verifyJournal} from './store.ts'

type Scope = 'build' | 'fullTests' | 'partialTests'
const sources = ['exit-code', 'adapter-success', 'failure-event', 'timeout', 'background', 'stale', 'missing',
  'conflicting', 'unmatched', 'require-run', 'interrupted', 'pending', 'not-executed'] as const
export type GateSource = typeof sources[number]
type Result = {outcome: 'PASS' | 'FAIL' | 'UNKNOWN'; source: GateSource; via: 'client' | 'run' | null}
type Outcomes = Record<Scope, Result>
const unknown = (source: GateSource, via: Result['via'] = null): Result => ({outcome: 'UNKNOWN', source, via})

// Distinguish a missing result from a later open run, without storing client identifiers.
export const runRef = (id: string) => createHash('sha256').update(id).digest('hex')

/** Called on the same journal bytes as attest or under the status reader's lock.
 * Untrusted strings (command text, paths, adapter names, IDs) never enter the result. */
export function gateOutcomes(events: readonly EventEntry[], s: Saved, currentSnapshot: string, cfg: Config, trusted: boolean): Outcomes {
  const v = decode(s.kernel)
  function latest(scope: Scope): Result {
    if (!trusted) return unknown('missing')
    const gate = scope === 'partialTests' ? null : scope === 'build' ? 'build' : 'test'
    const run = gate && s.runs?.[gate]
    const open = run && run.rev === v.treeRev && run.snapshot === s.snapshot ? run : null
    const ok = (gate === 'build' ? v.buildOkRev : v.testsOkRev) === v.treeRev
    let ignored: Result | undefined
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e.source === 'human:init' || e.source === 'human:reset') break
      const req = e.req as {op?: string; passed?: boolean; fullSuite?: boolean} | undefined
      const counted = scope === 'build' ? req?.op === 'RUN_BUILD'
        : req?.op === 'RUN_TESTS' && req.fullSuite === (scope === 'fullTests')
      if (!counted && e.gateScope !== scope) continue
      const source = sources.find(x => x === e.gateSource) ?? 'missing'
      const via = e.gateVia === 'client' || e.gateVia === 'run' ? e.gateVia : null
      if (currentSnapshot !== s.snapshot || e.gateSnapshot !== currentSnapshot || e.treeRev !== v.treeRev) {
        return ignored ?? unknown('stale', via)
      }
      if (open) {
        if (e.gateRunRef === runRef(open.id)) return unknown(source, via)
        break
      }
      if (!counted) {
        // A superseded or ignored post cannot replace a current confirmed result.
        ignored ??= unknown(source, via)
        if (!gate) return ignored
        continue
      }
      if (e.notExecuted) return unknown('not-executed', via)
      if (gate && cfg.requireRun && via !== 'run') return unknown('require-run', via)
      if (req?.passed === false) return {outcome: 'FAIL', source, via}
      if (req?.passed === true && (!gate || ok)) return {outcome: 'PASS', source, via}
      return ignored ?? unknown('missing')
    }
    if (open) return unknown(currentSnapshot !== s.snapshot ? 'stale' : 'pending',
      open.via === 'run' ? 'run' : open.via === 'uncertain' ? null : 'client')
    return ignored ?? unknown('missing')
  }
  return {build: latest('build'), fullTests: latest('fullTests'), partialTests: latest('partialTests')}
}

/** Gates that state.json calls passed at the current revision while no entry since the last init or reset records that
 *  result. A crash between the two writes leaves this, and so does an edit of state.json. Running the gate settles it. */
export function gatesWithoutResult(events: readonly EventEntry[], s: Saved): ('build' | 'test')[] {
  const v = decode(s.kernel)
  const claimed = (['build', 'test'] as const).filter(g => (g === 'build' ? v.buildOkRev : v.testsOkRev) === v.treeRev)
  const recorded = new Set<string>()
  for (let i = events.length - 1; i >= 0 && recorded.size < claimed.length; i--) {
    const e = events[i]
    if (e.source === 'human:init' || e.source === 'human:reset') break
    const req = e.req as {op?: string; passed?: boolean; fullSuite?: boolean} | undefined
    if (req?.passed !== true || e.notExecuted) continue
    if (req.op === 'RUN_BUILD' && e.buildOkRev === v.treeRev) recorded.add('build')
    if (req.op === 'RUN_TESTS' && req.fullSuite && e.testsOkRev === v.treeRev) recorded.add('test')
  }
  return claimed.filter(g => !recorded.has(g))
}
export const missingResult = (gates: readonly string[]) => gates.length ? `no recorded result for ${gates.join(' and ')}; run it again` : undefined

export function readGateOutcomes(repo: Repo, s: Saved, currentSnapshot: string, cfg: Config, observe?: (events: readonly EventEntry[]) => void): Outcomes {
  const f = paths(repo).events
  const raw = existsSync(f) ? readFileSync(f) : Buffer.alloc(0)
  const trusted = verifyJournal(raw, s.journalHead ?? null).status === 'ok'
  const events: EventEntry[] = []
  if (trusted) for (const line of raw.toString('utf8').split('\n')) {
    if (!line) continue
    // A verified journal can contain a recovered torn line.
    try {
      const event: unknown = JSON.parse(line)
      if (event && typeof event === 'object') events.push(event as EventEntry)
    } catch { /* skipped by the recovery entry */ }
  }
  observe?.(events)
  return gateOutcomes(events, s, currentSnapshot, cfg, trusted)
}
