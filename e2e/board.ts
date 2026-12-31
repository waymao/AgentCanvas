import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Browser, expect, type Page } from '@playwright/test'

const PASSWORD = 'correct horse battery'

/** A real board server on a free port with its own temporary data folder. */
export class TestBoard {
	readonly pageErrors: string[] = []
	readonly outside: string[] = []
	output = ''
	port = 0
	// Made in start(), because Playwright also loads test files that it does not run.
	dataDir = ''
	private server!: ChildProcess
	private readonly agents: ChildProcess[] = []
	/** Folders for agents. Not in /tmp, which their sandbox hides. */
	agentDir = ''

	async start() {
		this.dataDir ||= mkdtempSync(join(tmpdir(), 'ai-board-e2e-'))
		this.agentDir ||= mkdtempSync(join(homedir(), '.cache/ai-board-e2e-'))
		this.port ||= await freePort()
		this.output = ''
		this.server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/main.ts'], {
			cwd: join(import.meta.dirname, '../server'),
			env: { ...process.env, DATA_DIR: this.dataDir, PORT: String(this.port), HOST: '127.0.0.1', PUBLIC_URL: '' },
		})
		this.server.stdout!.on('data', (d) => (this.output += d))
		this.server.stderr!.on('data', (d) => (this.output += d))
		await expect.poll(() => this.output, { timeout: 15_000 }).toContain('listening')
	}

	async stop() {
		const exited = new Promise((resolve) => this.server.once('exit', resolve))
		this.server.kill('SIGTERM')
		expect(await exited).toBe(0)
	}

	cleanUp() {
		for (const agent of this.agents) agent.kill('SIGKILL')
		rmSync(this.agentDir, { recursive: true, force: true })
		if (this.server.exitCode === null) this.server.kill('SIGKILL')
		rmSync(this.dataDir, { recursive: true, force: true })
	}

	/** Calls the board's API as the person signed in on this page. */
	api<T = any>(page: Page, method: string, path: string, body?: object): Promise<T> {
		return page.evaluate(async ([m, p, b]) => {
			const r = await fetch(`/api${p}`, { method: m as string, ...(b && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }) })
			if (!r.ok) throw new Error(`${m} ${p}: ${await r.text()}`)
			return r.json()
		}, [method, path, body] as const)
	}

	/** Connects an agent server and gives it sessions. Runs the stand-in CLI unless told otherwise. */
	async startAgent(owner: Page, sessions: { name: string; level?: string; workspace?: string }[], cli = 'fake', stateDir = join(this.agentDir, 'state')) {
		const { id, token } = await this.api(owner, 'POST', '/agent-servers', { name: cli === 'fake' ? 'desk' : cli, cli })
		const lab = join(this.agentDir, `${cli}-lab`)
		mkdirSync(lab, { recursive: true })
		const config = join(this.agentDir, `${cli}.toml`)
		writeFileSync(config, `[agents.desk]\ncli = "${cli}"\nboard = "http://127.0.0.1:${this.port}"\ntoken = "${token}"\nparallel = 5\n[workspaces.lab]\npath = "${lab}"\n`)
		let output = ''
		const agent = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'start', 'desk'], {
			cwd: join(import.meta.dirname, '../agent'),
			env: { ...process.env, AI_BOARD_CONFIG: config, AI_BOARD_STATE: stateDir, AI_BOARD_BEAT_MS: '200', AI_BOARD_FAKE_FOLDER: lab },
		})
		this.agents.push(agent)
		for (const stream of [agent.stdout!, agent.stderr!]) stream.on('data', (d) => (output += d))
		await expect.poll(() => output, { timeout: 15_000 }).toContain('Connected')
		const ids: string[] = []
		for (const s of sessions) ids.push((await this.api(owner, 'POST', '/sessions', { serverId: id, level: 'discuss', workspace: null, ...s })).id)
		return { serverId: id as string, sessionIds: ids, lab, output: () => output }
	}

	/** Several real CLIs in one agent server process, as `pnpm agent start` runs them. */
	async startTogether(owner: Page, clis: string[], sessions: (cli: string) => { name: string; level?: string; workspace?: string }[], stateDir: string) {
		const config = join(this.agentDir, 'together.toml')
		const made: { cli: string; serverId: string; lab: string; sessionIds: string[]; output: () => string }[] = []
		let output = ''
		let toml = ''
		for (const cli of clis) {
			const { id, token } = await this.api(owner, 'POST', '/agent-servers', { name: cli, cli })
			const lab = join(this.agentDir, `${cli}-lab`)
			mkdirSync(lab, { recursive: true })
			toml += `[agents.${cli}]\ncli = "${cli}"\nboard = "http://127.0.0.1:${this.port}"\ntoken = "${token}"\nparallel = 5\n[workspaces.${cli}-lab]\npath = "${lab}"\n`
			made.push({ cli, serverId: id, lab, sessionIds: [], output: () => output })
		}
		writeFileSync(config, toml)
		const agent = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'start'], {
			cwd: join(import.meta.dirname, '../agent'), env: { ...process.env, AI_BOARD_CONFIG: config, AI_BOARD_STATE: stateDir, AI_BOARD_BEAT_MS: '200', AI_BOARD_SESSION_LOG: join(this.dataDir, 'sessions.log') },
		})
		this.agents.push(agent)
		for (const stream of [agent.stdout!, agent.stderr!]) stream.on('data', (d) => (output += d))
		for (const m of made) {
			await expect.poll(() => output, { timeout: 15_000 }).toContain(`${m.cli}: Connected`)
			for (const s of sessions(m.cli)) m.sessionIds.push((await this.api(owner, 'POST', '/sessions', { serverId: m.serverId, level: 'discuss', workspace: null, ...s })).id)
		}
		return made
	}

	get ownerLink() {
		return this.output.match(/http:\S+#invite=\S+/)![0]
	}

	/** A new invite link, whoever is signed in. */
	async invite() {
		const env = { ...process.env, DATA_DIR: this.dataDir, PUBLIC_URL: `http://127.0.0.1:${this.port}` }
		return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/invite.ts'], { cwd: join(import.meta.dirname, '../server'), env, encoding: 'utf8' }).trim()
	}

	async join(browser: Browser, link: string, name: string, prepare?: (page: Page) => Promise<void>) {
		const page = await (await browser.newContext()).newPage()
		await prepare?.(page)
		page.on('pageerror', (e) => {
			console.log(`${name}: ${e.stack}`)
			this.pageErrors.push(`${name}: ${e.message}`)
		})
		page.on('request', (r) => {
			const { protocol, port } = new URL(r.url())
			if (/^(http|ws)/.test(protocol) && port !== String(this.port)) this.outside.push(r.url())
		})
		await page.goto(link)
		await page.getByLabel('Name').fill(name)
		await page.getByLabel('Password').fill(PASSWORD)
		await page.getByRole('button', { name: 'Create account' }).click()
		await page.getByRole('link', { name: 'Main board' }).click()
		await expect(page.locator('.tl-canvas')).toBeVisible()
		return page
	}
}

const freePort = () =>
	new Promise<number>((resolve) => {
		const s = createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address() as { port: number }
			s.close(() => resolve(port))
		})
	})

export async function invite(page: Page, me: string) {
	await page.getByRole('button', { name: me, exact: true }).click()
	await page.getByRole('button', { name: 'Create invite link' }).click()
	const link = await page.getByLabel('Invite link').inputValue()
	await page.getByRole('button', { name: 'Close', exact: true }).click()
	return link
}

/** Clicks an empty place, so nothing is selected. */
export const deselect = (page: Page) => page.locator('.tl-canvas').click({ position: { x: 40, y: 400 } })

export async function addNote(page: Page, x: number, y: number, text: string) {
	await deselect(page)
	await page.keyboard.press('n')
	await page.locator('.tl-canvas').click({ position: { x, y } })
	await page.keyboard.type(text)
	await page.keyboard.press('Escape')
}

/** Selects a note. Clicking one that is already selected would start editing its text. */
export async function select(page: Page, text: string) {
	await deselect(page)
	await note(page, text).click()
}

export const note = (page: Page, text: string) => page.locator('.tl-shape[data-shape-type="note"]', { hasText: text })

/** Something an agent wrote in the open thread. */
export const said = (page: Page, text: string | RegExp) => page.locator('article', { has: page.locator('.tag', { hasText: 'AI' }) }).locator('.markdown', { hasText: text })
