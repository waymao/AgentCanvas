import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import {
	AGENT_FILE_MAX_BYTES, AGENT_PROTOCOL, type AgentRun, type AnswerRequest, type BeatResponse, type ClaimRequest, type CompleteRequest, TOOLS, type ToolResult, type Work,
} from '@ai-board/shared'
import type { z } from 'zod'
import { type Adapter, short } from './adapters/adapter.ts'
import { BoardClient, BoardError } from './board.ts'
import { type AgentConfig, workspaceInfo, workspaceOf } from './config.ts'
import { changes, readOnly, type WorkFolder, writable } from './folders.ts'
import { Jobs } from './jobs.ts'
import { branches, merge } from './merge.ts'
import type { Mount } from './sandbox.ts'
import { sshNote } from './ssh.ts'
import { openFile, receivedMount, share, sharedWith } from './sharing.ts'
import { Steps } from './steps.ts'
import { runTurn, type TurnOptions } from './turn.ts'

const BEAT_MS = Number(process.env.AI_BOARD_BEAT_MS || 2000)
/** Tools that give the person an answer. */
const ANSWERS = ['reply', 'ask', 'submit_position', 'nothing_new']
/** What a turn can use: its folder, the folders shared with it, and a place for the files it opens. */
interface Reach { folder: WorkFolder | null; shared: Mount[]; received: string | null }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Takes work from the board and runs it with one CLI. */
export class AgentServer {
	private readonly config: AgentConfig
	private readonly adapter: Adapter
	private readonly board: BoardClient
	private readonly jobs: Jobs
	private readonly running = new Map<string, AbortController>()
	private stopping = false
	version = ''
	/** Why this server may not take work. Shown in the board's settings. */
	problem: string | null = null

	constructor(config: AgentConfig, adapter: Adapter) {
		this.config = config
		this.adapter = adapter
		this.board = new BoardClient(config)
		this.jobs = new Jobs(config, this.board)
	}

	async start() {
		const ticker = setInterval(() => void this.jobs.tick(), BEAT_MS)
		let connected: boolean | null = null
		while (!this.stopping) {
			const request: z.input<typeof ClaimRequest> = {
				protocol: AGENT_PROTOCOL, version: this.version, problem: this.problem, running: [...this.running.keys()], jobs: this.jobs.ids(), hasRoom: this.running.size < this.config.parallel,
				workspaces: [...this.config.workspaces.values()].map(workspaceInfo),
				// The first answer comes at once, to show that the connection works. While busy, come back
				// soon, so a free place is used quickly.
				waitMs: !connected ? 0 : this.running.size ? 2000 : 25_000,
			}
			try {
				const { work } = await this.board.post<{ work: Work | null }>('/claim', request, 40_000)
				if (connected !== true) console.log(`${this.config.name}: Connected to ${this.config.board}`)
				connected = true
				if (work?.type === 'run') void this.run(work.run)
				else if (work?.type === 'find-sessions') void this.find(work.requestId, work.query)
				else if (work) void this.answer(work)
			} catch (e) {
				if (connected !== false) console.error(`${this.config.name}: ${(e as Error).message}`)
				connected = false
				await sleep(e instanceof BoardError && e.status === 401 ? 15_000 : 2000)
			}
		}
		clearInterval(ticker)
	}

	stop() {
		this.stopping = true
	}

	private async find(requestId: string, query: string) {
		const result = await this.adapter.findSessions(query).then(
			(sessions) => ({ sessions: sessions.map((s) => ({ ...s, workspace: workspaceOf(this.config.workspaces, s.folder) })), error: null }),
			(e: Error) => ({ sessions: [], error: `Could not list the sessions: ${e.message}`.slice(0, 1000) })
		)
		await this.board.post('/found-sessions', { requestId, ...result }).catch((e) => console.error(e.message))
	}

	/** Looks at a repository, or merges in it, for its owner. */
	private async answer(q: Extract<Work, { type: 'branches' | 'merge' }>) {
		const answer: z.input<typeof AnswerRequest> = { requestId: q.requestId }
		try {
			const w = this.config.workspaces.get(q.workspace)
			if (!w) throw new Error(`The folder ${q.workspace} is not registered on this machine.`)
			if (q.type === 'branches') answer.branches = await branches(w, q.branch)
			else {
				answer.merged = await merge(w, q)
				console.log(`Merged ${q.branch} into ${q.into} in ${w.name}`)
			}
		} catch (e) {
			answer.error = (e as Error).message.slice(0, 2000)
		}
		await this.board.postSafely('/answers', answer, { giveUpAfterMs: 30_000 }).catch((e) => console.error(e.message))
	}

	private async run(run: AgentRun) {
		const stop = new AbortController()
		this.running.set(run.id, stop)
		console.log(`#${run.threadNumber} @${run.session.name}: started`)
		let progress: string[] = []
		const steps = new Steps()
		let sessionId: string | null = null
		const report = async () => {
			const lines = progress
			const news = steps.take()
			progress = []
			try {
				const answer = await this.board.post<BeatResponse>(`/runs/${run.id}/beat`, { progress: lines, steps: news, cliSessionId: sessionId })
				if (answer.stop) stop.abort()
			} catch (e) {
				// Try again with the next one, unless the board will never take it. The heartbeat itself matters more.
				if (e instanceof BoardError && e.status >= 400 && e.status < 500) return
				progress = [...lines, ...progress].slice(-20)
				steps.putBack(news)
			}
			return news.length
		}
		const beat = setInterval(report, BEAT_MS)

		let result: z.input<typeof CompleteRequest>
		let received: string | null = null
		try {
			const folder = await this.folder(run)
			const shared = sharedWith(run, folder)
			if (folder) received = await mkdtemp(join(tmpdir(), 'aib-files-'))
			const reach: Reach = { folder, shared: shared.mounts, received }
			let answered = false
			const { sshHosts } = this.config
			const options: TurnOptions = {
				name: run.session.name, prompt: this.whereabouts(run, folder) + (run.level === 'work' && sshHosts.length ? sshNote(sshHosts) : '') + shared.note + run.prompt, cliSessionId: run.session.cliSessionId, fork: run.session.fork, sessionFolder: run.session.folder, model: run.session.model,
				level: run.level, folder: folder && { ...folder, mounts: [...folder.mounts, ...shared.mounts, receivedMount(received!)] }, tools: run.tools, sshHosts, maxMinutes: run.maxMinutes, stop: stop.signal,
				call: async (name, args) => {
					const answer = await this.call(run, reach, name, args)
					if (ANSWERS.includes(name) && !answer.error) answered = true
					return answer
				},
				onStep: (change) => {
					const line = steps.apply(change)
					if (line) progress = [...progress, short(line)].slice(-20)
				},
			}
			let out = await runTurn(this.adapter, options)
			if (!out.error && !answered && !out.final.trim() && out.cliSessionId && !stop.signal.aborted) {
				// Models sometimes stop without a word. One reminder is usually enough.
				const tool = run.tools.includes('submit_position') ? 'submit_position' : 'reply'
				steps.nextPart()
				out = await runTurn(this.adapter, { ...options, prompt: `You stopped without answering. Finish what is left, then call the board tool ${tool} once${run.tools.includes('nothing_new') ? ', or nothing_new if there is no news' : ''}.`, cliSessionId: out.cliSessionId, fork: false })
			}
			sessionId = out.cliSessionId
			const workspace = run.level === 'work' ? this.config.workspaces.get(run.workspace!) : undefined
			const diff = workspace && folder ? await changes(workspace, folder) : null
			result = {
				outcome: stop.signal.aborted ? 'cancelled' : out.error ? 'failed' : 'done',
				final: out.final.slice(0, 200_000), error: out.error?.slice(0, 4000), cliSessionId: out.cliSessionId, diff,
			}
		} catch (e) {
			result = { outcome: 'failed', error: (e as Error).message.slice(0, 4000) }
		}
		clearInterval(beat)
		// What is left goes first, because the board takes nothing more once the turn is over.
		for (let tries = 0; tries < 20 && (await report()); tries++);
		if (received) await rm(received, { recursive: true, force: true })
		// The board ignores a second report of the same turn, so this is safe to repeat.
		await this.board.postSafely(`/runs/${run.id}/complete`, result).catch((e) => console.error(e.message))
		this.running.delete(run.id)
		console.log(`#${run.threadNumber} @${run.session.name}: ${result.outcome}${result.error ? ` (${result.error.split('\n')[0]})` : ''}`)
	}

	/** A session can remember the real path of a Git folder, but it works in a copy that is somewhere else. */
	private whereabouts(run: AgentRun, folder: WorkFolder | null) {
		const real = this.config.workspaces.get(run.workspace ?? '')?.path
		if (!folder?.branch || !real) return ''
		return `## Where your folder is\nWork in ${folder.path}. It is your own copy of ${real} for this thread, on the branch ${folder.branch.name}. Use it wherever you remember the old path. It holds only what was committed to Git.\nYou can read the original, ${real}, but not change it. Use it for what is not in Git, such as a Python environment (.venv), data, weights and uncommitted changes. An environment there may load the original's code, so put your copy first, for example with PYTHONPATH.\nTo bring in newer commits: git fetch ${real} <branch> && git merge FETCH_HEAD\n\n`
	}

	private async folder(run: AgentRun): Promise<WorkFolder | null> {
		if (run.level === 'discuss') return null
		const workspace = this.config.workspaces.get(run.workspace ?? '')
		if (!workspace) throw new Error(`The folder ${run.workspace} is not registered on this machine.`)
		return run.level === 'work' ? writable(workspace, { id: run.threadId, number: run.threadNumber }) : readOnly(workspace)
	}

	/** Passes a tool call to the board. Its id stays the same when it has to be sent again. */
	private async call(run: AgentRun, reach: Reach, name: string, args: unknown): Promise<ToolResult> {
		if (!run.tools.includes(name)) return { text: `The tool ${name} is not available in this turn.`, error: true }
		try {
			if (name === 'attach_file') return await this.attach(run, reach.folder, args)
			if (name === 'open_file') return await this.open(run, reach.received, args)
			if (name === 'share_folder' && reach.folder) {
				share(run.threadId, run.session.id, reach.folder)
				return await this.board.postSafely<ToolResult>(`/runs/${run.id}/share`, {}, { giveUpAfterMs: 60_000 })
			}
			const result = await this.board.postSafely<ToolResult>(`/runs/${run.id}/tools/${name}`, { callId: randomUUID(), args }, { giveUpAfterMs: 60_000, timeoutMs: 60_000 })
			if (result.job) await this.jobs.add(result.job, reach.shared)
			return result
		} catch (e) {
			return { text: (e as Error).message, error: true }
		}
	}

	private async open(run: AgentRun, received: string | null, raw: unknown): Promise<ToolResult> {
		const parsed = TOOLS.open_file.args.safeParse(raw)
		if (!parsed.success) return { text: 'Wrong arguments. Expected: {"id": the id shown next to the file in the thread, "from"?: number, "page"?: number}', error: true }
		const { id, ...part } = parsed.data
		return openFile(id, await this.board.download(`/runs/${run.id}/files/${encodeURIComponent(id)}`), part, received)
	}

	private async attach(run: AgentRun, folder: WorkFolder | null, raw: unknown): Promise<ToolResult> {
		const parsed = TOOLS.attach_file.args.safeParse(raw)
		if (!parsed.success || !folder) return { text: 'Give path: a file in your folder.', error: true }
		const path = resolve(folder.path, parsed.data.path)
		// Checked after following links, so a link cannot lead out of the folder.
		const real = existsSync(path) ? realpathSync(path) : null
		const roots = [folder.path, folder.branch?.original].filter((p) => p !== undefined).map((p) => realpathSync(p) + sep)
		if (!real || !roots.some((root) => real.startsWith(root)) || !statSync(real).isFile()) return { text: `There is no file ${parsed.data.path} in your folder.`, error: true }
		if (statSync(real).size > AGENT_FILE_MAX_BYTES) return { text: `That file is too large. The limit is ${AGENT_FILE_MAX_BYTES / 1024 / 1024} MB. Another agent of your owner can read it in place after you call share_folder.`, error: true }
		const { id } = await this.board.post<{ id: string }>(`/runs/${run.id}/files?name=${encodeURIComponent(basename(path))}`, await readFile(real), 300_000)
		return { text: `Attached. File id: ${id}. It is sent with your next comment, where people and other agents can open it.` }
	}
}
