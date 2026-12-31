import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Each entry runs once, in order. Append new ones; never edit an old one. */
const MIGRATIONS = [
	`
	CREATE TABLE members (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL UNIQUE COLLATE NOCASE,
		kind TEXT NOT NULL CHECK (kind IN ('person', 'agent')),
		role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
		color TEXT NOT NULL,
		password_hash TEXT,
		created_at INTEGER NOT NULL
	) STRICT;

	CREATE TABLE logins (
		token_hash TEXT PRIMARY KEY,
		member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
		expires_at INTEGER NOT NULL
	) STRICT;

	CREATE TABLE invites (
		token_hash TEXT PRIMARY KEY,
		role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
		created_by TEXT REFERENCES members(id),
		expires_at INTEGER NOT NULL
	) STRICT;

	CREATE TABLE threads (
		id TEXT PRIMARY KEY,
		board_id TEXT NOT NULL,
		page_id TEXT NOT NULL,
		shape_ids TEXT NOT NULL,
		resolved INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		rev INTEGER NOT NULL
	) STRICT;
	CREATE INDEX threads_by_board ON threads(board_id);

	CREATE TABLE comments (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		author_id TEXT NOT NULL REFERENCES members(id),
		body TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX comments_by_thread ON comments(thread_id, created_at);

	-- Append-only record of who did what. Its ids double as thread revisions.
	CREATE TABLE events (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		member_id TEXT REFERENCES members(id),
		type TEXT NOT NULL,
		subject TEXT
	) STRICT;
	`,
	`
	ALTER TABLE threads ADD COLUMN number INTEGER NOT NULL DEFAULT 0;
	UPDATE threads SET number = rowid;
	ALTER TABLE threads ADD COLUMN page_path TEXT;
	ALTER TABLE threads ADD COLUMN quote TEXT;
	ALTER TABLE threads ADD COLUMN session_id TEXT REFERENCES members(id);
	ALTER TABLE threads ADD COLUMN handoffs INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE threads ADD COLUMN diff TEXT;
	ALTER TABLE comments ADD COLUMN run_id TEXT;
	ALTER TABLE comments ADD COLUMN kind TEXT NOT NULL DEFAULT 'comment';

	CREATE TABLE files (
		id TEXT PRIMARY KEY,
		run_id TEXT NOT NULL,
		comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
		name TEXT NOT NULL,
		type TEXT NOT NULL,
		size INTEGER NOT NULL,
		w INTEGER,
		h INTEGER
	) STRICT;

	CREATE TABLE agent_servers (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		cli TEXT NOT NULL,
		owner_id TEXT NOT NULL REFERENCES members(id),
		token_hash TEXT NOT NULL UNIQUE,
		info TEXT NOT NULL DEFAULT '{}',
		created_at INTEGER NOT NULL
	) STRICT;

	-- One CLI session that is a member of the board.
	CREATE TABLE sessions (
		id TEXT PRIMARY KEY REFERENCES members(id),
		server_id TEXT NOT NULL REFERENCES agent_servers(id),
		owner_id TEXT NOT NULL REFERENCES members(id),
		cli_session_id TEXT,
		fork INTEGER NOT NULL DEFAULT 0,
		folder TEXT,
		workspace TEXT,
		level TEXT NOT NULL,
		model TEXT,
		instructions TEXT NOT NULL DEFAULT '',
		shared INTEGER NOT NULL DEFAULT 0,
		paused INTEGER NOT NULL DEFAULT 0,
		removed INTEGER NOT NULL DEFAULT 0,
		origin TEXT NOT NULL,
		created_at INTEGER NOT NULL
	) STRICT;

	CREATE TABLE grants (
		session_id TEXT NOT NULL REFERENCES sessions(id),
		member_id TEXT NOT NULL REFERENCES members(id),
		level TEXT NOT NULL,
		PRIMARY KEY (session_id, member_id)
	) STRICT;

	-- One CLI turn.
	CREATE TABLE runs (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		session_id TEXT NOT NULL REFERENCES sessions(id),
		kind TEXT NOT NULL,
		state TEXT NOT NULL,
		level TEXT NOT NULL,
		requested_by TEXT NOT NULL REFERENCES members(id),
		suggest_only INTEGER NOT NULL DEFAULT 0,
		subject TEXT, -- the job or debate it belongs to
		chain INTEGER NOT NULL DEFAULT 0, -- hand-offs between agents since a person spoke
		attempt INTEGER NOT NULL DEFAULT 1,
		wrote INTEGER NOT NULL DEFAULT 0,
		stop_requested INTEGER NOT NULL DEFAULT 0,
		upto INTEGER NOT NULL DEFAULT 0,
		lease_until INTEGER,
		error TEXT,
		review TEXT NOT NULL DEFAULT 'open',
		created_at INTEGER NOT NULL,
		started_at INTEGER,
		ended_at INTEGER
	) STRICT;
	CREATE INDEX runs_by_thread ON runs(thread_id, created_at);
	CREATE INDEX runs_by_state ON runs(state);

	-- Answers already given to tool calls, so a repeated call changes nothing twice.
	CREATE TABLE run_calls (
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		call_id TEXT NOT NULL,
		result TEXT NOT NULL,
		PRIMARY KEY (run_id, call_id)
	) STRICT;

	-- The first and last state of everything a run changed, for Undo.
	CREATE TABLE changes (
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		kind TEXT NOT NULL CHECK (kind IN ('item', 'page')),
		target TEXT NOT NULL,
		before TEXT,
		after TEXT,
		PRIMARY KEY (run_id, kind, target)
	) STRICT;

	CREATE TABLE suggestions (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		kind TEXT NOT NULL CHECK (kind IN ('item', 'page')),
		target TEXT NOT NULL,
		old_text TEXT NOT NULL,
		new_text TEXT NOT NULL,
		edit TEXT, -- the full item edit, when it is more than text
		reason TEXT NOT NULL,
		state TEXT NOT NULL DEFAULT 'open',
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX suggestions_by_thread ON suggestions(thread_id);

	CREATE TABLE jobs (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		workspace TEXT NOT NULL,
		title TEXT NOT NULL,
		command TEXT NOT NULL,
		gpu INTEGER NOT NULL,
		hours REAL NOT NULL,
		state TEXT NOT NULL,
		stop_requested INTEGER NOT NULL DEFAULT 0,
		exit_code INTEGER,
		commit_id TEXT,
		log TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL,
		started_at INTEGER,
		ended_at INTEGER
	) STRICT;
	CREATE INDEX jobs_by_thread ON jobs(thread_id);

	-- The last comment each session has been shown in each thread.
	CREATE TABLE seen (
		session_id TEXT NOT NULL,
		thread_id TEXT NOT NULL,
		upto INTEGER NOT NULL,
		PRIMARY KEY (session_id, thread_id)
	) STRICT;

	CREATE TABLE debates (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
		question TEXT NOT NULL,
		started_by TEXT NOT NULL REFERENCES members(id),
		participants TEXT NOT NULL,
		summarizer_id TEXT,
		rounds INTEGER NOT NULL,
		stage INTEGER NOT NULL DEFAULT 0,
		state TEXT NOT NULL
	) STRICT;

	CREATE TABLE debate_turns (
		debate_id TEXT NOT NULL REFERENCES debates(id) ON DELETE CASCADE,
		stage INTEGER NOT NULL,
		session_id TEXT NOT NULL,
		run_id TEXT NOT NULL,
		answer TEXT,
		confidence INTEGER,
		new_point INTEGER,
		PRIMARY KEY (debate_id, stage, session_id)
	) STRICT;

	-- Who made each page, because agents may change their own pages directly.
	CREATE TABLE pages (path TEXT PRIMARY KEY, created_by TEXT) STRICT;
	`,
	`
	CREATE TABLE boards (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		created_by TEXT REFERENCES members(id),
		created_at INTEGER NOT NULL,
		archived INTEGER NOT NULL DEFAULT 0
	) STRICT;
	-- The board that was there before there could be more than one.
	INSERT INTO boards (id, name, created_at) VALUES ('main', 'Main board', unixepoch() * 1000);

	CREATE TABLE board_pages (board_id TEXT NOT NULL REFERENCES boards(id), path TEXT NOT NULL, created_by TEXT, PRIMARY KEY (board_id, path)) STRICT;
	INSERT INTO board_pages SELECT 'main', path, created_by FROM pages;
	DROP TABLE pages;
	`,
	`
	-- Was 0 or 1. Now the number of turns agents may start for each other after a person's comment.
	UPDATE threads SET handoffs = 6;
	`,
	`
	ALTER TABLE threads ADD COLUMN quote_context TEXT;
	`,
	`
	ALTER TABLE boards RENAME COLUMN created_by TO owner_id;
	UPDATE boards SET owner_id = (SELECT id FROM members WHERE role = 'owner' AND kind = 'person' ORDER BY created_at LIMIT 1) WHERE owner_id IS NULL;
	ALTER TABLE boards ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
	-- The people besides the owner who can open a private board.
	CREATE TABLE board_people (board_id TEXT NOT NULL REFERENCES boards(id), member_id TEXT NOT NULL REFERENCES members(id), PRIMARY KEY (board_id, member_id)) STRICT;
	`,
	`
	-- Folders that agents let the other agents of their owner read, within one thread.
	CREATE TABLE folder_shares (
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		session_id TEXT NOT NULL REFERENCES sessions(id),
		workspace TEXT NOT NULL,
		PRIMARY KEY (thread_id, session_id)
	) STRICT;
	`,
	`
	-- What agents did in each turn. rev grows with each change, so that viewers fetch only what is new.
	CREATE TABLE run_steps (
		run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
		id TEXT NOT NULL,
		kind TEXT NOT NULL,
		text TEXT NOT NULL,
		input TEXT,
		output TEXT,
		state TEXT NOT NULL,
		started_at INTEGER NOT NULL,
		ended_at INTEGER,
		rev INTEGER NOT NULL,
		PRIMARY KEY (run_id, id)
	) STRICT;
	`,
	`
	-- What agents look at again and again, until it is over.
	CREATE TABLE monitors (
		thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
		session_id TEXT NOT NULL REFERENCES sessions(id),
		minutes INTEGER NOT NULL,
		note TEXT NOT NULL,
		requested_by TEXT NOT NULL REFERENCES members(id),
		level TEXT NOT NULL,
		suggest_only INTEGER NOT NULL,
		next_at INTEGER NOT NULL,
		until INTEGER NOT NULL,
		failures INTEGER NOT NULL DEFAULT 0,
		last_run TEXT,
		last_at INTEGER,
		last_status TEXT,
		PRIMARY KEY (thread_id, session_id)
	) STRICT;
	`,
	`
	-- Keys for people's own programs, which connect over MCP. Each is a member, so its work carries its name.
	CREATE TABLE access_keys (
		id TEXT PRIMARY KEY REFERENCES members(id),
		owner_id TEXT NOT NULL REFERENCES members(id),
		token_hash TEXT NOT NULL UNIQUE,
		created_at INTEGER NOT NULL,
		used_at INTEGER
	) STRICT;
	`,
	`
	-- The agents that belong to a conversation. They are told about each other.
	CREATE TABLE thread_agents (thread_id TEXT NOT NULL REFERENCES threads(id), session_id TEXT NOT NULL REFERENCES sessions(id), PRIMARY KEY (thread_id, session_id)) STRICT;
	INSERT INTO thread_agents SELECT DISTINCT thread_id, session_id FROM runs;
	`,
	`
	-- When a person rewinds a thread, what they removed moves to a hidden thread that points to the one it came from.
	ALTER TABLE threads ADD COLUMN rewound_from TEXT REFERENCES threads(id);
	-- The session may remember comments that are gone. Cleared once it finished a turn after the rewind.
	ALTER TABLE seen ADD COLUMN rewound INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE monitors ADD COLUMN set_at INTEGER NOT NULL DEFAULT 0;
	`,
]

export type Db = DatabaseSync
type Value = string | number | null

export const one = <T>(db: Db, sql: string, ...args: Value[]) => db.prepare(sql).get(...args) as T | undefined
export const all = <T>(db: Db, sql: string, ...args: Value[]) => db.prepare(sql).all(...args) as T[]
export const exec = (db: Db, sql: string, ...args: Value[]) => Number(db.prepare(sql).run(...args).changes)

export function openDb(dataDir: string): Db {
	mkdirSync(dataDir, { recursive: true, mode: 0o700 })
	const db = new DatabaseSync(join(dataDir, 'board.db'))
	db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
	const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
	if (user_version > 0 && user_version < MIGRATIONS.length) {
		// An upgrade cannot be undone, so the version before it is kept.
		const dir = join(dataDir, 'backups')
		mkdirSync(dir, { recursive: true, mode: 0o700 })
		db.prepare('VACUUM INTO ?').run(join(dir, `board-v${user_version}-${new Date().toISOString().replace(/[:.]/g, '-')}.db`))
	}
	for (let v = user_version; v < MIGRATIONS.length; v++) {
		transaction(db, () => {
			db.exec(MIGRATIONS[v]!)
			db.exec(`PRAGMA user_version = ${v + 1}`)
		})
	}
	return db
}

export function transaction<T>(db: Db, fn: () => T): T {
	db.exec('BEGIN IMMEDIATE')
	try {
		const result = fn()
		db.exec('COMMIT')
		return result
	} catch (e) {
		db.exec('ROLLBACK')
		throw e
	}
}

/** Returns the event id, which callers use as the new revision of what changed. */
export function logEvent(db: Db, memberId: string | null, type: string, subject: string | null) {
	const { lastInsertRowid } = db
		.prepare('INSERT INTO events (at, member_id, type, subject) VALUES (?, ?, ?, ?)')
		.run(Date.now(), memberId, type, subject)
	return Number(lastInsertRowid)
}
