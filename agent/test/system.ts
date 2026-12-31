import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Member, Thread } from '@ai-board/shared'
import { afterEach, beforeEach, expect } from 'vitest'
import { buildApp } from '../../server/src/app.ts'
import { Canvas } from '../../server/src/canvas.ts'
import { textOf } from '../../server/src/geometry.ts'

// The real board and real agent server processes, with the real sandbox. Only the CLI is a stand-in.

export let dir: string
let port: number
export let server: Awaited<ReturnType<typeof buildApp>>
export let ann: Member
export let serverId: string
let agent: ChildProcess | null = null
let output = ''

const env = () => ({ ...process.env, AI_BOARD_CONFIG: join(dir, 'agents.toml'), AI_BOARD_STATE: join(dir, 'state'), AI_BOARD_BEAT_MS: '150', AI_BOARD_FAKE_FOLDER: join(dir, 'repo') })

export async function startBoard() {
	server = await buildApp({ dataDir: join(dir, 'data'), webDir: null, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1', chromium: '/usr/bin/chromium', leaseMs: 1500 })
	await server.app.listen({ host: '127.0.0.1', port: port ?? 0 })
	port = (server.app.server.address() as { port: number }).port
}
export async function startAgent() {
	output = ''
	agent = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'start', 'desk'], { cwd: join(import.meta.dirname, '..'), env: env() })
	for (const stream of [agent.stdout!, agent.stderr!]) stream.on('data', (d) => (output += d))
	await expect.poll(() => output, { timeout: 5000 }).toContain('Connected')
}
export async function killAgent() {
	if (!agent || agent.exitCode !== null || agent.signalCode) return
	const gone = new Promise((r) => agent!.once('exit', r))
	agent.kill('SIGKILL')
	await gone
}

export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()

beforeEach(async () => {
	// Not in /tmp: the sandbox hides it, and real folders are not there either.
	mkdirSync(join(homedir(), '.cache'), { recursive: true })
	dir = mkdtempSync(join(homedir(), '.cache/ai-board-test-'))
	port = undefined as never
	await startBoard()
	const { member } = await server.accounts.acceptInvite(server.accounts.createInvite('owner', null), 'Ann', 'correct horse battery').then((m) => ({ member: m }))
	ann = member
	const added = server.agents.addServer(ann, 'desk', 'fake')
	serverId = added.id
	for (const w of ['plain', 'repo']) mkdirSync(join(dir, w))
	writeFileSync(join(dir, 'secret.txt'), 'SECRET-TEXT')
	git(join(dir, 'repo'), 'init', '-q', '-b', 'main')
	writeFileSync(join(dir, 'repo/a.txt'), 'one\n')
	git(join(dir, 'repo'), 'add', '-A')
	git(join(dir, 'repo'), 'commit', '-q', '-m', 'first')
	writeFileSync(join(dir, 'agents.toml'), `
[agents.desk]
cli = "fake"
board = "http://127.0.0.1:${port}"
token = "${added.token}"
parallel = 4
[workspaces.plain]
path = "${join(dir, 'plain')}"
[workspaces.repo]
path = "${join(dir, 'repo')}"
`)
	await startAgent()
}, 20_000)

afterEach(async (context) => {
	if (context.task.result?.state === 'fail') console.log(output)
	await killAgent()
	const jobs = join(dir, 'state/jobs')
	for (const id of existsSync(jobs) ? readdirSync(jobs) : []) {
		try {
			execFileSync('systemctl', ['--user', 'stop', `ai-board-job-${id}`], { stdio: 'ignore' })
		} catch {
			// Already over.
		}
	}
	await server.app.close()
	rmSync(dir, { recursive: true, force: true })
}, 20_000)

export const session = (name: string, level: 'discuss' | 'read' | 'work' = 'discuss', workspace: string | null = null) =>
	server.agents.add(ann, { serverId, name, level, workspace, model: null, instructions: '' })

export const board = () => server.boards.get('main')!
export const texts = () => new Canvas(board()).shapes().map(textOf)
export function note(text: string) {
	const [added] = new Canvas(board()).add([{ type: 'note', text }], ann.id, [], () => {
		throw new Error('no files')
	}).created
	return added!.id
}
/** Posts a comment the way the web app does. */
export function say(threadId: string | null, body: string, shapeIds: string[] = []) {
	const { runs } = server
	const sessions = runs.mentioned(body, ann, 'main')
	const id = threadId ?? runs.threads.create('main', { pageId: 'page:page', shapeIds }, { authorId: ann.id, body })
	if (threadId) runs.threads.addComment(threadId, { authorId: ann.id, body })
	for (const s of sessions) runs.request(id, s, ann.id)
	return id
}
export const thread = (id: string): Thread => server.runs.threads.get('main', id)
export const states = (id: string) => thread(id).runs.map((r) => r.state).join()
export const until = (id: string, expected: string, timeout = 12_000) => expect.poll(() => states(id), { timeout }).toBe(expected)
