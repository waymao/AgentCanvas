import type { Level, Member, MonitorView } from '@ai-board/shared'
import { lowerLevel } from '@ai-board/shared'
import { all, type Db, exec, one } from './db.ts'
import { HttpError } from './errors.ts'
import type { RunRow, Runs } from './runs.ts'

const MINUTE = 60_000
const DAY = 86_400_000
const MAX_FAILURES = 3

export interface MonitorRow {
	thread_id: string
	session_id: string
	minutes: number
	note: string
	requested_by: string
	level: Level
	suggest_only: number
	next_at: number
	until: number
	failures: number
	last_run: string | null
	last_at: number | null
	last_status: string | null
}

export const monitorsOf = (db: Db, threadId: string) =>
	all<MonitorView>(db, `SELECT session_id AS sessionId, members.name AS agentName, minutes, note, next_at AS nextAt, until, last_at AS lastAt, last_status AS lastStatus
		FROM monitors JOIN members ON members.id = session_id WHERE thread_id = ? ORDER BY monitors.rowid`, threadId)

/** Wakes agents at intervals to look at something that is going on. Each agent watches at most once per thread. */
export class Monitors {
	private readonly runs: Runs
	constructor(runs: Runs) {
		this.runs = runs
	}
	private get db() {
		return this.runs.db
	}

	of = (run: { thread_id: string; session_id: string }) =>
		one<MonitorRow>(this.db, 'SELECT * FROM monitors WHERE thread_id = ? AND session_id = ?', run.thread_id, run.session_id)

	start(run: RunRow, a: { every_minutes: number; note: string; days: number }) {
		const now = Date.now()
		const before = this.of(run)
		let until = now + a.days * DAY
		// Only a request by a person can make it last longer.
		if (before && run.kind === 'check') until = Math.min(until, before.until)
		exec(this.db, `INSERT INTO monitors (thread_id, session_id, minutes, note, requested_by, level, suggest_only, next_at, until, set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT DO UPDATE SET minutes = excluded.minutes, note = excluded.note, requested_by = excluded.requested_by, level = excluded.level,
				suggest_only = excluded.suggest_only, next_at = excluded.next_at, until = excluded.until, set_at = excluded.set_at`,
			run.thread_id, run.session_id, a.every_minutes, a.note, run.requested_by, run.level, run.suggest_only, now + a.every_minutes * MINUTE, until, now)
		return new Date(until)
	}

	nothingNew(run: RunRow, status: string) {
		return exec(this.db, 'UPDATE monitors SET last_run = ?, last_at = ?, last_status = ? WHERE thread_id = ? AND session_id = ?', run.id, Date.now(), status, run.thread_id, run.session_id) > 0
	}
	/** Whether the agent looked and found nothing worth a comment. */
	quiet = (run: RunRow) => run.kind === 'check' && this.of(run)?.last_run === run.id

	/** Ends it, along with a check that has not started. */
	end(m: Pick<MonitorRow, 'thread_id' | 'session_id'>, why?: string) {
		if (!exec(this.db, 'DELETE FROM monitors WHERE thread_id = ? AND session_id = ?', m.thread_id, m.session_id)) return false
		for (const run of all<RunRow>(this.db, "SELECT * FROM runs WHERE thread_id = ? AND session_id = ? AND kind = 'check' AND state = 'queued'", m.thread_id, m.session_id)) this.runs.stopRun(run)
		if (why) this.runs.threads.addComment(m.thread_id, { authorId: m.session_id, kind: 'system', body: why })
		return true
	}
	endThread(threadId: string) {
		const list = all<MonitorRow>(this.db, 'SELECT * FROM monitors WHERE thread_id = ?', threadId)
		for (const m of list) this.end(m)
		return list.length > 0
	}

	stop(member: Member, threadId: string, sessionId: string) {
		const m = this.of({ thread_id: threadId, session_id: sessionId })
		if (!m) return
		const owner = one<{ owner_id: string }>(this.db, 'SELECT owner_id FROM sessions WHERE id = ?', sessionId)?.owner_id
		if (member.id !== m.requested_by && member.id !== owner && member.role !== 'owner') throw new HttpError(403, 'Only the person who asked, or the owner of the agent, can do this.')
		this.end(m)
		this.runs.changed(threadId, member.id, 'monitor.stopped')
	}

	/** After a check: a problem that stays, such as a used-up plan, must not repeat for days. */
	checked(run: RunRow, state: string) {
		if (run.kind !== 'check' || state === 'cancelled') return
		if (state === 'done') return void exec(this.db, 'UPDATE monitors SET failures = 0 WHERE thread_id = ? AND session_id = ?', run.thread_id, run.session_id)
		exec(this.db, 'UPDATE monitors SET failures = failures + 1 WHERE thread_id = ? AND session_id = ?', run.thread_id, run.session_id)
		const m = this.of(run)
		if (m && m.failures >= MAX_FAILURES) this.end(m, `Stopped monitoring, because ${MAX_FAILURES} checks in a row failed.`)
	}

	/** Starts the checks that are due. */
	tick(now = Date.now()) {
		type Due = MonitorRow & { resolved: number; removed: number; paused: number; board_id: string }
		for (const m of all<Due>(this.db, `SELECT monitors.*, resolved, removed, paused, board_id FROM monitors JOIN threads ON threads.id = monitors.thread_id JOIN sessions ON sessions.id = monitors.session_id
			WHERE next_at <= ? OR until <= ? OR resolved = 1 OR removed = 1`, now, now)) {
			const allowed = m.removed ? null : this.runs.levelOn(m.board_id, this.runs.agents.row(m.session_id), m.requested_by)
			if (m.resolved || !allowed || m.until <= now) {
				this.end(m, !m.resolved && allowed ? 'Stopped monitoring, because its time was up. Ask again to go on.' : undefined)
				this.runs.changed(m.thread_id, null, 'monitor.ended')
				continue
			}
			// While it is working here, paused or offline, checks do not pile up.
			const busy = one(this.db, "SELECT 1 FROM runs WHERE thread_id = ? AND session_id = ? AND state IN ('queued', 'running', 'approval')", m.thread_id, m.session_id)
			if (busy || m.paused) continue
			exec(this.db, 'UPDATE monitors SET next_at = ? WHERE thread_id = ? AND session_id = ?', now + m.minutes * MINUTE, m.thread_id, m.session_id)
			this.runs.insert({ threadId: m.thread_id, sessionId: m.session_id, kind: 'check', level: lowerLevel(allowed, m.level), askerId: m.requested_by, suggestOnly: m.suggest_only })
		}
	}
}
