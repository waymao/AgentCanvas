import { randomBytes } from 'node:crypto'
import type { BoardMessage, BoardView, CreateBoardRequest, Member, UpdateBoardRequest } from '@ai-board/shared'
import type { z } from 'zod'
import { Board } from './board.ts'
import { all, type Db, exec, logEvent, one, transaction } from './db.ts'
import { HttpError } from './errors.ts'

interface Row {
	id: string
	name: string
	owner_id: string | null
	private: number
	archived: number
}

/** All boards. Each has its own canvas, threads and pages. */
export class Boards {
	private readonly db: Db
	private readonly dataDir: string
	private readonly open = new Map<string, Board>()

	private constructor(db: Db, dataDir: string) {
		this.db = db
		this.dataDir = dataDir
	}

	static async load(db: Db, dataDir: string) {
		const boards = new Boards(db, dataDir)
		await Promise.all(all<Row>(db, 'SELECT * FROM boards').map((r) => boards.start(r.id)))
		return boards
	}

	private async start(id: string) {
		const board = new Board(this.dataDir, id)
		await board.pages.open()
		this.open.set(id, board)
	}

	get = (id: string) => this.open.get(id)
	values = () => this.open.values()

	private row(id: string) {
		const row = one<Row>(this.db, 'SELECT * FROM boards WHERE id = ?', id)
		if (!row) throw new HttpError(404, 'That board does not exist.')
		return row
	}

	name = (id: string) => this.row(id).name

	mayOpen(id: string, memberId: string) {
		const row = this.row(id)
		return !row.private || row.owner_id === memberId || !!one(this.db, 'SELECT 1 FROM board_people WHERE board_id = ? AND member_id = ?', id, memberId)
	}

	/** Fails for people who may not open the board, without telling them that it exists. */
	check(member: Member, id: string) {
		if (this.mayOpen(id, member.id)) return
		if (member.role === 'owner') throw new HttpError(403, 'This board is private. Its owner can let you in.')
		throw new HttpError(404, 'That board does not exist.')
	}

	/** A board that this person can use now. */
	active(member: Member, id: string): Board {
		this.check(member, id)
		if (this.row(id).archived) throw new HttpError(409, 'That board is archived. Restore it first.')
		return this.open.get(id)!
	}

	list(member: Member): BoardView[] {
		return all<Row & { open_threads: number; owner_name: string | null }>(this.db, `SELECT boards.*, members.name AS owner_name,
			(SELECT count(*) FROM threads WHERE board_id = boards.id AND resolved = 0) AS open_threads
			FROM boards LEFT JOIN members ON members.id = owner_id ORDER BY boards.created_at, boards.rowid`).flatMap((r) => {
			const canOpen = this.mayOpen(r.id, member.id)
			const yours = this.mayManage(member, r)
			if (!canOpen && !yours) return []
			return [{
				id: r.id, name: r.name, archived: r.archived === 1, private: r.private === 1, canOpen, yours,
				openThreads: canOpen ? r.open_threads : 0,
				version: canOpen ? this.open.get(r.id)!.version : 0,
				owner: r.owner_id === null ? null : { id: r.owner_id, name: r.owner_name! },
				people: r.owner_id === member.id ? all<{ id: string }>(this.db, 'SELECT member_id AS id FROM board_people WHERE board_id = ?', r.id).map((p) => p.id) : [],
			}]
		})
	}

	async create(member: Member, { name, private: isPrivate }: z.output<typeof CreateBoardRequest>): Promise<string> {
		// The id is part of links and folder names, so it resembles the name but never changes.
		const base = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'board'
		let id = base
		while (one(this.db, 'SELECT 1 FROM boards WHERE id = ?', id)) id = `${base}-${randomBytes(2).toString('hex')}`
		exec(this.db, 'INSERT INTO boards (id, name, owner_id, private, created_at) VALUES (?, ?, ?, ?, ?)', id, name, member.id, Number(isPrivate), Date.now())
		try {
			await this.start(id)
		} catch (e) {
			exec(this.db, 'DELETE FROM boards WHERE id = ?', id)
			throw e
		}
		logEvent(this.db, member.id, 'board.created', id)
		this.send({ type: 'boards' })
		return id
	}

	update(member: Member, id: string, change: z.output<typeof UpdateBoardRequest>) {
		const row = this.row(id)
		if (!this.mayManage(member, row)) {
			this.check(member, id)
			throw new HttpError(403, 'Only the owner of this board, or the administrator, can do this.')
		}
		// Otherwise the administrator could look into a private board without anybody noticing.
		if ((change.private !== undefined || change.people) && row.owner_id !== member.id) throw new HttpError(403, 'Only the owner of this board can choose who may open it.')
		if (change.archived && !row.archived && !one(this.db, 'SELECT 1 FROM boards WHERE archived = 0 AND id <> ?', id)) {
			throw new HttpError(409, 'This is the only board. Make another one before you archive it.')
		}
		const ownerId = change.ownerId ?? row.owner_id
		if (ownerId !== row.owner_id && !one(this.db, "SELECT 1 FROM members WHERE id = ? AND kind = 'person'", ownerId)) throw new HttpError(400, 'Choose a person with an account.')
		transaction(this.db, () => {
			exec(this.db, 'UPDATE boards SET name = ?, archived = ?, owner_id = ?, private = ? WHERE id = ?',
				change.name ?? row.name, Number(change.archived ?? row.archived), ownerId, Number(change.private ?? row.private), id)
			const add = (memberId: string) => exec(this.db, "INSERT OR IGNORE INTO board_people (board_id, member_id) SELECT ?, id FROM members WHERE id = ? AND kind = 'person'", id, memberId)
			if (change.people) {
				exec(this.db, 'DELETE FROM board_people WHERE board_id = ?', id)
				change.people.forEach(add)
			}
			// Whoever gives a board away can still open it, until the new owner decides otherwise.
			if (row.owner_id && ownerId !== row.owner_id) add(row.owner_id)
			exec(this.db, 'DELETE FROM board_people WHERE board_id = ? AND member_id = ?', id, ownerId)
			logEvent(this.db, member.id, ownerId === row.owner_id ? 'board.changed' : 'board.given', id)
		})
		this.send({ type: 'boards' })
		this.open.get(id)!.disconnectOthers((memberId) => this.mayOpen(id, memberId))
	}

	private mayManage = (member: Member, row: Row) => member.role === 'owner' || member.id === row.owner_id

	/** Tells everyone, whichever board they have open. */
	send(message: BoardMessage) {
		for (const board of this.open.values()) board.send(message)
	}

	async close() {
		await Promise.all([...this.open.values()].map((b) => b.close()))
	}
}
