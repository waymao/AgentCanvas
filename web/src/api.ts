import type {
	AccessKeyView,
	ActivityRun, AddSessionRequest, AgentServerView, BoardView, BranchInfo, Cli, CreateThreadRequest, DebateAction, FoundSession, Member, MergeResult, PageInfo, PageRevision, PageView, RunAction, RunActivity, SavePageRequest,
	SessionView, StartDebateRequest, SuggestionAction, Thread, UpdateBoardRequest, UpdateSessionRequest, UpdateThreadRequest,
} from '@ai-board/shared'
import type { z } from 'zod'

export class ApiError extends Error {
	readonly status: number
	/** The whole answer, for errors that carry more than a message. */
	readonly data: unknown
	constructor(status: number, message: string, data?: unknown) {
		super(message)
		this.status = status
		this.data = data
	}
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
	const file = body instanceof Blob
	let res: Response
	try {
		res = await fetch(`/api${path}`, {
			method,
			...(body !== undefined && {
				headers: { 'Content-Type': file ? body.type : 'application/json' },
				body: file ? body : JSON.stringify(body),
			}),
		})
	} catch {
		throw new ApiError(0, 'Could not reach the board server. Check your connection and try again.')
	}
	const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
	if (!res.ok || !data) throw new ApiError(res.status, data?.error ?? 'The board server is not responding.', data)
	return data
}

const threads = (boardId: string) => `/boards/${boardId}/threads`

const pageUrl = (boardId: string, what: string, path: string) => `/boards/${boardId}/page${what}?path=${encodeURIComponent(path)}`
export const pictureUrl = (boardId: string, path: string) => `/api${pageUrl(boardId, '/picture', path)}`

export const api = {
	boards: () => request<{ boards: BoardView[] }>('GET', '/boards').then((r) => r.boards),
	createBoard: (name: string, isPrivate: boolean) => request<{ id: string }>('POST', '/boards', { name, private: isPrivate }).then((r) => r.id),
	updateBoard: (id: string, change: z.input<typeof UpdateBoardRequest>) => request('PATCH', `/boards/${id}`, change),

	me: () => request<{ member: Member }>('GET', '/me').then((r) => r.member),
	login: (name: string, password: string) =>
		request<{ member: Member }>('POST', '/login', { name, password }).then((r) => r.member),
	acceptInvite: (token: string, name: string, password: string) =>
		request<{ member: Member }>('POST', '/invites/accept', { token, name, password }).then((r) => r.member),
	logout: () => request('POST', '/logout'),
	members: () => request<{ members: Member[] }>('GET', '/members').then((r) => r.members),
	createInvite: () => request<{ token: string }>('POST', '/invites').then((r) => r.token),
	uploadPdf: (file: File) => request<{ id: string }>('POST', '/pdfs', new Blob([file], { type: 'application/pdf' })).then((r) => r.id),
	uploadAsset: (file: File) => request<{ id: string }>('POST', '/assets', file).then((r) => r.id),
	threads: (boardId: string) => request<{ threads: Thread[] }>('GET', threads(boardId)).then((r) => r.threads),
	createThread: (boardId: string, thread: z.input<typeof CreateThreadRequest>) =>
		request<{ thread: Thread }>('POST', threads(boardId), thread).then((r) => r.thread),
	addComment: (boardId: string, id: string, body: string, suggestOnly: boolean) =>
		request<{ thread: Thread }>('POST', `${threads(boardId)}/${id}/comments`, { body, suggestOnly }).then((r) => r.thread),
	updateThread: (boardId: string, id: string, change: z.input<typeof UpdateThreadRequest>) =>
		request<{ thread: Thread }>('PATCH', `${threads(boardId)}/${id}`, change).then((r) => r.thread),
	stopSharing: (boardId: string, id: string, sessionId: string) =>
		request<{ thread: Thread }>('DELETE', `${threads(boardId)}/${id}/shares/${sessionId}`).then((r) => r.thread),
	startDebate: (boardId: string, debate: z.input<typeof StartDebateRequest>) =>
		request<{ thread: Thread }>('POST', `/boards/${boardId}/debates`, debate).then((r) => r.thread),

	build: () => request<{ script: string | null }>('GET', '/build').then((r) => r.script),
	rewind: (boardId: string, id: string, change: { commentId: string; body: string; suggestOnly: boolean; undo: boolean }) =>
		request<{ thread: Thread; skipped: number }>('POST', `${threads(boardId)}/${id}/rewind`, change),
	branches: (threadId: string) => request<{ branches: BranchInfo[] }>('GET', `/threads/${threadId}/branches`).then((r) => r.branches),
	merge: (threadId: string, into: string, commit: string | null) => request<MergeResult>('POST', `/threads/${threadId}/merge`, { into, commit }),
	stopMonitoring: (threadId: string, sessionId: string) => request('DELETE', `/threads/${threadId}/monitors/${sessionId}`),
	stopThread: (id: string) => request('POST', `/threads/${id}/stop`),
	run: (id: string, action: z.input<typeof RunAction>['action']) => request<{ undone?: number; skipped?: number }>('POST', `/runs/${id}`, { action }),
	suggestion: (id: string, action: z.input<typeof SuggestionAction>['action']) => request('POST', `/suggestions/${id}`, { action }),
	stopJob: (id: string) => request('POST', `/jobs/${id}/stop`),
	debate: (id: string, action: z.input<typeof DebateAction>['action']) => request('POST', `/debates/${id}`, { action }),

	agents: () => request<{ servers: AgentServerView[]; sessions: SessionView[] }>('GET', '/agents'),
	keys: () => request<{ keys: AccessKeyView[] }>('GET', '/keys').then((r) => r.keys),
	addKey: (name: string) => request<{ id: string; token: string }>('POST', '/keys', { name }),
	removeKey: (id: string) => request('DELETE', `/keys/${id}`),
	addServer: (name: string, cli: Cli) => request<{ id: string; token: string }>('POST', '/agent-servers', { name, cli }),
	removeServer: (id: string) => request('DELETE', `/agent-servers/${id}`),
	findSessions: (serverId: string, query: string) =>
		request<{ sessions: FoundSession[] }>('GET', `/agent-servers/${serverId}/found?q=${encodeURIComponent(query)}`).then((r) => r.sessions),
	addSession: (session: z.input<typeof AddSessionRequest>) => request<{ id: string }>('POST', '/sessions', session),
	updateSession: (id: string, change: z.input<typeof UpdateSessionRequest>) => request('PATCH', `/sessions/${id}`, change),
	removeSession: (id: string) => request('DELETE', `/sessions/${id}`),
	sessionRuns: (id: string) => request<{ runs: ActivityRun[] }>('GET', `/sessions/${id}/runs`).then((r) => r.runs),
	runSteps: (id: string, after: number) => request<RunActivity>('GET', `/runs/${id}/steps?after=${after}`),
	stopAll: () => request('POST', '/agents/stop-all'),

	pages: (boardId: string) => request<{ pages: PageInfo[] }>('GET', `/boards/${boardId}/pages`).then((r) => r.pages),
	page: (boardId: string, path: string) => request<{ page: PageView }>('GET', pageUrl(boardId, '', path)).then((r) => r.page),
	savePage: (boardId: string, page: z.input<typeof SavePageRequest>) => request<{ page: PageView }>('PUT', `/boards/${boardId}/page`, page).then((r) => r.page),
	uploadPicture: (boardId: string, file: File) => request<{ path: string }>('POST', `/boards/${boardId}/page/picture`, file).then((r) => r.path),
	pageHistory: (boardId: string, path: string) => request<{ revisions: PageRevision[] }>('GET', pageUrl(boardId, '/history', path)).then((r) => r.revisions),
	pageRevision: (boardId: string, path: string, commit: string) =>
		request<{ text: string }>('GET', `${pageUrl(boardId, '/revision', path)}&commit=${commit}`).then((r) => r.text),
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
