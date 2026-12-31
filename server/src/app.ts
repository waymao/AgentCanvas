import { createReadStream, existsSync, unwatchFile, watchFile } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
	AcceptInviteRequest, AddCommentRequest, AddServerRequest, AddSessionRequest, AGENT_FILE_MAX_BYTES, AddKeyRequest, AnswerRequest, ASSET_MAX_BYTES, BeatRequest, PDF_MAX_BYTES, ClaimRequest,
	CompleteRequest, CreateBoardRequest, CreateThreadRequest, DebateAction, FoundSessionsRequest, JobUpdate, LoginRequest, type Member, RunAction,
	MergeRequest, RewindRequest, SavePageRequest, StartDebateRequest, SuggestionAction, ToolCallRequest, UpdateBoardRequest, UpdateSessionRequest, UpdateThreadRequest, PAGE_MEDIA_MAX_BYTES,
} from '@ai-board/shared'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { z } from 'zod'
import { Accounts, LOGIN_TTL } from './accounts.ts'
import { Agents } from './agents.ts'
import { Assets, typeOf } from './assets.ts'
import type { Board } from './board.ts'
import { Boards } from './boards.ts'
import { Canvas } from './canvas.ts'
import type { Config } from './config.ts'
import { Debates } from './debates.ts'
import { exec, openDb, one } from './db.ts'
import { HttpError } from './errors.ts'
import { RateLimit } from './rate-limit.ts'
import { AccessKeys, Mcp } from './mcp.ts'
import { Previews } from './previews.ts'
import { Renderer } from './render.ts'
import { Runs } from './runs.ts'
import { type NewComment, Threads } from './threads.ts'
import { ToolCalls } from './tool-calls.ts'

const COOKIE = 'board_login'

declare module 'fastify' {
	interface FastifyRequest {
		/** Set for every /api route except the public ones. */
		login: { member: Member; loginId: string }
		/** The agent server that sent an /agent request. */
		agentServer: string
	}
	interface FastifyContextConfig {
		public?: boolean
	}
}

export async function buildApp(config: Config) {
	const db = openDb(config.dataDir)
	const accounts = new Accounts(db)
	const threads = new Threads(db)
	const assets = new Assets(config.dataDir)
	const boards = await Boards.load(db, config.dataDir)
	const publish = (threadId: string) => {
		const { board_id, rewound_from } = threads.row(threadId)
		if (rewound_from) return
		boards.get(board_id)?.send({ type: 'thread', thread: threads.get(board_id, threadId) })
	}
	const agents = new Agents(db, () => boards.send({ type: 'agents' }))
	const runs = new Runs({ db, threads, agents, boards, publish, leaseMs: config.leaseMs })
	const debates = new Debates(runs)
	const renderer = new Renderer(config.webDir, config.chromium, assets)
	const previews = new Previews(renderer)
	const tools = new ToolCalls(runs, renderer)
	const keys = new AccessKeys(db)
	const mcp = new Mcp({ db, boards, runs, renderer, publish })
	const attempts = new RateLimit(10, 60_000)

	const app = Fastify({ bodyLimit: 2 * 1024 * 1024 })
	await app.register(cookie)
	await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } })
	const raw = { parseAs: 'buffer', bodyLimit: ASSET_MAX_BYTES } as const
	app.addContentTypeParser(/^(image|video)\//, raw, (_req, body, done) => done(null, body))
	app.addContentTypeParser('application/pdf', raw, (_req, body, done) => done(null, body))
	app.addContentTypeParser('application/octet-stream', raw, (_req, body, done) => done(null, body))

	app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
		const status = error.statusCode ?? 500
		if (status >= 500) console.error(`${req.method} ${req.routeOptions.url}`, error)
		reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the board server.' : error.message })
	})

	app.addHook('onRequest', async (req) => {
		if (req.url.startsWith('/agent/')) {
			const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
			const server = token ? agents.findServer(token) : null
			if (!server) throw new HttpError(401, 'This agent server is not connected to the board. Check its token.')
			req.agentServer = server.id
			return
		}
		if (!req.url.startsWith('/api/')) return
		// Browsers always send Origin on writes and on WebSocket upgrades. Checking it stops
		// other websites from acting with a signed-in person's cookie.
		const isUpgrade = req.headers.upgrade !== undefined
		if ((req.method !== 'GET' && req.method !== 'HEAD') || isUpgrade) requireSameOrigin(req)
		if (req.routeOptions.config.public) return
		const token = req.cookies[COOKIE]
		const login = token ? accounts.findLogin(token) : null
		if (!login) throw new HttpError(401, 'Sign in to continue.')
		req.login = login
	})

	const board = (req: FastifyRequest) => boards.active(req.login.member, param(req, 'boardId'))
	/** The id in an address that does not name the board. Fails if the person cannot open the board it belongs to. */
	const within = (req: FastifyRequest, what: 'runs' | 'suggestions' | 'jobs' | 'debates') => {
		const id = param(req, 'id')
		const row = one<{ thread_id: string }>(db, `SELECT thread_id FROM ${what} WHERE id = ?`, id)
		if (!row) throw new HttpError(404, 'That is no longer on the board.')
		boards.check(req.login.member, threads.row(row.thread_id).board_id)
		return id
	}
	const signIn = (req: FastifyRequest, reply: FastifyReply, member: Member) => {
		reply.setCookie(COOKIE, accounts.startLogin(member.id), {
			path: '/', httpOnly: true, sameSite: 'lax', secure: originOf(req)?.protocol === 'https:', maxAge: LOGIN_TTL / 1000,
		})
		return { member }
	}
	const mustBeAdministrator = (member: Member) => {
		if (member.role !== 'owner') throw new HttpError(403, 'Only the administrator can do this.')
	}

	// --- accounts
	app.post('/api/login', { config: { public: true } }, async (req, reply) => {
		attempts.check(req.ip)
		const body = parse(LoginRequest, req.body)
		return signIn(req, reply, await accounts.checkPassword(body.name, body.password))
	})
	app.post('/api/invites/accept', { config: { public: true } }, async (req, reply) => {
		attempts.check(req.ip)
		const body = parse(AcceptInviteRequest, req.body)
		return signIn(req, reply, await accounts.acceptInvite(body.token, body.name, body.password))
	})
	app.post('/api/logout', async (req, reply) => {
		accounts.endLogin(req.login.loginId)
		for (const b of boards.values()) b.disconnectLogin(req.login.loginId)
		reply.clearCookie(COOKIE, { path: '/' })
		return { ok: true }
	})
	app.get('/api/me', async (req) => ({ member: req.login.member }))
	app.get('/api/members', async () => ({ members: accounts.list() }))
	app.post('/api/invites', async (req) => {
		mustBeAdministrator(req.login.member)
		return { token: accounts.createInvite('member', req.login.member.id) }
	})

	// --- boards
	app.get('/api/boards', async (req) => ({ boards: boards.list(req.login.member) }))
	app.post('/api/boards', async (req) => ({ id: await boards.create(req.login.member, parse(CreateBoardRequest, req.body)) }))
	app.patch('/api/boards/:boardId', async (req) => {
		const id = param(req, 'boardId')
		const change = parse(UpdateBoardRequest, req.body)
		boards.update(req.login.member, id, change)
		// Nobody would see what agents do on an archived board.
		if (change.archived) runs.stopEverything(id)
		else runs.stopOutsiders(id)
		return { ok: true }
	})

	app.get('/api/boards/:boardId/preview', async (req, reply) => {
		const picture = await previews.get(board(req))
		if (!picture) throw new HttpError(404, 'This board is empty.')
		// The address has the version of the board in it, so it changes when the picture does.
		return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').send(picture)
	})

	// --- the canvas
	app.get('/api/boards/:boardId/sync', { websocket: true }, (socket, req) => {
		const { sessionId } = req.query as { sessionId?: string }
		if (!sessionId || sessionId.length > 100) return socket.close(1008, 'Bad request')
		let b: Board
		try {
			b = board(req)
		} catch (e) {
			return socket.close(1008, (e as Error).message)
		}
		b.connect(socket, sessionId, { memberId: req.login.member.id, loginId: req.login.loginId })
	})
	app.post('/api/assets', { bodyLimit: ASSET_MAX_BYTES }, async (req) => ({
		id: await assets.saveMedia(req.headers['content-type']?.split(';')[0], Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)),
	}))
	app.post('/api/pdfs', { bodyLimit: PDF_MAX_BYTES }, async (req) => ({ id: await assets.savePdf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)) }))
	const sendFile = (reply: FastifyReply, type: string) => {
		const media = /^(image|video)\//.test(type)
		if (!media) reply.header('Content-Disposition', 'attachment')
		return reply
			.header('Content-Type', type)
			// An uploaded SVG opened on its own must not be able to run scripts.
			.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
			.header('X-Content-Type-Options', 'nosniff')
	}
	/** Players ask for parts, to start quickly and to jump. */
	const sendParts = (req: FastifyRequest, reply: FastifyReply, file: string, size: number) => {
		reply.header('Accept-Ranges', 'bytes')
		const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
		if (!range || (!range[1] && !range[2])) return reply.header('Content-Length', size).send(createReadStream(file))
		const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
		const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
		if (start > end) return reply.code(416).header('Content-Range', `bytes */${size}`).send()
		return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1).send(createReadStream(file, { start, end }))
	}
	app.get('/api/assets/:id', async (req, reply) => {
		const file = await assets.find(param(req, 'id'))
		// Videos that agents attached earlier were saved without their type.
		const name = file.type === 'application/octet-stream' ? one<{ name: string }>(db, 'SELECT name FROM files WHERE id = ?', param(req, 'id'))?.name : null
		sendFile(reply, name ? typeOf(name) : file.type).header('Cache-Control', 'private, max-age=31536000, immutable')
		return sendParts(req, reply, file.path, file.size)
	})

	// --- comment threads
	/** Posts a person's comment and starts a turn for every agent it mentions. */
	const say = (b: Board, member: Member, body: string, suggestOnly: boolean, threadId: string | null, post: (comment: NewComment) => string) => {
		const sessions = runs.mentioned(body, member, b.id)
		if (sessions.length && threadId) runs.checkDailyLimit(threadId)
		const id = post({ authorId: member.id, body })
		for (const s of sessions) runs.request(id, s, member.id, { suggestOnly })
		publish(id)
		return { thread: threads.get(b.id, id) }
	}
	const pageOfItems = async (b: Board, shapeIds: string[]) => {
		// The canvas has its own connection, so a comment can overtake the new item it is about.
		for (let tries = 0; ; tries++) {
			const pageIds = shapeIds.map((id) => b.pageOf(id))
			if (!pageIds.includes(null)) return pageIds[0] ?? 'page:page'
			if (tries === 15) throw new HttpError(409, 'One of those items is no longer on the board.')
			await new Promise((r) => setTimeout(r, 100))
		}
	}
	app.get('/api/boards/:boardId/threads', async (req) => ({ threads: threads.list(board(req).id) }))
	app.post('/api/boards/:boardId/threads', async (req) => {
		const b = board(req)
		const body = parse(CreateThreadRequest, req.body)
		if (body.pagePath && !(await b.pages.read(body.pagePath))) throw new HttpError(404, 'That page does not exist.')
		for (const id of body.agents) runs.checkSession(b.id, agents.row(id), req.login.member)
		const pageId = await pageOfItems(b, body.shapeIds)
		return say(b, req.login.member, body.body, body.suggestOnly, null, (comment) => threads.create(b.id, { ...body, pageId }, comment))
	})
	app.post('/api/boards/:boardId/threads/:threadId/comments', async (req) => {
		const b = board(req)
		const { id } = threads.get(b.id, param(req, 'threadId'))
		const { body, suggestOnly } = parse(AddCommentRequest, req.body)
		return say(b, req.login.member, body, suggestOnly, id, (comment) => {
			threads.addComment(id, comment)
			return id
		})
	})
	app.post('/api/boards/:boardId/threads/:threadId/rewind', async (req) => {
		const b = board(req)
		const { id } = threads.get(b.id, param(req, 'threadId'))
		const { skipped } = await runs.rewind(req.login.member, id, parse(RewindRequest, req.body))
		return { thread: threads.get(b.id, id), skipped }
	})
	app.patch('/api/boards/:boardId/threads/:threadId', async (req) => {
		const b = board(req)
		const { id } = threads.get(b.id, param(req, 'threadId'))
		const { resolved, handoffs, addAgent, removeAgent } = parse(UpdateThreadRequest, req.body)
		if (addAgent) runs.checkSession(b.id, agents.row(addAgent), req.login.member)
		if (resolved !== undefined) threads.setResolved(id, req.login.member.id, resolved)
		if (handoffs !== undefined) threads.setHandoffs(id, req.login.member.id, handoffs)
		const changed = (addAgent ? threads.include(id, addAgent) : 0) + (removeAgent ? threads.exclude(id, removeAgent) : 0)
		if (changed) threads.touch(id, req.login.member.id, 'thread.agents')
		publish(id)
		return { thread: threads.get(b.id, id) }
	})
	app.delete('/api/boards/:boardId/threads/:threadId/shares/:sessionId', async (req) => {
		const b = board(req)
		const { id } = threads.get(b.id, param(req, 'threadId'))
		threads.stopSharing(req.login.member, id, param(req, 'sessionId'))
		publish(id)
		return { thread: threads.get(b.id, id) }
	})
	app.delete('/api/threads/:threadId/monitors/:sessionId', async (req) => {
		const thread = threads.row(param(req, 'threadId'))
		boards.check(req.login.member, thread.board_id)
		runs.monitors.stop(req.login.member, thread.id, param(req, 'sessionId'))
		return { ok: true }
	})
	app.post('/api/threads/:threadId/stop', async (req) => {
		const thread = threads.row(param(req, 'threadId'))
		boards.check(req.login.member, thread.board_id)
		runs.stopThread(thread.id)
		return { ok: true }
	})
	app.get('/api/threads/:threadId/branches', async (req) => {
		const thread = threads.row(param(req, 'threadId'))
		boards.check(req.login.member, thread.board_id)
		return { branches: await runs.branches(req.login.member, thread.id) }
	})
	app.post('/api/threads/:threadId/merge', async (req) => {
		const thread = threads.row(param(req, 'threadId'))
		boards.check(req.login.member, thread.board_id)
		const { into, commit } = parse(MergeRequest, req.body)
		return runs.merge(req.login.member, thread.id, into, commit ?? null)
	})
	app.get('/api/runs/:id/steps', async (req) => runs.steps.ofRun(req.login.member, within(req, 'runs'), Number((req.query as { after?: string }).after) || 0))
	app.get('/api/sessions/:id/runs', async (req) => ({ runs: runs.steps.ofSession(req.login.member, param(req, 'id')) }))
	app.post('/api/runs/:id', async (req) => {
		const { action } = parse(RunAction, req.body)
		const id = within(req, 'runs')
		const { member } = req.login
		switch (action) {
			case 'stop': runs.stop(member, id); break
			case 'retry': runs.retry(member, id); break
			case 'approve': runs.decide(member, id, true); break
			case 'deny': runs.decide(member, id, false); break
			case 'keep': runs.keep(member, id); break
			case 'undo': return runs.undo(member, id)
		}
		return { ok: true }
	})
	app.post('/api/suggestions/:id', async (req) => {
		await tools.decide(req.login.member, within(req, 'suggestions'), parse(SuggestionAction, req.body).action === 'accept')
		return { ok: true }
	})
	app.post('/api/jobs/:id/stop', async (req) => {
		runs.stopJob(req.login.member, within(req, 'jobs'))
		return { ok: true }
	})
	app.post('/api/boards/:boardId/debates', async (req) => {
		const b = board(req)
		const body = parse(StartDebateRequest, req.body)
		debates.check(req.login.member, b.id, body)
		const id = threads.create(b.id, { pageId: await pageOfItems(b, body.shapeIds), shapeIds: body.shapeIds }, { authorId: req.login.member.id, body: body.question })
		debates.start(req.login.member, id, body)
		return { thread: threads.get(b.id, id) }
	})
	app.post('/api/debates/:id', async (req) => {
		debates.control(req.login.member, within(req, 'debates'), parse(DebateAction, req.body).action)
		return { ok: true }
	})

	// --- Markdown pages
	const pagePath = (req: FastifyRequest) => (req.query as { path?: string }).path ?? ''
	app.get('/api/boards/:boardId/pages', async (req) => ({ pages: await board(req).pages.list() }))
	app.get('/api/boards/:boardId/page', async (req) => {
		const page = await board(req).pages.read(pagePath(req))
		if (!page) throw new HttpError(404, 'That page does not exist.')
		return { page }
	})
	app.put('/api/boards/:boardId/page', async (req, reply) => {
		const b = board(req)
		const { member } = req.login
		const body = parse(SavePageRequest, req.body)
		let conflict: unknown = null
		await b.pages.change(body.path, member, body.version ? `Edit ${body.path}` : `Create ${body.path}`, (current) => {
			// Never overwrite something the person has not seen.
			if ((current?.version ?? null) !== body.version) conflict = current
			return conflict ? current!.text : current || body.version === null ? body.text : null
		}, { join: body.version !== null })
		if (conflict) return reply.code(409).send({ error: 'This page changed while you were editing it.', page: conflict })
		const page = await b.pages.read(body.path)
		if (!page) throw new HttpError(409, 'This page was deleted while you were editing it.')
		if (!body.version) exec(db, 'INSERT INTO board_pages (board_id, path, created_by) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET created_by = excluded.created_by', b.id, body.path, member.id)
		if (body.itemId) new Canvas(b).link(body.itemId, body.path)
		return { page }
	})
	app.post('/api/boards/:boardId/page/picture', { bodyLimit: PAGE_MEDIA_MAX_BYTES }, async (req) => ({
		path: await board(req).pages.addPicture(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.headers['content-type']?.split(';')[0] ?? '', req.login.member),
	}))
	app.get('/api/boards/:boardId/page/history', async (req) => ({ revisions: await board(req).pages.history(pagePath(req)) }))
	app.get('/api/boards/:boardId/page/revision', async (req) => ({ text: await board(req).pages.revision(pagePath(req), (req.query as { commit?: string }).commit ?? '') }))
	app.get('/api/boards/:boardId/page/picture', async (req, reply) => {
		const file = await board(req).pages.picture(pagePath(req))
		if (!file) throw new HttpError(404, 'That picture does not exist.')
		const kind = extname(file).toLowerCase()
		const video = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' }[kind]
		const type = { '.png': 'png', '.gif': 'gif', '.webp': 'webp', '.svg': 'svg+xml' }[kind] ?? 'jpeg'
		sendFile(reply, video ?? `image/${type}`).header('Cache-Control', 'no-cache')
		if (!video) return reply.send(await readFile(file))
		return sendParts(req, reply, file, (await stat(file)).size)
	})

	// --- agents, as people see them
	app.get('/api/agents', async (req) => ({ servers: agents.servers(), sessions: agents.views(req.login.member) }))
	// Anyone may connect agents that run on their own machine, with their own CLI login.
	app.get('/api/keys', async (req) => ({ keys: keys.list(req.login.member) }))
	app.post('/api/keys', async (req) => keys.add(req.login.member, parse(AddKeyRequest, req.body).name))
	app.delete('/api/keys/:id', async (req) => {
		keys.remove(req.login.member, param(req, 'id'))
		return { ok: true }
	})
	// For Claude Code and other programs. Without a session, so there is nothing to stream with GET or to end with DELETE.
	app.route({
		method: ['GET', 'POST', 'DELETE'], url: '/mcp', bodyLimit: 2 * 1024 * 1024,
		handler: async (req, reply) => {
			if (req.headers.origin) requireSameOrigin(req)
			const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
			const who = token ? keys.find(token) : null
			if (!who) throw new HttpError(401, 'This key is not valid. Make a new one on the board, under Agents.')
			if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send({ error: 'Use POST.' })
			const answer = await mcp.answer(who, req.body)
			return answer ? answer : reply.code(202).send()
		},
	})
	app.post('/api/agent-servers', async (req) => {
		const { name, cli } = parse(AddServerRequest, req.body)
		return agents.addServer(req.login.member, name, cli)
	})
	app.delete('/api/agent-servers/:id', async (req) => {
		agents.removeServer(req.login.member, param(req, 'id'))
		return { ok: true }
	})
	app.get('/api/agent-servers/:id/found', async (req) => {
		const found = agents.findSessions(req.login.member, param(req, 'id'), ((req.query as { q?: string }).q ?? '').slice(0, 200))
		runs.wake(param(req, 'id'))
		return { sessions: await found }
	})
	app.post('/api/sessions', async (req) => ({ id: agents.add(req.login.member, parse(AddSessionRequest, req.body)) }))
	app.patch('/api/sessions/:id', async (req) => {
		agents.update(req.login.member, param(req, 'id'), parse(UpdateSessionRequest, req.body))
		runs.wake(agents.row(param(req, 'id')).server_id)
		return { ok: true }
	})
	app.delete('/api/sessions/:id', async (req) => {
		agents.remove(req.login.member, param(req, 'id'))
		return { ok: true }
	})
	app.post('/api/agents/stop-all', async (req) => {
		mustBeAdministrator(req.login.member)
		runs.stopEverything()
		return { ok: true }
	})

	// --- agent servers
	app.post('/agent/claim', async (req, reply) => {
		const gone = new AbortController()
		// Not the socket's: that one is used again for the next requests, so listeners would pile up.
		reply.raw.once('close', () => gone.abort())
		return { work: await runs.claim(req.agentServer, parse(ClaimRequest, req.body), gone.signal) }
	})
	app.post('/agent/found-sessions', async (req) => {
		const body = parse(FoundSessionsRequest, req.body)
		agents.answered(req.agentServer, body.requestId, body.sessions, body.error)
		return { ok: true }
	})
	app.post('/agent/answers', async (req) => {
		const body = parse(AnswerRequest, req.body)
		agents.answered(req.agentServer, body.requestId, body.branches ?? body.merged, body.error)
		return { ok: true }
	})
	app.post('/agent/runs/:id/beat', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
		const body = parse(BeatRequest, req.body)
		return runs.beat(req.agentServer, param(req, 'id'), body.progress, body.cliSessionId, body.steps)
	})
	app.post('/agent/runs/:id/tools/:name', async (req) => {
		const { callId, args } = parse(ToolCallRequest, req.body)
		return tools.call(req.agentServer, param(req, 'id'), param(req, 'name'), callId, args)
	})
	app.post('/agent/runs/:id/files', { bodyLimit: AGENT_FILE_MAX_BYTES }, async (req) => {
		const run = runs.active(req.agentServer, param(req, 'id'))
		if (!runs.toolsFor(run).includes('attach_file')) throw new HttpError(403, 'This turn may not attach files.')
		const name = String((req.query as { name?: string }).name ?? 'file').replace(/[^\p{L}\p{N}_. -]/gu, '_').slice(0, 100)
		const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
		const file = await assets.saveFile(name, data)
		exec(db, 'INSERT INTO files (id, run_id, name, type, size, w, h) VALUES (?, ?, ?, ?, ?, ?, ?)', file.id, run.id, name, file.type, data.length, file.w, file.h)
		return { id: file.id }
	})
	const pdfOnBoard = async (threadId: string, id: string) => {
		type Pdf = { file?: unknown; name?: unknown }
		const shape = new Canvas(runs.boardOf(threadId)).shapes().find((s) => (s.meta.pdf as Pdf | undefined)?.file === id)
		// People's browsers write this field, so it opens nothing but PDFs.
		if (!shape || (await assets.find(id)).type !== 'application/pdf') return undefined
		return { id, name: String((shape.meta.pdf as Pdf).name ?? 'file.pdf'), author: typeof shape.meta.createdBy === 'string' ? runs.names()(shape.meta.createdBy) : 'someone on the board' }
	}
	app.get('/agent/runs/:id/files/:fileId', async (req, reply) => {
		const run = runs.active(req.agentServer, param(req, 'id'))
		if (!runs.toolsFor(run).includes('open_file')) throw new HttpError(403, 'This turn may not open files.')
		const file = one<{ id: string; name: string; author: string }>(db, `SELECT files.id, files.name, members.name AS author FROM files JOIN comments ON comments.id = comment_id
			JOIN members ON members.id = author_id WHERE files.id = ? AND thread_id = ?`, param(req, 'fileId'), run.thread_id) ?? await pdfOnBoard(run.thread_id, param(req, 'fileId'))
		if (!file) throw new HttpError(404, 'There is no such file in this thread or on the board. Use the id shown next to its name in the comments, or pdf.file from read_board.')
		const { stream, type, size } = await assets.open(file.id)
		return reply.headers({ 'content-type': type, 'content-length': size, 'x-file-name': encodeURIComponent(file.name), 'x-file-author': encodeURIComponent(file.author) }).send(stream)
	})
	app.post('/agent/runs/:id/share', async (req) => runs.shareFolder(runs.active(req.agentServer, param(req, 'id'))))
	app.post('/agent/runs/:id/complete', { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
		runs.complete(req.agentServer, param(req, 'id'), parse(CompleteRequest, req.body))
		return { ok: true }
	})
	app.post('/agent/jobs/:id', async (req) => runs.updateJob(req.agentServer, param(req, 'id'), parse(JobUpdate, req.body)))

	// Open pages compare this with the script they run, to offer a reload after a new build.
	const index = config.webDir && join(config.webDir, 'index.html')
	app.get('/api/build', async () => ({ script: index && existsSync(index) ? (/<script[^>]* src="([^"]+)"/.exec(await readFile(index, 'utf8'))?.[1] ?? null) : null }))
	if (index) {
		watchFile(index, { interval: 1000, persistent: false }, () => boards.send({ type: 'build' }))
		app.addHook('onClose', async () => unwatchFile(index))
	}
	if (config.webDir && existsSync(config.webDir)) await app.register(fastifyStatic, { root: config.webDir })

	app.addHook('preClose', async () => runs.close())
	app.addHook('onClose', async () => {
		await Promise.all([boards.close(), renderer.close()])
		db.close()
	})

	return { app, accounts, boards, agents, runs, renderer }
}

const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
	const result = schema.safeParse(value)
	if (result.success) return result.data
	const issue = result.error.issues[0]!
	throw new HttpError(400, `${issue.path.join('.') || 'request'}: ${issue.message}`)
}

function originOf(req: FastifyRequest) {
	try {
		return new URL(req.headers.origin ?? '')
	} catch {
		return null
	}
}

function requireSameOrigin(req: FastifyRequest) {
	if (originOf(req)?.host !== req.headers.host) throw new HttpError(403, 'This request came from another site.')
}
