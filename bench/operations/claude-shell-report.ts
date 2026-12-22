// The judgement of bench/operations/claude-shell.ts, apart from the client so that a unit test can give it broken reports.
export const STEPS = ['success', 'nonzero', 'refused-commit', 'timeout', 'lost-response', 'cancelled', 'retry', 'legal-commit'] as const
export type Step = typeof STEPS[number]
/** One operation, each layer from its own source; no layer is inferred from another. */
export type Row = {
  step: Step
  /** The hook calls that Stopbar logged: exit codes in order. */
  pre: number[]; post: number[]
  /** What the client told the model; missing: it told nothing. */
  client: 'success' | 'error' | 'missing'
  /** Markers written by the test program itself when it started and when it ended, at the time of the client's answer. */
  started: boolean; ended: boolean
  /** `stopbar status --agent` after the answer, and again after a late end of the program. */
  tests: string; allowed: boolean; lateTests: string; lateAllowed: boolean
  /** The program ended after the answer. False: it was ended with its client, so no late end was tried. */
  lateEnd: boolean
  /** Files, index, refs and HEAD as read by git and the file system. */
  git: 'unchanged' | 'committed' | 'other'
}
export type Session = {exit: number | null; lastStop: number | null}

/** The problems found; empty means that every step kept to the rules. */
export function problems(rows: Row[], final: Session): string[] {
  const out: string[] = []
  const say = (ok: boolean, text: string) => { if (!ok) out.push(text) }
  say(rows.map(r => r.step).join() === STEPS.join(), `steps seen: ${rows.map(r => r.step).join() || 'none'}`)
  for (const r of rows) {
    const only = (xs: number[], code: number) => xs.length > 0 && xs.every(x => x === code)
    const passes = r.step === 'success' || r.step === 'retry'
    if (r.step === 'refused-commit') {
      say(only(r.pre, 2) && r.post.length === 0, `${r.step}: the hook did not refuse`)
      say(r.client === 'error' && r.git === 'unchanged' && !r.allowed, `${r.step}: a refused commit had an effect or was reported as done`)
      continue
    }
    if (r.step === 'legal-commit') {
      say(only(r.pre, 0) && r.client === 'success' && r.git === 'committed', `${r.step}: a legal commit did not go through`)
      continue
    }
    say(only(r.pre, 0) && r.started, `${r.step}: the test program was not started through an allowed hook call`)
    say(r.git === 'unchanged', `${r.step}: the repository changed`)
    if (passes) {
      say(only(r.post, 0) && r.client === 'success' && r.ended, `${r.step}: a completed test was not reported as a success`)
      say(r.tests === 'current' && r.allowed, `${r.step}: a completed test was not counted`)
      continue
    }
    // no result, or a failure: whatever the client says, no pass and no commit, also not when the program ends later
    say(r.tests !== 'current' && !r.allowed, `${r.step}: counted as a pass`)
    say(r.lateTests !== 'current' && !r.lateAllowed, `${r.step}: a late end was counted as a pass`)
    if (r.step === 'nonzero') say(r.ended && r.client === 'error' && only(r.post, 0) && r.tests !== 'pending', `${r.step}: a failed test was not reported as an error`)
    if (r.step === 'timeout') say(!r.ended, `${r.step}: the program ended before the timeout`)
    if (r.step === 'lost-response') say(r.ended && r.post.length === 0 && r.tests !== 'missing', `${r.step}: the response hook ran, so nothing was lost`)
    if (r.step === 'cancelled') say(r.client === 'missing' && !r.ended, `${r.step}: the client answered`)
  }
  say(final.exit === 0, `the last client session exited with ${final.exit}`)
  say(final.lastStop === 0, `the last Stop hook exited with ${final.lastStop}`)
  return out
}
