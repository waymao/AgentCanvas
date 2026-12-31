import type { BoardMessage, Thread } from '@ai-board/shared'
import { useCallback, useMemo, useState } from 'react'
import { api } from './api.ts'

/** Threads by id. Replies and live updates can arrive in any order, so the newest `rev` wins. */
export function useThreads(boardId: string) {
	const [byId, setById] = useState<ReadonlyMap<string, Thread>>(new Map())

	const merge = useCallback((incoming: Thread[]) => {
		setById((current) => {
			const next = new Map(current)
			for (const t of incoming) if ((next.get(t.id)?.rev ?? -1) < t.rev) next.set(t.id, t)
			return next
		})
	}, [])

	return useMemo(
		() => ({
			byId,
			refresh: async () => merge(await api.threads(boardId)),
			receive: (message: BoardMessage) => {
				if (message.type === 'thread') merge([message.thread])
			},
			create: async (thread: Parameters<typeof api.createThread>[1]) => {
				const created = await api.createThread(boardId, thread)
				merge([created])
				return created
			},
			debate: async (debate: Parameters<typeof api.startDebate>[1]) => {
				const created = await api.startDebate(boardId, debate)
				merge([created])
				return created
			},
			reply: async (id: string, body: string, suggestOnly: boolean) => merge([await api.addComment(boardId, id, body, suggestOnly)]),
			rewind: async (id: string, change: Parameters<typeof api.rewind>[2]) => {
				const { thread, skipped } = await api.rewind(boardId, id, change)
				merge([thread])
				return skipped
			},
			update: async (id: string, change: Parameters<typeof api.updateThread>[2]) => merge([await api.updateThread(boardId, id, change)]),
		}),
		[boardId, byId, merge]
	)
}

export type ThreadStore = ReturnType<typeof useThreads>
