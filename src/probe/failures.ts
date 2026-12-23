// Failing sequences of one probe run, grouped into kinds of failure. A person reads one report per kind.
import type {Mismatch, ProbeRun} from './sdk.ts'

/** The kind of an action: `t` of defineModel, or the usual field of another program. Never its whole content, which
 *  differs in every sequence. */
export function actionName(action: unknown): string {
  const first = Array.isArray(action) ? action[0] : action
  if (typeof first === 'string') return first.trim().split(/[\s(]/, 1)[0].slice(0, 60) || 'action'
  if (first && typeof first === 'object') {
    for (const key of ['t', 'op', 'type', 'kind', 'action', 'name']) {
      const v = (first as Record<string, unknown>)[key]
      if (typeof v === 'string') return v.slice(0, 60)
    }
  }
  return first === null || first === undefined ? 'none' : 'action'
}
export const actionOrder = (run: ProbeRun) => run.actions.map(actionName)

const NUMBERS = /\b[0-9a-f]{8,}\b|\d+/gi
/** Every exception has the same `what`, so its text tells two bugs apart. Numbers and ids in the text vary by sequence. */
function errorKind(m: Mismatch): string {
  if (!m.what.endsWith('exception')) return ''
  const text = typeof m.actual === 'string' ? m.actual : JSON.stringify(m.actual) ?? ''
  return text.split('\n', 1)[0].replace(NUMBERS, '#')
}
export const failureKey = (m: Mismatch) => JSON.stringify([m.what, actionName(m.action), errorKind(m)])
/** A shorter sequence shows the same failure: the same check after the same action. An invariant can fail after any. */
export const sameFailure = (a: Mismatch, b: Mismatch) => a.what === b.what && errorKind(a) === errorKind(b) &&
  (a.what.startsWith('invariant ') || actionName(a.action) === actionName(b.action))

export type Failure = {seed: number; mismatch: Mismatch}
export type Group<F extends Failure> = {first: F; members: F[]}

/** The shortest failing sequence comes first in its group. The groups keep the order of their first seeds. */
export function groupFailures<F extends Failure>(failures: F[]): Group<F>[] {
  const groups = new Map<string, F[]>()
  for (const f of failures) {
    const key = failureKey(f.mismatch), members = groups.get(key)
    if (members) members.push(f)
    else groups.set(key, [f])
  }
  return [...groups.values()].map(members => ({first: members.reduce((a, b) => b.mismatch.step < a.mismatch.step ? b : a), members}))
}

const brief = (v: unknown) => (typeof v === 'string' ? v.split('\n', 1)[0] : JSON.stringify(v) ?? 'undefined').slice(0, 200)
/** How the sequences of one group failed, most frequent first: the same check can hide two bugs with different values.
 *  Texts that differ only in numbers count as one. `seed`: the first sequence that failed this way. */
export type Variant = {text: string; count: number; seed: number}
export function variantsOf(members: Failure[]): Variant[] {
  const found = new Map<string, Variant>()
  for (const {seed, mismatch: m} of members) {
    const text = `${m.what} at ${actionName(m.action)}: ${brief(m.actual)} (expected ${brief(m.expected)})`
    const key = text.replace(NUMBERS, '#'), known = found.get(key)
    if (known) known.count++
    else found.set(key, {text, count: 1, seed})
  }
  return [...found.values()].sort((a, b) => b.count - a.count)
}

/** After shrinking, two groups with the same check and the same order of actions are one report. */
export function mergeGroups<F extends Failure>(groups: (Group<F> & {minimal?: ProbeRun})[]) {
  const merged = new Map<string, Group<F> & {minimal?: ProbeRun}>()
  for (const g of groups) {
    const key = g.minimal ? JSON.stringify([g.first.mismatch.what, actionOrder(g.minimal)]) : JSON.stringify(['seed', g.first.seed])
    const into = merged.get(key)
    if (into) into.members = [...into.members, ...g.members].sort((a, b) => a.seed - b.seed)
    else merged.set(key, g)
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
  private readonly known: string[]
  /** `known`: the actions of the model, when the target names them. */
  constructor(known: string[] = []) { this.known = known }
  add(run: ProbeRun, reached: boolean | undefined) {
    const order = actionOrder(run)
    this.lengths.push(order.length)
    order.forEach((name, i) => { this.names.add(name); if (i) this.pairs.add(JSON.stringify([order[i - 1], name])) })
    if (reached !== undefined) this.reached = (this.reached ?? 0) + Number(reached)
  }
  report() {
    const sorted = this.lengths.toSorted((a, b) => a - b), names = [...this.names].sort()
    const missing: string[] = []
    search: for (const a of names) for (const b of names) {
      if (missing.length >= 20) break search
      if (!this.pairs.has(JSON.stringify([a, b]))) missing.push(`${a}>${b}`)
    }
    return {reached: this.reached, steps: {min: sorted[0] ?? 0, median: sorted[Math.floor(sorted.length / 2)] ?? 0, max: sorted.at(-1) ?? 0},
      neverRan: this.known.filter(a => !this.names.has(a)), missingPairs: missing, missingPairCount: names.length ** 2 - this.pairs.size}
  }
}
export type WalkReport = ReturnType<Walk['report']>

export function survivalText(runs: number, w: WalkReport): string {
  const why = w.reached === null ? 'the model does not report whether the changed code ran (see `reached` in docs/probe.md)'
    : w.reached ? `the changed code ran in ${w.reached} of ${runs} runs and no check noticed it: compare its effect in a check or an invariant`
    : 'the changed code never ran: add an action that reaches it, or use longer sequences'
  const pairs = w.missingPairCount ? `; actions that never followed each other: ${w.missingPairs.slice(0, 6).join(', ')}${w.missingPairCount > 6 ? ` and ${w.missingPairCount - 6} more` : ''}` : ''
  const short = w.steps.max < 50 ? '. A rare failure needs longer sequences before more of them' : ''
  const never = w.neverRan.length ? `; actions that never ran: ${w.neverRan.slice(0, 6).join(', ')}${w.neverRan.length > 6 ? ` and ${w.neverRan.length - 6} more` : ''}` : ''
  return `${why}\n    sequences of ${w.steps.min} to ${w.steps.max} steps (median ${w.steps.median})${never}${pairs}${short}`
}
