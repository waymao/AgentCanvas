import type { ActivityRun, Member, RunActivity, Step } from '@ai-board/shared'
import type { Boards } from './boards.ts'
import { all, type Db, exec, one } from './db.ts'
import { HttpError } from './errors.ts'

const KEEP_DAYS = 30
const MAX_STEPS = 1000
const MAX_PROMPT = 60_000

/** What agents did in their turns, step by step. */
export class RunSteps {
	private readonly db: Db
	private readonly boards: Boards
	constructor(db: Db, boards: Boards) {
		this.db = db
		this.boards = boards
	}

	save(runId: string, steps: Step[]) {
		if (!steps.length) return
		const { rev } = one<{ rev: number }>(this.db, 'SELECT coalesce(max(rev), 0) + 1 AS rev FROM run_steps WHERE run_id = ?', runId)!
		for (const s of steps) {
			// Heartbeats can overtake each other. What is finished stays finished.
			exec(this.db, `INSERT INTO run_steps (run_id, id, kind, text, input, output, state, started_at, ended_at, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT DO UPDATE SET text = excluded.text, input = excluded.input, output = excluded.output, state = excluded.state, ended_at = excluded.ended_at, rev = excluded.rev
				WHERE run_steps.state = 'running'`, runId, s.id, s.kind, s.text, s.input, s.output, s.state, s.startedAt, s.endedAt, rev)
		}
		exec(this.db, 'DELETE FROM run_steps WHERE run_id = ? AND rowid <= (SELECT rowid FROM run_steps WHERE run_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?)', runId, runId, MAX_STEPS)
	}

	/** A turn starts, or starts again after its agent server was lost. */
	begin(runId: string, prompt: string) {
		exec(this.db, 'DELETE FROM run_steps WHERE run_id = ?', runId)
		const now = Date.now()
		this.save(runId, [{ id: 'request', kind: 'request', text: 'Got the request', input: prompt.slice(0, MAX_PROMPT), output: null, state: 'ok', startedAt: now, endedAt: now }])
	}

	forgetOld() {
		exec(this.db, 'DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE ended_at < ?)', Date.now() - KEEP_DAYS * 86_400_000)
	}

	private runs(where: string, value: string, limit: number) {
		return all<ActivityRun & { ownerId: string }>(this.db, `SELECT runs.id, runs.session_id AS sessionId, agent.name AS agentName, asker.name AS requestedBy, sessions.owner_id AS ownerId,
			coalesce(threads.rewound_from, threads.id) AS threadId, threads.number AS threadNumber, boards.id AS boardId, boards.name AS boardName,
			runs.kind, runs.state, runs.error, runs.created_at AS createdAt, runs.started_at AS startedAt, runs.ended_at AS endedAt
			FROM runs JOIN sessions ON sessions.id = runs.session_id JOIN members AS agent ON agent.id = runs.session_id JOIN members AS asker ON asker.id = runs.requested_by
			JOIN threads ON threads.id = runs.thread_id JOIN boards ON boards.id = threads.board_id WHERE ${where} = ? ORDER BY runs.created_at DESC, runs.rowid DESC LIMIT ?`, value, limit)
	}

	/** The latest turns of an agent, on the boards that this person can open. */
	ofSession(member: Member, sessionId: string): ActivityRun[] {
		return this.runs('runs.session_id', sessionId, 300).filter((r) => this.boards.mayOpen(r.boardId, member.id)).slice(0, 30).map(({ ownerId: _, ...r }) => r)
	}

	/**
	 * One turn, with the steps that changed after `after`. Commands print, and files hold, things from the computer of
	 * the agent's owner. So only they see those. Everyone else on the board gets the short names of the steps.
	 */
	ofRun(member: Member, runId: string, after: number): RunActivity {
		const found = this.runs('runs.id', runId, 1)[0]
		if (!found) throw new HttpError(404, 'That turn does not exist.')
		const { ownerId, ...run } = found
		const full = ownerId === member.id
		const rows = all<Step & { rev: number }>(this.db, `SELECT id, kind, text, input, output, state, started_at AS startedAt, ended_at AS endedAt, rev FROM run_steps
			WHERE run_id = ? AND rev > ? ORDER BY rowid`, runId, after)
		const steps = rows.filter((s) => full || s.kind !== 'thought').map(({ rev: _, ...s }) => (full ? s : { ...s, text: s.text.slice(0, 200), input: null, output: null }))
		return { run, full, steps, rev: rows.reduce((max, s) => Math.max(max, s.rev), after) }
	}
}
