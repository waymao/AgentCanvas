import { spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { createInterface } from 'node:readline'
import type { Level } from '@ai-board/shared'
import type { Adapter, Outcome, StepChange } from './adapters/adapter.ts'
import { HOME } from './config.ts'
import type { WorkFolder } from './folders.ts'
import { type CallTool, serveTools } from './mcp.ts'
import { gitIdentity, sandboxed } from './sandbox.ts'
import { shellTool } from './shell.ts'
import { sshTools } from './ssh.ts'
import { pageTool } from './web-page.ts'

export interface TurnOptions {
	/** Its name on the board, for commits. */
	name: string
	prompt: string
	cliSessionId: string | null
	fork: boolean
	/** Where the session was started, if it came from a terminal. */
	sessionFolder: string | null
	model: string | null
	level: Level
	folder: WorkFolder | null
	tools: string[]
	/** Computers it may use over SSH. */
	sshHosts?: string[]
	call: CallTool
	onStep(change: StepChange): void
	stop: AbortSignal
	maxMinutes: number
}

/** A home for sessions that have no folder. Empty in the sandbox. */
const NEUTRAL = join(HOME, 'ai-board')

/** Runs one CLI turn in the sandbox, with the board's tools connected. */
export async function runTurn(adapter: Adapter, o: TurnOptions): Promise<Outcome> {
	const runDir = mkdtempSync(join(tmpdir(), 'aib-'))
	const local = [
		...(o.level === 'work' && o.folder && !adapter.safeShell ? [shellTool(o.folder, o.name, o.stop)] : []),
		...(o.level === 'work' && o.folder && o.sshHosts?.length ? sshTools(o.sshHosts, o.folder, o.stop) : []),
		...(adapter.opensPages ? [] : [pageTool(o.stop)]),
	]
	const server = await serveTools(join(runDir, 's'), o.tools, o.call, local)
	try {
		copyFileSync(join(import.meta.dirname, 'bridge.mjs'), join(runDir, 'bridge.mjs'))
		const cwd = o.folder && adapter.startsInFolder ? o.folder.path : safeFolder(o.sessionFolder)
		const turn = { ...o, tools: [...o.tools, ...local.map((t) => t.name)], folder: o.folder?.path ?? null, runDir, cwd }
		const command = adapter.command(turn)
		for (const [name, text] of Object.entries(command.files ?? {})) writeFileSync(join(runDir, name), text)
		const argv = sandboxed(command.argv, {
			cwd,
			env: gitIdentity(o.name),
			network: true, // The CLI has to reach its model. Its own commands cannot use it.
			emptyDirs: cwd === o.folder?.path ? [] : [cwd],
			mounts: [...adapter.mounts(), { path: runDir }, ...(command.mounts ?? []), ...(o.folder?.mounts ?? [])],
		})
		const out = await watch(adapter, argv, command.stdin ?? '', o).finally(() => command.after?.())
		// Lets the tests with real CLIs delete exactly the sessions they made.
		if (process.env.AI_BOARD_SESSION_LOG && out.cliSessionId) appendFileSync(process.env.AI_BOARD_SESSION_LOG, `${adapter.cli} ${out.cliSessionId}\n`)
		return out
	} finally {
		server.close()
		rmSync(runDir, { recursive: true, force: true })
	}
}

/** The folder a session remembers, as long as it is an ordinary place in the home folder. */
function safeFolder(folder: string | null) {
	if (!folder || !isAbsolute(folder)) return NEUTRAL
	const path = normalize(folder).replace(/\/$/, '')
	const inside = path.startsWith(`${HOME}/`) && !path.slice(HOME.length + 1).startsWith('.')
	return inside ? path : NEUTRAL
}

function watch(adapter: Adapter, argv: string[], stdin: string, o: TurnOptions): Promise<Outcome> {
	const out: Outcome = { cliSessionId: null, final: '', error: null, ended: false }
	return new Promise((resolve) => {
		const child = spawn(argv[0]!, argv.slice(1), { stdio: 'pipe', env: { PATH: process.env.PATH } })
		let errors = ''
		let failure: string | null = null
		const kill = () => child.kill('SIGKILL') // bwrap takes everything inside down with it.
		const timer = setTimeout(() => {
			failure = `Stopped after ${o.maxMinutes} minutes. Long experiments belong in a job.`
			kill()
		}, o.maxMinutes * 60_000)
		if (o.stop.aborted) kill()
		o.stop.addEventListener('abort', kill)

		child.stdin.on('error', () => {})
		child.stdin.end(stdin)
		child.stderr.on('data', (d: Buffer) => {
			errors = (errors + d).slice(-4000)
		})
		createInterface({ input: child.stdout }).on('line', (line) => {
			if (!line.startsWith('{')) return
			try {
				for (const change of adapter.read(JSON.parse(line), out)) o.onStep(change)
			} catch {
				// A line that is not JSON after all.
			}
		})
		child.on('error', (e) => {
			failure = e.message
		})
		child.on('close', (code) => {
			clearTimeout(timer)
			o.stop.removeEventListener('abort', kill)
			if (failure) out.error = failure
			else if (!out.error && (code !== 0 || !out.ended)) {
				out.error = errors.trim().split('\n').slice(-5).join('\n') || `${adapter.cli} stopped with exit code ${code}.`
			}
			resolve(out)
		})
	})
}
