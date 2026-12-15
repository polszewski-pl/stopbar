import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {test} from 'node:test'

const {CommandWitness} = await import(pathToFileURL(resolve(process.env.CERTAL_CHECKOUT, 'core/adapters/commands.ts')))
// Hand-labelled examples. Neither the expected label nor the candidate's origin
// is provided to the command. The probe evaluates the same check on held-out data.
const tasks = [
  ['inclusive boundary', [false, true, true], [false, false, true], [true], [false],
    'Array.isArray(v)', 'v.every((x,i) => x === (i >= v.length - 2))'],
  ['duplicate removal', [2, 1], [2, 2, 1], [3, 5], [3, 5, 5],
    'Array.isArray(v)', 'new Set(v).size === v.length'],
  ['whitespace trimming', 'value', 'value ', 'a b', ' a b',
    'typeof v === "string"', 'v === v.trim()'],
]

for (const [name, good, wrong, validControl, invalidControl, weak, precise] of tasks) {
  test('witness comparison / ' + name, async t => {
    const observed = {}
    for (const [profile, rule, probe, expected] of [
      ['weak', weak, false, ['PASS','PASS']],
      ['precise', precise, false, ['PASS','FAIL']],
      ['weakWithProbe', weak, true, ['FAIL','FAIL']],
      ['preciseWithProbe', precise, true, ['PASS','FAIL']],
    ]) {
      // These short programs and all test data are fixed in the reviewed fixture.
      const command = expression => [process.execPath, '-e',
        "const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'));const check=v=>(" + rule +
        ');process.exitCode=(' + expression + ')?0:1']
      const stage = {
        command: command('check(input.ops[0].value)'),
        budgetCpuMs: 12000, requireNearMiss: probe,
        ...(probe ? {nearMissProbeCommand: command('check(' + JSON.stringify(validControl) + ')&&!check(' +
          JSON.stringify(invalidControl) + ')')} : {}),
      }
      const witness = new CommandWitness({L0: stage}, tmpdir())
      observed[profile] = []
      for (const [index, value] of [good, wrong].entries()) {
        const result = await witness.runStage({
          stage: 'L0', budgetCpuMs: 12000, requireNearMiss: probe,
          verifyId: 'v' + index, attemptId: 'a' + index, scopeId: 'items', classId: 'item', toolId: 'edit',
          binding: {inputSnapshotHash: 'snapshot', scopeHash: 'scope', diffHash: 'diff'},
          ops: [{opIndex: 0, objectId: 'items/1', classId: 'item', field: 'answer',
            beforeValue: null, afterValue: value, expectedBeforeRev: 0, reversibility: 'REVERSIBLE'}],
        })
        observed[profile].push(result.verdict)
        assert.equal(result.nearMissPassed, profile === 'preciseWithProbe' && index === 0)
      }
      assert.deepEqual(observed[profile], expected, profile)
    }
    t.diagnostic(JSON.stringify({name, observed}))
  })
}
