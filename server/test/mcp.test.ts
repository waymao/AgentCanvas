import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildApp } from '../src/app.ts'

const HOST = 'board.test'
let dataDir: string
let server: Awaited<ReturnType<typeof buildApp>>
beforeEach(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'ai-board-mcp-'))
	server = await buildApp({ dataDir, webDir: null, host: '127.0.0.1', port: 0, publicUrl: `http://${HOST}`, chromium: '/usr/bin/chromium' })
})
afterEach(async () => {
	await server.app.close()
	rmSync(dataDir, { recursive: true, force: true })
})

async function join_(name: string, role: 'owner' | 'member') {
	const headers = { host: HOST, origin: `http://${HOST}` }
	const res = await server.app.inject({ method: 'POST', url: '/api/invites/accept', headers, payload: { token: server.accounts.createInvite(role, null), name, password: 'correct horse battery' } })
	const cookie = `board_login=${res.cookies[0]!.value}`
	return async (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: object) => (await server.app.inject({ method, url, headers: { ...headers, cookie }, payload })).json()
}
const post = (token: string | null, payload: object, more: object = {}) =>
	server.app.inject({ method: 'POST', url: '/mcp', headers: { host: HOST, accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }), ...more }, payload })
const tools = (token: string) => async (name: string, args: object = {}) => {
	const { result } = (await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json()
	return { text: result.content.at(-1).text as string, error: result.isError as boolean }
}

test('a program connects with a key, and only with one', async () => {
	const ann = await join_('Ann', 'owner')
	const { id, token } = await ann('POST', '/api/keys', { name: 'my-claude' })
	const hello = await post(token, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })
	expect(hello.json()).toMatchObject({ id: 0, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })
	const ready = await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' })
	expect([ready.statusCode, ready.body]).toEqual([202, ''])
	const list = (await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json().result.tools
	expect(list.map((t: { name: string }) => t.name)).toContain('add_items')
	expect((await server.app.inject({ url: '/mcp', headers: { host: HOST, authorization: `Bearer ${token}` } })).statusCode).toBe(405)
	expect((await post(null, {})).statusCode).toBe(401)
	expect((await post('wrong', {})).statusCode).toBe(401)
	expect((await post(token, {}, { origin: 'http://evil.test' })).statusCode).toBe(403)
	expect((await ann('GET', '/api/keys')).keys).toMatchObject([{ id, name: 'my-claude' }])
	expect(JSON.stringify(await ann('GET', '/api/keys'))).not.toContain(token)
	const ben = await join_('Ben', 'member')
	expect((await ben('DELETE', `/api/keys/${id}`)).error).toContain('does not exist')
	await ann('DELETE', `/api/keys/${id}`)
	expect((await post(token, {})).statusCode).toBe(401)
})

test('it reads and changes the board, pages and threads, and takes changes back', async () => {
	const ann = await join_('Ann', 'owner')
	const call = tools((await ann('POST', '/api/keys', { name: 'my-claude' })).token)
	const added = await call('add_items', { items: [{ type: 'note', text: 'Loss 0.31' }] })
	const { id } = JSON.parse(added.text.split('\n')[1]!)
	const read = async () => JSON.parse((await call('read_board', { search: 'loss' })).text)
	expect(await read()).toMatchObject({ id, text: 'Loss 0.31', by: 'my-claude' })
	expect((await call('edit_items', { edits: [{ id, v: 999, text: 'x' }] })).error).toBe(true)
	const { v } = await read()
	expect((await call('edit_items', { edits: [{ id, v, text: 'Loss 0.12' }] })).error).toBe(false)
	expect(await read()).toMatchObject({ text: 'Loss 0.12' })
	expect((await call('undo')).text).toBe('Undone.')
	expect(await read()).toMatchObject({ text: 'Loss 0.31' })

	expect((await call('write_page', { path: 'run.md', text: '# Run\n\nGood.\n', attach_to: id })).text).toContain('linked')
	expect(await read()).toMatchObject({ page: 'run.md' })
	expect((await call('write_page', { path: 'run.md', text: 'over' })).error).toBe(true)
	expect((await call('edit_page', { path: 'run.md', edits: [{ old_text: 'Good.', new_text: 'Bad.' }] })).error).toBe(false)
	expect((await call('read_page', { path: 'run.md' })).text).toContain('Bad.')
	await call('undo')
	expect((await call('read_page', { path: 'run.md' })).text).toContain('Good.')

	expect((await call('comment', { markdown: 'Done', items: [id] })).text).toBe('Posted in thread #1.')
	expect((await call('comment', { markdown: 'More', thread: 1 })).error).toBe(false)
	expect((await call('comment', { markdown: 'Lost' })).error).toBe(true)
	expect((await call('read_thread', { thread: 1 })).text).toBe('### my-claude (AI agent)\nDone\n\n### my-claude (AI agent)\nMore')
	expect((await call('list_threads')).text).toContain('#1 about')
	expect((await call('nothing')).error).toBe(true)
	expect((await call('add_items', { items: [] })).error).toBe(true)
})

test('a key opens only what its owner can open', async () => {
	const ann = await join_('Ann', 'owner')
	const ben = await join_('Ben', 'member')
	const { id: secret } = await ann('POST', '/api/boards', { name: 'Secret', private: true })
	const mine = tools((await ann('POST', '/api/keys', { name: 'ann-claude' })).token)
	const his = tools((await ben('POST', '/api/keys', { name: 'ben-claude' })).token)
	expect((await mine('list_boards')).text).toContain('Secret')
	expect((await mine('read_board')).text).toContain('Say which board')
	expect((await mine('add_items', { board: 'secret', items: [{ type: 'note', text: 'Hidden' }] })).error).toBe(false)
	expect((await his('list_boards')).text).not.toContain('Secret')
	for (const board of [secret, 'Secret']) expect(await his('read_board', { board })).toMatchObject({ error: true, text: expect.not.stringContaining('Hidden') })
	expect((await his('read_board')).error).toBe(false)
})
