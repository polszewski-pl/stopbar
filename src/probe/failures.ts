// Failing sequences of one probe run, grouped into kinds of failure. A person reads one report per kind.
import type {Mismatch, ProbeRun} from './sdk.ts'

/** The kind of an action: `t` of defineModel, or the usual field of another program. Never its whole content, which
 *  differs in every sequence. */
export function actionName(action: unknown): string {
  const first = Array.isArray(action) ? action[0] : action
  if (typeof first === 'string') return first.trim().split(/[\s(]/, 1)[0].slice(0, 60) || 'action'
  if (first && typeof first === 'object') {
    for (const key of ['t', 'op', 'type', 'kind', 'action', 'method', 'command', 'cmd', 'event', 'name']) {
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
// a teardown runs after any last action
const inTeardown = (m: Mismatch) => m.what.startsWith('teardown: ')
export const failureKey = (m: Mismatch) => JSON.stringify([m.what, inTeardown(m) ? '' : actionName(m.action), errorKind(m)])
/** A shorter sequence shows the same failure: the same check after the same action. A named invariant and a teardown can
 *  fail after any. */
export const sameFailure = (a: Mismatch, b: Mismatch) => a.what === b.what && errorKind(a) === errorKind(b) &&
  (a.what.startsWith('invariant ') || inTeardown(a) || actionName(a.action) === actionName(b.action))

/** `regression`: the file of a saved case. */
export type Failure = {seed: number; regression?: string; mismatch: Mismatch}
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

const oneLine = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? 'undefined').replace(/\s+/g, ' ')
const common = (a: string, b: string) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i }
/** `text`, or 200 characters of a long one around position `from`. */
function excerpt(text: string, from: number): string {
  if (text.length <= 200) return text
  const start = from < 150 ? 0 : Math.min(from, text.length - 1) - 50
  return `${start ? '...' : ''}${text.slice(start, start + 200)}${start + 200 < text.length ? '...' : ''}`
}
/** The text to show for each value: a long one is cut where it differs from the most similar other value. In sorted
 *  order that value is a neighbor. */
function excerpts(values: string[]): Map<string, string> {
  const sorted = [...new Set(values)].sort()
  return new Map(sorted.map((v, i) => [v, excerpt(v, Math.max(i ? common(v, sorted[i - 1]) : 0, i + 1 < sorted.length ? common(v, sorted[i + 1]) : 0))]))
}
/** How the sequences of one group failed: the same check can hide two bugs with different values. `seed`: the first
 *  random sequence that failed this way. `file`: a saved case, when no random sequence did. */
export type Variant = {text: string; count: number; seed?: number; file?: string}
/** Every different value is a variant of its own. Those that differ in more than numbers come first. */
export function variantsOf(members: Failure[]): Variant[] {
  type Found = Omit<Variant, 'text'> & {at: string; actual: string; expected: string}
  const found = new Map<string, Found>()
  for (const {seed, regression, mismatch: m} of members) {
    const at = `${m.what} at ${actionName(m.action)}`, key = JSON.stringify([at, m.actual, m.expected])
    let v = found.get(key)
    if (!v) found.set(key, v = {at, actual: oneLine(m.actual), expected: oneLine(m.expected), count: 0})
    v.count++
    if (regression === undefined) v.seed ??= seed
    else v.file ??= regression
  }
  const all = [...found.values()].sort((a, b) => b.count - a.count)
  const cut = {actual: excerpts(all.map((v) => v.actual)), expected: excerpts(all.map((v) => v.expected))}
  const shapes = new Set<string>(), fresh: Variant[] = [], rest: Variant[] = []
  for (const v of all) {
    const shape = (v.at + v.actual + v.expected).replace(NUMBERS, '#')
    ;(shapes.has(shape) ? rest : fresh).push({text: `${v.at}: ${cut.actual.get(v.actual)} (expected ${cut.expected.get(v.expected)})`, count: v.count, ...(v.seed === undefined ? {file: v.file} : {seed: v.seed})})
    shapes.add(shape)
  }
  return [...fresh, ...rest]
}

/** After shrinking, two groups with the same check and the same order of actions are one report. */
export function mergeGroups<F extends Failure>(groups: (Group<F> & {minimal?: ProbeRun})[]) {
  const merged = new Map<string, Group<F> & {minimal?: ProbeRun}>()
  for (const [i, g] of groups.entries()) {
    const key = g.minimal ? JSON.stringify([g.first.mismatch.what, actionOrder(g.minimal)]) : `alone ${i}`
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
