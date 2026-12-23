// Failing sequences of one probe run, grouped into kinds of failure. A person reads one report per kind.
import type {Mismatch, ProbeRun} from './sdk.ts'

/** The name of an action: `t` of defineModel, or the usual field of another program. */
export function actionName(action: unknown): string {
  if (typeof action === 'string') return action
  if (action && typeof action === 'object') {
    for (const key of ['t', 'name', 'type', 'op']) {
      const v = (action as Record<string, unknown>)[key]
      if (typeof v === 'string') return v
    }
  }
  return JSON.stringify(action)?.slice(0, 80) ?? 'none'
}
export const actionOrder = (run: ProbeRun) => run.actions.map(actionName)

/** Every exception has the same `what`, so its text tells two bugs apart. Numbers and ids in the text vary by sequence. */
function errorKind(m: Mismatch): string {
  if (!m.what.endsWith('exception')) return ''
  const text = typeof m.actual === 'string' ? m.actual : JSON.stringify(m.actual) ?? ''
  return text.split('\n', 1)[0].replace(/\b[0-9a-f]{8,}\b|\d+/gi, '#')
}
export const failureKey = (m: Mismatch) => JSON.stringify([m.what, actionName(m.action), errorKind(m)])
/** A shorter sequence shows the same failure. Its last action may differ: an invariant can fail after any action. */
export const sameFailure = (a: Mismatch, b: Mismatch) => a.what === b.what && errorKind(a) === errorKind(b)

export type Failure = {seed: number; mismatch: Mismatch}
/** `texts`: how the other members of a merged group failed. */
export type Group<F extends Failure> = {first: F; members: F[]; texts: string[]}

/** The shortest failing sequence comes first in its group. The groups keep the order of their first seeds. */
export function groupFailures<F extends Failure>(failures: F[]): Group<F>[] {
  const groups = new Map<string, F[]>()
  for (const f of failures) {
    const key = failureKey(f.mismatch)
    groups.set(key, [...groups.get(key) ?? [], f])
  }
  return [...groups.values()].map(members => ({
    first: members.reduce((a, b) => b.mismatch.step < a.mismatch.step ? b : a), members, texts: [],
  }))
}

const show = (m: Mismatch) => `${m.what} at ${actionName(m.action)}: ${typeof m.actual === 'string' ? m.actual : JSON.stringify(m.actual)}`.slice(0, 200)

/** After shrinking, two groups with the same check and the same order of actions are one report. It names both texts,
 *  because the arguments can still decide between two bugs. */
export function mergeGroups<F extends Failure>(groups: (Group<F> & {minimal?: ProbeRun})[]) {
  const merged = new Map<string, Group<F> & {minimal?: ProbeRun}>()
  for (const g of groups) {
    const key = g.minimal ? JSON.stringify([g.first.mismatch.what, actionOrder(g.minimal)]) : JSON.stringify(['seed', g.first.seed])
    const into = merged.get(key)
    if (!into) { merged.set(key, g); continue }
    into.members = [...into.members, ...g.members].sort((a, b) => a.seed - b.seed)
    into.texts.push(show(g.first.mismatch), ...g.texts)
  }
  return [...merged.values()]
}

/** What the sequences of a surviving mutant did, so that a person sees what they left out. */
export class Walk {
  lengths: number[] = []
  names = new Set<string>()
  pairs = new Set<string>()
  /** Runs in which the changed code ran. null: the model does not report it. */
  reached: number | null = null
  add(run: ProbeRun, reached: boolean | undefined) {
    const order = actionOrder(run)
    this.lengths.push(order.length)
    order.forEach((name, i) => { this.names.add(name); if (i) this.pairs.add(JSON.stringify([order[i - 1], name])) })
    if (reached !== undefined) this.reached = (this.reached ?? 0) + Number(reached)
  }
  report() {
    const sorted = this.lengths.toSorted((a, b) => a - b), names = [...this.names].sort()
    const missing = names.flatMap(a => names.filter(b => !this.pairs.has(JSON.stringify([a, b]))).map(b => `${a}>${b}`))
    return {reached: this.reached, steps: {min: sorted[0] ?? 0, median: sorted[Math.floor(sorted.length / 2)] ?? 0, max: sorted.at(-1) ?? 0},
      missingPairs: missing.slice(0, 20), missingPairCount: missing.length}
  }
}
export type WalkReport = ReturnType<Walk['report']>

export function survivalText(runs: number, w: WalkReport): string {
  const why = w.reached === null ? 'the model does not report whether the changed code ran (see `reached` in docs/probe.md)'
    : w.reached ? `the changed code ran in ${w.reached} of ${runs} runs and no check noticed it: compare its effect in a check or an invariant`
    : 'the changed code never ran: add an action that reaches it, or use longer sequences'
  const pairs = w.missingPairCount ? `; actions that never followed each other: ${w.missingPairs.slice(0, 6).join(', ')}${w.missingPairCount > 6 ? ` and ${w.missingPairCount - 6} more` : ''}` : ''
  const short = w.steps.max < 50 ? '. A rare failure needs longer sequences before more of them' : ''
  return `${why}\n    sequences of ${w.steps.min} to ${w.steps.max} steps (median ${w.steps.median})${pairs}${short}`
}
