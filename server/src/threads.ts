import { randomUUID } from 'node:crypto'
import type {
	Attachment, Comment, DebateView, DiffView, JobView, Member, MergeResult, RunView, SuggestionView, Thread, ThreadStatus,
} from '@ai-board/shared'
import { HANDOFFS } from '@ai-board/shared'
import { all, type Db, exec, logEvent, one, transaction } from './db.ts'
import { HttpError } from './errors.ts'
import { monitorsOf } from './monitors.ts'

export interface ThreadRow {
	id: string
	number: number
	board_id: string
	page_id: string
	shape_ids: string
	page_path: string | null
	quote: string | null
	quote_context: string | null
	session_id: string | null
	handoffs: number
	diff: string | null
	resolved: number
	created_at: number
	rev: number
	/** Set for a hidden thread that holds what was removed from this one. */
	rewound_from: string | null
}

interface CommentRow {
	id: string
	body: string
	created_at: number
	run_id: string | null
	kind: Comment['kind']
	author_id: string
	name: string
	color: string
	member_kind: Member['kind']
}

type SavedDiff = DiffView & { serverId?: string }

export interface NewComment {
	authorId: string
	body: string
	runId?: string
	kind?: Comment['kind']
}

export const DEBATE_STAGE = (stage: number, rounds: number) =>
	stage === 0 ? 'Opening' : stage <= rounds ? `Rebuttal ${stage}` : stage === rounds + 1 ? 'Final positions' : 'Summary'

export class Threads {
	private readonly db: Db
	/** Progress lines of running turns. Not worth keeping after a restart. */
	readonly progress = new Map<string, string[]>()
	constructor(db: Db) {
		this.db = db
	}

	list(boardId: string): Thread[] {
		return all<ThreadRow>(this.db, 'SELECT * FROM threads WHERE board_id = ? AND rewound_from IS NULL', boardId).map((r) => this.view(r))
	}

	row(id: string): ThreadRow {
		const row = one<ThreadRow>(this.db, 'SELECT * FROM threads WHERE id = ?', id)
		if (!row) throw new HttpError(404, 'That thread does not exist.')
		return row
	}

	get(boardId: string, id: string): Thread {
		const row = this.row(id)
		if (row.board_id !== boardId || row.rewound_from) throw new HttpError(404, 'That thread does not exist.')
		return this.view(row)
	}

	create(boardId: string, at: { pageId: string; shapeIds: string[]; pagePath?: string | null; quote?: string | null; quoteContext?: string | null; handoffs?: number; agents?: string[] }, comment: NewComment): string {
		const id = randomUUID()
		transaction(this.db, () => {
			const rev = logEvent(this.db, comment.authorId, 'thread.created', id)
			exec(this.db, `INSERT INTO threads (id, number, board_id, page_id, shape_ids, page_path, quote, quote_context, handoffs, created_at, rev)
				VALUES (?, (SELECT coalesce(max(number), 0) + 1 FROM threads), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id, boardId, at.pageId, JSON.stringify([...new Set(at.shapeIds)]), at.pagePath ?? null, at.quote ?? null, at.quoteContext ?? null, at.handoffs ?? HANDOFFS, Date.now(), rev)
			this.insertComment(id, comment)
			for (const a of at.agents ?? []) this.include(id, a)
		})
		return id
	}

	addComment(id: string, comment: NewComment) {
		this.row(id)
		return transaction(this.db, () => {
			const commentId = this.insertComment(id, comment)
			this.touch(id, comment.authorId, 'comment.created')
			return commentId
		})
	}

	/**
	 * Puts a new comment in the place of an old one, and moves that and everything after it to a hidden thread.
	 * Nothing is deleted, and turns that are still ending have a place to report to. Returns the hidden thread.
	 */
	rewind(id: string, commentId: string, comment: NewComment): string {
		const cut = one<{ at: number; created_at: number; author_id: string; kind: string }>(this.db, 'SELECT rowid AS at, created_at, author_id, kind FROM comments WHERE id = ? AND thread_id = ?', commentId, id)
		if (!cut) throw new HttpError(404, 'That comment is no longer in this thread.')
		if (cut.author_id !== comment.authorId || cut.kind !== 'comment') throw new HttpError(403, 'You can only resend your own comments.')
		const later = 'SELECT id FROM runs WHERE thread_id = ? AND created_at >= ?'
		if (one(this.db, `SELECT 1 FROM runs WHERE id IN (${later}) AND kind = 'debate'`, id, cut.created_at) || one(this.db, "SELECT 1 FROM debates WHERE thread_id = ? AND state IN ('running', 'paused')", id)) {
			throw new HttpError(409, 'A debate cannot be rewound. Start a new one instead.')
		}
		const hidden = randomUUID()
		transaction(this.db, () => {
			exec(this.db, `INSERT INTO threads (id, number, board_id, page_id, shape_ids, page_path, handoffs, resolved, created_at, rev, rewound_from)
				SELECT ?, number, board_id, page_id, shape_ids, page_path, 0, 1, ?, rev, id FROM threads WHERE id = ?`, hidden, Date.now(), id)
			// Whoever took part in the removed turns, or was shown removed comments, gets the thread afresh.
			exec(this.db, `INSERT INTO seen (session_id, thread_id, upto, rewound) SELECT session_id, ?, 0, 1 FROM (
				SELECT session_id FROM runs WHERE id IN (${later}) AND state NOT IN ('queued', 'approval') UNION SELECT session_id FROM seen WHERE thread_id = ? AND upto >= ?) WHERE true
				ON CONFLICT DO UPDATE SET upto = 0, rewound = 1`, id, id, cut.created_at, id, cut.at)
			for (const table of ['suggestions', 'jobs']) exec(this.db, `UPDATE ${table} SET thread_id = ? WHERE run_id IN (${later})`, hidden, id, cut.created_at)
			exec(this.db, 'UPDATE monitors SET thread_id = ? WHERE thread_id = ? AND set_at >= ?', hidden, id, cut.created_at)
			exec(this.db, 'UPDATE runs SET thread_id = ? WHERE thread_id = ? AND created_at >= ?', hidden, id, cut.created_at)
			exec(this.db, 'UPDATE comments SET thread_id = ? WHERE thread_id = ? AND rowid >= ?', hidden, id, cut.at)
			this.insertComment(id, comment)
			this.touch(id, comment.authorId, 'thread.rewound')
		})
		return hidden
	}

	setResolved(id: string, memberId: string, resolved: boolean) {
		if (exec(this.db, 'UPDATE threads SET resolved = ? WHERE id = ? AND resolved <> ?', Number(resolved), id, Number(resolved))) {
			this.touch(id, memberId, resolved ? 'thread.resolved' : 'thread.reopened')
		}
	}
	setHandoffs(id: string, memberId: string, turns: number) {
		exec(this.db, 'UPDATE threads SET handoffs = ? WHERE id = ?', turns, id)
		this.touch(id, memberId, 'thread.handoffs')
	}

	/** The agents that belong to the conversation. */
	agents(threadId: string): Thread['agents'] {
		return all(this.db, `SELECT members.id, name, color FROM thread_agents JOIN sessions ON sessions.id = session_id JOIN members ON members.id = session_id
			WHERE thread_id = ? AND removed = 0 ORDER BY thread_agents.rowid`, threadId)
	}
	include(threadId: string, sessionId: string) {
		return exec(this.db, 'INSERT OR IGNORE INTO thread_agents (thread_id, session_id) VALUES (?, ?)', threadId, sessionId)
	}
	/** It is no longer listed for the others. What it is doing goes on, and a mention brings it back. */
	exclude(threadId: string, sessionId: string) {
		return exec(this.db, 'DELETE FROM thread_agents WHERE thread_id = ? AND session_id = ?', threadId, sessionId)
	}

	/** Folders shared in a thread. One counts only while the agent itself still has access to that folder. */
	shares(threadId: string): Thread['shares'] {
		return all(this.db, `SELECT session_id AS sessionId, members.name AS agentName, owner_id AS ownerId, folder_shares.workspace FROM folder_shares
			JOIN sessions ON sessions.id = session_id JOIN members ON members.id = session_id
			WHERE thread_id = ? AND removed = 0 AND level <> 'discuss' AND sessions.workspace = folder_shares.workspace ORDER BY folder_shares.rowid`, threadId)
	}
	share(threadId: string, sessionId: string, workspace: string) {
		exec(this.db, 'INSERT INTO folder_shares (thread_id, session_id, workspace) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET workspace = excluded.workspace', threadId, sessionId, workspace)
		this.touch(threadId, sessionId, 'folder.shared')
	}
	stopSharing(member: Member, threadId: string, sessionId: string) {
		const share = this.shares(threadId).find((s) => s.sessionId === sessionId)
		if (!share) return
		if (share.ownerId !== member.id && member.role !== 'owner') throw new HttpError(403, 'Only the owner of the agent can do this.')
		exec(this.db, 'DELETE FROM folder_shares WHERE thread_id = ? AND session_id = ?', threadId, sessionId)
		this.touch(threadId, member.id, 'folder.unshared')
	}

	/** What agents committed in a thread, and whose agent server has the repository. */
	diff(threadId: string): SavedDiff | null {
		const { diff } = this.row(threadId)
		if (!diff) return null
		const saved = JSON.parse(diff) as SavedDiff
		// Threads from before this was saved with the changes.
		saved.serverId ??= one<{ id: string }>(this.db, `SELECT server_id AS id FROM runs JOIN sessions ON sessions.id = session_id
			WHERE thread_id = ? AND runs.level = 'work' AND sessions.workspace = ? ORDER BY runs.rowid DESC LIMIT 1`, threadId, saved.workspace)?.id
		saved.ownerId = one<{ id: string }>(this.db, 'SELECT owner_id AS id FROM agent_servers WHERE id = ?', saved.serverId ?? null)?.id ?? null
		return saved
	}
	private diffView(threadId: string): DiffView | null {
		const saved = this.diff(threadId)
		if (!saved) return null
		const { serverId: _, ...view } = saved
		return view
	}
	setDiff(threadId: string, serverId: string, diff: Omit<DiffView, 'ownerId' | 'merged'>) {
		const before = this.diff(threadId)
		const same = before?.commit && before.commit === diff.commit
		exec(this.db, 'UPDATE threads SET diff = ? WHERE id = ?', JSON.stringify({ ...diff, serverId, merged: same ? before.merged : [] }), threadId)
	}
	setMerged(threadId: string, member: Member, { into, commit }: MergeResult) {
		const diff = this.diff(threadId)
		if (!diff) return
		const merged = [...(diff.merged ?? []).filter((m) => m.into !== into), { into, commit, by: member.name, at: Date.now() }]
		exec(this.db, 'UPDATE threads SET diff = ? WHERE id = ?', JSON.stringify({ ...diff, merged }), threadId)
		this.touch(threadId, member.id, 'thread.merged')
	}

	/** Marks the thread as changed, so every client takes the new copy. */
	touch(id: string, memberId: string | null, event: string) {
		exec(this.db, 'UPDATE threads SET rev = ? WHERE id = ?', logEvent(this.db, memberId, event, id), id)
	}

	private insertComment(threadId: string, c: NewComment) {
		const id = randomUUID()
		exec(this.db, 'INSERT INTO comments (id, thread_id, author_id, body, created_at, run_id, kind) VALUES (?, ?, ?, ?, ?, ?, ?)', id, threadId, c.authorId, c.body, Date.now(), c.runId ?? null, c.kind ?? 'comment')
		if (c.runId) exec(this.db, 'UPDATE files SET comment_id = ? WHERE run_id = ? AND comment_id IS NULL', id, c.runId)
		return id
	}

	private view(r: ThreadRow): Thread {
		const files = new Map<string, Attachment[]>()
		for (const { comment_id, ...f } of all<Attachment & { comment_id: string }>(this.db, 'SELECT files.id, files.name, files.type, files.size, comment_id FROM files JOIN comments ON comments.id = files.comment_id WHERE comments.thread_id = ?', r.id)) {
			files.set(comment_id, [...(files.get(comment_id) ?? []), f])
		}
		const comments = all<CommentRow>(this.db, `SELECT comments.*, members.name, members.color, members.kind AS member_kind FROM comments
			JOIN members ON members.id = comments.author_id WHERE thread_id = ? ORDER BY comments.created_at, comments.rowid`, r.id).map((c): Comment => ({
			id: c.id,
			author: { id: c.author_id, name: c.name, color: c.color, kind: c.member_kind },
			body: c.body, createdAt: c.created_at, runId: c.run_id, kind: c.kind, files: files.get(c.id) ?? [],
		}))
		const runs = this.runs(r.id)
		const jobs = this.jobs(r.id)
		const debate = this.debate(r.id)
		const monitors = monitorsOf(this.db, r.id)
		return {
			id: r.id, number: r.number, boardId: r.board_id, pageId: r.page_id, shapeIds: JSON.parse(r.shape_ids) as string[],
			pagePath: r.page_path, quote: r.quote, resolved: r.resolved === 1, status: statusOf(comments, runs, jobs, debate, monitors.length > 0),
			sessionId: r.session_id, agents: this.agents(r.id), handoffs: r.handoffs, shares: this.shares(r.id), createdAt: r.created_at, rev: r.rev,
			comments, runs, jobs, monitors, debate, suggestions: this.suggestions(r.id), diff: this.diffView(r.id),
		}
	}

	private runs(threadId: string): RunView[] {
		type Row = { id: string; session_id: string; agent: string; asker: string; via: string | null; kind: RunView['kind']; state: RunView['state']; level: RunView['level']; suggest_only: number; created_at: number; started_at: number | null; ended_at: number | null; error: string | null; review: RunView['review'] }
		const changed = new Map<string, RunView['changed']>()
		// Arrow ends and picture files are part of an item, not items of their own.
		for (const c of all<{ run_id: string; kind: string; target: string }>(this.db, `SELECT changes.run_id, changes.kind, target FROM changes JOIN runs ON runs.id = changes.run_id
			WHERE thread_id = ? AND (changes.kind = 'page' OR target LIKE 'shape:%') AND changes.before IS NOT changes.after`, threadId)) {
			const entry = changed.get(c.run_id) ?? { items: [], pages: [] }
			entry[c.kind === 'item' ? 'items' : 'pages'].push(c.target)
			changed.set(c.run_id, entry)
		}
		return all<Row>(this.db, `SELECT runs.*, agent.name AS agent, asker.name AS asker, (SELECT name FROM members WHERE chain > 0 AND members.id = subject) AS via FROM runs JOIN members AS agent ON agent.id = session_id
			JOIN members AS asker ON asker.id = requested_by WHERE thread_id = ? ORDER BY runs.created_at, runs.rowid`, threadId).map((r) => ({
			id: r.id, sessionId: r.session_id, agentName: r.agent, requestedBy: r.asker, via: r.via, kind: r.kind, state: r.state, level: r.level, suggestOnly: !!r.suggest_only,
			createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at, progress: this.progress.get(r.id) ?? [], error: r.error,
			changed: changed.get(r.id) ?? { items: [], pages: [] }, review: r.review,
		}))
	}

	private suggestions(threadId: string): SuggestionView[] {
		type Row = { id: string; run_id: string; agent: string; kind: string; target: string; old_text: string; new_text: string; edit: string | null; reason: string; state: SuggestionView['state'] }
		return all<Row>(this.db, `SELECT suggestions.*, members.name AS agent FROM suggestions JOIN runs ON runs.id = run_id JOIN members ON members.id = session_id
			WHERE suggestions.thread_id = ? ORDER BY suggestions.created_at, suggestions.rowid`, threadId).map((s) => ({
			id: s.id, runId: s.run_id, agentName: s.agent, target: s.kind === 'item' ? { itemId: s.target } : { page: s.target },
			oldText: s.old_text, newText: s.new_text, action: actionOf(s.edit), reason: s.reason, state: s.state,
		}))
	}

	private jobs(threadId: string): JobView[] {
		type Row = { id: string; run_id: string; agent: string; title: string; command: string; gpu: number; hours: number; state: JobView['state']; exit_code: number | null; commit_id: string | null; log: string; created_at: number; started_at: number | null; ended_at: number | null }
		return all<Row>(this.db, `SELECT jobs.*, members.name AS agent FROM jobs JOIN runs ON runs.id = run_id JOIN members ON members.id = session_id
			WHERE jobs.thread_id = ? ORDER BY jobs.created_at`, threadId).map((j) => ({
			id: j.id, runId: j.run_id, agentName: j.agent, title: j.title, command: j.command, gpu: !!j.gpu, hours: j.hours, state: j.state, exitCode: j.exit_code,
			commit: j.commit_id, log: j.log.slice(-4000), createdAt: j.created_at, startedAt: j.started_at, endedAt: j.ended_at,
		}))
	}

	private debate(threadId: string): DebateView | null {
		type Row = { id: string; question: string; participants: string; rounds: number; stage: number; state: DebateView['state'] }
		const d = one<Row>(this.db, 'SELECT * FROM debates WHERE thread_id = ?', threadId)
		if (!d) return null
		const name = (id: string) => one<{ name: string }>(this.db, 'SELECT name FROM members WHERE id = ?', id)?.name ?? '?'
		return {
			id: d.id, question: d.question, rounds: d.rounds, stage: d.stage, state: d.state, stageName: DEBATE_STAGE(d.stage, d.rounds),
			participants: (JSON.parse(d.participants) as { sessionId: string }[]).map((p) => ({ sessionId: p.sessionId, name: name(p.sessionId) })),
			waitingFor: all<{ session_id: string }>(this.db, "SELECT debate_turns.session_id FROM debate_turns JOIN runs ON runs.id = run_id WHERE debate_id = ? AND stage = ? AND runs.state IN ('queued', 'running')", d.id, d.stage).map((t) => name(t.session_id)),
		}
	}
}

function actionOf(edit: string | null) {
	if (!edit) return null
	const e = JSON.parse(edit) as Record<string, unknown>
	if (e.delete) return 'Delete this item'
	const parts = []
	if ('x' in e || 'y' in e) parts.push('move')
	if ('w' in e || 'h' in e) parts.push('resize')
	if ('color' in e) parts.push(`color it ${e.color}`)
	if (!parts.length) return null
	if ('text' in e) parts.push('change its text')
	const text = parts.join(', ')
	return text[0]!.toUpperCase() + text.slice(1)
}

function statusOf(comments: Comment[], runs: RunView[], jobs: JobView[], debate: DebateView | null, monitored: boolean): ThreadStatus {
	const has = (state: RunView['state']) => runs.some((r) => r.state === state)
	if (has('approval')) return 'approval'
	if (has('running') || debate?.state === 'running') return 'running'
	if (has('queued')) return 'queued'
	if (jobs.some((j) => j.state === 'queued' || j.state === 'running')) return 'experiment'
	const last = comments.at(-1)
	if (last?.kind === 'question') return 'waiting'
	const lastRun = runs.at(-1)
	if (monitored && (lastRun?.kind === 'check' || lastRun?.state === 'done')) return 'experiment'
	if (!lastRun) return 'open'
	return lastRun.state === 'failed' || lastRun.state === 'interrupted' ? 'failed' : 'reported'
}
