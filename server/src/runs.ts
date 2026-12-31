import { randomUUID } from 'node:crypto'
import {
	type AgentRun, type BeatResponse, type BranchInfo, type ClaimRequest, type CompleteRequest, type JobUpdate, RewindRequest, type Level, lowerLevel, type Member, mentionsIn, type MergeResult,
	TOOLS, type ToolName, type Work,
	type Step, type ToolResult,
} from '@ai-board/shared'
import type { z } from 'zod'
import type { Agents, SessionRow } from './agents.ts'
import type { Board } from './board.ts'
import type { Boards } from './boards.ts'
import { Canvas, type ItemChange } from './canvas.ts'
import { all, type Db, exec, logEvent, one, transaction } from './db.ts'
import { HttpError } from './errors.ts'
import { Monitors } from './monitors.ts'
import { checkPrompt, jobPrompt, messagePrompt, type PromptComment } from './prompt.ts'
import { RunSteps } from './steps.ts'
import type { ThreadRow, Threads } from './threads.ts'

const RUNS_PER_DAY = 50
const MAX_MINUTES = 30

export interface RunRow {
	id: string
	thread_id: string
	session_id: string
	kind: 'message' | 'job' | 'debate' | 'check'
	state: string
	level: Level
	requested_by: string
	suggest_only: number
	subject: string | null
	chain: number
	attempt: number
	wrote: number
	stop_requested: number
	upto: number
	review: string
}

/** What a debate adds to a turn. Set by Debates. */
export interface DebateHooks {
	/** The prompt and CLI session for a debate turn. */
	prepare(run: RunRow): { prompt: string; cliSessionId: string | null; fork: boolean }
	toolsFor(run: RunRow): ToolName[]
	ended(run: RunRow, final: string, cliSessionId: string | null): void
	stopThread(threadId: string): void
}

/** Every agent turn, from the `@` mention to the reply. */
export class Runs {
	readonly db: Db
	readonly threads: Threads
	readonly agents: Agents
	readonly boards: Boards
	readonly steps: RunSteps
	readonly monitors = new Monitors(this)
	private readonly publish: (threadId: string) => void
	private readonly leaseMs: number
	private readonly waiting = new Map<string, Set<() => void>>()
	private readonly reaper: NodeJS.Timeout
	debates!: DebateHooks

	constructor(deps: { db: Db; threads: Threads; agents: Agents; boards: Boards; publish(threadId: string): void; leaseMs?: number }) {
		this.db = deps.db
		this.threads = deps.threads
		this.agents = deps.agents
		this.boards = deps.boards
		this.steps = new RunSteps(deps.db, deps.boards)
		this.publish = deps.publish
		this.leaseMs = deps.leaseMs ?? 60_000
		// Agents could not report while the board was down, so everyone gets a fresh lease.
		exec(this.db, "UPDATE runs SET lease_until = ? WHERE state = 'running'", Date.now() + this.leaseMs)
		this.reaper = setInterval(() => {
			for (const run of all<RunRow>(this.db, "SELECT * FROM runs WHERE state = 'running' AND lease_until < ?", Date.now())) this.lost(run)
			try {
				this.monitors.tick()
			} catch (e) {
				console.error('Could not start the checks that are due:', e)
			}
		}, this.leaseMs / 6)
	}

	close() {
		clearInterval(this.reaper)
		for (const id of this.waiting.keys()) this.wake(id)
	}

	row(id: string): RunRow {
		const run = one<RunRow>(this.db, 'SELECT * FROM runs WHERE id = ?', id)
		if (!run) throw new HttpError(404, 'That turn does not exist.')
		return run
	}

	boardOf = (threadId: string): Board => this.boards.get(this.threads.row(threadId).board_id)!

	changed(threadId: string, memberId: string | null, event: string) {
		this.threads.touch(threadId, memberId, event)
		this.publish(threadId)
	}

	// --- asking

	/**
	 * What a person may ask of an agent on a board. Its owner has to be able to open the board too: the agent runs on
	 * their machine, which gets to see the board, and they may have to approve what it does.
	 */
	levelOn(boardId: string, session: SessionRow, memberId: string): Level | null {
		return this.boards.mayOpen(boardId, session.owner_id) ? this.agents.levelFor(session, memberId) : null
	}
	/** Fails if the person may not use this agent on this board now. */
	checkSession(boardId: string, s: SessionRow, member: Member) {
		if (!this.agents.levelFor(s, member.id)) throw new HttpError(403, `You do not have access to @${s.name}. Ask ${s.owner_name} to share it.`)
		if (!this.levelOn(boardId, s, member.id)) throw new HttpError(403, `@${s.name} belongs to ${s.owner_name}, who cannot open this private board. Let them in first, or use another agent.`)
	}

	/** The sessions a text mentions. Fails if the person may not use one of them. */
	mentioned(body: string, member: Member, boardId: string): SessionRow[] {
		const sessions = new Map(this.agents.rows().map((s) => [s.name, s]))
		return mentionsIn(body, sessions.keys()).map((name) => {
			const s = sessions.get(name)!
			this.checkSession(boardId, s, member)
			if (s.paused) throw new HttpError(409, `@${name} is paused.`)
			return s
		})
	}

	private turnsToday = (threadId: string) =>
		one<{ n: number }>(this.db, "SELECT count(*) AS n FROM runs JOIN threads ON threads.id = thread_id WHERE coalesce(rewound_from, threads.id) = ? AND kind NOT IN ('debate', 'check') AND runs.created_at > ?", threadId, Date.now() - 86_400_000)!.n

	/** Turns that agents may still start for each other before a person has to speak again. */
	private handoffsLeft(thread: ThreadRow) {
		const { n } = one<{ n: number }>(this.db, `SELECT count(*) AS n FROM runs WHERE thread_id = ? AND chain > 0 AND created_at >= (
			SELECT coalesce(max(comments.created_at), 0) FROM comments JOIN members ON members.id = author_id WHERE thread_id = ? AND members.kind = 'person')`, thread.id, thread.id)!
		return Math.max(0, Math.min(thread.handoffs - n, RUNS_PER_DAY - this.turnsToday(thread.id)))
	}

	checkDailyLimit(threadId: string) {
		if (this.turnsToday(threadId) >= RUNS_PER_DAY) throw new HttpError(429, `This thread has used its ${RUNS_PER_DAY} agent turns for today. Start a new thread to go on.`)
	}

	request(threadId: string, session: SessionRow, askerId: string, options: { suggestOnly?: boolean; from?: RunRow } = {}) {
		const level = this.levelOn(this.threads.row(threadId).board_id, session, askerId)
		if (!level) return
		this.threads.include(threadId, session.id)
		const suggestOnly = Number(options.suggestOnly ?? false)
		if (!options.from) exec(this.db, 'UPDATE threads SET session_id = ? WHERE id = ?', session.id, threadId)
		// A turn that has not started yet will see the new comment too.
		if (one(this.db, `SELECT 1 FROM runs WHERE thread_id = ? AND session_id = ? AND requested_by = ? AND kind = 'message' AND suggest_only = ? AND state IN ('queued', 'approval')`, threadId, session.id, askerId, suggestOnly)) return
		// Letting somebody else change files on your machine needs your yes, each time.
		const state = level === 'work' && askerId !== session.owner_id ? 'approval' : 'queued'
		this.insert({ threadId, sessionId: session.id, kind: 'message', state, level, askerId, suggestOnly, chain: options.from ? options.from.chain + 1 : 0, subject: options.from?.session_id })
	}

	insert(r: { threadId: string; sessionId: string; kind: RunRow['kind']; state?: string; level: Level; askerId: string; suggestOnly?: number; subject?: string; chain?: number }) {
		const id = randomUUID()
		exec(this.db, `INSERT INTO runs (id, thread_id, session_id, kind, state, level, requested_by, suggest_only, subject, chain, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, r.threadId, r.sessionId, r.kind, r.state ?? 'queued', r.level, r.askerId, r.suggestOnly ?? 0, r.subject ?? null, r.chain ?? 0, Date.now())
		this.changed(r.threadId, r.askerId, 'run.requested')
		this.wakeSession(r.sessionId)
		return id
	}

	// --- agent servers

	wake(serverId: string) {
		for (const go of this.waiting.get(serverId) ?? []) go()
	}
	private wakeSession(sessionId: string) {
		const s = one<{ server_id: string }>(this.db, 'SELECT server_id FROM sessions WHERE id = ?', sessionId)
		if (s) this.wake(s.server_id)
	}

	/** Waits for the next thing an agent server should do. */
	async claim(serverId: string, request: z.infer<typeof ClaimRequest>, gone: AbortSignal): Promise<Work | null> {
		this.agents.seen(serverId, request)
		this.stillRunning(serverId, request.running)
		this.lostJobs(serverId, request.jobs)
		for (const run of all<RunRow>(this.db, "SELECT runs.* FROM runs JOIN sessions ON sessions.id = session_id WHERE server_id = ? AND state = 'running'", serverId)) {
			if (!request.running.includes(run.id)) this.lost(run)
		}
		const until = Date.now() + request.waitMs
		while (!gone.aborted) {
			const question = this.agents.takeQuestion(serverId)
			if (question) return question
			const run = request.hasRoom && !request.problem ? this.next(serverId) : null
			if (run) return { type: 'run', run }
			const left = until - Date.now()
			if (left <= 0) return null
			await new Promise<void>((resolve) => {
				const set = this.waiting.get(serverId) ?? new Set()
				this.waiting.set(serverId, set)
				const done = () => {
					clearTimeout(timer)
					set.delete(done)
					gone.removeEventListener('abort', done)
					resolve()
				}
				const timer = setTimeout(done, left)
				set.add(done)
				gone.addEventListener('abort', done)
			})
			this.agents.seen(serverId)
		}
		return null
	}

	/** After a long network failure a turn may have been put back in the queue although it is still going. */
	private stillRunning(serverId: string, ids: string[]) {
		for (const id of ids) {
			exec(this.db, `UPDATE runs SET state = 'running', lease_until = ? WHERE id = ? AND state = 'queued'
				AND session_id IN (SELECT id FROM sessions WHERE server_id = ?)`, Date.now() + this.leaseMs, id, serverId)
		}
	}

	/** Jobs the agent server does not know, for example because it stopped before it could write them down. */
	private lostJobs(serverId: string, known: string[]) {
		type Row = { id: string; log: string }
		const open = all<Row>(this.db, `SELECT jobs.id, jobs.log FROM jobs JOIN runs ON runs.id = run_id JOIN sessions ON sessions.id = session_id
			WHERE server_id = ? AND jobs.state IN ('queued', 'running') AND jobs.created_at < ?`, serverId, Date.now() - this.leaseMs)
		for (const job of open.filter((j) => !known.includes(j.id))) {
			const now = Date.now()
			this.updateJob(serverId, job.id, { state: 'lost', exitCode: null, commit: null, log: job.log, startedAt: now, endedAt: now })
		}
	}

	/** Takes the oldest turn that can start now. */
	private next(serverId: string): AgentRun | null {
		const run = one<RunRow>(this.db, `SELECT runs.* FROM runs JOIN sessions AS s ON s.id = runs.session_id
			WHERE s.server_id = ? AND runs.state = 'queued' AND s.paused = 0
			AND NOT EXISTS (
				SELECT 1 FROM runs AS other JOIN sessions AS o ON o.id = other.session_id WHERE other.state = 'running' AND (
					other.session_id = runs.session_id
					OR (other.level = 'work' AND runs.level = 'work' AND o.server_id = s.server_id AND o.workspace = s.workspace)
				)
			) ORDER BY runs.created_at, runs.rowid LIMIT 1`, serverId)
		if (!run) return null
		const { upto } = one<{ upto: number }>(this.db, 'SELECT coalesce(max(rowid), 0) AS upto FROM comments WHERE thread_id = ?', run.thread_id)!
		exec(this.db, "UPDATE runs SET state = 'running', started_at = ?, lease_until = ?, upto = ?, error = NULL WHERE id = ?", Date.now(), Date.now() + this.leaseMs, upto, run.id)
		const session = this.agents.row(run.session_id)
		const thread = this.threads.row(run.thread_id)
		const extra = run.kind === 'debate' ? this.debates.prepare(run) : { prompt: this.prompt(run, session, thread), cliSessionId: session.cli_session_id, fork: !!session.fork }
		this.steps.begin(run.id, extra.prompt)
		this.changed(run.thread_id, run.session_id, 'run.started')
		this.agentsChanged()
		return {
			id: run.id,
			session: { id: session.id, name: session.name, cliSessionId: extra.cliSessionId, fork: extra.fork, folder: session.folder, model: session.model },
			level: run.level, workspace: run.level === 'discuss' ? null : session.workspace, threadId: thread.id, threadNumber: thread.number,
			prompt: extra.prompt, shared: run.kind === 'debate' ? [] : this.sharedWith(run, session, thread), tools: this.toolsFor(run), maxMinutes: MAX_MINUTES,
		}
	}

	private agentsChanged = () => this.boards.send({ type: 'agents' })

	toolsFor(run: RunRow): ToolName[] {
		if (run.kind === 'debate') return this.debates.toolsFor(run)
		return (Object.keys(TOOLS) as ToolName[]).filter((name) => {
			const tool = TOOLS[name]
			return (!('only' in tool) || tool.only === run.kind) && lowerLevel(tool.level, run.level) === tool.level
		})
	}

	/** Everything the prompts share. */
	base(run: RunRow, session: SessionRow, thread: ThreadRow) {
		const canvas = new Canvas(this.boardOf(thread.id))
		const selected = [...canvas.closure(JSON.parse(thread.shape_ids) as string[])].map((id) => canvas.shape(id)!)
		const name = this.names()
		return {
			name: session.name, asker: name(run.requested_by), board: this.boards.name(thread.board_id), threadNumber: thread.number, level: run.level, workspace: session.workspace,
			instructions: session.instructions, suggestOnly: !!run.suggest_only,
			items: selected.slice(0, 150).map((s) => canvas.describe(s, name)),
			hasPictures: selected.some((s) => ['draw', 'highlight', 'line', 'image'].includes(s.type)),
			team: run.kind === 'debate' ? null : this.team(run, thread),
			rewound: !!one(this.db, 'SELECT 1 FROM seen WHERE session_id = ? AND thread_id = ? AND rewound = 1', session.id, thread.id),
			page: thread.page_path ? this.page(run, thread, thread.page_path) : null,
			monitor: run.kind === 'debate' ? null : (this.monitors.of(run) ?? null),
		}
	}
	/** The page a thread is about. The first turn gets all of it, so the agent sees a selected passage in its place. */
	private page(run: RunRow, thread: ThreadRow, path: string) {
		const page = this.boardOf(thread.id).pages.readNow(path)
		const known = one(this.db, 'SELECT 1 FROM seen WHERE session_id = ? AND thread_id = ? AND upto > 0', run.session_id, thread.id)
		return { path, quote: thread.quote, context: thread.quote_context, version: page?.version ?? null, text: known ? null : (page?.text ?? null) }
	}

	/**
	 * The other agents this one is told about: only those in this conversation, so that it is not distracted by the rest.
	 * This is not a limit. It can still mention any agent that the person it works for may use.
	 */
	private team(run: RunRow, thread: ThreadRow) {
		if (!thread.handoffs) return null
		const here = new Set(this.threads.agents(thread.id).map((a) => a.id))
		const agents = this.agents.rows().flatMap((s) => {
			const level = s.id === run.session_id || s.paused || !here.has(s.id) ? null : this.levelOn(thread.board_id, s, run.requested_by)
			return level ? [{ name: s.name, cli: s.cli, folder: level === 'discuss' ? null : s.workspace, online: this.agents.isOnline(s.server_id) }] : []
		})
		return agents.length ? { agents, left: this.handoffsLeft(thread) } : null
	}
	/**
	 * Folders this turn may read. Only between agents of one owner, and only what the person who asked could
	 * also have asked the other agent to read.
	 */
	private sharedWith(run: RunRow, session: SessionRow, thread: ThreadRow): AgentRun['shared'] {
		const sessions = new Map(this.agents.rows().map((s) => [s.id, s]))
		return this.threads.shares(thread.id).flatMap((share) => {
			const s = sessions.get(share.sessionId)
			if (!s || s.id === session.id || s.owner_id !== session.owner_id) return []
			const level = this.levelOn(thread.board_id, s, run.requested_by)
			return level && level !== 'discuss' ? [{ sessionId: s.id, agent: s.name, workspace: share.workspace }] : []
		})
	}
	/** An agent shares its folder in the thread it is working in. */
	shareFolder(run: RunRow): ToolResult {
		if (!this.toolsFor(run).includes('share_folder')) return { text: 'You cannot share a folder in this turn.', error: true }
		const session = this.agents.row(run.session_id)
		const thread = this.threads.row(run.thread_id)
		const readers = this.agents.rows().filter((s) => {
			const level = s.id === session.id || s.owner_id !== session.owner_id || !s.workspace ? null : this.levelOn(thread.board_id, s, run.requested_by)
			return level && level !== 'discuss'
		})
		if (!session.workspace || !readers.length) return { text: 'No other agent here could read your folder. Send files with attach_file instead.', error: true }
		this.threads.share(thread.id, session.id, session.workspace)
		this.publish(thread.id)
		const here = new Set(this.threads.agents(thread.id).map((a) => a.id))
		const names = readers.filter((s) => here.has(s.id)).map((s) => `@${s.name}`)
		return { text: `Shared. From their next turn in this thread, ${names.join(', ') || 'agents of your owner that have a folder'} can read your folder and will be told where it is. Name files by their path inside it. All other agents need attach_file.` }
	}

	names() {
		const names = new Map(all<{ id: string; name: string }>(this.db, 'SELECT id, name FROM members').map((m) => [m.id, m.name]))
		return (id: string) => names.get(id) ?? 'someone'
	}

	comments(threadId: string, after: number, upto: number, options: { exceptBy?: string; peopleOnly?: boolean } = {}): PromptComment[] {
		type Row = { id: string; name: string; kind: string; created_at: number; body: string }
		return all<Row>(this.db, `SELECT comments.id, members.name, members.kind, comments.created_at, body FROM comments JOIN members ON members.id = author_id
			WHERE thread_id = ? AND comments.rowid > ? AND comments.rowid <= ? AND comments.kind <> 'system' AND author_id <> ? ${options.peopleOnly ? "AND members.kind = 'person'" : ''}
			ORDER BY comments.rowid`, threadId, after, upto, options.exceptBy ?? '').map((c) => ({
			author: c.name, isAgent: c.kind === 'agent', at: c.created_at, body: c.body,
			files: all<{ id: string; name: string }>(this.db, 'SELECT id, name FROM files WHERE comment_id = ?', c.id),
		}))
	}

	private prompt(run: RunRow, session: SessionRow, thread: ThreadRow) {
		const seen = one<{ upto: number }>(this.db, 'SELECT upto FROM seen WHERE session_id = ? AND thread_id = ?', session.id, thread.id)?.upto ?? 0
		const { upto } = this.row(run.id)
		const comments = this.comments(thread.id, seen, upto, seen ? { exceptBy: session.id } : {})
		const base = this.base(run, session, thread)
		if (run.kind === 'message') return messagePrompt({ ...base, comments, firstTime: seen === 0, via: run.chain && run.subject ? this.names()(run.subject) : null })
		if (run.kind === 'check') {
			const jobs = all<{ title: string; state: string; log: string }>(this.db, `SELECT title, jobs.state, log FROM jobs JOIN runs ON runs.id = run_id
				WHERE jobs.thread_id = ? AND session_id = ? AND jobs.state IN ('queued', 'running') ORDER BY jobs.created_at LIMIT 5`, thread.id, session.id)
			return checkPrompt({ ...base, comments, jobs })
		}
		const job = one<{ title: string; command: string; state: string; exit_code: number | null; log: string; started_at: number; ended_at: number }>(this.db, 'SELECT * FROM jobs WHERE id = ?', run.subject)!
		const minutes = Math.round((job.ended_at - job.started_at) / 6000) / 10
		const outcome = job.state === 'lost' ? 'it was lost, probably because the machine restarted' : job.state === 'done' ? `it succeeded after ${minutes} min` : `it failed with exit code ${job.exit_code} after ${minutes} min`
		return jobPrompt({ ...base, comments, job: { ...job, outcome } })
	}

	/** The turn, if it is still going and belongs to this agent server. */
	active(serverId: string, runId: string): RunRow {
		const run = one<RunRow>(this.db, 'SELECT runs.* FROM runs JOIN sessions ON sessions.id = session_id WHERE runs.id = ? AND server_id = ?', runId, serverId)
		if (!run) throw new HttpError(404, 'That turn does not exist.')
		if (run.state !== 'running' || run.stop_requested) throw new HttpError(409, 'This turn is over.')
		return run
	}

	beat(serverId: string, runId: string, progress: string[], cliSessionId?: string | null, steps: Step[] = []): BeatResponse {
		this.agents.seen(serverId)
		this.stillRunning(serverId, [runId])
		const run = one<RunRow>(this.db, 'SELECT runs.* FROM runs JOIN sessions ON sessions.id = session_id WHERE runs.id = ? AND server_id = ?', runId, serverId)
		if (run?.state === 'running' && steps.length) transaction(this.db, () => this.steps.save(runId, steps))
		if (!run || run.state !== 'running' || run.stop_requested) return { stop: true }
		exec(this.db, 'UPDATE runs SET lease_until = ? WHERE id = ?', Date.now() + this.leaseMs, runId)
		// Known early, so the session is not lost if the turn is interrupted.
		if (cliSessionId && run.kind !== 'debate') this.remember(run.session_id, cliSessionId)
		if (progress.length) {
			this.threads.progress.set(runId, [...(this.threads.progress.get(runId) ?? []), ...progress].slice(-8))
			this.changed(run.thread_id, run.session_id, 'run.progress')
		}
		return { stop: false }
	}

	private remember(sessionId: string, cliSessionId: string) {
		exec(this.db, 'UPDATE sessions SET cli_session_id = ?, fork = 0 WHERE id = ?', cliSessionId, sessionId)
	}

	complete(serverId: string, runId: string, r: z.infer<typeof CompleteRequest>) {
		const run = one<RunRow>(this.db, 'SELECT runs.* FROM runs JOIN sessions ON sessions.id = session_id WHERE runs.id = ? AND server_id = ?', runId, serverId)
		if (!run) throw new HttpError(404, 'That turn does not exist.')
		if (run.state !== 'running') return // Already reported, or given up on.
		const cancelled = r.outcome === 'cancelled' || run.stop_requested
		transaction(this.db, () => {
			if (r.cliSessionId && run.kind !== 'debate') this.remember(run.session_id, r.cliSessionId)
			if (r.diff) this.threads.setDiff(run.thread_id, serverId, r.diff)
			if (r.outcome === 'done' && !cancelled) {
				exec(this.db, 'INSERT INTO seen (session_id, thread_id, upto) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET upto = excluded.upto, rewound = 0', run.session_id, run.thread_id, run.upto)
			}
			this.end(run, cancelled ? 'cancelled' : r.outcome, r.error ?? null)
		})
		if (r.outcome === 'done' && !cancelled && run.kind !== 'debate') {
			// A request always gets an answer, even if the agent forgot to call reply.
			const replied = one(this.db, "SELECT 1 FROM comments WHERE run_id = ? AND kind IN ('comment', 'question')", runId)
			if (!replied && !this.monitors.quiet(run)) {
				this.threads.addComment(run.thread_id, { authorId: run.session_id, runId, body: r.final.trim() || '(finished without a message)' })
				this.handOff(run, r.final)
			}
		}
		this.finished(run, r.final, r.cliSessionId ?? null)
	}

	private end(run: RunRow, state: string, error: string | null) {
		exec(this.db, 'UPDATE runs SET state = ?, error = ?, ended_at = ?, lease_until = NULL WHERE id = ?', state, error, Date.now(), run.id)
		this.threads.progress.delete(run.id)
		logEvent(this.db, run.session_id, `run.${state}`, run.id)
		this.steps.forgetOld()
	}

	private finished(run: RunRow, final = '', cliSessionId: string | null = null) {
		if (run.kind === 'debate') this.debates.ended(this.row(run.id), final, cliSessionId)
		this.monitors.checked(run, this.row(run.id).state)
		this.changed(run.thread_id, run.session_id, 'run.ended')
		this.agentsChanged()
		this.wakeSession(run.session_id)
	}

	/** The agent server disappeared in the middle of a turn. */
	private lost(run: RunRow) {
		if (run.stop_requested) {
			this.end(run, 'cancelled', null)
			return this.finished(run)
		}
		// Only safe to repeat when it cannot have changed anything.
		if (!run.wrote && run.attempt < 2 && run.level !== 'work') {
			exec(this.db, "UPDATE runs SET state = 'queued', attempt = attempt + 1, lease_until = NULL WHERE id = ?", run.id)
			this.threads.progress.delete(run.id)
			this.changed(run.thread_id, run.session_id, 'run.requeued')
			return this.wakeSession(run.session_id)
		}
		this.end(run, 'interrupted', 'The agent server stopped in the middle of this turn. Its changes so far are kept. Retry when you are ready.')
		this.finished(run)
	}

	// --- merging what agents committed

	/** The repository that a thread's changes are in, if this person may merge them. */
	private changesOf(member: Member, threadId: string) {
		const diff = this.threads.diff(threadId)
		if (!diff?.patch || !diff.serverId) throw new HttpError(404, 'This thread has no changes to merge.')
		if (diff.ownerId !== member.id) throw new HttpError(403, 'Only the owner of the agent can merge its changes, because they are in a repository on their computer.')
		return { serverId: diff.serverId, workspace: diff.workspace, branch: diff.branch }
	}
	branches(member: Member, threadId: string): Promise<BranchInfo[]> {
		const { serverId, ...where } = this.changesOf(member, threadId)
		const answer = this.agents.ask<BranchInfo[]>(member, serverId, { type: 'branches', ...where })
		this.wake(serverId)
		return answer
	}
	async merge(member: Member, threadId: string, into: string, commit: string | null): Promise<MergeResult> {
		const { serverId, ...where } = this.changesOf(member, threadId)
		const answer = this.agents.ask<MergeResult>(member, serverId, { type: 'merge', ...where, commit, into })
		this.wake(serverId)
		const result = await answer
		this.threads.setMerged(threadId, member, result)
		this.publish(threadId)
		return result
	}

	// --- people's buttons

	private control(member: Member, run: RunRow) {
		const owner = one<{ owner_id: string }>(this.db, 'SELECT owner_id FROM sessions WHERE id = ?', run.session_id)?.owner_id
		if (member.id !== run.requested_by && member.id !== owner && member.role !== 'owner') throw new HttpError(403, 'Only the person who asked, or the owner of the agent, can do this.')
		return owner
	}

	stop(member: Member, id: string) {
		const run = this.row(id)
		this.control(member, run)
		this.stopRun(run)
	}
	stopRun(run: RunRow) {
		if (run.state === 'queued' || run.state === 'approval') {
			this.end(run, 'cancelled', null)
			this.finished(run)
		} else if (run.state === 'running') {
			// Its tools stop working at once. The agent server ends the process at its next heartbeat.
			exec(this.db, 'UPDATE runs SET stop_requested = 1 WHERE id = ?', run.id)
			this.changed(run.thread_id, null, 'run.stopping')
		}
	}

	/** Stops everything that belongs to a thread. */
	stopThread(threadId: string) {
		this.debates.stopThread(threadId)
		if (this.monitors.endThread(threadId)) this.changed(threadId, null, 'monitors.stopped')
		for (const run of all<RunRow>(this.db, "SELECT * FROM runs WHERE thread_id = ? AND state IN ('queued', 'approval', 'running')", threadId)) this.stopRun(run)
		if (exec(this.db, "UPDATE jobs SET stop_requested = 1 WHERE thread_id = ? AND state IN ('queued', 'running')", threadId)) this.changed(threadId, null, 'jobs.stopping')
	}
	/** Stops everything on one board, or on all of them. */
	stopEverything(boardId: string | null = null) {
		for (const { id } of all<{ id: string }>(this.db, `SELECT id FROM threads WHERE (? IS NULL OR board_id = ?) AND id IN (SELECT thread_id FROM runs WHERE state IN ('queued', 'approval', 'running')
			UNION SELECT thread_id FROM jobs WHERE state IN ('queued', 'running') UNION SELECT thread_id FROM monitors UNION SELECT thread_id FROM debates WHERE state IN ('running', 'paused'))`, boardId, boardId)) this.stopThread(id)
	}

	/** Stops the work of people who can no longer open a board, and that of their agents. */
	stopOutsiders(boardId: string) {
		type Row = { thread_id: string; asker: string; owner: string }
		const rows = all<Row>(this.db, `SELECT threads.id AS thread_id, work.asker, sessions.owner_id AS owner FROM (
				SELECT thread_id, requested_by AS asker, session_id FROM runs WHERE state IN ('queued', 'approval', 'running')
					OR id IN (SELECT run_id FROM jobs WHERE state IN ('queued', 'running')) OR subject IN (SELECT id FROM debates WHERE state IN ('running', 'paused'))
				UNION SELECT thread_id, requested_by, session_id FROM monitors
				UNION SELECT thread_id, started_by, summarizer_id FROM debates WHERE state IN ('running', 'paused') AND summarizer_id IS NOT NULL
			) AS work JOIN threads ON threads.id = work.thread_id JOIN sessions ON sessions.id = work.session_id WHERE threads.board_id = ?`, boardId)
		const outside = rows.filter((r) => !this.boards.mayOpen(boardId, r.asker) || !this.boards.mayOpen(boardId, r.owner))
		for (const id of new Set(outside.map((r) => r.thread_id))) this.stopThread(id)
	}

	decide(member: Member, id: string, allow: boolean) {
		const run = this.row(id)
		if (run.state !== 'approval') throw new HttpError(409, 'This request was already decided.')
		if (this.control(member, run) !== member.id) throw new HttpError(403, 'Only the owner of the agent can decide this.')
		if (!allow) {
			this.end(run, 'cancelled', 'Declined by the owner of the agent.')
			return this.finished(run)
		}
		exec(this.db, "UPDATE runs SET state = 'queued' WHERE id = ?", id)
		this.changed(run.thread_id, member.id, 'run.approved')
		this.wakeSession(run.session_id)
	}

	retry(member: Member, id: string) {
		const run = this.row(id)
		this.control(member, run)
		if (!['failed', 'interrupted', 'cancelled'].includes(run.state) || run.kind === 'debate' || (run.kind === 'check' && !this.monitors.of(run))) throw new HttpError(409, 'This turn cannot be retried.')
		const session = this.agents.row(run.session_id)
		this.checkSession(this.threads.row(run.thread_id).board_id, session, member)
		if (run.kind === 'message') {
			this.checkDailyLimit(run.thread_id)
			this.request(run.thread_id, session, member.id, { suggestOnly: !!run.suggest_only })
		} else {
			this.insert({ threadId: run.thread_id, sessionId: run.session_id, kind: run.kind, level: run.level, askerId: run.requested_by, subject: run.subject ?? undefined })
		}
	}

	keep(member: Member, id: string) {
		const run = this.row(id)
		this.control(member, run)
		exec(this.db, "UPDATE runs SET review = 'kept' WHERE id = ? AND review = 'open'", id)
		this.changed(run.thread_id, member.id, 'run.kept')
	}

	/** Reverts everything one turn changed, except what somebody edited since. */
	async undo(member: Member, id: string) {
		const run = this.row(id)
		this.control(member, run)
		if (run.state === 'running') throw new HttpError(409, 'Stop the agent first.')
		return this.revert(member, run)
	}
	private async revert(member: Member, run: RunRow) {
		const { id } = run
		// Claimed up front, so pressing Undo twice does it once.
		if (!exec(this.db, "UPDATE runs SET review = 'undone' WHERE id = ? AND review <> 'undone'", id)) return { undone: 0, skipped: 0 }
		const board = this.boardOf(run.thread_id)
		type Row = { kind: string; target: string; before: string | null; after: string | null }
		const rows = all<Row>(this.db, 'SELECT * FROM changes WHERE run_id = ? ORDER BY rowid DESC', id)
		const items = rows.filter((r) => r.kind === 'item').map((r): ItemChange => ({ id: r.target, before: r.before && JSON.parse(r.before), after: r.after && JSON.parse(r.after) }))
		const result = new Canvas(board).undo(items.filter((i) => !i.id.startsWith('asset:')))
		const counted = items.filter((i) => i.id.startsWith('shape:')).length
		let { skipped } = result
		let undone = counted - skipped
		for (const r of rows.filter((x) => x.kind === 'page')) {
			let done = false
			await board.pages.change(r.target, member, `Undo a change by ${this.names()(run.session_id)}`, (current) => {
				done = (current?.text ?? null) === r.after
				return done ? r.before : (current?.text ?? null)
			})
			if (done) undone++
			else skipped++
		}
		this.changed(run.thread_id, member.id, 'run.undone')
		return { undone, skipped }
	}

	/**
	 * Takes a thread back to one of the person's own comments, which gets a new text and is sent again. What came after
	 * it is stopped and removed, and undone if they want.
	 */
	async rewind(member: Member, threadId: string, r: z.infer<typeof RewindRequest>) {
		const sessions = this.mentioned(r.body, member, this.threads.row(threadId).board_id)
		if (sessions.length) this.checkDailyLimit(threadId)
		const hidden = this.threads.rewind(threadId, r.commentId, { authorId: member.id, body: r.body })
		this.stopThread(hidden)
		this.publish(threadId)
		let skipped = 0
		if (r.undo) {
			// The newest first, so that several changes to one item lead back to its first state.
			for (const run of all<RunRow>(this.db, 'SELECT * FROM runs WHERE thread_id = ? ORDER BY rowid DESC', hidden)) skipped += (await this.revert(member, run)).skipped
		}
		for (const s of sessions) this.request(threadId, s, member.id, { suggestOnly: r.suggestOnly })
		this.publish(threadId)
		return { skipped }
	}

	// --- jobs

	updateJob(serverId: string, id: string, u: z.infer<typeof JobUpdate>): BeatResponse {
		this.agents.seen(serverId)
		type Row = { thread_id: string; run_id: string; state: string; stop_requested: number; session_id: string; requested_by: string; level: Level; log: string }
		const job = one<Row>(this.db, `SELECT jobs.*, runs.session_id, runs.requested_by, runs.level FROM jobs JOIN runs ON runs.id = run_id
			JOIN sessions ON sessions.id = session_id WHERE jobs.id = ? AND server_id = ?`, id, serverId)
		if (!job) return { stop: true }
		if (job.state !== 'queued' && job.state !== 'running') return { stop: true }
		const over = u.state !== 'queued' && u.state !== 'running'
		const state = over && job.stop_requested ? 'stopped' : u.state
		if (state !== job.state || u.log !== job.log) {
			exec(this.db, 'UPDATE jobs SET state = ?, exit_code = ?, commit_id = coalesce(?, commit_id), log = ?, started_at = ?, ended_at = ? WHERE id = ?', state, u.exitCode, u.commit, u.log, u.startedAt, over ? (u.endedAt ?? Date.now()) : null, id)
			if (u.diff) this.threads.setDiff(job.thread_id, serverId, u.diff)
			this.changed(job.thread_id, job.session_id, `job.${state}`)
		}
		// Wake the agent to report, unless a person stopped the job.
		if (over && state !== 'stopped' && !this.threads.row(job.thread_id).rewound_from && one(this.db, 'SELECT 1 FROM sessions WHERE id = ? AND removed = 0', job.session_id)) {
			this.insert({ threadId: job.thread_id, sessionId: job.session_id, kind: 'job', level: job.level, askerId: job.requested_by, subject: id })
		}
		return { stop: !over && !!job.stop_requested }
	}
	stopJob(member: Member, id: string) {
		const job = one<{ thread_id: string; run_id: string }>(this.db, 'SELECT thread_id, run_id FROM jobs WHERE id = ?', id)
		if (!job) throw new HttpError(404, 'That job does not exist.')
		this.control(member, this.row(job.run_id))
		exec(this.db, 'UPDATE jobs SET stop_requested = 1 WHERE id = ?', id)
		this.changed(job.thread_id, member.id, 'job.stopping')
	}

	/**
	 * An agent mentioned other agents: each gets a turn, with the rights of the person who asked first, never more.
	 * The number of such turns since a person last spoke is limited, whoever asks whom, so agents cannot go round in circles.
	 */
	handOff(run: RunRow, body: string) {
		const thread = this.threads.row(run.thread_id)
		if (!thread.handoffs || thread.resolved || run.kind === 'debate') return
		const sessions = new Map(this.agents.rows().map((s) => [s.name, s]))
		const unasked: string[] = []
		for (const name of mentionsIn(body, sessions.keys())) {
			const s = sessions.get(name)!
			if (s.id === run.session_id || s.paused || !this.levelOn(thread.board_id, s, run.requested_by)) continue
			if (this.handoffsLeft(thread) > 0) this.request(run.thread_id, s, run.requested_by, { from: run, suggestOnly: !!run.suggest_only })
			else unasked.push(`@${name}`)
		}
		if (unasked.length) {
			this.threads.addComment(run.thread_id, { authorId: run.session_id, kind: 'system', body: `The agents have used the turns they may give each other, so ${unasked.join(' and ')} did not get this. Reply to let them go on.` })
		}
	}
}
