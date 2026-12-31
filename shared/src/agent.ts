import { z } from 'zod'
import type { Cli, FoundSession, Level, Step } from './index.ts'

// What the board and an agent server say to each other. The agent server always calls the board.

/** One CLI turn, ready to run. */
export interface AgentRun {
	id: string
	session: {
		id: string
		name: string
		/** The CLI's own session to resume, or null to start one. */
		cliSessionId: string | null
		/** Resume into a copy and leave the original untouched. */
		fork: boolean
		folder: string | null
		model: string | null
	}
	level: Level
	workspace: string | null
	threadId: string
	threadNumber: number
	prompt: string
	/** Folders that other agents let this one read in this thread. */
	shared: { sessionId: string; agent: string; workspace: string }[]
	tools: string[]
	maxMinutes: number
}

export interface AgentJob {
	agentName: string
	id: string
	threadId: string
	threadNumber: number
	workspace: string
	command: string
	gpu: boolean
	hours: number
}

/** Raise this when agent servers have to be restarted to work well with the board. */
export const AGENT_PROTOCOL = 5

/** What the board wants to know from an agent server, on behalf of its owner. */
export type Question =
	| { type: 'find-sessions'; query: string }
	| { type: 'branches'; workspace: string; branch: string }
	| { type: 'merge'; workspace: string; branch: string; commit: string | null; into: string }
export type Work = { type: 'run'; run: AgentRun } | (Question & { requestId: string })

export const ClaimRequest = z.object({
	/** Agent servers from before this was sent count as 1. */
	protocol: z.number().int().default(1),
	version: z.string().max(200),
	problem: z.string().max(2000).nullable(),
	workspaces: z
		.array(z.object({ name: z.string(), git: z.boolean(), gpu: z.boolean(), network: z.boolean(), maxHours: z.number() }))
		.max(200),
	/** Runs this agent server is working on. Any other run of its that the board thinks is running was lost. */
	running: z.array(z.string()).max(100),
	/** Jobs it is looking after. */
	jobs: z.array(z.string().max(100)).max(1000).default([]),
	/** False while it is at its limit; it still answers other requests. */
	hasRoom: z.boolean(),
	waitMs: z.number().int().min(0).max(30_000).default(25_000),
})

const StepUpdate = z.object({
	id: z.string().max(200),
	kind: z.enum(['request', 'message', 'thought', 'command', 'tool', 'file', 'web']),
	text: z.string().max(10_000),
	input: z.string().max(20_000).nullable(),
	output: z.string().max(20_000).nullable(),
	state: z.enum(['running', 'ok', 'failed']),
	startedAt: z.number().int(),
	endedAt: z.number().int().nullable(),
}) satisfies z.ZodType<Step>

export const BeatRequest = z.object({
	/** New steps, and steps that changed. */
	steps: z.array(StepUpdate).max(100).default([]),
	progress: z.array(z.string().max(500)).max(50).default([]),
	cliSessionId: z.string().max(200).nullish(),
})
export interface BeatResponse {
	stop: boolean
}

export const Diff = z.object({
	branch: z.string().max(200),
	workspace: z.string().max(200),
	stat: z.string().max(20_000),
	patch: z.string().max(300_000),
	commit: z.string().max(100).nullish(),
})

export const CompleteRequest = z.object({
	outcome: z.enum(['done', 'failed', 'cancelled']),
	final: z.string().max(200_000).default(''),
	error: z.string().max(4000).nullish(),
	cliSessionId: z.string().max(200).nullish(),
	diff: Diff.nullish(),
})

export const FoundSessionsRequest = z.object({
	requestId: z.string(),
	error: z.string().max(1000).nullish(),
	sessions: z
		.array(
			z.object({
				id: z.string(),
				title: z.string().max(300),
				folder: z.string().max(1000).nullable(),
				workspace: z.string().nullish(),
				updatedAt: z.number(),
				active: z.boolean(),
			}) satisfies z.ZodType<FoundSession>
		)
		.max(200),
})

/** The answer to a question about a repository. */
export const AnswerRequest = z.object({
	requestId: z.string(),
	error: z.string().max(2000).nullish(),
	branches: z.array(z.object({ name: z.string().max(250), current: z.boolean(), merged: z.boolean() })).max(200).optional(),
	merged: z.object({ into: z.string().max(250), commit: z.string().max(100) }).optional(),
})

export const ToolCallRequest = z.object({ callId: z.string().min(1).max(100), args: z.unknown() })
export interface ToolResult {
	text: string
	/** Base64, a PNG unless imageType says otherwise. */
	image?: string
	imageType?: string
	error?: boolean
	/** Set by start_job: what the agent server must now start. */
	job?: AgentJob
}

export const JobUpdate = z.object({
	state: z.enum(['queued', 'running', 'done', 'failed', 'stopped', 'lost']),
	exitCode: z.number().int().nullable().default(null),
	commit: z.string().max(100).nullable().default(null),
	log: z.string().max(100_000).default(''),
	startedAt: z.number().nullable().default(null),
	endedAt: z.number().nullable().default(null),
	diff: Diff.nullish(),
})

export type { Cli }
