import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Member, MemberRole } from '@ai-board/shared'
import { type Db, logEvent, transaction } from './db.ts'
import { HttpError } from './errors.ts'

const DAY = 24 * 60 * 60 * 1000
export const LOGIN_TTL = 30 * DAY
const INVITE_TTL = 7 * DAY
export const COLORS = ['#2f6fde', '#c2410c', '#15803d', '#9333ea', '#be185d', '#0e7490', '#a16207', '#4f46e5']

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
export const newToken = () => randomBytes(32).toString('base64url')

async function hashPassword(password: string) {
	const salt = randomBytes(16)
	const key = await scryptAsync(password, salt, 32)
	return `${salt.toString('hex')}:${key.toString('hex')}`
}

async function passwordMatches(password: string, stored: string) {
	const [salt = '', key = ''] = stored.split(':')
	const expected = Buffer.from(key, 'hex')
	const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 32)
	return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// Compared against when the name is unknown, so both cases take the same time.
const dummyHash = hashPassword(newToken())

const MEMBER_COLUMNS = 'members.id, members.name, members.color, members.kind, members.role'

export class Accounts {
	private readonly db: Db
	constructor(db: Db) {
		this.db = db
	}

	hasMembers() {
		return this.db.prepare('SELECT 1 FROM members LIMIT 1').get() !== undefined
	}

	list() {
		return this.db.prepare(`SELECT ${MEMBER_COLUMNS} FROM members ORDER BY created_at`).all() as unknown as Member[]
	}

	createInvite(role: MemberRole, createdBy: string | null) {
		const token = newToken()
		this.db
			.prepare('INSERT INTO invites (token_hash, role, created_by, expires_at) VALUES (?, ?, ?, ?)')
			.run(hashToken(token), role, createdBy, Date.now() + INVITE_TTL)
		logEvent(this.db, createdBy, 'invite.created', role)
		return token
	}

	/** Turns a single-use invite into an account. */
	async acceptInvite(token: string, name: string, password: string): Promise<Member> {
		const passwordHash = await hashPassword(password)
		return transaction(this.db, () => {
			const invite = this.db
				.prepare('DELETE FROM invites WHERE token_hash = ? AND expires_at > ? RETURNING role')
				.get(hashToken(token), Date.now()) as { role: MemberRole } | undefined
			if (!invite) throw new HttpError(410, 'This invite link has expired or was already used. Ask for a new one.')
			if (this.db.prepare('SELECT 1 FROM members WHERE name = ?').get(name)) {
				throw new HttpError(409, 'That name is taken. Choose another.')
			}
			const { n } = this.db.prepare('SELECT count(*) AS n FROM members').get() as { n: number }
			const member: Member = {
				id: randomUUID(),
				name,
				kind: 'person',
				role: invite.role,
				color: COLORS[n % COLORS.length]!,
			}
			this.db
				.prepare('INSERT INTO members (id, name, kind, role, color, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
				.run(member.id, member.name, member.kind, member.role, member.color, passwordHash, Date.now())
			// The first board is there before the first account.
			if (member.role === 'owner') this.db.prepare('UPDATE boards SET owner_id = ? WHERE owner_id IS NULL').run(member.id)
			logEvent(this.db, member.id, 'member.joined', member.id)
			return member
		})
	}

	async checkPassword(name: string, password: string): Promise<Member> {
		const row = this.db
			.prepare(`SELECT ${MEMBER_COLUMNS}, password_hash FROM members WHERE name = ? AND password_hash IS NOT NULL`)
			.get(name) as (Member & { password_hash: string }) | undefined
		const ok = await passwordMatches(password, row?.password_hash ?? (await dummyHash))
		if (!row || !ok) throw new HttpError(401, 'That name and password do not match.')
		const { password_hash: _, ...member } = row
		return member
	}

	/** Returns the secret for the cookie; only its hash is stored. */
	startLogin(memberId: string) {
		const token = newToken()
		this.db.prepare('DELETE FROM logins WHERE expires_at <= ?').run(Date.now())
		this.db
			.prepare('INSERT INTO logins (token_hash, member_id, expires_at) VALUES (?, ?, ?)')
			.run(hashToken(token), memberId, Date.now() + LOGIN_TTL)
		return token
	}

	/** `loginId` identifies this one sign-in without revealing its secret. */
	findLogin(token: string): { member: Member; loginId: string } | null {
		const loginId = hashToken(token)
		const member = this.db
			.prepare(
				`SELECT ${MEMBER_COLUMNS} FROM logins JOIN members ON members.id = logins.member_id
				 WHERE logins.token_hash = ? AND logins.expires_at > ?`
			)
			.get(loginId, Date.now()) as Member | undefined
		return member ? { member: { ...member }, loginId } : null
	}

	endLogin(loginId: string) {
		this.db.prepare('DELETE FROM logins WHERE token_hash = ?').run(loginId)
	}
}
