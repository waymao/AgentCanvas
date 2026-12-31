import { z } from 'zod'

export const PASSWORD_MIN_LENGTH = 10
export const COMMENT_MAX_LENGTH = 20_000
export const ASSET_MAX_BYTES = 20 * 1024 * 1024
export const PDF_MAX_BYTES = 100 * 1024 * 1024
/** Photos and videos in pages. */
export const PAGE_MEDIA_MAX_BYTES = 100 * 1024 * 1024
/** Files that agents attach, such as model weights. */
export const AGENT_FILE_MAX_BYTES = 200 * 1024 * 1024

/** The owner is the administrator of the whole installation. Each board has an owner of its own. */
export type MemberRole = 'owner' | 'member'
export type MemberKind = 'person' | 'agent'

export interface Member {
	id: string
	name: string
	color: string
	kind: MemberKind
	role: MemberRole
}

export const CLIS = ['codex', 'agy', 'claude', 'fake'] as const
export type Cli = (typeof CLIS)[number]
export const CLI_NAMES: Record<Cli, string> = { codex: 'Codex', agy: 'agy', claude: 'Claude Code', fake: 'Test agent' }

/** What an agent may do. Each level includes the ones before it. */
export const LEVELS = ['discuss', 'read', 'work'] as const
export type Level = (typeof LEVELS)[number]
export const lowerLevel = (a: Level, b: Level): Level => (LEVELS.indexOf(a) < LEVELS.indexOf(b) ? a : b)

/** One board. Accounts and agents are shared by all boards; items, threads and pages are not. */
export interface BoardView {
	id: string
	name: string
	archived: boolean
	openThreads: number
	/** Changes with every change of the canvas. */
	version: number
	owner: Pick<Member, 'id' | 'name'> | null
	/** Only its owner and the people they chose can open it. */
	private: boolean
	/** The chosen people. Only the owner sees them. */
	people: string[]
	/** The administrator also sees private boards that they cannot open. */
	canOpen: boolean
	/** Whether this person may rename it, archive it and give it to another owner. */
	yours: boolean
}

export interface Attachment {
	id: string
	name: string
	type: string
	size: number
}

export interface Comment {
	id: string
	author: Pick<Member, 'id' | 'name' | 'color' | 'kind'>
	body: string
	createdAt: number
	/** The agent turn that wrote it, if any. */
	runId: string | null
	kind: 'comment' | 'question' | 'turn' | 'system'
	files: Attachment[]
}

export type RunState =
	| 'approval' // waits for the session's owner to allow it
	| 'queued'
	| 'running'
	| 'done'
	| 'failed'
	| 'interrupted'
	| 'cancelled'

export interface RunView {
	id: string
	sessionId: string
	agentName: string
	requestedBy: string
	/** The agent that asked for this turn on that person's behalf. */
	via: string | null
	/** A check is a look at something the agent monitors. */
	kind: 'message' | 'job' | 'debate' | 'check'
	state: RunState
	level: Level
	suggestOnly: boolean
	createdAt: number
	startedAt: number | null
	endedAt: number | null
	/** Latest progress lines while it runs. */
	progress: string[]
	error: string | null
	/** Board items and pages it changed and that can still be undone or kept. */
	changed: { items: string[]; pages: string[] }
	review: 'open' | 'kept' | 'undone'
}

/** One thing an agent did in a turn. */
export interface Step {
	id: string
	/** A `thought` is the model's own reasoning, for CLIs that show it. */
	kind: 'request' | 'message' | 'thought' | 'command' | 'tool' | 'file' | 'web'
	/** What an agent said, or a short name for what it did. */
	text: string
	input: string | null
	output: string | null
	state: 'running' | 'ok' | 'failed'
	startedAt: number
	endedAt: number | null
}
/** A turn, in the list of what an agent did. */
export interface ActivityRun extends Pick<RunView, 'id' | 'sessionId' | 'agentName' | 'requestedBy' | 'kind' | 'state' | 'error' | 'createdAt' | 'startedAt' | 'endedAt'> {
	threadId: string
	threadNumber: number
	boardId: string
	boardName: string
}
export interface RunActivity {
	run: ActivityRun
	/** Whether the viewer owns the agent, and so sees commands, files and output. */
	full: boolean
	steps: Step[]
	/** Send it with the next request, to get only what is new. */
	rev: number
}

export interface SuggestionView {
	id: string
	runId: string
	agentName: string
	target: { itemId: string } | { page: string }
	oldText: string
	newText: string
	/** Set instead of new text when the agent proposes something other than a text change. */
	action: string | null
	reason: string
	state: 'open' | 'accepted' | 'rejected' | 'outdated'
}

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'lost'
export interface MonitorView {
	sessionId: string
	agentName: string
	minutes: number
	/** What it watches, in the agent's words. */
	note: string
	nextAt: number
	until: number
	/** The last look that brought no news. */
	lastAt: number | null
	lastStatus: string | null
}

export interface JobView {
	id: string
	runId: string
	agentName: string
	title: string
	command: string
	gpu: boolean
	hours: number
	state: JobState
	exitCode: number | null
	commit: string | null
	log: string
	createdAt: number
	startedAt: number | null
	endedAt: number | null
}

export interface DebateView {
	id: string
	question: string
	participants: { sessionId: string; name: string }[]
	rounds: number
	/** 0 is the opening, then the rebuttals, then the final positions, then the summary. */
	stage: number
	stageName: string
	state: 'running' | 'paused' | 'done' | 'stopped'
	waitingFor: string[]
}

export interface DiffView {
	branch: string
	workspace: string
	stat: string
	patch: string
	/** The newest commit of the branch. Missing for changes from before the board kept it. */
	commit?: string | null
	/** Who runs the agent server that has the repository. Only they can merge. */
	ownerId: string | null
	merged?: { into: string; commit: string; by: string; at: number }[]
}

/** A branch that an agent's work can be merged into. */
export interface BranchInfo {
	name: string
	/** The one checked out in your folder. */
	current: boolean
	/** It already has the agent's work. */
	merged: boolean
}
export const MergeRequest = z.object({ into: z.string().min(1).max(250), commit: z.string().max(100).nullish() })
export interface MergeResult {
	into: string
	commit: string
}

export type ThreadStatus = 'open' | 'approval' | 'queued' | 'running' | 'waiting' | 'experiment' | 'reported' | 'failed'

export interface Thread {
	id: string
	/** Short number, used in branch names such as board/thread-12. */
	number: number
	boardId: string
	/** The tldraw page (canvas) the items were on when the thread started. */
	pageId: string
	/** tldraw shape ids. They stay listed even after an item is deleted from the board. */
	shapeIds: string[]
	/** The Markdown page this thread is about, and the passage it quotes. */
	pagePath: string | null
	quote: string | null
	resolved: boolean
	status: ThreadStatus
	/** The agent that a person last asked here. Replies start with its @ name. */
	sessionId: string | null
	/** The agents in this conversation, which are told about each other. Mentioning one adds it. */
	agents: { id: string; name: string; color: string }[]
	/** How many turns agents may start for each other after each comment by a person. 0 means they cannot. */
	handoffs: number
	/** Agents that let the other agents of their owner read their folder here. */
	shares: { sessionId: string; agentName: string; ownerId: string; workspace: string }[]
	createdAt: number
	/** Grows with every change to any thread, so a client can tell which copy is newer. */
	rev: number
	comments: Comment[]
	runs: RunView[]
	suggestions: SuggestionView[]
	jobs: JobView[]
	/** What agents look at again and again. */
	monitors: MonitorView[]
	debate: DebateView | null
	diff: DiffView | null
}

export interface WorkspaceInfo {
	name: string
	git: boolean
	gpu: boolean
	network: boolean
	maxHours: number
}

export interface AgentServerView {
	id: string
	name: string
	cli: Cli
	ownerId: string
	online: boolean
	version: string | null
	/** Why it cannot take work, for example a failed safety check. */
	problem: string | null
	/** It runs code from before a change that the board relies on. */
	outdated: boolean
	workspaces: WorkspaceInfo[]
}

export interface SessionView extends Member {
	kind: 'agent'
	serverId: string
	cli: Cli
	ownerId: string
	ownerName: string
	workspace: string | null
	folder: string | null
	level: Level
	model: string | null
	instructions: string
	shared: boolean
	paused: boolean
	origin: 'new' | 'existing' | 'copy'
	hasMemory: boolean
	state: 'idle' | 'queued' | 'running' | 'offline' | 'paused'
	/** The level this viewer's requests get, or null when they may not use it. */
	yourLevel: Level | null
	grants: { memberId: string; level: Level }[]
}

/** A session found on the agent's machine that is not on the board yet. */
export interface FoundSession {
	id: string
	title: string
	folder: string | null
	/** The registered folder it was started in, if there is one. Null means the board may not use its folder. */
	workspace?: string | null
	updatedAt: number
	active: boolean
}

export interface PageInfo {
	path: string
	title: string
}
export interface PageView extends PageInfo {
	text: string
	version: string
}
export interface PageRevision {
	commit: string
	author: string
	at: number
	message: string
}

/** Sent over the board's sync socket whenever something outside the canvas changes. */
export type BoardMessage =
	| { type: 'thread'; thread: Thread }
	| { type: 'agents' }
	| { type: 'boards' }
	/** The web app was built again. */
	| { type: 'build' }
	| { type: 'page'; path: string; version: string | null; by: string }

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/** The `@names` in a text, in order, limited to the given names. Skips e-mail addresses and code. */
export function mentionsIn(text: string, names: Iterable<string>): string[] {
	const known = new Set(names)
	const plain = text.replace(/```[\s\S]*?(```|$)|`[^`\n]*`/g, ' ')
	const found = [...plain.matchAll(/(?<![\w@/.-])@([a-z0-9][a-z0-9-]*)/gi)].map((m) => m[1]!.toLowerCase())
	return [...new Set(found)].filter((n) => known.has(n))
}

const name = z.string().trim().min(1).max(60)
const password = z.string().min(PASSWORD_MIN_LENGTH).max(200)
const commentBody = z.string().trim().min(1).max(COMMENT_MAX_LENGTH)

export const LoginRequest = z.object({ name, password: z.string().min(1).max(200) })
export const AcceptInviteRequest = z.object({ token: z.string().min(1).max(100), name, password })
const shapeIds = z.array(z.string().startsWith('shape:').max(200)).max(200)
const agentName = z.string().trim().toLowerCase().regex(AGENT_NAME, 'Use lowercase letters, numbers and dashes')
const level = z.enum(LEVELS)

/** Turns that agents may start for each other, unless a person chooses otherwise. */
export const HANDOFFS = 6
const handoffs = z.number().int().min(0).max(20)

export const CreateThreadRequest = z
	.object({
		shapeIds: shapeIds.default([]),
		pagePath: z.string().max(300).nullish(),
		quote: z.string().max(20_000).nullish(),
		/** The whole paragraphs, list or table that the quote was taken from, so a short quote is not ambiguous. */
		quoteContext: z.string().max(40_000).nullish(),
		body: commentBody,
		suggestOnly: z.boolean().default(false),
		handoffs: handoffs.default(HANDOFFS),
		/** Agents to include besides those mentioned. They do not start until somebody mentions them. */
		agents: z.array(z.string().max(100)).max(50).default([]),
	})
	.refine((r) => r.shapeIds.length > 0 || r.pagePath, 'Choose an item or a page to comment on')
export const AddCommentRequest = z.object({ body: commentBody, suggestOnly: z.boolean().default(false) })
/** Replaces a comment and removes everything after it. */
export const RewindRequest = z.object({
	commentId: z.string().max(100), body: commentBody, suggestOnly: z.boolean().default(false),
	/** Also undo what the removed turns changed on the board and in pages. */
	undo: z.boolean().default(true),
})
export const UpdateThreadRequest = z.object({ resolved: z.boolean().optional(), handoffs: handoffs.optional(), addAgent: z.string().max(100).optional(), removeAgent: z.string().max(100).optional() })

const boardName = z.string().trim().min(1, 'Give the board a name.').max(60)
export const CreateBoardRequest = z.object({ name: boardName, private: z.boolean().default(false) })
export const UpdateBoardRequest = z.object({
	name: boardName.optional(), archived: z.boolean().optional(), ownerId: z.string().max(100).optional(),
	private: z.boolean().optional(), people: z.array(z.string().max(100)).max(500).optional(),
})

export const SavePageRequest = z.object({
	path: z.string().max(300),
	text: z.string().max(1_000_000),
	/** The version being replaced, or null for a new page. */
	version: z.string().max(100).nullable(),
	itemId: z.string().startsWith('shape:').max(200).optional(),
})

/** A key with which a person's own program, such as Claude Code in a terminal, uses the board over MCP. */
export interface AccessKeyView {
	id: string
	name: string
	createdAt: number
	usedAt: number | null
}
export const AddKeyRequest = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Use small letters, digits and dashes.') })
export const AddServerRequest = z.object({ name: z.string().trim().min(1).max(60), cli: z.enum(CLIS) })
export const AddSessionRequest = z.object({
	serverId: z.string(),
	name: agentName,
	workspace: z.string().nullable().default(null),
	level: level.default('discuss'),
	model: z.string().trim().max(100).nullable().default(null),
	instructions: z.string().max(4000).default(''),
	/** Reuse a session that already exists on the machine. */
	existing: z.object({ id: z.string().max(200), folder: z.string().max(1000).nullable() }).optional(),
	/** Start with a copy of the memory of a session on the board. */
	copyOf: z.string().optional(),
})
export const UpdateSessionRequest = z.object({
	name: agentName.optional(),
	level: level.optional(),
	workspace: z.string().nullable().optional(),
	model: z.string().trim().max(100).nullable().optional(),
	instructions: z.string().max(4000).optional(),
	shared: z.boolean().optional(),
	paused: z.boolean().optional(),
	grants: z.array(z.object({ memberId: z.string(), level })).max(200).optional(),
	/** Start over without the earlier conversation. */
	forget: z.literal(true).optional(),
})
export const StartDebateRequest = z.object({
	shapeIds: shapeIds.min(1),
	question: commentBody,
	sessionIds: z.array(z.string()).min(2).max(6),
	summarizerId: z.string().nullable().default(null),
	rounds: z.number().int().min(0).max(5).default(2),
	/** Off by default, so nobody starts with an earlier opinion. */
	useMemory: z.boolean().default(false),
})
export const DebateAction = z.object({ action: z.enum(['pause', 'resume', 'skip', 'stop']) })
export const RunAction = z.object({ action: z.enum(['stop', 'retry', 'approve', 'deny', 'undo', 'keep']) })
export const SuggestionAction = z.object({ action: z.enum(['accept', 'reject']) })

export * from './agent.ts'
export * from './tools.ts'

/** Compares two JSON values, ignoring the order of object keys. */
export function isDeepStrictEqualJson(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true
	if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
	const [x, y] = [a, b] as [Record<string, unknown>, Record<string, unknown>]
	const keys = new Set([...Object.keys(x), ...Object.keys(y)])
	return [...keys].every((k) => isDeepStrictEqualJson(x[k], y[k]))
}
