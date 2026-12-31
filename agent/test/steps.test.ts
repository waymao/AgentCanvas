import { expect, test } from 'vitest'
import type { Adapter, Outcome } from '../src/adapters/adapter.ts'
import { agy } from '../src/adapters/agy.ts'
import { claude } from '../src/adapters/claude.ts'
import { codex } from '../src/adapters/codex.ts'
import { cut, Steps } from '../src/steps.ts'
import { ann, server, session, note, say, until } from './system.ts'

/** Lines as the real CLIs print them. */
const read = (adapter: Adapter, lines: object[]) => {
	const steps = new Steps()
	const out: Outcome = { cliSessionId: null, final: '', error: null, ended: false }
	const said = lines.flatMap((l) => adapter.read(l, out).map((c) => steps.apply(c))).filter(Boolean)
	return { said, steps: steps.take().map((s) => [s.kind, s.text, s.input, s.output, s.state]) }
}

test('steps are read from the output of each CLI', () => {
	expect(read(codex, [
		{ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'I will look.' } },
		{ type: 'item.started', item: { id: 'item_1', type: 'tool_call', tool: 'exec' } },
		{ type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: "/bin/zsh -lc 'ls nothere'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
		{ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: "/bin/zsh -lc 'ls nothere'", aggregated_output: '\u001b[31mNo such file\u001b[0m', exit_code: 2, status: 'failed' } },
		{ type: 'item.completed', item: { id: 'item_3', type: 'mcp_tool_call', server: 'board', tool: 'reply', arguments: { markdown: 'Hi' }, result: { content: [{ type: 'text', text: 'Sent.' }] }, error: null, status: 'completed' } },
	])).toEqual({
		said: ['I will look.', 'Running ls nothere', 'Replying'],
		steps: [
			['message', 'I will look.', null, null, 'ok'],
			['command', 'Running ls nothere', 'ls nothere', 'No such file\n(exit code 2)', 'failed'],
			['tool', 'Replying', 'markdown: Hi', 'Sent.', 'ok'],
		],
	})
	expect(read(claude, [
		{ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat a' } }, { type: 'tool_use', id: 't2', name: 'mcp__board__view_board', input: {} }] } },
		{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Exit code 1', is_error: true }] } },
		{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'image' }, { type: 'text', text: 'The board' }] }] } },
	]).steps).toEqual([
		['message', 'Looking.', null, null, 'ok'],
		['command', 'Running cat a', 'cat a', 'Exit code 1', 'failed'],
		['tool', 'Looking at the board', null, '[picture]\nThe board', 'ok'],
	])
	const update = (step_index: number, state: string, more: object) => ({ event: 'step_update', step_update: { step_index, state, ...more } })
	expect(read(agy, [
		update(0, 'DONE', { step_type: 'user_input' }),
		update(1, 'DONE', { step_type: 'agent_response' }),
		update(2, 'ACTIVE', { step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/x/a.txt' } } }),
		update(2, 'DONE', { step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/x/a.txt' }, output: '1 lines' } }),
		update(3, 'DONE', { step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls no' }, output: 'Command exited with code 2.\r\n' } }),
		update(4, 'ACTIVE', { step_type: 'agent_response', text_delta: 'Do' }),
		update(4, 'DONE', { step_type: 'agent_response', text_delta: 'ne' }),
	]).steps).toEqual([
		['file', 'read file /x/a.txt', 'Path: /x/a.txt', '1 lines', 'ok'],
		['command', 'Running ls no', 'ls no', 'Command exited with code 2.\n', 'failed'],
		['message', 'Done', null, null, 'ok'],
	])
})

test('steps that could not be sent are sent again, with what happened since', () => {
	const steps = new Steps()
	steps.apply({ id: '1', kind: 'command', text: 'Running a', state: 'running' })
	steps.apply({ id: '2', kind: 'command', text: 'Running b', state: 'running' })
	const lost = steps.take()
	steps.apply({ id: '1', output: 'x', state: 'ok' })
	steps.putBack(lost)
	steps.nextPart()
	steps.apply({ id: '1', kind: 'command', text: 'Running c' })
	expect(steps.take().map((s) => [s.id, s.state])).toEqual([['0:1', 'ok'], ['0:2', 'running'], ['1:1', 'running']])
	expect(steps.take()).toEqual([])
	expect(cut('a'.repeat(50) + 'b'.repeat(50), 10)).toBe('aaaaa\n… 90 characters left out …\nbbbbb')
})

test('the board keeps what an agent did, also from the end of the turn', async () => {
	const id = session('helper', 'work', 'plain')
	const thread = say(null, '@helper\n!sh echo first\n!sleep 400\n!read_board {}\n!sh ls nothere\n!reply {"markdown":"Hi"}', [note('A')])
	await until(thread, 'done')
	const [run] = server.runs.steps.ofSession(ann, id)
	const { steps, full } = server.runs.steps.ofRun(ann, run!.id, 0)
	expect(full).toBe(true)
	expect(steps.map((s) => [s.kind, s.text, s.state])).toEqual([
		['request', 'Got the request', 'ok'], ['command', 'Running echo first', 'ok'], ['tool', 'Reading the board', 'ok'], ['command', 'Running ls nothere', 'failed'], ['tool', 'Replying', 'ok'],
	])
	expect(steps[0]!.input).toContain('!sh echo first')
	expect(steps[1]!.output).toBe('ok first')
}, 30_000)
