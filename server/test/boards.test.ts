import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BoardView, Thread, Work } from '@ai-board/shared'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildApp } from '../src/app.ts'
import { Canvas } from '../src/canvas.ts'
import { textOf } from '../src/geometry.ts'

let dataDir: string
let server: Awaited<ReturnType<typeof buildApp>>
const start = async () => {
	server = await buildApp({ dataDir, webDir: null, host: '127.0.0.1', port: 0, publicUrl: 'http://board.test', chromium: '/usr/bin/chromium' })
}
beforeEach(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'ai-board-boards-'))
	await start()
})
afterEach(async () => {
	await server.app.close()
	rmSync(dataDir, { recursive: true, force: true })
})

async function join_(name: string, role: 'owner' | 'member') {
	const headers = { host: 'board.test', origin: 'http://board.test' }
	const res = await server.app.inject({ method: 'POST', url: '/api/invites/accept', headers, payload: { token: server.accounts.createInvite(role, null), name, password: 'correct horse battery' } })
	const cookie = `board_login=${res.cookies[0]!.value}`
	const id = res.json().member.id as string
	return {
		id,
		async call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: object) {
			const r = await server.app.inject({ method, url: `/api${url}`, headers: { ...headers, cookie }, payload })
			return { status: r.statusCode, ...r.json() }
		},
	}
}
const texts = (board: string) => new Canvas(server.boards.get(board)!).shapes().map(textOf)
const note = (board: string, text: string, by: string) =>
	new Canvas(server.boards.get(board)!).add([{ type: 'note', text }], by, [], () => { throw new Error('no files') }).created[0]!.id

test('boards have their own items, threads and pages, and agents reach only the board that called them', async () => {
	const ann = await join_('Ann', 'owner')
	const { id: two } = await ann.call('POST', '/boards', { name: '  Paper: Ideas! ' })
	expect(two).toBe('paper-ideas')
	expect((await ann.call('POST', '/boards', { name: 'Paper ideas' })).id).toMatch(/^paper-ideas-[0-9a-f]{4}$/)
	expect((await ann.call('POST', '/boards', { name: '论文' })).id).toBe('board')
	expect((await ann.call('POST', '/boards', { name: ' ' })).status).toBe(400)

	const here = { main: note('main', 'Secret of main', ann.id), [two]: note(two, 'Idea', ann.id) }
	for (const b of ['main', two]) expect((await ann.call('PUT', `/boards/${b}/page`, { path: 'plan.md', text: `Plan of ${b}\n`, version: null })).status).toBe(200)
	expect((await ann.call('GET', `/boards/${two}/page?path=plan.md`)).page.text).toBe(`Plan of ${two}\n`)
	expect((await ann.call('POST', `/boards/${two}/threads`, { shapeIds: [here.main], body: 'hi' })).status).toBe(409)

	const { id: serverId, token } = await ann.call('POST', '/agent-servers', { name: 'desk', cli: 'fake' })
	await ann.call('POST', '/sessions', { serverId, name: 'helper' })
	const post = async (url: string, payload: object) => (await server.app.inject({ method: 'POST', url: `/agent${url}`, headers: { authorization: `Bearer ${token}` }, payload })).json()
	const { thread } = (await ann.call('POST', `/boards/${two}/threads`, { shapeIds: [here[two]], body: '@helper look' })) as { thread: Thread }
	const { work } = (await post('/claim', { version: '1', problem: null, running: [], workspaces: [], hasRoom: true, waitMs: 0 })) as { work: Extract<Work, { type: 'run' }> }
	expect(work.run.prompt).toContain('"Paper: Ideas!"')
	let n = 0
	const tool = (name: string, args: object) => post(`/runs/${work.run.id}/tools/${name}`, { callId: `c${++n}`, args })
	expect((await tool('read_board', { area: 'all' })).text).not.toContain('Secret of main')
	expect((await tool('read_board', { ids: [here.main] })).text).toBe('Nothing found.')
	expect((await tool('read_page', { path: 'plan.md' })).text).toContain(`Plan of ${two}`)
	await tool('add_items', { items: [{ type: 'note', text: 'From the agent' }] })
	await tool('write_page', { path: 'agent.md', text: 'By the agent\n' })
	await post(`/runs/${work.run.id}/complete`, { outcome: 'done', final: 'ok' })
	expect(texts(two)).toContain('From the agent')
	expect(texts('main')).toEqual(['Secret of main'])
	expect((await ann.call('GET', '/boards/main/page?path=agent.md')).status).toBe(404)
	expect((await ann.call('GET', '/boards/main/threads')).threads).toEqual([])
	expect((await ann.call('GET', `/boards/main/threads`)).threads).toHaveLength(0)
	expect((await ann.call('POST', `/boards/main/threads/${thread.id}/comments`, { body: 'x' })).status).toBe(404)

	// Undo finds the right board, also after a restart.
	await server.app.close()
	await start()
	expect(texts(two)).toContain('From the agent')
	expect(await ann.call('POST', `/runs/${work.run.id}`, { action: 'undo' })).toMatchObject({ status: 200, skipped: 0 })
	expect(texts(two)).toEqual(['Idea'])
	expect((await ann.call('GET', `/boards/${two}/page?path=agent.md`)).status).toBe(404)
})

test('renaming and archiving', async () => {
	const ann = await join_('Ann', 'owner')
	const bob = await join_('Bob', 'member')
	const names = async () => (await ann.call('GET', '/boards')).boards.map((b: BoardView) => `${b.name}${b.archived ? ' (archived)' : ''}`)
	expect((await ann.call('PATCH', '/boards/main', { archived: true })).status).toBe(409)
	const { id } = await bob.call('POST', '/boards', { name: 'Bobs' })
	expect((await bob.call('PATCH', '/boards/main', { name: 'Mine' })).status).toBe(403)
	expect((await bob.call('PATCH', `/boards/${id}`, { name: 'Bob’s board' })).status).toBe(200)

	// Archiving stops waiting agents on that board only.
	const { id: serverId } = await ann.call('POST', '/agent-servers', { name: 'desk', cli: 'fake' })
	await ann.call('POST', '/sessions', { serverId, name: 'helper' })
	const ask = async (b: string) => (await ann.call('POST', `/boards/${b}/threads`, { shapeIds: [note(b, 'A', ann.id)], body: '@helper hi' })).thread as Thread
	const [stopped, waiting] = [await ask(id), await ask('main')]
	expect((await bob.call('PATCH', `/boards/${id}`, { archived: true })).status).toBe(200)
	expect(server.runs.threads.get(id, stopped.id).runs[0]!.state).toBe('cancelled')
	expect(server.runs.threads.get('main', waiting.id).runs[0]!.state).toBe('queued')
	expect(await names()).toEqual(['Main board', 'Bob’s board (archived)'])
	expect((await ann.call('GET', `/boards/${id}/threads`)).status).toBe(409)
	await bob.call('PATCH', `/boards/${id}`, { archived: false })
	expect((await ann.call('GET', `/boards/${id}/threads`)).threads).toHaveLength(1)
	expect((await ann.call('GET', '/boards/nope/threads')).status).toBe(404)
})

test('private boards are closed to everyone the owner did not choose, and owners can give a board away', async () => {
	const ann = await join_('Ann', 'owner')
	const bob = await join_('Bob', 'member')
	const cat = await join_('Cat', 'member')
	const seen = async (who: typeof ann) => ((await who.call('GET', '/boards')).boards as BoardView[]).map((b) => `${b.name}: ${b.owner?.name}${b.private ? ', private' : ''}${b.canOpen ? '' : ', closed'}${b.yours ? ', manages' : ''}`)
	expect(await seen(bob)).toEqual(['Main board: Ann'])
	const { id } = await bob.call('POST', '/boards', { name: 'Secret', private: true })
	expect(await seen(bob)).toContain('Secret: Bob, private, manages')
	expect(await seen(ann)).toContain('Secret: Bob, private, closed, manages')
	expect(await seen(cat)).toEqual(['Main board: Ann'])

	// Bob's agent waits for him on a thread there. Every address of that board is closed to the others.
	const connect = async (who: typeof ann, name: string) => {
		const { id: serverId } = await who.call('POST', '/agent-servers', { name, cli: 'fake' })
		const session = (await who.call('POST', '/sessions', { serverId, name })).id as string
		await who.call('PATCH', `/sessions/${session}`, { shared: true })
	}
	await connect(bob, 'bobot')
	await connect(cat, 'catbot')
	const item = note(id, 'Plan', bob.id)
	await bob.call('PUT', `/boards/${id}/page`, { path: 'plan.md', text: 'x\n', version: null })
	const { thread } = (await bob.call('POST', `/boards/${id}/threads`, { shapeIds: [item], body: '@bobot look' })) as { thread: Thread }
	const run = thread.runs[0]!.id
	const attempts = (who: typeof ann) => Promise.all([
		who.call('GET', `/boards/${id}/preview`), who.call('GET', `/boards/${id}/threads`), who.call('GET', `/boards/${id}/pages`), who.call('GET', `/boards/${id}/page?path=plan.md`), who.call('GET', `/boards/${id}/page/history?path=plan.md`),
		who.call('PUT', `/boards/${id}/page`, { path: 'new.md', text: 'x', version: null }), who.call('POST', `/boards/${id}/threads`, { shapeIds: [item], body: 'hi' }),
		who.call('POST', `/boards/${id}/threads/${thread.id}/comments`, { body: 'hi' }), who.call('PATCH', `/boards/${id}/threads/${thread.id}`, { resolved: true }),
		who.call('POST', `/threads/${thread.id}/stop`), ...['stop', 'retry', 'keep', 'undo'].map((action) => who.call('POST', `/runs/${run}`, { action })),
	]).then((all) => [...new Set(all.map((r) => r.status))])
	expect(await attempts(cat)).toEqual([404])
	expect(await attempts(ann)).toEqual([403])
	expect((await cat.call('PATCH', `/boards/${id}`, { name: 'x' })).status).toBe(404)
	expect(server.runs.threads.get(id, thread.id).runs[0]!.state).toBe('queued')

	// An agent runs on its owner's machine, so its owner must be let in first.
	const ask = (who: typeof ann, name: string) => who.call('POST', `/boards/${id}/threads`, { shapeIds: [item], body: `@${name} hi` })
	const refused = await ask(bob, 'catbot')
	expect([refused.status, refused.error]).toEqual([403, expect.stringContaining('belongs to Cat')])
	expect((await bob.call('PATCH', `/boards/${id}`, { people: [cat.id, 'nobody'] })).status).toBe(200)
	expect((await bob.call('GET', '/boards')).boards.at(-1).people).toEqual([cat.id])
	expect((await cat.call('GET', '/boards')).boards.at(-1).people).toEqual([])
	const waiting = (await ask(bob, 'catbot')).thread as Thread
	expect((await cat.call('GET', `/boards/${id}/threads`)).threads).toHaveLength(2)

	// The administrator can take care of a board, but not quietly look into it.
	expect((await ann.call('PATCH', `/boards/${id}`, { private: false })).status).toBe(403)
	expect((await ann.call('PATCH', `/boards/${id}`, { people: [ann.id] })).status).toBe(403)
	expect((await cat.call('PATCH', `/boards/${id}`, { people: [] })).status).toBe(403)
	expect((await ann.call('PATCH', `/boards/${id}`, { name: 'Plans' })).status).toBe(200)

	// Closing the board to Cat stops her agent there, but not Bob's.
	await bob.call('PATCH', `/boards/${id}`, { people: [] })
	expect(server.runs.threads.get(id, waiting.id).runs[0]!.state).toBe('cancelled')
	expect(server.runs.threads.get(id, thread.id).runs[0]!.state).toBe('queued')
	expect((await bob.call('POST', `/runs/${waiting.runs[0]!.id}`, { action: 'retry' })).status).toBe(403)

	// Bob gives it to Cat and can still open it, until she decides otherwise.
	expect((await bob.call('PATCH', `/boards/${id}`, { ownerId: server.agents.rows()[0]!.id })).status).toBe(400)
	expect((await bob.call('PATCH', `/boards/${id}`, { ownerId: cat.id })).status).toBe(200)
	expect(await seen(bob)).toContain('Plans: Cat, private')
	expect((await bob.call('PATCH', `/boards/${id}`, { name: 'Mine' })).status).toBe(403)
	await cat.call('PATCH', `/boards/${id}`, { people: [] })
	expect(await seen(bob)).toEqual(['Main board: Ann'])
	expect(server.runs.threads.get(id, thread.id).runs[0]!.state).toBe('cancelled')

	// The administrator can take a board over, which its owner sees.
	expect((await ann.call('PATCH', `/boards/${id}`, { ownerId: ann.id })).status).toBe(200)
	expect((await ann.call('GET', `/boards/${id}/threads`)).status).toBe(200)
	expect(await seen(cat)).toContain('Plans: Ann, private')
	expect((await cat.call('PATCH', `/boards/${id}`, { ownerId: cat.id })).status).toBe(403)
})
