import { randomUUID } from 'node:crypto'
import type { Member, StartDebateRequest, ToolName } from '@ai-board/shared'
import type { z } from 'zod'
import type { SessionRow } from './agents.ts'
import { all, exec, logEvent, one } from './db.ts'
import { HttpError } from './errors.ts'
import { debatePrompt, type Position, summaryPrompt } from './prompt.ts'
import type { DebateHooks, RunRow, Runs } from './runs.ts'
import { DEBATE_STAGE } from './threads.ts'

interface Participant {
	sessionId: string
	/** The CLI session used only for this debate. */
	cliSessionId: string | null
	fork: boolean
}
interface Row {
	id: string
	thread_id: string
	question: string
	started_by: string
	participants: string
	summarizer_id: string | null
	rounds: number
	stage: number
	state: string
}
interface Turn {
	stage: number
	session_id: string
	run_id: string
	answer: string | null
	confidence: number | null
	new_point: number | null
	state: string
	attempt: number
}

/** Runs debates on a fixed schedule: opening, rebuttals, final positions, summary. So they always end. */
export class Debates implements DebateHooks {
	private readonly runs: Runs
	constructor(runs: Runs) {
		this.runs = runs
		runs.debates = this
	}

	/** Checks a debate before its thread is created. */
	check(member: Member, boardId: string, r: z.infer<typeof StartDebateRequest>) {
		const ids = [...new Set(r.sessionIds)]
		if (ids.length < 2) throw new HttpError(400, 'A debate needs at least two agents.')
		if (r.summarizerId && ids.includes(r.summarizerId)) throw new HttpError(400, 'The summary must come from an agent that does not take part.')
		for (const id of [...ids, ...(r.summarizerId ? [r.summarizerId] : [])]) {
			const s = this.runs.agents.row(id)
			this.runs.checkSession(boardId, s, member)
			if (s.paused) throw new HttpError(409, `@${s.name} is paused.`)
		}
	}

	start(member: Member, threadId: string, r: z.infer<typeof StartDebateRequest>) {
		const participants = [...new Set(r.sessionIds)].map((sessionId): Participant => {
			const s = this.runs.agents.row(sessionId)
			// A copy keeps the debate out of the session's own memory. agy cannot copy, so there the session itself is used.
			return r.useMemory ? { sessionId, cliSessionId: s.cli_session_id, fork: s.cli_session_id !== null && s.cli !== 'agy' } : { sessionId, cliSessionId: null, fork: false }
		})
		const id = randomUUID()
		exec(this.runs.db, 'INSERT INTO debates (id, thread_id, question, started_by, participants, summarizer_id, rounds, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
			id, threadId, r.question, member.id, JSON.stringify(participants), r.summarizerId, r.rounds, 'running')
		for (const p of participants) this.runs.threads.include(threadId, p.sessionId)
		this.startStage(id, 0)
	}

	private row = (id: string) => one<Row>(this.runs.db, 'SELECT * FROM debates WHERE id = ?', id)!
	private turns = (id: string) =>
		all<Turn>(this.runs.db, `SELECT debate_turns.*, runs.state, runs.attempt FROM debate_turns JOIN runs ON runs.id = run_id WHERE debate_id = ? ORDER BY stage, debate_turns.rowid`, id)

	private startStage(id: string, stage: number) {
		const d = this.row(id)
		const last = d.rounds + 2
		if (stage > last || (stage === last && !d.summarizer_id)) {
			exec(this.runs.db, "UPDATE debates SET state = 'done' WHERE id = ?", id)
			return this.runs.changed(d.thread_id, null, 'debate.done')
		}
		exec(this.runs.db, 'UPDATE debates SET stage = ? WHERE id = ?', stage, id)
		const sessionIds = stage === last ? [d.summarizer_id!] : (JSON.parse(d.participants) as Participant[]).map((p) => p.sessionId)
		for (const sessionId of sessionIds) this.addTurn(d, stage, sessionId)
	}

	private addTurn(d: Row, stage: number, sessionId: string) {
		const session = this.runs.agents.row(sessionId)
		const level = this.runs.agents.levelFor(session, d.started_by) ?? 'discuss'
		// Agents may check facts in an attached folder, but nobody runs experiments during a debate.
		const runId = this.runs.insert({ threadId: d.thread_id, sessionId, kind: 'debate', level: level === 'discuss' ? 'discuss' : 'read', askerId: d.started_by, subject: d.id })
		exec(this.runs.db, `INSERT INTO debate_turns (debate_id, stage, session_id, run_id) VALUES (?, ?, ?, ?)
			ON CONFLICT (debate_id, stage, session_id) DO UPDATE SET run_id = excluded.run_id`, d.id, stage, sessionId, runId)
	}

	private isSummary = (d: Row) => d.stage === d.rounds + 2

	toolsFor(run: RunRow): ToolName[] {
		const summary = this.isSummary(this.row(run.subject!))
		return ['read_board', 'view_board', 'read_page', ...(summary ? (['read_thread', 'write_page', 'add_items', 'reply'] as const) : (['submit_position'] as const))]
	}

	prepare(run: RunRow) {
		const d = this.row(run.subject!)
		const { runs } = this
		const session = runs.agents.row(run.session_id)
		const thread = runs.threads.row(d.thread_id)
		const base = runs.base(run, session, thread)
		const sessions = new Map(runs.agents.rows().map((s) => [s.id, s]))
		const turns = this.turns(d.id).filter((t) => t.answer !== null)
		const positions = (stage: number) => turns.filter((t) => t.stage === stage).map((t) => this.position(t, sessions))
		const comments = runs.comments(d.thread_id, this.firstComment(d.thread_id), Number.MAX_SAFE_INTEGER, { peopleOnly: true })

		if (this.isSummary(d)) {
			const stages = [...new Set(turns.map((t) => t.stage))]
			return {
				prompt: summaryPrompt({ ...base, question: d.question, page: { path: `debates/thread-${thread.number}.md`, quote: null }, comments, rounds: stages.map((s) => ({ name: DEBATE_STAGE(s, d.rounds), positions: positions(s) })) }),
				cliSessionId: null, fork: false,
			}
		}
		const participants = JSON.parse(d.participants) as Participant[]
		const me = participants.find((p) => p.sessionId === run.session_id)!
		const last = Math.max(-1, ...turns.filter((t) => t.stage < d.stage).map((t) => t.stage))
		return {
			prompt: debatePrompt({
				...base, question: d.question, comments, rounds: d.rounds, round: d.stage,
				stage: d.stage === 0 ? 'opening' : d.stage > d.rounds ? 'final' : 'rebuttal',
				others: participants.filter((p) => p !== me).map((p) => sessions.get(p.sessionId)?.name ?? 'someone'),
				positions: last < 0 ? [] : positions(last),
			}),
			cliSessionId: me.cliSessionId, fork: me.fork,
		}
	}

	private position(t: Turn, sessions: Map<string, SessionRow>): Position {
		const s = sessions.get(t.session_id)
		return { name: s?.name ?? 'someone', cli: s?.cli ?? 'fake', markdown: t.answer!, confidence: t.confidence }
	}
	private firstComment = (threadId: string) => one<{ id: number }>(this.runs.db, 'SELECT min(rowid) AS id FROM comments WHERE thread_id = ?', threadId)!.id

	ended(run: RunRow, final: string, cliSessionId: string | null) {
		const { db } = this.runs
		const d = this.row(run.subject!)
		const turn = this.turns(d.id).find((t) => t.run_id === run.id)
		if (!turn || d.state === 'stopped') return
		if (run.state === 'done') {
			if (this.isSummary(d)) {
				if (!one(db, 'SELECT 1 FROM comments WHERE run_id = ?', run.id)) this.runs.threads.addComment(d.thread_id, { authorId: run.session_id, runId: run.id, body: final.trim() || 'The debate is over.' })
			} else {
				if (turn.answer === null) exec(db, 'UPDATE debate_turns SET answer = ?, new_point = 1 WHERE run_id = ?', final.trim() || '(no answer)', run.id)
				if (cliSessionId) {
					const list = (JSON.parse(d.participants) as Participant[]).map((p) => (p.sessionId === run.session_id ? { ...p, cliSessionId, fork: false } : p))
					exec(db, 'UPDATE debates SET participants = ? WHERE id = ?', JSON.stringify(list), d.id)
				}
			}
		} else if (run.state !== 'cancelled' && this.takeSecondTry(d, run)) {
			return this.addTurn(d, turn.stage, run.session_id)
		}
		this.advance(d.id)
	}
	/** Each agent gets one more try per round. */
	private takeSecondTry(d: Row, run: RunRow) {
		const { db } = this.runs
		const subject = `${d.id}/${d.stage}/${run.session_id}`
		if (one(db, "SELECT 1 FROM events WHERE type = 'debate.retry' AND subject = ?", subject)) return false
		logEvent(db, run.session_id, 'debate.retry', subject)
		return true
	}

	/** Once everyone in a round is finished, shows their answers together and moves on. */
	private advance(id: string) {
		const d = this.row(id)
		const turns = this.turns(id).filter((t) => t.stage === d.stage)
		if (d.state === 'stopped' || turns.some((t) => ['queued', 'running'].includes(t.state))) return
		if (!this.isSummary(d)) this.show(d, turns)
		if (d.state === 'running') this.next(d, turns)
	}

	private show(d: Row, turns: Turn[]) {
		const stage = DEBATE_STAGE(d.stage, d.rounds)
		for (const t of turns) {
			if (one(this.runs.db, "SELECT 1 FROM comments WHERE run_id = ? AND kind IN ('turn', 'system')", t.run_id)) continue
			const sure = t.confidence === null ? '' : ` · ${t.confidence}% sure`
			this.runs.threads.addComment(d.thread_id, t.answer !== null
				? { authorId: t.session_id, runId: t.run_id, kind: 'turn', body: `**${stage}**${sure}\n\n${t.answer}` }
				: { authorId: t.session_id, runId: t.run_id, kind: 'system', body: `${stage}: no answer from this agent.` })
		}
		this.runs.changed(d.thread_id, null, 'debate.round')
	}

	private next(d: Row, turns: Turn[]) {
		const answered = turns.filter((t) => t.answer !== null)
		if (d.stage <= d.rounds && answered.length < 2) return this.end(d, 'The debate ended early because fewer than two agents answered.')
		const rebuttal = d.stage > 0 && d.stage <= d.rounds
		const nothingNew = rebuttal && answered.every((t) => t.new_point === 0)
		this.startStage(d.id, nothingNew ? d.rounds + 1 : d.stage + 1)
	}

	private end(d: Row, message: string) {
		exec(this.runs.db, "UPDATE debates SET state = 'stopped' WHERE id = ?", d.id)
		this.runs.threads.addComment(d.thread_id, { authorId: d.started_by, kind: 'system', body: message })
		this.runs.changed(d.thread_id, null, 'debate.ended')
	}

	control(member: Member, id: string, action: 'pause' | 'resume' | 'skip' | 'stop') {
		const d = one<Row>(this.runs.db, 'SELECT * FROM debates WHERE id = ?', id)
		if (!d) throw new HttpError(404, 'That debate does not exist.')
		if (d.started_by !== member.id && member.role !== 'owner') throw new HttpError(403, 'Only the person who started the debate can do this.')
		if (d.state === 'done' || d.state === 'stopped') throw new HttpError(409, 'This debate is over.')
		const { db } = this.runs
		if (action === 'stop') return this.runs.stopThread(d.thread_id)
		if (action === 'pause') exec(db, "UPDATE debates SET state = 'paused' WHERE id = ?", id)
		else exec(db, "UPDATE debates SET state = 'running' WHERE id = ?", id)
		if (action === 'resume') this.advance(id)
		if (action === 'skip' && d.stage <= d.rounds) {
			exec(db, "UPDATE debates SET state = 'paused' WHERE id = ?", id) // Nothing else may start a round meanwhile.
			for (const t of this.turns(id)) if (['queued', 'running'].includes(t.state)) this.runs.stopRun(this.runs.row(t.run_id))
			exec(db, "UPDATE debates SET state = 'running' WHERE id = ?", id)
			const turns = this.turns(id).filter((t) => t.stage === d.stage)
			this.show(d, turns.filter((t) => t.answer !== null))
			this.startStage(id, d.rounds + 1)
		}
		this.runs.changed(d.thread_id, member.id, `debate.${action}`)
	}

	stopThread(threadId: string) {
		if (exec(this.runs.db, "UPDATE debates SET state = 'stopped' WHERE thread_id = ? AND state IN ('running', 'paused')", threadId)) this.runs.changed(threadId, null, 'debate.stopped')
	}
}
