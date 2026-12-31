import { randomUUID } from 'node:crypto'
import {
	AGENT_PROTOCOL, type AddSessionRequest, type AgentServerView, type Cli, type ClaimRequest, type FoundSession, type Level, lowerLevel, type Member,
	type Question, type SessionView, type UpdateSessionRequest,
} from '@ai-board/shared'
import type { z } from 'zod'
import { COLORS, hashToken, newToken } from './accounts.ts'
import { all, type Db, exec, logEvent, one, transaction } from './db.ts'
import { HttpError } from './errors.ts'

const ONLINE_FOR = 45_000

interface ServerRow {
	id: string
	name: string
	cli: Cli
	owner_id: string
	info: string
}
export interface SessionRow {
	id: string
	name: string
	color: string
	server_id: string
	cli: Cli
	owner_id: string
	owner_name: string
	cli_session_id: string | null
	fork: number
	folder: string | null
	workspace: string | null
	level: Level
	model: string | null
	instructions: string
	shared: number
	paused: number
	origin: 'new' | 'existing' | 'copy'
}
type Info = Partial<Pick<z.infer<typeof ClaimRequest>, 'protocol' | 'version' | 'problem' | 'workspaces'>>

const SESSIONS = `SELECT sessions.*, members.name, members.color, owner.name AS owner_name, agent_servers.cli
	FROM sessions JOIN members ON members.id = sessions.id JOIN members AS owner ON owner.id = sessions.owner_id
	JOIN agent_servers ON agent_servers.id = sessions.server_id WHERE sessions.removed = 0`

/** Agent servers, the sessions people added from them, and who may use which. */
export class Agents {
	private readonly db: Db
	private readonly onChange: () => void
	private readonly lastSeen = new Map<string, number>()
	/** Questions that agent servers have not answered yet, and those they have not even picked up. */
	private readonly asked = new Map<string, { serverId: string; resolve(answer: unknown): void; reject(e: Error): void }>()
	private readonly questions: { serverId: string; question: Question & { requestId: string } }[] = []

	constructor(db: Db, onChange: () => void) {
		this.db = db
		this.onChange = onChange
	}

	// --- agent servers

	addServer(owner: Member, name: string, cli: Cli) {
		const id = randomUUID()
		const token = newToken()
		exec(this.db, 'INSERT INTO agent_servers (id, name, cli, owner_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, name, cli, owner.id, hashToken(token), Date.now())
		logEvent(this.db, owner.id, 'server.added', id)
		this.onChange()
		return { id, token }
	}

	removeServer(member: Member, id: string) {
		const server = this.ownServer(member, id)
		if (one(this.db, 'SELECT 1 FROM sessions WHERE server_id = ? AND removed = 0', id)) throw new HttpError(409, 'Remove its sessions first.')
		// Old sessions still point here, so the row stays but its token stops working.
		exec(this.db, "UPDATE agent_servers SET token_hash = ?, name = ? WHERE id = ?", `removed:${id}`, `${server.name} (removed)`, id)
		logEvent(this.db, member.id, 'server.removed', id)
		this.onChange()
	}

	findServer(token: string) {
		return one<ServerRow>(this.db, 'SELECT * FROM agent_servers WHERE token_hash = ?', hashToken(token)) ?? null
	}

	/** Notes that an agent server is there and what it offers. */
	seen(id: string, info?: Info) {
		const wasOnline = this.isOnline(id)
		this.lastSeen.set(id, Date.now())
		const text = info && JSON.stringify({ protocol: info.protocol, version: info.version, problem: info.problem, workspaces: info.workspaces })
		const changed = text !== undefined && exec(this.db, 'UPDATE agent_servers SET info = ? WHERE id = ? AND info <> ?', text, id, text) > 0
		if (changed || !wasOnline) this.onChange()
	}
	isOnline = (id: string) => Date.now() - (this.lastSeen.get(id) ?? 0) < ONLINE_FOR

	servers(): AgentServerView[] {
		return all<ServerRow>(this.db, "SELECT * FROM agent_servers WHERE token_hash NOT LIKE 'removed:%' ORDER BY created_at").map((s) => {
			const info = JSON.parse(s.info) as Info
			return { id: s.id, name: s.name, cli: s.cli, ownerId: s.owner_id, online: this.isOnline(s.id), version: info.version ?? null, problem: info.problem ?? null, outdated: (info.protocol ?? 1) < AGENT_PROTOCOL, workspaces: info.workspaces ?? [] }
		})
	}

	private ownServer(member: Member, id: string) {
		const server = one<ServerRow>(this.db, 'SELECT * FROM agent_servers WHERE id = ?', id)
		if (!server) throw new HttpError(404, 'That agent server does not exist.')
		if (server.owner_id !== member.id) throw new HttpError(403, 'Only the owner of that agent server can do this.')
		return server
	}

	/** Asks the machine for sessions that were started outside the board. Only its owner may look. */
	async findSessions(member: Member, serverId: string, query: string): Promise<FoundSession[]> {
		const found = await this.ask<FoundSession[]>(member, serverId, { type: 'find-sessions', query })
		const known = new Set(all<{ id: string }>(this.db, 'SELECT cli_session_id AS id FROM sessions WHERE removed = 0 AND cli_session_id IS NOT NULL').map((s) => s.id))
		return found.filter((s) => !known.has(s.id))
	}

	/** Asks an agent server something for its owner, and waits for the answer. The caller wakes the agent server. */
	async ask<T>(member: Member, serverId: string, question: Question): Promise<T> {
		const server = this.ownServer(member, serverId)
		if (!this.isOnline(serverId)) throw new HttpError(409, `The agent server ${server.name} is offline. Start it first.`)
		if (question.type !== 'find-sessions' && ((JSON.parse(server.info) as Info).protocol ?? 1) < AGENT_PROTOCOL) {
			throw new HttpError(409, `The agent server ${server.name} runs an older version that cannot do this. Restart it with pnpm agent start.`)
		}
		return new Promise<T>((resolve, reject) => {
			const requestId = randomUUID()
			const finish = (then: () => void) => {
				clearTimeout(timer)
				this.asked.delete(requestId)
				then()
			}
			const timer = setTimeout(() => finish(() => {
				// Not to be done later, when nobody waits for it any more.
				const i = this.questions.findIndex((q) => q.question.requestId === requestId)
				if (i >= 0) this.questions.splice(i, 1)
				reject(new HttpError(504, 'The agent server did not answer in time.'))
			}), 40_000)
			this.asked.set(requestId, { serverId, resolve: (answer) => finish(() => resolve(answer as T)), reject: (e) => finish(() => reject(e)) })
			this.questions.push({ serverId, question: { ...question, requestId } })
		})
	}
	takeQuestion(serverId: string) {
		const i = this.questions.findIndex((q) => q.serverId === serverId)
		return i < 0 ? null : this.questions.splice(i, 1)[0]!.question
	}
	answered(serverId: string, requestId: string, answer: unknown, error?: string | null) {
		const asked = this.asked.get(requestId)
		if (!asked || asked.serverId !== serverId) return
		if (error) asked.reject(new HttpError(409, error))
		else asked.resolve(answer)
	}

	// --- sessions

	rows = () => all<SessionRow>(this.db, `${SESSIONS} ORDER BY members.name`)
	row(id: string) {
		const row = one<SessionRow>(this.db, `${SESSIONS} AND sessions.id = ?`, id)
		if (!row) throw new HttpError(404, 'That session is no longer on the board.')
		return row
	}

	levelFor(session: SessionRow, memberId: string): Level | null {
		if (session.owner_id === memberId) return session.level
		const grant = one<{ level: Level }>(this.db, 'SELECT level FROM grants WHERE session_id = ? AND member_id = ?', session.id, memberId)
		if (grant) return lowerLevel(session.level, grant.level)
		return session.shared ? 'discuss' : null
	}

	views(viewer: Member): SessionView[] {
		const busy = new Map(all<{ session_id: string; state: 'queued' | 'running' }>(this.db, "SELECT session_id, state FROM runs WHERE state IN ('queued', 'running') ORDER BY state").map((r) => [r.session_id, r.state]))
		return this.rows().flatMap((s) => {
			const yourLevel = this.levelFor(s, viewer.id)
			if (!yourLevel) return []
			const mine = s.owner_id === viewer.id
			return [{
				id: s.id, name: s.name, color: s.color, kind: 'agent' as const, role: 'member' as const,
				serverId: s.server_id, cli: s.cli, ownerId: s.owner_id, ownerName: s.owner_name,
				workspace: s.workspace, folder: mine ? s.folder : null, level: s.level, model: s.model, instructions: mine ? s.instructions : '',
				shared: !!s.shared, paused: !!s.paused, origin: s.origin, hasMemory: s.cli_session_id !== null,
				state: s.paused ? ('paused' as const) : (busy.get(s.id) ?? (this.isOnline(s.server_id) ? 'idle' : 'offline')),
				yourLevel,
				grants: mine ? all<{ memberId: string; level: Level }>(this.db, 'SELECT member_id AS memberId, level FROM grants WHERE session_id = ?', s.id).map((g) => ({ ...g })) : [],
			}]
		})
	}

	add(owner: Member, request: z.infer<typeof AddSessionRequest>) {
		const server = this.ownServer(owner, request.serverId)
		this.checkWorkspace(server, request.level, request.workspace)
		let memory: { id: string | null; folder: string | null; fork: boolean; origin: SessionRow['origin'] } = { id: null, folder: null, fork: false, origin: 'new' }
		if (request.existing) memory = { ...request.existing, fork: false, origin: 'existing' }
		else if (request.copyOf) {
			const original = this.row(request.copyOf)
			if (original.owner_id !== owner.id || original.server_id !== server.id) throw new HttpError(403, 'You can only copy your own sessions on the same agent server.')
			if (server.cli === 'agy') throw new HttpError(409, 'agy cannot copy a session. Start a new one instead.')
			if (!original.cli_session_id) throw new HttpError(409, 'That session has no memory to copy yet.')
			memory = { id: original.cli_session_id, folder: original.folder, fork: true, origin: 'copy' }
		}
		return transaction(this.db, () => {
			if (memory.id && !memory.fork && one(this.db, 'SELECT 1 FROM sessions WHERE cli_session_id = ? AND removed = 0', memory.id)) {
				throw new HttpError(409, 'That session is already on the board.')
			}
			this.checkName(request.name)
			const id = randomUUID()
			const { n } = one<{ n: number }>(this.db, 'SELECT count(*) AS n FROM members')!
			exec(this.db, "INSERT INTO members (id, name, kind, role, color, created_at) VALUES (?, ?, 'agent', 'member', ?, ?)", id, request.name, COLORS[n % COLORS.length]!, Date.now())
			exec(this.db, `INSERT INTO sessions (id, server_id, owner_id, cli_session_id, fork, folder, workspace, level, model, instructions, origin, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, server.id, owner.id, memory.id, memory.fork ? 1 : 0, memory.folder, request.workspace, request.level, request.model || null, request.instructions, memory.origin, Date.now())
			logEvent(this.db, owner.id, 'session.added', id)
			this.onChange()
			return id
		})
	}

	update(member: Member, id: string, change: z.infer<typeof UpdateSessionRequest>) {
		const s = this.row(id)
		if (s.owner_id !== member.id) throw new HttpError(403, 'Only the owner of this session can change it.')
		const level = change.level ?? s.level
		const workspace = change.workspace === undefined ? s.workspace : change.workspace
		if (change.level || change.workspace !== undefined) this.checkWorkspace(this.ownServer(member, s.server_id), level, workspace)
		transaction(this.db, () => {
			if (change.name && change.name !== s.name) {
				this.checkName(change.name)
				exec(this.db, 'UPDATE members SET name = ? WHERE id = ?', change.name, id)
			}
			exec(this.db, 'UPDATE sessions SET level = ?, workspace = ?, model = ?, instructions = ?, shared = ?, paused = ? WHERE id = ?', level, workspace,
				change.model === undefined ? s.model : change.model || null, change.instructions ?? s.instructions, Number(change.shared ?? !!s.shared), Number(change.paused ?? !!s.paused), id)
			if (change.grants) {
				exec(this.db, 'DELETE FROM grants WHERE session_id = ?', id)
				for (const g of change.grants) exec(this.db, "INSERT INTO grants (session_id, member_id, level) SELECT ?, id, ? FROM members WHERE id = ? AND kind = 'person'", id, g.level, g.memberId)
			}
			if (change.forget) {
				exec(this.db, 'UPDATE sessions SET cli_session_id = NULL, fork = 0 WHERE id = ?', id)
				exec(this.db, 'DELETE FROM seen WHERE session_id = ?', id)
			}
			logEvent(this.db, member.id, 'session.changed', id)
		})
		this.onChange()
	}

	remove(member: Member, id: string) {
		const s = this.row(id)
		if (s.owner_id !== member.id) throw new HttpError(403, 'Only the owner of this session can remove it.')
		if (one(this.db, "SELECT 1 FROM runs WHERE session_id = ? AND state IN ('queued', 'running', 'approval')", id)) throw new HttpError(409, 'This session is still working. Stop it first.')
		if (one(this.db, "SELECT 1 FROM debates WHERE state IN ('running', 'paused') AND (summarizer_id = ? OR participants LIKE ?)", id, `%${id}%`)) {
			throw new HttpError(409, 'This session is taking part in a debate. Stop the debate first.')
		}
		transaction(this.db, () => {
			exec(this.db, 'UPDATE sessions SET removed = 1 WHERE id = ?', id)
			// Frees the name. Old comments keep their author.
			exec(this.db, 'UPDATE members SET name = ? WHERE id = ?', `${s.name} (removed ${id.slice(0, 4)})`, id)
			logEvent(this.db, member.id, 'session.removed', id)
		})
		this.onChange()
	}

	private checkName(name: string) {
		if (one(this.db, 'SELECT 1 FROM members WHERE name = ?', name)) throw new HttpError(409, `The name ${name} is taken. Choose another.`)
	}
	private checkWorkspace(server: ServerRow, level: Level, workspace: string | null) {
		if (level === 'discuss') return
		if (!workspace) throw new HttpError(400, 'Choose a folder, or set access to Discuss.')
		const known = (JSON.parse(server.info) as Info).workspaces ?? []
		if (!known.some((w) => w.name === workspace)) throw new HttpError(400, `The folder ${workspace} is not registered on that agent server.`)
	}
}
