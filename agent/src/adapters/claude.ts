import { realpathSync, rmdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { HOME } from '../config.ts'
import { type Adapter, boardTool, bridge, command, contentText, fields, isId, LOCAL_HOSTS, matches, opening, output, searching, short, type StepChange, which } from './adapter.ts'
import { collect, firstRecords, sessionFiles } from './sessions.ts'

const STATE = join(HOME, '.claude')
const STATE_FILE = join(HOME, '.claude.json')
const WEB = ['WebSearch', 'WebFetch']
const TOOLS = { discuss: WEB, read: ['Read', 'Grep', 'Glob', ...WEB], work: ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', ...WEB] }

const textOf = (content: any): string => (typeof content === 'string' ? content : (content?.find?.((b: any) => b.type === 'text')?.text ?? ''))

/** What a tool of Claude Code does, for people. */
function use(name: string, input: any): Pick<StepChange, 'kind' | 'text' | 'input'> {
	if (name.startsWith('mcp__board__')) return boardTool(name.slice('mcp__board__'.length), input)
	if (name === 'Bash') return command(input.command ?? '')
	if (name === 'WebSearch') return { kind: 'web', text: searching(input.query) }
	if (name === 'WebFetch') return { kind: 'web', text: opening(input.url), input: fields(input) }
	return { kind: 'file', text: `${name} ${short(input.file_path ?? input.pattern ?? '', 120)}`, input: fields(input) }
}

export const claude: Adapter = {
	cli: 'claude',
	secret: join(STATE, '.credentials.json'),
	startsInFolder: true,
	safeShell: true,
	opensPages: true,
	mounts() {
		const program = which('claude')
		return [{ path: STATE, write: true }, { path: STATE_FILE, write: true }, { path: program }, { path: realpathSync(program) }]
	},
	version: async () => (await output(which('claude'), ['--version'])).trim(),

	command(t) {
		const settings = {
			permissions: { deny: [`Read(/${STATE}/**)`, `Read(/${STATE_FILE})`, `Edit(/${STATE}/**)`, `Edit(/${STATE_FILE})`, ...LOCAL_HOSTS.map((host) => `WebFetch(domain:${host})`)] },
			// Commands get their own, tighter sandbox: no login files and no network.
			sandbox: {
				enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
				filesystem: { denyRead: [STATE, STATE_FILE], allowWrite: t.folder ? [t.folder] : [] },
				network: { allowedDomains: [] },
			},
		}
		const argv = [
			'claude', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk',
			'--setting-sources', '', '--settings', JSON.stringify(settings), '--disable-slash-commands',
			'--tools', TOOLS[t.level].join(','), '--strict-mcp-config', '--mcp-config', join(t.runDir, 'mcp.json'),
			'--allowedTools', ['mcp__board', ...TOOLS[t.level]].join(','),
		]
		if (t.model) argv.push('--model', t.model)
		if (t.cliSessionId) argv.push('--resume', t.cliSessionId, ...(t.fork ? ['--fork-session'] : []))
		return { argv, stdin: t.prompt, files: { 'mcp.json': JSON.stringify({ mcpServers: { board: bridge(t) } }) } }
	},

	read(e, out) {
		if (e.session_id && e.type === 'system' && e.subtype === 'init') out.cliSessionId = e.session_id
		else if (e.type === 'result') {
			out.ended = true
			out.cliSessionId = e.session_id ?? out.cliSessionId
			out.final = e.result ?? out.final
			if (e.is_error) out.error = short(e.result || e.errors?.join('; ') || e.subtype || 'Claude Code could not finish the turn.', 1000)
		} else if (e.type === 'assistant' || e.type === 'user') {
			const blocks = Array.isArray(e.message?.content) ? e.message.content : []
			return blocks.flatMap((b: any, i: number): StepChange[] => {
				if (b.type === 'tool_result') return [{ id: b.tool_use_id, output: contentText(b.content), state: b.is_error ? 'failed' : 'ok' }]
				if (e.type === 'user') return []
				if (b.type === 'text' && b.text.trim()) return [{ id: `${e.uuid}-${i}`, kind: 'message', text: b.text, state: 'ok' }]
				if (b.type === 'thinking' && b.thinking?.trim()) return [{ id: `${e.uuid}-${i}`, kind: 'thought', text: b.thinking, state: 'ok' }]
				return b.type === 'tool_use' ? [{ id: b.id, ...use(b.name, b.input ?? {}), state: 'running' }] : []
			})
		}
		return []
	},

	async forget(ids) {
		const files = await sessionFiles(join(STATE, 'projects'))
		for (const { path } of files.filter((f) => ids.filter(isId).includes(basename(f.path, '.jsonl')))) {
			rmSync(path)
			rmSync(path.slice(0, -'.jsonl'.length), { recursive: true, force: true })
			// Claude makes a folder for each place it runs in. These only go when nothing is left in them.
			for (const dir of [join(dirname(path), 'memory'), dirname(path)]) {
				try {
					rmdirSync(dir)
				} catch {
					// Not empty, or not there.
				}
			}
		}
	},

	async findSessions(query) {
		const active = new Set<string>()
		try {
			for (const a of JSON.parse(await output(which('claude'), ['agents', '--json']))) if (a.sessionId) active.add(a.sessionId)
		} catch {
			// Older versions cannot list them.
		}
		const files = (await sessionFiles(join(STATE, 'projects'))).filter((f) => !f.path.includes('/subagents/') && !basename(f.path).startsWith('agent-'))
		return collect(files, 50, async ({ path, updatedAt }) => {
			const records = await firstRecords(path)
			const id = basename(path, '.jsonl')
			const folder = records.find((r) => r.cwd)?.cwd ?? null
			const named = records.findLast((r) => r.type === 'custom-title' || r.type === 'ai-title' || r.type === 'summary')
			const first = records.filter((r) => r.type === 'user' && !r.isMeta).map((r) => textOf(r.message?.content)).find((s) => s && !s.startsWith('<'))
			const title = short(named?.customTitle ?? named?.aiTitle ?? named?.summary ?? first ?? '', 120)
			if (!title || !matches(query, title, folder)) return null
			return { id, title, folder, updatedAt, active: active.has(id) }
		})
	},
}
