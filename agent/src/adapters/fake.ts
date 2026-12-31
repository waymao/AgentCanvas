import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { STATE_DIR } from '../config.ts'
import { type Adapter, boardTool, bridge, command } from './adapter.ts'

const MEMORY = join(STATE_DIR, 'fake-cli')
const PROGRAM = join(import.meta.dirname, 'fake-cli.mjs')

/** Follows instructions written in the comment. Lets the tests cover everything around the real CLIs. */
export const fake: Adapter = {
	cli: 'fake',
	secret: null,
	startsInFolder: true,
	safeShell: true,
	opensPages: true,
	mounts() {
		mkdirSync(MEMORY, { recursive: true })
		return [{ path: MEMORY, write: true }, { path: PROGRAM }]
	},
	version: async () => 'test agent 1',
	command: (t) => {
		const { args } = bridge(t)
		return { argv: ['node', PROGRAM, args[1]!, MEMORY, t.cliSessionId ?? '', t.fork ? 'fork' : ''], stdin: t.prompt }
	},
	read(e, out) {
		if (e.session) out.cliSessionId = e.session
		if (e.final !== undefined) {
			out.final = e.final
			out.ended = true
		}
		if (e.error) out.error = e.error
		if (e.sh) return [{ id: e.id, ...command(e.sh), output: e.output, state: e.state }]
		return e.tool ? [{ id: e.id, ...boardTool(e.tool, e.args), output: e.output, state: e.state }] : []
	},
	forget: async () => {},
	findSessions: async (query) => [{ id: 'found-1', title: `A session about ${query || 'nothing'}`, folder: process.env.AI_BOARD_FAKE_FOLDER ?? null, updatedAt: Date.now(), active: false }],
}
