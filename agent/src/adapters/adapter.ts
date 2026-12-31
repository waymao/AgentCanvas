import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { type Cli, type FoundSession, type Level, TOOLS, type ToolName } from '@ai-board/shared'
import type { Mount } from '../sandbox.ts'

export interface Turn {
	prompt: string
	cliSessionId: string | null
	fork: boolean
	model: string | null
	level: Level
	/** The project folder, for Read and Work. */
	folder: string | null
	/** Private folder with the tool bridge and its socket. */
	runDir: string
	cwd: string
	tools: string[]
}

export interface Outcome {
	cliSessionId: string | null
	final: string
	error: string | null
	/** Set when the CLI says the turn ended, one way or the other. */
	ended: boolean
}

export interface Command {
	argv: string[]
	stdin?: string
	/** Files to write into the run folder first. */
	files?: Record<string, string>
	mounts?: Mount[]
	/** Runs when the process is gone. */
	after?(): void
}

/** Everything the board needs to know about one CLI. */
export interface Adapter {
	cli: Cli
	/** Files of the CLI itself: the program, its login and its sessions. */
	mounts(): Mount[]
	/** Files that commands run by the model must never read. Used by the safety check. */
	secret: string | null
	/** False when the CLI reads its tool settings from the folder it starts in, so it must not start in yours. */
	startsInFolder: boolean
	/** Whether the CLI can run commands in a sandbox that the model cannot switch off. If not, it gets our run_command. */
	safeShell: boolean
	/** Whether the CLI can open web pages by itself. If not, it gets our open_page. */
	opensPages: boolean
	version(): Promise<string>
	command(turn: Turn): Command
	/** Reads one line of the CLI's JSON output. Returns a progress line for people, if there is one. */
	read(line: any, out: Outcome): string | null
	findSessions(query: string): Promise<FoundSession[]>
	/** Deletes sessions for good. Only for sessions that this program made for a test. */
	forget(ids: string[]): Promise<void>
}

const run = promisify(execFile)
export const isId = (id: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
export const output = async (command: string, args: string[]) => (await run(command, args, { timeout: 20_000, maxBuffer: 32 * 1024 * 1024 })).stdout

export const bridge = (t: Turn) => ({ command: 'node', args: [join(t.runDir, 'bridge.mjs'), join(t.runDir, 's')] })

/** Finds a program the way a terminal would. */
export function which(name: string) {
	const dir = (process.env.PATH ?? '').split(':').find((d) => d && existsSync(join(d, name)))
	if (!dir) throw new Error(`${name} is not installed, or not on the PATH.`)
	return join(dir, name)
}

const LABELS: Record<ToolName, string> = {
	read_board: 'Reading the board', view_board: 'Looking at the board', read_thread: 'Reading the thread', read_page: 'Reading a page',
	add_items: 'Adding items', edit_items: 'Editing items', write_page: 'Writing a page', edit_page: 'Editing a page', suggest_edit: 'Suggesting a change',
	reply: 'Replying', ask: 'Asking a question', attach_file: 'Attaching a file', open_file: 'Opening a file', share_folder: 'Sharing its folder', start_job: 'Starting a job', submit_position: 'Giving its position',
}
/** This computer. Web pages must not be able to talk an agent into opening its local services. */
export const LOCAL_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]']
export const searching = (query?: string) => (query ? `Searching the web for "${short(query, 120)}"` : 'Searching the web')
export const opening = (url?: string) => (url ? `Opening ${short(url, 160)}` : 'Opening a web page')

export const toolLabel = (name: string) => (name in TOOLS ? LABELS[name as ToolName] : null)
export const short = (text: string, max = 200) => {
	const line = text.replace(/\s+/g, ' ').trim()
	return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export const matches = (query: string, ...fields: (string | null)[]) => {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean)
	const text = fields.join(' ').toLowerCase()
	return words.every((w) => text.includes(w))
}
