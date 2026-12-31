import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HOME } from '../config.ts'
import { type Adapter, boardTool, bridge, command, contentText, isId, matches, opening, output, searching, short, which } from './adapter.ts'
import { collect, firstRecords, sessionFiles } from './sessions.ts'

const STATE = join(HOME, '.codex')
const toml = (value: unknown) => JSON.stringify(value)
const set = (key: string, value: string) => ['-c', `${key}=${value}`]

export const codex: Adapter = {
	cli: 'codex',
	secret: join(STATE, 'auth.json'),
	startsInFolder: true,
	safeShell: true,
	opensPages: true,
	mounts: () => [{ path: STATE, write: true }],
	version: async () => (await output(which('codex'), ['--version'])).trim(),

	command(t) {
		const { command: program, args } = bridge(t)
		// The user's own settings can let a read-only turn write files, so none of them apply here.
		const options = ['--ignore-user-config', '--ignore-rules', ...set('approval_policy', '"never"'), ...set('features.apps', 'false'), ...set('web_search', '"live"')]
		if (t.level === 'discuss') {
			options.push('-s', 'read-only', ...set('features.shell_tool', 'false'), ...set('features.unified_exec', 'false'))
		} else {
			const access = t.level === 'work' ? 'write' : 'read'
			// Codex protects .git unless told otherwise. Here it is the thread's own copy, made to be committed to.
			const git = t.level === 'work' && existsSync(join(t.folder!, '.git')) ? ', ".git"="write"' : ''
			options.push(
				...set('default_permissions', '"board"'),
				...set('permissions.board.filesystem', `{":root"="read", ${toml(STATE)}="deny", ":workspace_roots"={"."="${access}"${git}}, ":tmpdir"="write"}`),
				...set('permissions.board.network.enabled', 'false')
			)
		}
		options.push(
			...set('mcp_servers.board.command', toml(program)), ...set('mcp_servers.board.args', toml(args)),
			...set('mcp_servers.board.default_tools_approval_mode', '"approve"'), ...set('mcp_servers.board.tool_timeout_sec', '120'),
			'-C', t.cwd
		)
		if (t.model) options.push('-m', t.model)
		const how = t.cliSessionId ? [t.fork ? 'fork' : 'resume'] : []
		return { argv: ['codex', 'exec', ...options, ...how, '--json', '--skip-git-repo-check', ...(t.cliSessionId ? [t.cliSessionId] : []), '-'], stdin: t.prompt }
	},

	read(e, out) {
		if (e.type === 'thread.started') out.cliSessionId = e.thread_id
		else if (e.type === 'turn.completed') out.ended = true
		else if (e.type === 'turn.failed') {
			out.ended = true
			out.error = e.error?.message ?? 'Codex could not finish the turn.'
		}
		const item = e.item
		if (!item || !/^item\./.test(e.type)) return []
		const over = e.type === 'item.completed'
		const id = String(item.id)
		const state = !over ? 'running' : ['failed', 'declined'].includes(item.status) || item.error ? 'failed' : 'ok'
		switch (item.type) {
			case 'agent_message':
				if (!over) return []
				out.final = item.text
				return [{ id, kind: 'message', text: item.text, state }]
			case 'reasoning':
				return over && item.text ? [{ id, kind: 'thought', text: item.text, state }] : []
			case 'web_search': {
				const query = item.action?.query || item.query
				return [{ id, kind: 'web', text: item.action?.url ? opening(item.action.url) : searching(query), state }]
			}
			case 'command_execution': {
				// Shown as the model wrote it, without the shell around it.
				const line = String(item.command).replace(/^\S*sh -l?c /, '').replace(/^(['"])([\s\S]*)\1$/, '$2')
				return [{ id, ...command(line), output: `${item.aggregated_output ?? ''}${item.exit_code ? `\n(exit code ${item.exit_code})` : ''}`, state }]
			}
			case 'mcp_tool_call':
				return item.server === 'board' ? [{ id, ...boardTool(item.tool, item.arguments), output: item.error?.message ?? contentText(item.result?.content), state }] : []
			case 'file_change':
				return [{ id, kind: 'file', text: 'Changing files', input: (item.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join('\n'), state }]
		}
		return []
	},

	async findSessions(query) {
		const index = join(STATE, 'session_index.jsonl')
		const names = new Map<string, string>()
		if (existsSync(index)) {
			for (const line of readFileSync(index, 'utf8').split('\n').filter(Boolean)) {
				const { id, thread_name } = JSON.parse(line)
				if (thread_name) names.set(id, thread_name)
			}
		}
		return collect(await sessionFiles(join(STATE, 'sessions')), 50, async ({ path, updatedAt }) => {
			const records = await firstRecords(path)
			const meta = records.find((r) => r.type === 'session_meta')?.payload
			if (!meta?.id) return null
			const first = records.find((r) => r.type === 'event_msg' && r.payload?.type === 'user_message')?.payload.message
			const said = records.filter((r) => r.payload?.type === 'message' && r.payload.role === 'user').map((r) => r.payload.content?.[0]?.text as string | undefined)
			const title = short(names.get(meta.id) ?? first ?? said.find((s) => s && !s.startsWith('<') && !s.startsWith('#')) ?? 'Untitled', 120)
			return matches(query, title, meta.cwd) ? { id: meta.id, title, folder: meta.cwd ?? null, updatedAt, active: false } : null
		})
	},

	async forget(ids) {
		const failed: string[] = []
		for (const id of ids.filter(isId)) {
			// Codex refuses now and then while another Codex is busy.
			for (let tries = 1; ; tries++) {
				const ok = await output(which('codex'), ['delete', '--force', id]).then(() => true, () => false)
				if (ok) break
				if (tries === 5) {
					failed.push(id)
					break
				}
				await new Promise((r) => setTimeout(r, tries * 500))
			}
		}
		if (failed.length) throw new Error(`Codex did not delete ${failed.join(', ')}.`)
	},
}
