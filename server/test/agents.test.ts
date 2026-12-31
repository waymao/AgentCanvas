import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionView, Thread, ToolResult, Work } from '@ai-board/shared'
import { createShapeId, type TLShape, toRichText } from '@tldraw/tlschema'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { buildApp } from '../src/app.ts'
import { Canvas } from '../src/canvas.ts'
import { Geometry, overlaps, textOf } from '../src/geometry.ts'

const HOST = 'board.test'
const PASSWORD = 'correct horse battery'
const LEASE = 600

let dataDir: string
let server: Awaited<ReturnType<typeof buildApp>>
const start = async () => {
	server = await buildApp({ dataDir, webDir: null, host: '127.0.0.1', port: 0, publicUrl: `http://${HOST}`, chromium: '/usr/bin/chromium', leaseMs: LEASE })
}

/** A signed-in person. */
class Person {
	readonly id: string
	readonly cookie: string
	constructor(id: string, cookie: string) {
		this.id = id
		this.cookie = cookie
	}
	static async join(name: string, role: 'owner' | 'member' = 'member') {
		const res = await server.app.inject({
			method: 'POST', url: '/api/invites/accept', headers: { host: HOST, origin: `http://${HOST}` },
			payload: { token: server.accounts.createInvite(role, null), name, password: PASSWORD },
		})
		return new Person(res.json().member.id, `board_login=${res.cookies[0]!.value}`)
	}
	async call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) {
		const res = await server.app.inject({ method, url, headers: { host: HOST, origin: `http://${HOST}`, cookie: this.cookie }, payload })
		return { status: res.statusCode, body: res.json() }
	}
	async ok(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) {
		const r = await this.call(method, url, payload)
		expect(r.status, JSON.stringify(r.body)).toBe(200)
		return r.body
	}
	thread = async (id: string): Promise<Thread> => (await this.ok('GET', '/api/boards/main/threads')).threads.find((t: Thread) => t.id === id)
	ask = async (shapeIds: string[], body: string, more: object = {}): Promise<Thread> => (await this.ok('POST', '/api/boards/main/threads', { shapeIds, body, ...more })).thread
	answer = async (threadId: string, body: string): Promise<Thread> => (await this.ok('POST', `/api/boards/main/threads/${threadId}/comments`, { body })).thread
}

/** An agent server, without a CLI. */
class Agent {
	running: string[] = []
	jobs: string[] = []
	calls = 0
	readonly token: string
	constructor(token: string) {
		this.token = token
	}
	static async connect(owner: Person, ...names: string[]) {
		const { id, token } = await owner.ok('POST', '/api/agent-servers', { name: 'desk', cli: 'fake' })
		const agent = new Agent(token)
		await agent.claim()
		const ids: string[] = []
		for (const name of names) ids.push((await owner.ok('POST', '/api/sessions', { serverId: id, name, level: name.startsWith('w') ? 'work' : 'discuss', workspace: 'lab' })).id)
		return { agent, ids, serverId: id }
	}
	async post(url: string, payload: object) {
		const res = await server.app.inject({ method: 'POST', url: `/agent${url}`, headers: { authorization: `Bearer ${this.token}` }, payload })
		return { status: res.statusCode, body: res.json() }
	}
	async claim(): Promise<Extract<Work, { type: 'run' }>['run'] | null> {
		const r = await this.post('/claim', {
			version: '1', problem: null, running: this.running, jobs: this.jobs, hasRoom: true, waitMs: 0,
			workspaces: [{ name: 'lab', git: false, gpu: false, network: false, maxHours: 2 }],
		})
		expect(r.status, JSON.stringify(r.body)).toBe(200)
		if (!r.body.work) return null
		this.running.push(r.body.work.run.id)
		return r.body.work.run
	}
	async tool(runId: string, name: string, args: object, callId = `c${++this.calls}`): Promise<ToolResult> {
		const r = await this.post(`/runs/${runId}/tools/${name}`, { callId, args })
		return r.status === 200 ? r.body : { text: r.body.error, error: true }
	}
	async done(runId: string, more: object = {}) {
		expect((await this.post(`/runs/${runId}/complete`, { outcome: 'done', final: 'Finished.', cliSessionId: 'cli-1', ...more })).status).toBe(200)
		this.running = this.running.filter((r) => r !== runId)
	}
}

let next = 0
function note(text: string, x = 0, y = 0, by = 'person') {
	const id = createShapeId(`n${++next}`)
	const props = { color: 'yellow', labelColor: 'black', size: 's', font: 'sans', fontSizeAdjustment: 1, align: 'middle', verticalAlign: 'middle', growY: 0, url: '', scale: 1, richText: toRichText(text), textLastEditedBy: null }
	put({ id, typeName: 'shape', type: 'note', x, y, rotation: 0, index: `a${next}`, parentId: 'page:page', isLocked: false, opacity: 1, props, meta: { createdBy: by } } as unknown as TLShape)
	return id
}
const board = () => server.boards.get('main')!
const put = (shape: TLShape) => board().storage.transaction((txn) => void txn.set(shape.id, shape))
const shape = (id: string) => new Canvas(board()).shape(id)
const text = (id: string) => textOf(shape(id)!)
const version = (id: string) => new Canvas(board()).versionOf(id)!
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

let ann: Person
beforeEach(async () => {
	next = 0
	dataDir = mkdtempSync(join(tmpdir(), 'ai-board-agents-'))
	await start()
	ann = await Person.join('Ann', 'owner')
})
afterEach(async () => {
	await server.app.close()
	rmSync(dataDir, { recursive: true, force: true })
})

test('a mention reaches the agent, and its reply and memory come back', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const a = note('Try dropout')
	const thread = await ann.ask([a], '@helper what do you think? mail me at x@helper.com')
	expect(thread.runs).toHaveLength(1)
	expect(thread.status).toBe('queued')

	const run = (await agent.claim())!
	expect(run.session.cliSessionId).toBeNull()
	expect(run.prompt).toContain('Try dropout')
	expect(run.prompt).toContain('what do you think?')
	expect(run.tools).not.toContain('start_job')
	expect((await ann.thread(thread.id)).status).toBe('running')
	await agent.post(`/runs/${run.id}/beat`, { progress: ['Reading the board'] })
	expect((await ann.thread(thread.id)).runs[0]!.progress).toEqual(['Reading the board'])
	await agent.tool(run.id, 'reply', { markdown: 'Good idea.' })
	await agent.done(run.id)

	let now = await ann.thread(thread.id)
	expect(now.comments.map((c) => [c.author.name, c.body])).toEqual([['Ann', '@helper what do you think? mail me at x@helper.com'], ['helper', 'Good idea.']])
	expect(now.status).toBe('reported')

	// The next turn resumes the same CLI session and only brings what is new.
	await ann.answer(thread.id, '@helper why?')
	const second = (await agent.claim())!
	expect(second.session.cliSessionId).toBe('cli-1')
	expect(second.prompt).toContain('why?')
	expect(second.prompt).not.toContain('what do you think?')
	await agent.done(second.id, { final: 'Because it regularizes.' })
	now = await ann.thread(thread.id)
	expect(now.comments.at(-1)!.body).toBe('Because it regularizes.') // It never called reply.

	// Text without a mention stays between people.
	await ann.answer(thread.id, 'thanks')
	expect(await agent.claim()).toBeNull()
})

test('a repeated tool call does nothing twice, even at the same moment', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const a = note('Start')
	const thread = await ann.ask([a], '@helper add')
	const run = (await agent.claim())!
	const args = { items: [{ type: 'note', text: 'Once' }] }
	const results = await Promise.all([agent.tool(run.id, 'add_items', args, 'same'), agent.tool(run.id, 'add_items', args, 'same')])
	const later = await agent.tool(run.id, 'add_items', args, 'same')
	expect(results[1]).toEqual(results[0])
	expect(later).toEqual(results[0])
	expect(new Canvas(board()).shapes().filter((s) => textOf(s) === 'Once')).toHaveLength(1)
	await agent.done(run.id)
	await agent.post(`/runs/${run.id}/complete`, { outcome: 'done', final: 'Again' })
	expect((await ann.thread(thread.id)).comments.filter((c) => c.author.name === 'helper')).toHaveLength(1)
})

test('an interrupted turn starts again only if it changed nothing', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const a = note('Start')
	const thread = await ann.ask([a], '@helper look')
	const first = (await agent.claim())!
	await agent.tool(first.id, 'read_board', {})
	agent.running = [] // The agent server restarted.
	const again = (await agent.claim())!
	expect(again.id).toBe(first.id)

	await agent.tool(again.id, 'add_items', { items: [{ type: 'note', text: 'Half done' }] })
	agent.running = []
	expect(await agent.claim()).toBeNull()
	const now = await ann.thread(thread.id)
	expect(now.runs[0]!.state).toBe('interrupted')
	expect(now.status).toBe('failed')
	await ann.ok('POST', `/api/runs/${first.id}`, { action: 'retry' })
	const retried = (await agent.claim())!
	expect(retried.id).not.toBe(first.id)
	expect(retried.prompt).toContain('@helper look')
})

test('a turn that outlives a network failure is neither lost nor run twice', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	await ann.ask([note('Start')], '@helper look')
	const run = (await agent.claim())!
	await wait(LEASE * 1.4) // No heartbeat gets through, so the board gives up on it.
	expect(server.runs.row(run.id).state).toBe('queued')
	expect(await agent.claim()).toBeNull() // The server is back and still has it.
	expect(server.runs.row(run.id).state).toBe('running')
	await agent.tool(run.id, 'reply', { markdown: 'Here.' })
	await agent.done(run.id)
	expect(server.runs.row(run.id).state).toBe('done')
})

test('turns survive a board restart', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const thread = await ann.ask([note('Start')], '@helper look')
	const run = (await agent.claim())!
	await server.app.close()
	await start()
	await agent.tool(run.id, 'reply', { markdown: 'Still here.' })
	await agent.done(run.id)
	expect((await ann.thread(thread.id)).comments.at(-1)!.body).toBe('Still here.')
})

test('Stop ends the rights of a turn at once', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const thread = await ann.ask([note('Start')], '@helper go')
	const run = (await agent.claim())!
	await ann.ok('POST', `/api/threads/${thread.id}/stop`)
	expect((await agent.tool(run.id, 'reply', { markdown: 'Too late' })).error).toBe(true)
	expect((await agent.post(`/runs/${run.id}/beat`, { progress: [] })).body).toEqual({ stop: true })
	await agent.post(`/runs/${run.id}/complete`, { outcome: 'cancelled' })
	const now = await ann.thread(thread.id)
	expect(now.runs[0]!.state).toBe('cancelled')
	expect(now.comments).toHaveLength(1)
})

test('one session does one thing at a time, and different sessions work side by side', async () => {
	const { agent } = await Agent.connect(ann, 'one', 'two')
	await ann.ask([note('A')], '@one first')
	await ann.ask([note('B')], '@one second @two third')
	const [x, y, z] = [await agent.claim(), await agent.claim(), await agent.claim()]
	expect([x!.session.name, y!.session.name, z]).toEqual(['one', 'two', null])
	await agent.done(x!.id)
	expect((await agent.claim())!.prompt).toContain('second')
})

test('new items never cover what is there', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const ids = [note('A', 0, 0), note('B', 240, 0), note('C', 0, 240)]
	await ann.ask(ids, '@helper add many')
	const run = (await agent.claim())!
	const long = 'A longer thought that needs several lines on a sticky note to be readable at all, really.'
	const r = await agent.tool(run.id, 'add_items', {
		items: [
			...Array.from({ length: 12 }, (_, i) => ({ type: 'note', text: i % 3 ? `N${i}` : long, ref: `r${i}` })),
			{ type: 'box', text: 'Box', x: 10, y: 10 },
			{ type: 'frame', text: 'Group', ref: 'f' },
			{ type: 'note', text: 'Inside 1', in: 'f' }, { type: 'note', text: 'Inside 2', in: 'f' }, { type: 'note', text: 'Inside 3', in: 'f' }, { type: 'note', text: 'Inside 4', in: 'f' },
			{ type: 'arrow', from: 'r0', to: ids[0], text: 'supports' },
		],
	})
	expect(r.error, r.text).toBeFalsy()
	const canvas = new Canvas(board())
	const geometry = new Geometry(canvas.all(), (id) => canvas.all().find((x) => x.id === id))
	const solid = canvas.shapes().filter((s) => s.type !== 'arrow')
	for (const [i, a] of solid.entries()) {
		for (const b of solid.slice(i + 1)) {
			if (a.parentId === b.id || b.parentId === a.id) continue
			expect(overlaps(geometry.bounds(a), geometry.bounds(b), 0), `${textOf(a)} covers ${textOf(b)}`).toBe(false)
		}
	}
	expect(canvas.shapes().filter((s) => s.type === 'arrow')).toHaveLength(1)
})

test('agents change what was selected, and only suggest the rest', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const [mine, other] = [note('Selected', 0, 0), note('Not selected', 600, 0)]
	const thread = await ann.ask([mine], '@helper fix the text')
	const run = (await agent.claim())!
	const r = await agent.tool(run.id, 'edit_items', { edits: [{ id: mine, v: version(mine), text: 'Fixed' }, { id: other, v: version(other), text: 'Better', color: 'red' }] })
	expect(r.error, r.text).toBeFalsy()
	expect([text(mine), text(other)]).toEqual(['Fixed', 'Not selected'])

	const [s] = (await ann.thread(thread.id)).suggestions
	expect(s).toMatchObject({ oldText: 'Not selected', newText: 'Better', state: 'open' })
	await ann.ok('POST', `/api/suggestions/${s!.id}`, { action: 'accept' })
	expect(text(other)).toBe('Better')
	expect((shape(other)!.props as { color: string }).color).toBe('red')
	expect((await ann.call('POST', `/api/suggestions/${s!.id}`, { action: 'accept' })).status).toBe(409)

	// A suggestion for text that changed since is not applied.
	await agent.tool(run.id, 'suggest_edit', { id: other, new_text: 'Best', reason: 'shorter' })
	put({ ...shape(other)!, props: { ...shape(other)!.props, richText: toRichText('Ann rewrote it') } } as TLShape)
	const late = (await ann.thread(thread.id)).suggestions.find((x) => x.newText === 'Best')!
	await ann.ok('POST', `/api/suggestions/${late.id}`, { action: 'accept' })
	expect(text(other)).toBe('Ann rewrote it')
	expect((await ann.thread(thread.id)).suggestions.find((x) => x.id === late.id)!.state).toBe('outdated')
})

test('Suggest only turns every change into a suggestion', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const a = note('Mine')
	const thread = await ann.ask([a], '@helper improve', { suggestOnly: true })
	const run = (await agent.claim())!
	await agent.tool(run.id, 'edit_items', { edits: [{ id: a, v: version(a), text: 'Changed' }] })
	expect(text(a)).toBe('Mine')
	expect((await ann.thread(thread.id)).suggestions).toHaveLength(1)
})

test('an edit based on an old version is refused', async () => {
	const { agent } = await Agent.connect(ann, 'one', 'two')
	const a = note('Original')
	await ann.ask([a], '@one @two edit')
	const [x, y] = [(await agent.claim())!, (await agent.claim())!]
	const v = version(a)
	const results = [await agent.tool(x.id, 'edit_items', { edits: [{ id: a, v, text: 'From one' }] }), await agent.tool(y.id, 'edit_items', { edits: [{ id: a, v, text: 'From two' }] })]
	expect(results.map((r) => !!r.error)).toEqual([false, true])
	expect(text(a)).toBe('From one')
	const fresh = await agent.tool(y.id, 'edit_items', { edits: [{ id: a, v: version(a), text: 'From one and two' }] })
	expect(fresh.error).toBeFalsy()
})

test('Undo reverts a whole turn but keeps what people changed since', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const [a, b, gone] = [note('A'), note('B', 300), note('Gone', 600)]
	await ann.ok('PUT', '/api/boards/main/page', { path: 'plan.md', text: '# Plan\nold line\n', version: null, itemId: a })
	const before = [a, b, gone].map((id) => shape(id))
	const thread = await ann.ask([a, b, gone], '@helper rework this')
	const run = (await agent.claim())!
	await agent.tool(run.id, 'edit_items', { edits: [{ id: a, v: version(a), text: 'A1' }] })
	await agent.tool(run.id, 'edit_items', { edits: [{ id: a, v: version(a), text: 'A2', x: 50 }, { id: b, v: version(b), text: 'B1' }, { id: gone, v: version(gone), delete: true }] })
	await agent.tool(run.id, 'add_items', { items: [{ type: 'note', text: 'New', ref: 'n' }, { type: 'arrow', from: 'n', to: a }] })
	expect((await agent.tool(run.id, 'edit_page', { path: 'plan.md', edits: [{ old_text: 'old line', new_text: 'new line' }] })).error).toBeFalsy()
	expect((await agent.tool(run.id, 'write_page', { path: 'extra.md', text: '# Extra\n' })).error).toBeFalsy()
	await agent.done(run.id)
	put({ ...shape(b)!, props: { ...shape(b)!.props, richText: toRichText('Ann was here') } } as TLShape)

	expect((await ann.thread(thread.id)).runs[0]!.changed.pages.sort()).toEqual(['extra.md', 'plan.md'])
	const r = await ann.ok('POST', `/api/runs/${run.id}`, { action: 'undo' })
	expect(r.skipped).toBe(1)
	expect(shape(a)).toEqual(before[0])
	expect(shape(gone)).toEqual(before[2])
	expect(text(b)).toBe('Ann was here')
	expect(new Canvas(board()).shapes()).toHaveLength(3)
	expect((await ann.ok('GET', '/api/boards/main/page?path=plan.md')).page.text).toBe('# Plan\nold line\n')
	expect((await ann.call('GET', '/api/boards/main/page?path=extra.md')).status).toBe(404)
	expect(await ann.ok('POST', `/api/runs/${run.id}`, { action: 'undo' })).toEqual({ undone: 0, skipped: 0 })
})

test('pages: history, conflicts, outside edits and safe paths', async () => {
	const { page } = await ann.ok('PUT', '/api/boards/main/page', { path: 'notes/a.md', text: '# A\none\ntwo\n', version: null })
	const { page: second } = await ann.ok('PUT', '/api/boards/main/page', { path: 'notes/a.md', text: '# A\nONE\ntwo\n', version: page.version })
	const stale = await ann.call('PUT', '/api/boards/main/page', { path: 'notes/a.md', text: 'mine', version: page.version })
	expect(stale.status).toBe(409)
	expect(stale.body.page.version).toBe(second.version)
	const { revisions } = await ann.ok('GET', '/api/boards/main/page/history?path=notes/a.md')
	expect(revisions.map((r: { author: string }) => r.author)).toEqual(['Ann', 'Ann'])
	expect((await ann.ok('GET', `/api/boards/main/page/revision?path=notes/a.md&commit=${revisions[1].commit}`)).text).toBe('# A\none\ntwo\n')

	const versions = async (path: string) => (await ann.ok('GET', `/api/boards/main/page/history?path=${path}`)).revisions.length
	await ann.ok('PUT', '/api/boards/main/page', { path: 'top.md', text: 'one', version: null })
	for (let i = 1; i <= 3; i++) {
		writeFileSync(join(dataDir, 'pages/notes/a.md'), `# A\nfrom vim ${i}\n`)
		writeFileSync(join(dataDir, 'pages/top.md'), `outside ${i}`)
		await expect.poll(() => versions('notes/a.md'), { timeout: 4000 }).toBe(2 + i)
		await expect.poll(() => versions('top.md'), { timeout: 4000 }).toBe(1 + i)
	}
	mkdirSync(join(dataDir, 'pages/new/deep'), { recursive: true })
	writeFileSync(join(dataDir, 'pages/new/deep/b.md'), 'one')
	await expect.poll(() => versions('new/deep/b.md'), { timeout: 4000 }).toBe(1)
	await wait(100)
	writeFileSync(join(dataDir, 'pages/new/deep/b.md'), 'two')
	await expect.poll(() => versions('new/deep/b.md'), { timeout: 4000 }).toBe(2)
	for (const path of ['../x.md', '/etc/x.md', '.git/x.md', 'a/../../x.md', 'x.txt', '-n.md', ':(top)x.md']) {
		expect((await ann.call('PUT', '/api/boards/main/page', { path, text: 'x', version: null })).status, path).toBe(400)
	}
	expect(execFileSync('git', ['-C', join(dataDir, 'pages'), 'status', '--porcelain'], { encoding: 'utf8' })).toBe('')
})

test('two agents edit different passages of one page at the same moment', async () => {
	const { agent } = await Agent.connect(ann, 'one', 'two')
	const a = note('A')
	await ann.ok('PUT', '/api/boards/main/page', { path: 'p.md', text: 'alpha\nbeta\ngamma\n', version: null, itemId: a })
	await ann.ask([a], '@one @two edit')
	const [x, y] = [(await agent.claim())!, (await agent.claim())!]
	const edit = (id: string, old_text: string, new_text: string) => agent.tool(id, 'edit_page', { path: 'p.md', edits: [{ old_text, new_text }] })
	const results = await Promise.all([edit(x.id, 'alpha', 'ALPHA'), edit(y.id, 'gamma', 'GAMMA'), edit(x.id, 'beta', 'BETA-1'), edit(y.id, 'beta', 'BETA-2')])
	expect(readFileSync(join(dataDir, 'pages/p.md'), 'utf8')).toMatch(/^ALPHA\nBETA-[12]\nGAMMA\n$/)
	expect(results.filter((r) => r.error)).toHaveLength(1) // The second edit of the same passage has to read it again.
})

test('sessions belong to their owner', async () => {
	const { agent, ids } = await Agent.connect(ann, 'private', 'worker')
	const bob = await Person.join('Bob')
	const a = note('A')
	expect((await bob.call('POST', '/api/boards/main/threads', { shapeIds: [a], body: '@private hi' })).status).toBe(403)
	expect((await bob.ok('GET', '/api/agents')).sessions).toEqual([])
	expect((await bob.call('PATCH', `/api/sessions/${ids[0]}`, { shared: true })).status).toBe(403)

	// Shared means Discuss, even for a session that may work for its owner.
	await ann.ok('PATCH', `/api/sessions/${ids[1]}`, { shared: true })
	const [seen] = (await bob.ok('GET', '/api/agents')).sessions as SessionView[]
	expect(seen).toMatchObject({ name: 'worker', yourLevel: 'discuss', instructions: '', folder: null })
	await bob.ask([a], '@worker hi')
	const run = (await agent.claim())!
	expect(run.level).toBe('discuss')
	expect(run.tools).not.toContain('start_job')
	await agent.done(run.id)

	// With a Work grant, each request waits for the owner's yes.
	await ann.ok('PATCH', `/api/sessions/${ids[1]}`, { grants: [{ memberId: bob.id, level: 'work' }] })
	const t = await bob.ask([a], '@worker run it')
	expect(t.status).toBe('approval')
	expect(await agent.claim()).toBeNull()
	expect((await bob.call('POST', `/api/runs/${t.runs[0]!.id}`, { action: 'approve' })).status).toBe(403)
	await ann.ok('POST', `/api/runs/${t.runs[0]!.id}`, { action: 'approve' })
	expect((await agent.claim())!.level).toBe('work')
})

test('jobs report back, and one that disappears is not waited for forever', async () => {
	const { agent } = await Agent.connect(ann, 'worker')
	const thread = await ann.ask([note('A')], '@worker train')
	const run = (await agent.claim())!
	const { job } = await agent.tool(run.id, 'start_job', { title: 'Train', command: 'python train.py', hours: 99 })
	expect(job).toMatchObject({ hours: 2, workspace: 'lab' })
	const lost = await agent.tool(run.id, 'start_job', { title: 'Never arrived', command: 'true' })
	agent.jobs = [job!.id]
	await agent.done(run.id)
	expect((await ann.thread(thread.id)).status).toBe('experiment')
	const update = { state: 'running', exitCode: null, commit: 'abc', log: 'epoch 1', startedAt: 1, endedAt: null }
	expect((await agent.post(`/jobs/${job!.id}`, update)).body).toEqual({ stop: false })
	await agent.post(`/jobs/${job!.id}`, { ...update, state: 'done', exitCode: 0, log: 'accuracy 0.9', endedAt: 60_001 })
	const report = (await agent.claim())!
	expect(report.prompt).toContain('accuracy 0.9')
	await agent.done(report.id, { final: 'It reached 0.9.' })
	await agent.post(`/jobs/${job!.id}`, { ...update, state: 'done', exitCode: 0, log: 'accuracy 0.9', endedAt: 60_001 })
	expect(await agent.claim()).toBeNull() // Reported twice, answered once.

	await wait(LEASE)
	const second = (await agent.claim())!
	expect(second.prompt).toContain('Never arrived')
	expect((await ann.thread(thread.id)).jobs.find((j) => j.id === lost.job!.id)!.state).toBe('lost')
})

test('agents ask each other, and always stop', async () => {
	const { agent } = await Agent.connect(ann, 'one', 'two', 'three')
	/** Answers every turn with the worst manners possible: everybody mentions everybody. */
	const talk = async () => {
		const turns: { name: string; prompt: string }[] = []
		for (let run = await agent.claim(); run; run = await agent.claim()) {
			turns.push({ name: run.session.name, prompt: run.prompt })
			expect(turns.length).toBeLessThan(30)
			await agent.tool(run.id, 'reply', { markdown: '@one @two @three go on' })
			await agent.done(run.id)
		}
		return turns
	}
	const off = await ann.ask([note('A')], '@one start', { handoffs: 0 })
	const [alone, ...none] = await talk()
	expect(none).toEqual([])
	expect(alone!.prompt).not.toContain('Other agents')

	const thread = await ann.ask([note('B')], '@one start')
	const turns = await talk()
	expect(turns).toHaveLength(1 + 6)
	// It hears only about agents in this conversation. It could still mention the others, and did.
	expect(turns[0]!.prompt).not.toMatch(/Other agents|@two|@three/)
	expect(turns[1]!.prompt).toContain('- @one (fake)')
	expect(turns[1]!.prompt).toContain('- @three (fake)')
	expect(turns[1]!.prompt).toContain('4 such turns are left')
	expect(turns[1]!.prompt).toContain('@one, another AI agent, asked you')
	expect(turns.at(-1)!.prompt).toContain('Mention no agent')
	const after = await ann.thread(thread.id)
	expect(after.runs[1]).toMatchObject({ agentName: 'two', requestedBy: 'Ann', via: 'one' })
	expect(after.comments.some((c) => c.kind === 'system' && c.body.includes('Reply to let them go on'))).toBe(true)
	expect(after.sessionId).toBe(after.runs[0]!.sessionId) // Replies still start with the agent Ann asked.

	// Agents mentioned together know of each other from the start, and not of the third.
	await ann.ask([note('C')], '@one and @two start', { handoffs: 2 })
	const [first, second] = await talk()
	expect(first!.prompt).toContain('- @two (fake)')
	expect(second!.prompt).toContain('- @one (fake)')
	expect(first!.prompt).not.toContain('@three')

	// A comment by a person gives them the same number again.
	await ann.answer(thread.id, '@two go on')
	expect(await talk()).toHaveLength(1 + 6)
	await ann.ok('PATCH', `/api/boards/main/threads/${thread.id}`, { handoffs: 1 })
	await ann.answer(thread.id, '@two go on')
	expect(await talk()).toHaveLength(1 + 1)
	expect((await ann.thread(off.id)).runs).toHaveLength(1)

	// However often a person says "go on", a thread ends after its turns for the day.
	await ann.ok('PATCH', `/api/boards/main/threads/${thread.id}`, { handoffs: 20 })
	for (;;) {
		const r = await ann.call('POST', `/api/boards/main/threads/${thread.id}/comments`, { body: '@one go on' })
		if (r.status === 429) break
		await talk()
	}
	expect((await ann.thread(thread.id)).runs).toHaveLength(50)
})

test('people choose which agents belong to a conversation', async () => {
	const { agent, ids } = await Agent.connect(ann, 'one', 'two', 'three')
	const bob = await Person.join('Bob')
	const { ids: bobs } = await Agent.connect(bob, 'private')
	const names = (t: Thread) => t.agents.map((a) => a.name)
	const change = async (what: object) => (await ann.ok('PATCH', `/api/boards/main/threads/${thread.id}`, what)).thread as Thread

	// Two is there from the start, but does not begin before somebody mentions it.
	const thread = await ann.ask([note('A')], '@one start', { agents: [ids[1]] })
	expect(names(thread).sort()).toEqual(['one', 'two'])
	const first = (await agent.claim())!
	expect(first.session.name).toBe('one')
	expect(first.prompt).toContain('- @two (fake)')
	expect(first.prompt).not.toContain('@three')
	await agent.done(first.id)
	expect(await agent.claim()).toBeNull()

	expect(names(await change({ addAgent: ids[2] }))).toContain('three')
	expect(names(await change({ addAgent: ids[2] }))).toHaveLength(3)
	expect(names(await change({ removeAgent: ids[1] })).sort()).toEqual(['one', 'three'])
	await ann.answer(thread.id, '@one go on')
	const again = (await agent.claim())!
	expect(again.prompt).toContain('- @three (fake)')
	expect(again.prompt).not.toContain('- @two')
	await agent.done(again.id)

	// A mention brings it back.
	await ann.answer(thread.id, '@two hello')
	expect(names(await ann.thread(thread.id))).toContain('two')

	// Only agents that the person may use can be added.
	expect((await ann.call('PATCH', `/api/boards/main/threads/${thread.id}`, { addAgent: bobs[0] })).status).toBe(403)
	expect((await ann.call('POST', '/api/boards/main/threads', { shapeIds: [note('B')], body: 'hi', agents: [bobs[0]] })).status).toBe(403)
})

test('a person rewinds a thread to one of their comments', async () => {
	const { agent } = await Agent.connect(ann, 'w-one', 'two')
	const bob = await Person.join('Bob')
	const item = note('Start', 0, 0, ann.id)
	const thread = await ann.ask([item], '@w-one first')
	const bodies = async () => (await ann.thread(thread.id)).comments.map((c) => c.body)
	const rewind = (who: Person, commentId: string, body: string, more: object = {}) => who.call('POST', `/api/boards/main/threads/${thread.id}/rewind`, { commentId, body, ...more })
	const one = (await agent.claim())!
	await agent.tool(one.id, 'reply', { markdown: 'Answer one' })
	await agent.done(one.id)

	// The second question changes an item twice, starts an experiment and monitoring, and asks another agent.
	const asked = await ann.answer(thread.id, '@w-one second')
	const target = asked.comments.at(-1)!.id
	const two = (await agent.claim())!
	expect(two.prompt).not.toContain('rewound')
	await agent.tool(two.id, 'edit_items', { edits: [{ id: item, v: version(item), text: 'Changed' }] })
	const { job } = await agent.tool(two.id, 'start_job', { title: 'Train', command: 'true' })
	await agent.tool(two.id, 'monitor', { every_minutes: 10, note: 'the run' })
	await agent.tool(two.id, 'write_page', { path: 'result.md', text: 'Old result' })
	await agent.tool(two.id, 'reply', { markdown: '@two what do you think?' })
	await agent.done(two.id)
	await ann.answer(thread.id, '@w-one third')
	await bob.answer(thread.id, 'I agree')
	const busy = (await agent.claim())!
	agent.jobs = [job!.id]
	expect(text(item)).toBe('Changed')

	expect((await rewind(bob, target, 'mine now')).status).toBe(403)
	expect((await rewind(ann, asked.comments[1]!.id, 'not mine')).status).toBe(403)
	expect((await rewind(ann, target, '@w-one better question')).body).toMatchObject({ skipped: 0 })
	expect(await bodies()).toEqual(['@w-one first', 'Answer one', '@w-one better question'])
	const after = await ann.thread(thread.id)
	expect(after).toMatchObject({ number: thread.number, jobs: [], monitors: [], suggestions: [] })
	expect(after.runs.map((r) => r.state)).toEqual(['done', 'queued'])
	expect(text(item)).toBe('Start')
	expect((await ann.ok('GET', '/api/boards/main/pages')).pages).toEqual([])
	expect((await ann.ok('GET', '/api/boards/main/threads')).threads).toHaveLength(1)
	expect((await ann.ok('GET', '/api/boards')).boards[0].openThreads).toBe(1)

	// What was still going on is told to stop, and cannot come back into the thread.
	expect((await agent.tool(busy.id, 'reply', { markdown: 'Too late' })).error).toBe(true)
	const ended = { state: 'done', exitCode: 0, commit: null, log: 'ok', startedAt: 1, endedAt: 2 }
	expect((await agent.post(`/jobs/${job!.id}`, { ...ended, state: 'running', endedAt: null })).body).toEqual({ stop: true })
	await agent.post(`/jobs/${job!.id}`, ended)
	agent.jobs = []
	await agent.done(busy.id)

	// The agent gets the whole thread as it is now, and is told that its memory is out of date. Once.
	const again = (await agent.claim())!
	expect(again.session.name).toBe(busy.session.name === 'two' ? 'w-one' : again.session.name)
	expect(again.prompt).toContain('This thread was rewound')
	expect(again.prompt).toContain('Answer one')
	expect(again.prompt).toContain('better question')
	expect(again.prompt).not.toMatch(/second|third|I agree/)
	await agent.tool(again.id, 'reply', { markdown: 'Better answer' })
	await agent.done(again.id)
	expect(await agent.claim()).toBeNull()
	await ann.answer(thread.id, '@w-one more')
	const more = (await agent.claim())!
	expect(more.prompt).not.toMatch(/rewound|better question/)
	await agent.tool(more.id, 'edit_items', { edits: [{ id: item, v: version(item), text: 'Kept' }] })
	await agent.done(more.id)

	// Back to the very first comment, without undoing.
	expect((await rewind(ann, after.comments[0]!.id, 'Just a remark', { undo: false })).status).toBe(200)
	expect(await bodies()).toEqual(['Just a remark'])
	expect(text(item)).toBe('Kept')
	expect(await agent.claim()).toBeNull()
	expect((await rewind(ann, after.comments[0]!.id, 'Again')).status).toBe(404)
})

test('a rewind leaves alone what somebody edited since, and debates', async () => {
	const { agent, ids } = await Agent.connect(ann, 'one', 'two')
	const item = note('Start', 0, 0, ann.id)
	const thread = await ann.ask([item], '@one go')
	const run = (await agent.claim())!
	await agent.tool(run.id, 'edit_items', { edits: [{ id: item, v: version(item), text: 'By agent' }] })
	await agent.done(run.id)
	put({ ...shape(item)!, props: { ...shape(item)!.props, richText: toRichText('By a person') } } as TLShape)
	const r = await ann.ok('POST', `/api/boards/main/threads/${thread.id}/rewind`, { commentId: thread.comments[0]!.id, body: 'x' })
	expect(r.skipped).toBe(1)
	expect(text(item)).toBe('By a person')

	const { thread: debate } = await ann.ok('POST', '/api/boards/main/debates', { shapeIds: [item], question: 'Which?', sessionIds: ids })
	expect((await ann.call('POST', `/api/boards/main/threads/${debate.id}/rewind`, { commentId: debate.comments[0].id, body: 'x' })).status).toBe(409)
})

test('agents open the files of their thread, and share folders only among the agents of one owner', async () => {
	const { agent, ids } = await Agent.connect(ann, 'w-one', 'w-two', 'talker')
	const bob = await Person.join('Bob')
	const other = await Agent.connect(bob, 'w-bob')
	await bob.ok('PATCH', `/api/sessions/${other.ids[0]}`, { shared: true })
	const thread = await ann.ask([note('A')], '@w-one start')
	const url = (runId: string, rest: string) => `/runs/${runId}/${rest}`
	const get = async (from: Agent, path: string) => server.app.inject({ url: `/agent${path}`, headers: { authorization: `Bearer ${from.token}` } })

	const one = (await agent.claim())!
	expect(one.shared).toEqual([])
	const sent = await server.app.inject({ method: 'POST', url: `/agent/runs/${one.id}/files?name=report.md`, headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('# Report') })
	const file = sent.json().id as string
	const said = (await agent.post(url(one.id, 'share'), {})).body.text as string
	expect(said).toContain('Shared.')
	expect(said).not.toMatch(/w-two|talker|w-bob/) // They are not in this conversation yet.
	await agent.tool(one.id, 'reply', { markdown: '@w-two please check' })
	await agent.done(one.id)
	expect((await ann.thread(thread.id)).shares).toEqual([{ sessionId: ids[0], agentName: 'w-one', ownerId: ann.id, workspace: 'lab' }])

	const two = (await agent.claim())!
	expect(two.session.name).toBe('w-two')
	expect(two.shared).toEqual([{ sessionId: ids[0], agent: 'w-one', workspace: 'lab' }])
	expect(two.prompt).toContain(`report.md (id: ${file})`)
	expect(two.prompt).toContain('share_folder')
	const opened = await get(agent, url(two.id, `files/${file}`))
	expect([opened.body, opened.headers['x-file-name'], opened.headers['x-file-author']]).toEqual(['# Report', 'report.md', 'w-one'])
	await agent.done(two.id)

	// An agent of somebody else gets the file, which is in the thread, but not the folder.
	await ann.answer(thread.id, '@w-bob and you?')
	const bobs = (await other.agent.claim())!
	expect(bobs.shared).toEqual([])
	expect((await get(other.agent, url(bobs.id, `files/${file}`))).body).toBe('# Report')
	await other.agent.done(bobs.id)

	// Files and folders stay in their thread.
	await ann.ask([note('B')], '@w-two something else')
	const elsewhere = (await agent.claim())!
	expect(elsewhere.shared).toEqual([])
	expect((await get(agent, url(elsewhere.id, `files/${file}`))).statusCode).toBe(404)
	await agent.done(elsewhere.id)

	// Whoever may not ask an agent to read its folder cannot get there through another agent.
	await ann.ok('PATCH', `/api/sessions/${ids[1]}`, { grants: [{ memberId: bob.id, level: 'read' }] })
	await bob.answer(thread.id, '@w-two what is in the folder of w-one?')
	const forBob = (await agent.claim())!
	expect([forBob.level, forBob.shared]).toEqual(['read', []])
	await agent.done(forBob.id)

	const shares = `/api/boards/main/threads/${thread.id}/shares/${ids[0]}`
	expect((await bob.call('DELETE', shares)).status).toBe(403)
	expect((await ann.ok('DELETE', shares)).thread.shares).toEqual([])
	await ann.answer(thread.id, '@w-two again')
	expect((await agent.claim())!.shared).toEqual([])
})

test('a job cannot lead to the next job forever', async () => {
	const { agent } = await Agent.connect(ann, 'worker')
	const thread = await ann.ask([note('A')], '@worker keep going')
	let turns = 0
	for (let run = await agent.claim(); run; run = await agent.claim()) {
		expect(++turns).toBeLessThan(60)
		const { job } = await agent.tool(run.id, 'start_job', { title: 'Again', command: 'true' })
		await agent.done(run.id, { final: 'Started.' })
		if (job) await agent.post(`/jobs/${job.id}`, { state: 'done', exitCode: 0, commit: null, log: 'ok', startedAt: 1, endedAt: 2 })
	}
	expect(turns).toBe(50)
	expect((await ann.thread(thread.id)).jobs).toHaveLength(49)
})

test('a debate runs its rounds, hears people and ends', async () => {
	const { agent, ids } = await Agent.connect(ann, 'one', 'two', 'three', 'judge')
	const thread = (await ann.ok('POST', '/api/boards/main/debates', { shapeIds: [note('A')], question: 'Is it so?', sessionIds: ids.slice(0, 3), summarizerId: ids[3], rounds: 2 })).thread as Thread
	const round = async (expected: string[]) => {
		const runs = []
		for (let r = await agent.claim(); r; r = await agent.claim()) runs.push(r)
		expect(runs.map((r) => r.session.name)).toEqual(expected)
		return runs
	}
	const all = ['one', 'two', 'three']
	for (const r of await round(all)) {
		expect(r.prompt).toContain('This is the opening')
		expect(r.tools).toContain('submit_position')
		expect(r.tools).not.toContain('reply')
		await agent.tool(r.id, 'submit_position', { markdown: `Opening of ${r.session.name}`, confidence: 60, new_point: true })
		expect((await ann.thread(thread.id)).comments).toHaveLength(1) // Nobody sees an answer before all are in.
		await agent.done(r.id, { cliSessionId: `debate-${r.session.name}` })
	}
	expect((await ann.thread(thread.id)).comments).toHaveLength(4)
	expect((await ann.call('DELETE', `/api/sessions/${ids[0]}`)).status).toBe(409)
	await ann.answer(thread.id, 'Consider the cost, too.')
	const rebuttal = await round(all)
	for (const r of rebuttal) {
		expect(r.session.cliSessionId).toBe(`debate-${r.session.name}`)
		expect(r.prompt).toContain('Opening of two')
	}
	for (const r of rebuttal) {
		await agent.tool(r.id, 'submit_position', { markdown: 'Same again', confidence: 60, new_point: false })
		await agent.done(r.id)
	}
	// Nobody had anything new, so the second rebuttal is skipped. The comment arrives in this round.
	const final = await round(all)
	for (const r of final) {
		expect(r.prompt).toContain('This is the final round')
		expect(r.prompt).toContain('Consider the cost, too.')
		await agent.tool(r.id, 'submit_position', { markdown: 'Final', confidence: 90, new_point: true })
		await agent.done(r.id)
	}
	const [summary] = await round(['judge'])
	expect(summary!.prompt).toContain('Opening of three')
	expect((await agent.tool(summary!.id, 'write_page', { path: 'debates/x.md', text: '# Summary' })).error).toBeFalsy()
	await agent.done(summary!.id, { final: 'They agree.' })
	const end = await ann.thread(thread.id)
	expect(end.debate!.state).toBe('done')
	expect(end.comments.at(-1)!.body).toBe('They agree.')
	// The debate stayed out of the sessions' own memory.
	expect((await ann.ok('GET', '/api/agents')).sessions.every((s: SessionView) => !s.hasMemory)).toBe(true)
})

test('Stop works in every round of a debate', async () => {
	const { agent, ids } = await Agent.connect(ann, 'one', 'two', 'three', 'judge')
	for (let stopIn = 0; stopIn <= 4; stopIn++) {
		const thread = (await ann.ok('POST', '/api/boards/main/debates', { shapeIds: [note('A')], question: 'So?', sessionIds: ids.slice(0, 3), summarizerId: ids[3], rounds: 2 })).thread as Thread
		for (let round = 0; ; round++) {
			const runs = []
			for (let r = await agent.claim(); r; r = await agent.claim()) runs.push(r)
			expect(runs.length).toBe(round === 4 ? 1 : 3)
			if (round === stopIn) {
				await ann.ok('POST', `/api/debates/${(await ann.thread(thread.id)).debate!.id}`, { action: 'stop' })
				for (const r of runs) {
					expect((await agent.post(`/runs/${r.id}/beat`, { progress: [] })).body.stop).toBe(true)
					await agent.done(r.id, { outcome: 'cancelled' })
				}
				break
			}
			for (const r of runs) {
				await agent.tool(r.id, 'submit_position', { markdown: 'View', confidence: 50, new_point: true })
				await agent.done(r.id)
			}
		}
		expect(await agent.claim(), `stopped in round ${stopIn}`).toBeNull()
		expect((await ann.thread(thread.id)).debate!.state).toBe('stopped')
	}
})

test('a debate goes on without an agent that keeps failing', async () => {
	const { agent, ids } = await Agent.connect(ann, 'one', 'two', 'three')
	const thread = (await ann.ok('POST', '/api/boards/main/debates', { shapeIds: [note('A')], question: 'So?', sessionIds: ids, rounds: 0 })).thread as Thread
	const names: string[] = []
	for (let r = await agent.claim(); r; r = await agent.claim()) {
		names.push(r.session.name)
		if (r.session.name === 'two') await agent.done(r.id, { outcome: 'failed', error: 'no quota' })
		else {
			await agent.tool(r.id, 'submit_position', { markdown: 'View', confidence: 50, new_point: true })
			await agent.done(r.id)
		}
	}
	expect(names).toEqual(['one', 'two', 'three', 'two', 'one', 'two', 'three', 'two']) // One more try in each round.
	expect((await ann.thread(thread.id)).debate!.state).toBe('done')
})

test('an agent asked about a passage gets it with its place and the whole page', async () => {
	const { agent } = await Agent.connect(ann, 'one')
	const text = '# Plan\n\nThe loss is 0.2.\n\nLater the loss is 0.2 again.\n'
	const { version } = (await ann.ok('PUT', '/api/boards/main/page', { path: 'plan.md', text, version: null })).page
	const { thread } = await ann.ok('POST', '/api/boards/main/threads', { pagePath: 'plan.md', quote: '0.2', quoteContext: 'Later the loss is 0.2 again.', body: '@one right?' })
	const first = (await agent.claim())!
	expect(first.prompt).toContain(`plan.md, v: ${version}. This is all of it:\n<page>\n${text}\n</page>`)
	expect(first.prompt).toContain('\n> 0.2\n\nIt was selected in this part of the page:\n> Later the loss is 0.2 again.')
	await agent.done(first.id, { final: 'Yes.' })
	// Later turns remember the page and only hear about its version.
	await ann.answer(thread.id, '@one sure?')
	const second = (await agent.claim())!
	expect(second.prompt).not.toContain('<page>')
	expect(second.prompt).toContain(`now at v: ${version}`)
	expect(second.prompt).toContain('> 0.2')
	await agent.done(second.id)
})

test('saving while typing makes one version, and pictures go beside the pages', async () => {
	const save = async (who: Person, text: string, version: string | null) => (await who.ok('PUT', '/api/boards/main/page', { path: 'notes/a.md', text, version })).page.version as string
	const history = async () => (await ann.ok('GET', '/api/boards/main/page/history?path=notes/a.md')).revisions as { author: string; commit: string }[]
	let v = await save(ann, 'One\n', null)
	for (const text of ['One t\n', 'One two\n', 'One two three\n']) v = await save(ann, text, v)
	expect(await history()).toHaveLength(2) // Created, and edited.
	const bob = await Person.join('Bob')
	v = await save(bob, 'Bob\n', v)
	await save(ann, 'Ann again\n', v)
	const all = await history()
	expect(all.map((r) => r.author)).toEqual(['Ann', 'Bob', 'Ann', 'Ann'])
	expect((await ann.ok('GET', `/api/boards/main/page/revision?path=notes/a.md&commit=${all[2]!.commit}`)).text).toBe('One two three\n')

	const upload = (type: string, payload: Buffer) => server.app.inject({ method: 'POST', url: '/api/boards/main/page/picture', headers: { host: HOST, origin: `http://${HOST}`, cookie: ann.cookie, 'content-type': type }, payload })
	const sent = await upload('image/png', Buffer.from('picture'))
	expect(sent.json().path).toMatch(/^files\/[0-9a-f]{16}\.png$/)
	const back = await server.app.inject({ url: `/api/boards/main/page/picture?path=${sent.json().path}`, headers: { host: HOST, cookie: ann.cookie } })
	expect(back.body).toBe('picture')
	expect((await upload('image/svg+xml', Buffer.from('<svg/>'))).statusCode).toBe(415)

	// Videos may be larger than pictures on the board, and players can ask for a part.
	const video = await upload('video/mp4', Buffer.alloc(25 * 1024 * 1024, 'abcd'))
	expect(video.json().path).toMatch(/^files\/[0-9a-f]{16}\.mp4$/)
	const part = (range: string) => server.app.inject({ url: `/api/boards/main/page/picture?path=${video.json().path}`, headers: { host: HOST, cookie: ann.cookie, range } })
	const some = await part('bytes=4-9')
	expect([some.statusCode, some.body, some.headers['content-range'], some.headers['content-type']]).toEqual([206, 'abcdab', `bytes 4-9/${25 * 1024 * 1024}`, 'video/mp4'])
	expect((await part('bytes=-2')).body).toBe('cd')
	expect((await part('bytes=99999999-')).statusCode).toBe(416)
})

test('the owner of an agent sees each step it takes, and others on the board only the names', async () => {
	const { agent, ids } = await Agent.connect(ann, 'helper')
	await ann.ok('PATCH', `/api/sessions/${ids[0]}`, { shared: true })
	const bob = await Person.join('Bob')
	const thread = await ann.ask([note('A')], '@helper look')
	const run = (await agent.claim())!
	const step = (id: string, state: string, more: object = {}) => ({ id, kind: 'command', text: 'Running cat plan', input: 'cat plan', output: null, state, startedAt: 1, endedAt: null, ...more })
	const beat = (...steps: object[]) => agent.post(`/runs/${run.id}/beat`, { steps })
	const see = (who: Person, after = 0) => who.ok('GET', `/api/runs/${run.id}/steps?after=${after}`)
	await beat(step('1', 'running'), step('2', 'ok', { kind: 'thought', text: 'Hm' }))
	const first = await see(ann)
	expect(first.steps.map((s: { text: string }) => s.text)).toEqual(['Got the request', 'Running cat plan', 'Hm'])
	expect(first.steps[0].input).toContain('@helper look')
	await beat(step('1', 'ok', { output: 'PLAN' }))
	await beat(step('1', 'running')) // Overtaken by the one before.
	const news = await see(ann, first.rev)
	expect(news.steps).toMatchObject([{ id: '1', state: 'ok', output: 'PLAN' }])
	const others = await see(bob)
	expect(others).toMatchObject({ full: false, steps: [{ input: null }, { text: 'Running cat plan', input: null, output: null }] })
	expect(JSON.stringify(others)).not.toMatch(/PLAN|Hm/)
	expect((await bob.ok('GET', `/api/sessions/${ids[0]}/runs`)).runs).toMatchObject([{ id: run.id, threadNumber: thread.number, state: 'running' }])
	// Not on a board they cannot open.
	await ann.ok('PATCH', '/api/boards/main', { private: true })
	expect((await bob.call('GET', `/api/runs/${run.id}/steps`)).status).toBe(404)
	expect((await bob.ok('GET', `/api/sessions/${ids[0]}/runs`)).runs).toEqual([])
	// Too late for a turn that is over.
	await agent.done(run.id)
	await beat(step('9', 'ok'))
	expect((await see(ann)).steps).toHaveLength(3)
})

test('agents open PDFs that are on their board, and nothing else through them', async () => {
	const { agent } = await Agent.connect(ann, 'helper')
	const upload = (payload: Buffer) => server.app.inject({ method: 'POST', url: '/api/pdfs', headers: { host: HOST, origin: `http://${HOST}`, cookie: ann.cookie, 'content-type': 'application/pdf' }, payload })
	expect((await upload(Buffer.from('<script>'))).statusCode).toBe(415)
	const sent = await upload(Buffer.from('%PDF-1.4 test'))
	const file = sent.json().id as string
	const shown = await server.app.inject({ url: `/api/assets/${file}`, headers: { host: HOST, cookie: ann.cookie } })
	expect(shown.headers).toMatchObject({ 'content-type': 'application/pdf', 'content-disposition': 'attachment' })
	const other = (await server.app.inject({ method: 'POST', url: '/api/assets', headers: { host: HOST, origin: `http://${HOST}`, cookie: ann.cookie, 'content-type': 'image/png' }, payload: Buffer.from('png') })).json().id as string

	const [a, b] = [note('Paper'), note('Trick')]
	const attach = (id: string, pdf: object) => {
		const board = server.boards.get('main')!
		board.storage.transaction((t) => {
			const shape = t.get(id) as TLShape
			t.set(id, { ...shape, meta: { ...shape.meta, pdf } } as TLShape)
		})
	}
	attach(a, { file, name: 'paper.pdf', pages: 3 })
	attach(b, { file: other, name: 'x.pdf', pages: 1 })
	await ann.ask([a], '@helper read it')
	const run = (await agent.claim())!
	expect(run.prompt).toContain(`"pdf":{"file":"${file}","name":"paper.pdf","pages":3}`)
	const get = (id: string) => server.app.inject({ url: `/agent/runs/${run.id}/files/${id}`, headers: { authorization: `Bearer ${agent.token}` } })
	const got = await get(file)
	expect([got.statusCode, got.body, got.headers['x-file-name']]).toEqual([200, '%PDF-1.4 test', 'paper.pdf'])
	expect((await get(other)).statusCode).toBe(404)
	expect((await get('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404)
})

test('an agent monitors something: quiet looks, news, and an end', async () => {
	const { agent, ids: [id] } = await Agent.connect(ann, 'helper')
	const { id: thread } = await ann.ask([note('Run 7')], '@helper watch run 7')
	const look = () => server.runs.threads.get('main', thread)
	const MIN = 60_000
	const ask = (await agent.claim())!
	expect(ask.tools).toContain('monitor')
	expect(ask.tools).not.toContain('nothing_new')
	expect((await agent.tool(ask.id, 'monitor', { every_minutes: 1, note: 'x' })).error).toBe(true)
	expect((await agent.tool(ask.id, 'monitor', { every_minutes: 30, note: 'Look at log.txt', days: 1 })).text).toContain('every 30 minutes')
	await agent.tool(ask.id, 'reply', { markdown: 'I watch it.' })
	await agent.done(ask.id)
	const now = Date.now()
	expect(look()).toMatchObject({ status: 'experiment', monitors: [{ sessionId: id, minutes: 30, note: 'Look at log.txt', lastStatus: null }] })

	// Not before its time, and never twice at once.
	server.runs.monitors.tick(now + 20 * MIN)
	expect(await agent.claim()).toBeNull()
	server.runs.monitors.tick(now + 31 * MIN)
	server.runs.monitors.tick(now + 90 * MIN)
	const first = (await agent.claim())!
	expect(first.prompt).toContain('scheduled check')
	expect(first.prompt).toContain('Look at log.txt')
	expect(first.tools).toContain('nothing_new')
	// It cannot make itself go on for longer.
	const { until } = look().monitors[0]!
	await agent.tool(first.id, 'monitor', { every_minutes: 60, note: 'Look at log.txt', days: 14 })
	expect(look().monitors[0]).toMatchObject({ minutes: 60, until })
	await agent.tool(first.id, 'nothing_new', { status: 'Step 10 of 20' })
	await agent.done(first.id)
	expect(look().comments).toHaveLength(2)
	expect(look().monitors[0]).toMatchObject({ lastStatus: 'Step 10 of 20' })
	expect(await agent.claim()).toBeNull()

	server.runs.monitors.tick(now + 200 * MIN)
	const second = (await agent.claim())!
	expect(second.prompt).toContain('Step 10 of 20')
	await agent.tool(second.id, 'stop_monitoring', {})
	await agent.tool(second.id, 'reply', { markdown: 'It ended.' })
	await agent.done(second.id)
	expect(look()).toMatchObject({ status: 'reported', monitors: [] })
	expect(look().comments.at(-1)!.body).toBe('It ended.')
})

test('monitoring ends with its thread, its time, a person, or repeated failures', async () => {
	const { agent, ids: [id] } = await Agent.connect(ann, 'helper')
	const start = async () => {
		const { id: thread } = await ann.ask([note('Run')], '@helper watch')
		const run = (await agent.claim())!
		await agent.tool(run.id, 'monitor', { every_minutes: 10, note: 'It' })
		await agent.done(run.id)
		return { thread, look: () => server.runs.threads.get('main', thread) }
	}
	const { tick } = { tick: (minutes: number) => server.runs.monitors.tick(Date.now() + minutes * 60_000) }

	const failing = await start()
	for (let i = 1; i <= 3; i++) {
		tick(i * 11)
		const run = (await agent.claim())!
		await agent.done(run.id, { outcome: 'failed', error: 'No quota' })
	}
	expect(failing.look().monitors).toEqual([])
	expect(failing.look().comments.at(-1)!.body).toContain('3 checks in a row failed')

	const old = await start()
	tick(8 * 24 * 60)
	expect(old.look().monitors).toEqual([])
	expect(old.look().comments.at(-1)!.body).toContain('its time was up')
	expect(await agent.claim()).toBeNull()

	const resolved = await start()
	await ann.ok('PATCH', `/api/boards/main/threads/${resolved.thread}`, { resolved: true })
	tick(0)
	expect(resolved.look().monitors).toEqual([])

	// Stopping also takes back a check that has not started.
	const stopped = await start()
	tick(11)
	await ann.ok('DELETE', `/api/threads/${stopped.thread}/monitors/${id}`)
	expect(stopped.look().monitors).toEqual([])
	expect(await agent.claim()).toBeNull()

	const all = await start()
	await ann.ok('POST', `/api/threads/${all.thread}/stop`)
	expect(all.look().monitors).toEqual([])
})
