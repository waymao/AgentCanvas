import type { AgentServerView, PageInfo, SessionView } from '@ai-board/shared'
import { useCallback, useMemo, useRef, useState } from 'react'
import { api } from './api.ts'

/** The agent sessions this person can use, and the pages of this board. */
export function useAgents(boardId: string) {
	const [data, setData] = useState<{ servers: AgentServerView[]; sessions: SessionView[]; pages: PageInfo[] }>({ servers: [], sessions: [], pages: [] })
	const timer = useRef<number | undefined>(undefined)
	const refresh = useCallback(async () => {
		const [agents, pages] = await Promise.all([api.agents(), api.pages(boardId)])
		setData({ ...agents, pages })
	}, [boardId])
	/** Many changes can arrive together, so they are answered with one request. */
	const refreshSoon = useCallback(() => {
		clearTimeout(timer.current)
		timer.current = window.setTimeout(() => void refresh().catch(() => {}), 150)
	}, [refresh])
	return useMemo(() => ({ ...data, refresh, refreshSoon }), [data, refresh, refreshSoon])
}
export type AgentStore = ReturnType<typeof useAgents>
