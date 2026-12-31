import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HOME, STATE_DIR } from '../config.ts'
import type { Mount } from '../sandbox.ts'
import { type Adapter, boardTool, bridge, command, fields, isId, matches, output, searching, short, type StepChange, which } from './adapter.ts'

const STATE = join(HOME, '.gemini')
const CLI_STATE = join(STATE, 'antigravity-cli')
const BRAIN = join(CLI_STATE, 'brain')
const MAX_PROMPT = 120_000 // Linux allows 128 KB in one argument, and agy takes its prompt as one.

/** What a tool of agy does, for people. */
function use(name: string, p: any): Pick<StepChange, 'kind' | 'text' | 'input'> {
	if (name === 'run_command') return command(p.CommandLine ?? '')
	if (name === 'search_web') return { kind: 'web', text: searching(p.query) }
	if (p.ToolName) return boardTool(p.ToolName, p.Arguments)
	const path = p.Path ?? p.TargetFile ?? p.AbsolutePath ?? p.DirectoryPath
	return { kind: path ? 'file' : 'tool', text: `${name.replaceAll('_', ' ')} ${short(path ?? '', 120)}`.trim(), input: fields(p) }
}

export const agy: Adapter = {
	cli: 'agy',
	secret: join(STATE, 'antigravity-cli/antigravity-oauth-token'),
	// It looks for .agents/mcp_config.json where it starts.
	startsInFolder: false,
	// Its commands take a BypassSandbox option, and the rule that allows commands allows that too.
	safeShell: false,
	// It lists read_url_content, but does not offer it to the model.
	opensPages: false,
	mounts: () => [{ path: STATE, write: true }, { path: which('agy') }],
	version: async () => (await output(which('agy'), ['--version'])).trim(),

	command(t) {
		if (Buffer.byteLength(t.prompt) > MAX_PROMPT) throw new Error('This request is too long for agy. Select fewer items or start a new thread.')
		// A rule for a folder is its plain path. Patterns such as /** are accepted, but match nothing.
		const allow = t.tools.map((name) => `mcp(board/${name})`)
		// Without the deny rules agy can write files even in a turn that should only talk.
		const deny = [`write_file(${STATE})`, ...privateFiles(t.folder).map((path) => `read_file(${path})`)]
		// agy ends the whole turn without a word when it asks for something that no rule covers. So reading is allowed
		// where the sandbox shows nothing: there it finds no file, and goes on. A deny rule goes before an allow rule.
		allow.push(`read_file(${dirname(HOME)})`)
		deny.push('command(*)')
		if (t.level === 'work') {
			// Likewise for writing. What is written beside the folder ends up in the sandbox's empty home, and is gone after the turn.
			allow.push(`write_file(${dirname(HOME)})`)
			deny.push(...around(t.folder!).map((path) => `write_file(${path})`))
		} else deny.push('write_file(*)')
		const argv = [
			'agy', '--no-server', '--output-format', 'stream-json', '--mode', 'accept-edits', '--sandbox', '--disable-slash-commands',
			'--settings', JSON.stringify({ permissions: { allow, deny } }),
		]
		if (t.folder) argv.push('--add-dir', t.folder)
		if (t.model) argv.push('--model', t.model)
		if (t.cliSessionId) argv.push('--conversation', t.cliSessionId)
		const request = t.folder ? `${t.prompt}\n\n(Your folder is ${t.folder}.${t.level === 'work' ? ' Files anywhere else are thrown away. Your own shell is switched off. Run commands with the board tool run_command.' : ''})` : t.prompt
		const prompt = `${request}\n\n(Your web tools are search_web and the board tool open_page.)`
		const brain = ownBrain(t.cliSessionId)
		return {
			after: brain.after,
			argv: [...argv, '-p', prompt],
			files: { 'mcp_config.json': JSON.stringify({ mcpServers: { board: bridge(t) } }) },
			mounts: [{ path: join(t.cwd, '.agents/mcp_config.json'), from: join(t.runDir, 'mcp_config.json') }, ...brain.mounts],
		}
	},

	read(e, out) {
		if (e.event === 'init') out.cliSessionId = e.conversation_id
		else if (e.event === 'result') {
			const r = e.result
			out.ended = true
			out.final = r.response ?? ''
			if (r.status !== 'SUCCESS') out.error = short(r.error ?? r.response ?? `agy ended with status ${r.status}.`, 1000)
		} else if (e.event === 'step_update') {
			const { step_index, state: now, step_type: type, text_delta: moreText, tool_name: name, tool_info: info } = e.step_update
			const id = String(step_index)
			if (type === 'agent_response') return [{ id, kind: 'message', moreText, state: now === 'ACTIVE' ? 'running' : 'ok' }]
			if (type !== 'tool') return []
			const p = info?.parameters ?? {}
			const result = info?.error?.message ?? (info?.output === undefined ? undefined : typeof info.output === 'string' ? info.output : JSON.stringify(info.output, null, 2))
			const failed = info?.error || (now !== 'ACTIVE' && now !== 'DONE') || /^Command exited with code (?!0\.)/.test(result ?? '')
			return [{ id, ...use(name, p), output: result, state: now === 'ACTIVE' ? 'running' : failed ? 'failed' : 'ok' }]
		}
		return []
	},

	async forget(ids) {
		const mine = ids.filter(isId)
		if (!mine.length) return
		await output(which('agy'), ['conversations', 'clean', '--yes', ...mine])
		for (const id of mine) rmSync(join(BRAIN, id), { recursive: true, force: true })
	},

	async findSessions(query) {
		type Row = { id: string; title: string; preview: string; folders: string; at: string }
		const db = new DatabaseSync(join(CLI_STATE, 'conversation_summaries.db'), { readOnly: true })
		try {
			const rows = db.prepare(`SELECT conversation_id AS id, title, preview, workspace_uris AS folders, last_modified_time AS at
				FROM conversation_summaries WHERE parent_conversation_id = '' ORDER BY last_modified_time DESC LIMIT 1000`).all() as unknown as Row[]
			return rows
				.map((r) => {
					const [folder] = JSON.parse(r.folders || '[]') as string[]
					return {
						id: r.id, title: short(r.title || r.preview || 'Untitled', 120), folder: folder ? decodeURIComponent(folder.replace(/^file:\/\//, '')) : null,
						updatedAt: new Date(r.at.replace(/(\.\d{3})\d*/, '$1')).getTime(), active: false,
					}
				})
				.filter((s) => matches(query, s.title, s.folder))
				.slice(0, 50)
		} finally {
			db.close()
		}
	},
}

/**
 * agy puts pictures from tools and transcripts in brain/<session>, and lets every session read all of brain/.
 * So a turn only gets to see the folder of its own session. What a new session writes is moved to the real
 * place afterwards.
 */
function ownBrain(sessionId: string | null) {
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
	const own = mkdtempSync(join(STATE_DIR, 'agy-brain-'))
	const mounts: Mount[] = [{ path: BRAIN, from: own, write: true }]
	if (sessionId && existsSync(join(BRAIN, sessionId))) mounts.push({ path: join(BRAIN, sessionId), write: true })
	const after = () => {
		mkdirSync(BRAIN, { recursive: true })
		for (const name of readdirSync(own)) {
			if (!existsSync(join(BRAIN, name))) cpSync(join(own, name), join(BRAIN, name), { recursive: true })
		}
		rmSync(own, { recursive: true, force: true })
	}
	return { mounts, after }
}

const list = (dir: string, except: (path: string) => boolean) =>
	readdirSync(dir, { withFileTypes: true }).filter((e) => !except(join(dir, e.name))).map((e) => join(dir, e.name))

/** Everything beside a folder, at each level above it. */
function around(folder: string) {
	const paths: string[] = []
	for (let path = folder; path !== '/'; path = dirname(path)) {
		try {
			paths.push(...list(dirname(path), (p) => p === path))
		} catch {
			// A folder that this user cannot list.
		}
	}
	return paths
}

/**
 * Everything a session must not read: agy's own files, such as its login and other conversations, and the
 * system. agy refuses other places by itself, but a clear rule lets the model go on with its work.
 */
function privateFiles(folder: string | null) {
	const holds = (path: string) => HOME.startsWith(`${path}/`) || !!folder?.startsWith(`${path}/`)
	return [...list('/', holds), ...list(STATE, (p) => p === CLI_STATE), ...list(CLI_STATE, (p) => p === BRAIN || p === join(CLI_STATE, 'mcp'))]
}
