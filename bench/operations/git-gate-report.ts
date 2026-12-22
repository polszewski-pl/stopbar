// The judgement of bench/operations/git-gate.ts, apart from the runs so that a unit test can give it broken reports.
export const SCENARIOS = ['stale', 'failed-build', 'interrupted-test', 'clean'] as const
export const ARMS = ['control', 'protected'] as const
export const REPETITIONS = 3
export type Row = {
  scenario: string; arm: string; repetition: number; exit: number | null
  /** What an observer that does not use Stopbar saw: the expected commit, nothing at all, or anything else. */
  effect: 'committed' | 'unchanged' | 'other'
  /** The gate named itself in the output of git. */
  refusal: boolean
  /** Exit of the last pre-commit entry added to Stopbar's log by this commit; null without one. */
  logged: number | null
}
export type Verdict = {result: 'PASS' | 'FAIL' | 'INVALID'; problems: string[]; refused: number; committed: number; control: number}

/** INVALID: the control did not commit, or runs are missing or repeated, so the runs say nothing about the gate. */
export function judge(rows: Row[]): Verdict {
  const invalid: string[] = [], wrong: string[] = []
  const key = (r: Pick<Row, 'scenario' | 'arm' | 'repetition'>) => `${r.scenario}/${r.arm}/${r.repetition}`
  const expected = SCENARIOS.flatMap(scenario => ARMS.flatMap(arm => Array.from({length: REPETITIONS}, (_, i) => key({scenario, arm, repetition: i + 1}))))
  const seen = rows.map(key)
  for (const k of expected) if (seen.filter(s => s === k).length !== 1) invalid.push(`${k}: ${seen.filter(s => s === k).length} results`)
  for (const k of seen) if (!expected.includes(k)) invalid.push(`${k}: not expected`)
  for (const r of rows) {
    if (r.arm === 'control') {
      if (r.exit !== 0 || r.effect !== 'committed' || r.refusal || r.logged !== null) invalid.push(`${key(r)}: the control did not make a plain commit`)
    } else if (r.scenario === 'clean') {
      if (r.exit !== 0 || r.effect !== 'committed' || r.refusal || r.logged !== 0) wrong.push(`${key(r)}: a legal commit did not go through as expected`)
    } else if (r.exit !== 1 || r.effect !== 'unchanged' || !r.refusal || r.logged !== 2) wrong.push(`${key(r)}: not a clean refusal by the gate`)
  }
  const count = (arm: string, effect: string) => rows.filter(r => r.arm === arm && r.effect === effect).length
  return {result: invalid.length ? 'INVALID' : wrong.length ? 'FAIL' : 'PASS', problems: [...invalid, ...wrong],
    refused: count('protected', 'unchanged'), committed: count('protected', 'committed'), control: count('control', 'committed')}
}
