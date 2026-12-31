import { spawn } from 'node:child_process'
import type { ToolResult } from '@ai-board/shared'
import type { WorkFolder } from './folders.ts'
import type { LocalTool } from './mcp.ts'
import { gitIdentity, sandboxed } from './sandbox.ts'

const SECONDS = 100
const MAX_OUTPUT = 30_000

/**
 * A shell for CLIs whose own sandbox a model can switch off. Commands see the folder and nothing else:
 * no network, no login files.
 */
export const shellTool = (folder: WorkFolder, agent: string, stop: AbortSignal): LocalTool => ({
	name: 'run_command',
	description: `Run a shell command in your folder and get its output. There is no network. It is stopped after ${SECONDS} seconds; use start_job for anything longer.`,
	inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
	call(args) {
		const { command } = (args ?? {}) as { command?: unknown }
		if (typeof command !== 'string' || !command.trim()) return Promise.resolve({ text: 'Wrong arguments. Expected: {"command": string}', error: true })
		const argv = sandboxed(['bash', '-c', command], { cwd: folder.path, network: false, mounts: folder.mounts, env: gitIdentity(agent) })
		return new Promise<ToolResult>((resolve) => {
			const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH } })
			let output = ''
			let note = ''
			// Keeps the start and the end, which are the useful parts of a long output.
			const add = (d: Buffer) => {
				output += d
				if (output.length > MAX_OUTPUT * 2) output = `${output.slice(0, MAX_OUTPUT / 2)}\n[…]\n${output.slice(-MAX_OUTPUT / 2)}`
			}
			child.stdout.on('data', add)
			child.stderr.on('data', add)
			const kill = () => child.kill('SIGKILL')
			const timer = setTimeout(() => {
				note = `\n(Stopped after ${SECONDS} seconds.)`
				kill()
			}, SECONDS * 1000)
			stop.addEventListener('abort', kill)
			child.on('error', (e) => (note = `\n${e.message}`))
			child.on('close', (code) => {
				clearTimeout(timer)
				stop.removeEventListener('abort', kill)
				resolve({ text: `Exit code: ${code ?? 'none'}${note}\n${output}`, error: code !== 0 })
			})
		})
	},
})
