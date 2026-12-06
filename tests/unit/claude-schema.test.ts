import assert from 'node:assert/strict'
import {test} from 'node:test'
import {adapterByName, detect} from '../../dist/adapters/index.js'

const claude = adapterByName('claude')!
const toolEvents = [
  ['PreToolUse', 'pre-tool'],
  ['PostToolUse', 'post-tool'],
  ['PostToolUseFailure', 'post-tool-failure'],
] as const

for (const [hook_event_name, kind] of toolEvents) {
  test(`Claude ${hook_event_name} requires a tool name`, () => {
    const base = {hook_event_name, tool_input: {}}
    for (const fields of [{}, {tool_name: ''}, {tool_name: '  '}, {tool_name: ' FixtureTool'}, {tool_name: 17}]) {
      const input = {...base, ...fields}
      const auto = detect(input)
      assert.equal(auto, claude)
      assert.throws(() => auto!.normalize(input), /tool_name/)
    }
  })

  test(`Claude ${hook_event_name} requires an object for tool input`, () => {
    const base = {hook_event_name, tool_name: 'FixtureTool'}
    for (const fields of [{}, {tool_input: null}, {tool_input: []}, {tool_input: 'value'}]) {
      assert.throws(() => claude.normalize({...base, ...fields}), /tool_input/)
    }
  })

  test(`Claude preserves a valid ${hook_event_name} event`, () => {
    const result = kind === 'post-tool' ? {tool_response: ['sample']} :
      kind === 'post-tool-failure' ? {error: 'interrupted', is_interrupt: true} : {}
    const input = {hook_event_name, tool_name: 'FixtureTool', tool_input: {}, ...result}
    assert.deepEqual(claude.normalize(input), {kind, event: input})
  })
}

test('explicit Claude requires a nonempty hook event name', () => {
  for (const input of [{}, {hook_event_name: ''}, {hook_event_name: '  '}, {hook_event_name: 'Stop '}, {hook_event_name: 17}]) {
    assert.throws(() => claude.normalize(input), /hook_event_name/)
  }
})

test('Claude Stop accepts an event without a tool', () => {
  const input = {hook_event_name: 'Stop', stop_hook_active: false}
  assert.deepEqual(claude.normalize(input), {kind: 'stop', event: input})
})

test('Claude ignores unrelated lifecycle events', () => {
  assert.deepEqual(claude.normalize({hook_event_name: 'SessionStart'}), {kind: 'other', event: null})
})
