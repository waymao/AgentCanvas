import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Thread } from '@ai-board/shared'
import { createShapeId, type TLRecord } from '@tldraw/tlschema'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../src/app.ts'

const HOST = 'board.test'
const ORIGIN = `http://${HOST}`
const PASSWORD = 'correct horse battery'
const THREADS = '/api/boards/main/threads'

let dataDir: string
let server: Awaited<ReturnType<typeof buildApp>>

const start = async () => {
	server = await buildApp({ dataDir, webDir: null, host: '127.0.0.1', port: 0, publicUrl: ORIGIN, chromium: '/usr/bin/chromium' })
}

beforeEach(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'ai-board-test-'))
	await start()
})
afterEach(async () => {
	await server.app.close()
	rmSync(dataDir, { recursive: true, force: true })
})

interface Options {
	cookie?: string
	body?: unknown
	origin?: string | null
	type?: string
}

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, { cookie, body, origin = ORIGIN, type }: Options = {}) {
	const res = await server.app.inject({
		method,
		url,
		headers: {
			host: HOST,
			...(origin && { origin }),
			...(cookie && { cookie }),
			...(type && { 'content-type': type }),
		},
		...(body !== undefined && { payload: body as object }),
	})
	const login = res.cookies.find((c) => c.name === 'board_login')
	return { status: res.statusCode, headers: res.headers, res, cookie: login && `board_login=${login.value}`, login }
}

async function join_(name: string, role: 'owner' | 'member' = 'member') {
	const token = server.accounts.createInvite(role, null)
	const r = await call('POST', '/api/invites/accept', { body: { token, name, password: PASSWORD } })
	expect(r.status).toBe(200)
	return { cookie: r.cookie!, id: r.res.json().member.id as string }
}

function addShape(name: string) {
	const { room } = server.boards.get('main')!
	const id = createShapeId(name)
	room.storage.transaction((txn) => {
		txn.set(id, {
			id,
			typeName: 'shape',
			type: 'group',
			x: 0,
			y: 0,
			rotation: 0,
			index: 'a1',
			parentId: 'page:page',
			isLocked: false,
			opacity: 1,
			props: {},
			meta: {},
		} as unknown as TLRecord)
	})
	return id
}

test('everything except signing in needs an account', async () => {
	for (const url of ['/api/me', '/api/members', THREADS, '/api/assets/x']) {
		expect((await call('GET', url)).status, url).toBe(401)
	}
	expect((await call('POST', THREADS, { body: {} })).status).toBe(401)
	expect((await call('GET', '/api/me', { cookie: 'board_login=made-up' })).status).toBe(401)
})

test('an invite works once, and a taken name does not use it up', async () => {
	await join_('Ana')
	const token = server.accounts.createInvite('member', null)
	const accept = (name: string) => call('POST', '/api/invites/accept', { body: { token, name, password: PASSWORD } })
	expect((await accept('ana')).status).toBe(409)
	expect((await accept('Ben')).status).toBe(200)
	expect((await accept('Cy')).status).toBe(410)
})

test('signing in and out', async () => {
	await join_('Ana')
	const login = (password: string, name = 'Ana') => call('POST', '/api/login', { body: { name, password } })
	expect((await login('wrong')).status).toBe(401)
	expect((await login(PASSWORD, 'Nobody')).status).toBe(401)
	const ok = await login(PASSWORD)
	expect(ok.login).toMatchObject({ httpOnly: true, sameSite: 'Lax' })
	expect((await call('GET', '/api/me', { cookie: ok.cookie })).res.json().member).toMatchObject({ name: 'Ana', role: 'member' })
	expect(JSON.stringify((await call('GET', '/api/members', { cookie: ok.cookie })).res.json())).not.toContain('hash')
	await call('POST', '/api/logout', { cookie: ok.cookie })
	expect((await call('GET', '/api/me', { cookie: ok.cookie })).status).toBe(401)
})

test('password guessing is slowed down', async () => {
	const statuses = []
	for (let i = 0; i < 11; i++) statuses.push((await call('POST', '/api/login', { body: { name: 'x', password: 'y' } })).status)
	expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true)
	expect(statuses[10]).toBe(429)
})

test('only an owner can invite', async () => {
	const owner = await join_('Ana', 'owner')
	const member = await join_('Ben')
	expect((await call('POST', '/api/invites', { cookie: owner.cookie })).status).toBe(200)
	expect((await call('POST', '/api/invites', { cookie: member.cookie })).status).toBe(403)
})

test('requests from other sites are refused', async () => {
	const { cookie } = await join_('Ana', 'owner')
	expect((await call('POST', '/api/invites', { cookie, origin: 'https://evil.test' })).status).toBe(403)
	expect((await call('POST', '/api/invites', { cookie, origin: null })).status).toBe(403)
})

test('threads: start, reply, resolve, and survive a restart', async () => {
	const ana = await join_('Ana')
	const ben = await join_('Ben')
	const shape = addShape('one')
	const created = await call('POST', THREADS, { cookie: ana.cookie, body: { shapeIds: [shape], body: ' Is this right? ' } })
	expect(created.status).toBe(200)
	const thread = created.res.json().thread as Thread
	expect(thread).toMatchObject({ pageId: 'page:page', shapeIds: [shape], resolved: false })
	expect(thread.comments[0]).toMatchObject({ body: 'Is this right?', author: { name: 'Ana' } })

	const url = `${THREADS}/${thread.id}`
	const replied = (await call('POST', `${url}/comments`, { cookie: ben.cookie, body: { body: 'Yes' } })).res.json().thread as Thread
	expect(replied.comments.map((c) => [c.author.name, c.body])).toEqual([['Ana', 'Is this right?'], ['Ben', 'Yes']])
	const resolved = (await call('PATCH', url, { cookie: ben.cookie, body: { resolved: true } })).res.json().thread as Thread
	expect(resolved.resolved).toBe(true)
	expect(thread.rev < replied.rev && replied.rev < resolved.rev).toBe(true)

	await server.app.close()
	await start()
	expect((await call('GET', THREADS, { cookie: ana.cookie })).res.json().threads).toEqual([resolved])
	expect(server.boards.get('main')!.pageOf(shape)).toBe('page:page')
})

test('bad thread requests are refused', async () => {
	const { cookie } = await join_('Ana')
	const shape = addShape('one')
	const post = async (body: unknown) => (await call('POST', THREADS, { cookie, body })).status
	expect(await post({ shapeIds: [shape], body: '   ' })).toBe(400)
	expect(await post({ shapeIds: [], body: 'x' })).toBe(400)
	expect(await post({ shapeIds: ['page:page'], body: 'x' })).toBe(400)
	expect(await post({ shapeIds: [shape, 'shape:gone'], body: 'x' })).toBe(409)
	expect((await call('POST', `${THREADS}/nope/comments`, { cookie, body: { body: 'x' } })).status).toBe(404)
	expect((await call('GET', '/api/boards/other/threads', { cookie })).status).toBe(404)
})

test('uploads: images only, served so they cannot run scripts', async () => {
	const { cookie } = await join_('Ana')
	const upload = (type: string, body: Buffer) => call('POST', '/api/assets', { cookie, type, body })
	const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
	const saved = await upload('image/svg+xml', svg)
	expect(saved.status).toBe(200)
	const got = await call('GET', `/api/assets/${saved.res.json().id}`, { cookie })
	expect(got.res.rawPayload.equals(svg)).toBe(true)
	expect(got.headers['content-security-policy']).toContain("default-src 'none'")
	expect(got.headers['x-content-type-options']).toBe('nosniff')
	expect((await upload('text/html', svg)).status).toBe(415)
	expect((await upload('image/x-unknown', svg)).status).toBe(415)
	expect((await call('GET', '/api/assets/..%2Fboard.db', { cookie })).status).toBe(404)
	expect((await call('GET', `/api/assets/${saved.res.json().id}`)).status).toBe(401)
})

test('the canvas connection needs a sign-in from the same site, and ends at sign-out', async () => {
	const { cookie } = await join_('Ana')
	await server.app.listen({ host: '127.0.0.1', port: 0 })
	const { port } = server.app.server.address() as { port: number }
	const host = `127.0.0.1:${port}`
	const open = (headers: Record<string, string>) =>
		new Promise<{ ws?: WebSocket; status?: number }>((resolve, reject) => {
			const ws = new WebSocket(`ws://${host}/api/boards/main/sync?sessionId=s1`, { headers })
			ws.on('open', () => resolve({ ws }))
			ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode }))
			ws.on('error', reject)
		})
	expect((await open({ origin: `http://${host}` })).status).toBe(401)
	expect((await open({ cookie, origin: 'https://evil.test' })).status).toBe(403)
	expect((await open({ cookie })).status).toBe(403)

	const { ws } = await open({ cookie, origin: `http://${host}` })
	await expect.poll(() => server.boards.get('main')!.room.getNumActiveSessions()).toBe(1)
	const closed = new Promise((resolve) => ws!.on('close', resolve))
	await fetch(`http://${host}/api/logout`, { method: 'POST', headers: { cookie, origin: `http://${host}` } })
	await closed
})
