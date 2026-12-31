import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { CLIS, type WorkspaceInfo } from '@ai-board/shared'
import { parse, stringify } from 'smol-toml'
import { z } from 'zod'

export const HOME = homedir()
export const CONFIG_FILE = process.env.AI_BOARD_CONFIG || join(HOME, '.config/ai-board/agents.toml')
export const STATE_DIR = process.env.AI_BOARD_STATE || join(HOME, '.local/state/ai-board')

const path = z.string().transform((p) => resolve(p.replace(/^~(?=\/|$)/, HOME)))

export const Workspace = z.strictObject({
	path,
	/** Also offers every project inside it, each as a folder of its own with the same settings. */
	projects: z.boolean().default(false),
	/** Whether jobs may use the internet. */
	network: z.boolean().default(false),
	gpu: z.boolean().default(false),
	max_hours: z.number().positive().default(8),
	/** Other folders that commands need to read, such as tools or datasets. */
	read: z.array(path).default([]),
})
const Agent = z.strictObject({
	cli: z.enum(CLIS),
	board: z.url().transform((u) => u.replace(/\/$/, '')),
	token: z.string().min(1),
	parallel: z.number().int().min(1).max(10).default(2),
})
/** The computers that agents with Work access may use over SSH, by their names in ~/.ssh/config. */
const Ssh = z.strictObject({ hosts: z.array(z.string().regex(/^[A-Za-z0-9][\w.-]*$/, 'Use a host name, or a name from ~/.ssh/config.')).default([]) })
const ConfigFile = z.strictObject({
	ssh: Ssh.default({ hosts: [] }),
	agents: z.record(z.string(), Agent).default({}),
	workspaces: z.record(z.string().regex(/^[\w.-]+$/), Workspace).default({}),
})

export interface Workspace extends z.output<typeof Workspace> {
	name: string
}
/** Looked up each time, because a folder can become a repository later. */
export const isGit = (w: Workspace) => existsSync(join(w.path, '.git'))
export type AgentConfig = z.output<typeof Agent> & { name: string; workspaces: Map<string, Workspace>; sshHosts: string[] }

/** The most that the board accepts. */
const MAX_FOLDERS = 200

const readFile = () => (existsSync(CONFIG_FILE) ? parse(readFileSync(CONFIG_FILE, 'utf8')) : {})

function read() {
	const parsed = ConfigFile.safeParse(readFile())
	if (!parsed.success) throw new Error(`${CONFIG_FILE}:\n${z.prettifyError(parsed.error)}`)
	return parsed.data
}

export const agentNames = () => Object.keys(read().agents)

export function loadConfig(name: string): AgentConfig {
	const config = read()
	const agent = config.agents[name]
	if (!agent) throw new Error(`There is no agent "${name}" in ${CONFIG_FILE}. Add it in the board's settings, under Agents.`)
	const workspaces = new Map<string, Workspace>()
	for (const [key, w] of Object.entries(config.workspaces)) {
		if (!existsSync(w.path)) {
			console.warn(`Skipping the folder ${key}: ${w.path} does not exist.`)
			continue
		}
		workspaces.set(key, { ...w, name: key })
	}
	for (const [key, w] of Object.entries(config.workspaces)) {
		if (!w.projects || !workspaces.has(key)) continue
		for (const inside of projectsIn(w.path)) {
			const name = `${key}/${inside}`
			const path = join(w.path, inside)
			// A folder with an entry of its own keeps the settings of that entry.
			if (![...workspaces.values()].some((o) => o.path === path)) workspaces.set(name, { ...w, path, name })
		}
	}
	if (workspaces.size > MAX_FOLDERS) console.warn(`Only the first ${MAX_FOLDERS} of ${workspaces.size} folders are offered.`)
	return { ...agent, name, sshHosts: config.ssh.hosts, workspaces: new Map([...workspaces].slice(0, MAX_FOLDERS)) }
}

/** Every folder directly inside, and Git repositories up to three levels down. Links are not followed. */
function projectsIn(root: string, inside = '', depth = 1): string[] {
	const found: string[] = []
	let entries
	try {
		entries = readdirSync(join(root, inside), { withFileTypes: true })
	} catch {
		return [] // Not readable.
	}
	for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
		const path = join(inside, e.name)
		if (existsSync(join(root, path, 'pyvenv.cfg'))) continue
		if (depth === 1 || existsSync(join(root, path, '.git'))) found.push(path)
		if (depth < 3) found.push(...projectsIn(root, path, depth + 1))
	}
	return found
}

/** The registered folder that a session was started in, or the closest one around it. */
export function workspaceOf(workspaces: Map<string, Workspace>, folder: string | null): string | null {
	if (!folder || !existsSync(folder)) return null
	const real = realpathSync(folder)
	const around = [...workspaces.values()].map((w) => ({ name: w.name, path: realpathSync(w.path) })).filter((w) => real === w.path || real.startsWith(w.path + sep))
	return around.sort((a, b) => b.path.length - a.path.length)[0]?.name ?? null
}

export const workspaceInfo = (w: Workspace): WorkspaceInfo => ({ name: w.name, git: isGit(w), gpu: w.gpu, network: w.network, maxHours: w.max_hours })

/** Saves the connection made in the board's settings. */
export function saveAgent(name: string, agent: { cli: string; board: string; token: string }) {
	const file = readFile() as { agents?: Record<string, unknown> }
	file.agents = { ...file.agents, [name]: Agent.parse(agent) }
	mkdirSync(dirname(CONFIG_FILE), { recursive: true, mode: 0o700 })
	writeFileSync(CONFIG_FILE, stringify(file), { mode: 0o600 })
}
