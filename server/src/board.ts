import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BoardMessage } from '@ai-board/shared'
import { NodeSqliteWrapper, SQLiteSyncStorage, TLSocketRoom, TLSyncErrorCloseEventReason } from '@tldraw/sync-core'
import { createTLSchema, type TLRecord, type TLShape } from '@tldraw/tlschema'
import type { WebSocket } from 'ws'
import { Pages } from './pages.ts'

interface Session {
	memberId: string
	loginId: string
}

/** One tldraw document (every item, position and arrow, saved in its own SQLite file) and its Markdown pages. */
export class Board {
	readonly id: string
	readonly room: TLSocketRoom<TLRecord, Session>
	readonly storage: SQLiteSyncStorage<TLRecord>
	readonly pages: Pages
	private readonly db: DatabaseSync

	constructor(dataDir: string, id: string) {
		if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid board id: ${id}`)
		this.id = id
		// The first board had data/pages to itself, and people may have that folder open in an editor.
		this.pages = new Pages(join(dataDir, id === 'main' ? 'pages' : `boards/${id}-pages`), (path, version, by) => this.send({ type: 'page', path, version, by }))
		const dir = join(dataDir, 'boards')
		mkdirSync(dir, { recursive: true, mode: 0o700 })
		this.db = new DatabaseSync(join(dir, `${id}.db`))
		this.db.exec('PRAGMA journal_mode = WAL')
		this.storage = new SQLiteSyncStorage<TLRecord>({ sql: new NodeSqliteWrapper(this.db) })
		this.room = new TLSocketRoom<TLRecord, Session>({
			schema: createTLSchema(),
			storage: this.storage,
			authorizeRecord: {
				// Clients cannot be trusted to say who made an item, so the server records it.
				// Agents may later change only their own items or ones a person selected.
				// tldraw stores the returned record only on create; on update it can just allow or refuse.
				shape: (change) => {
					if (change.type === 'delete') return change.prev
					if (change.type === 'create') return withCreator(change.next, change.session.meta.memberId)
					return change.next.meta.createdBy === change.prev.meta.createdBy ? change.next : null
				},
			},
		})
	}

	connect(socket: WebSocket, clientSessionId: string, session: Session) {
		this.room.handleSocketConnect({
			// Prefixed so that one member cannot take over another member's connection.
			sessionId: `${session.memberId}:${clientSessionId}`,
			socket,
			meta: session,
		})
	}

	disconnectLogin(loginId: string) {
		for (const s of this.room.getSessions()) {
			if (s.meta.loginId === loginId) this.room.closeSession(s.sessionId, TLSyncErrorCloseEventReason.NOT_AUTHENTICATED)
		}
	}

	/** Goes up with every change of the canvas. */
	get version() {
		return this.storage.getClock()
	}

	/** Ends the live connections of everyone who may no longer open this board. */
	disconnectOthers(mayOpen: (memberId: string) => boolean) {
		for (const s of this.room.getSessions()) {
			if (!mayOpen(s.meta.memberId)) this.room.closeSession(s.sessionId, TLSyncErrorCloseEventReason.FORBIDDEN)
		}
	}

	send(message: BoardMessage) {
		for (const s of this.room.getSessions()) {
			if (s.isConnected) this.room.sendCustomMessage(s.sessionId, message)
		}
	}

	/** The canvas page an item is on, or null if the item does not exist. */
	pageOf(shapeId: string): string | null {
		let record = this.room.getRecord(shapeId)
		while (record?.typeName === 'shape') record = this.room.getRecord(record.parentId)
		return record?.typeName === 'page' ? record.id : null
	}

	/** The name of a person who is typing in one of these items right now, if any. */
	beingEdited(ids: string[]): string | null {
		// Presence is not in tldraw's public types, but the method is there.
		const room = this.room as unknown as { getPresenceRecords(): Record<string, { userName: string; meta: { editing?: string | null } }> }
		return Object.values(room.getPresenceRecords()).find((p) => p.meta.editing && ids.includes(p.meta.editing))?.userName ?? null
	}

	async close() {
		await this.pages.close()
		if (!this.room.isClosed()) this.room.close()
		this.db.close()
	}
}

function withCreator(shape: TLShape, createdBy: string): TLShape {
	return { ...shape, meta: { ...shape.meta, createdBy } }
}
