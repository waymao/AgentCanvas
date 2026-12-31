import { useCallback, useEffect, useRef, useState } from 'react'

const read = () => new URLSearchParams(location.hash.slice(1))
const linkTo = (board: string, page: string | null) => `#board=${encodeURIComponent(board)}${page ? `&page=${encodeURIComponent(page)}` : ''}`
/** How many steps back the board itself is. 0 when a link or a reload led straight to a page. */
const stepsIn = () => Number((history.state as { pages?: number } | null)?.pages) || 0

/** The open page of a board. It is part of the address, so the browser's Back button returns to the board. */
export function usePageInAddress(board: string) {
	const [page, setPage] = useState(() => read().get('page') || null)
	/** Set while the browser goes back to the board, with the page to open once it is there. */
	const leaving = useRef<{ next: string | null } | null>(null)

	const open = useCallback((path: string | null) => {
		if (leaving.current) {
			leaving.current.next = path
			return
		}
		const now = read().get('page') || null
		if (path === now) return
		if (path) history.pushState({ pages: stepsIn() + 1 }, '', linkTo(board, path))
		else if (stepsIn()) {
			// Goes back instead of adding a step, so that Back does not open the closed page again.
			leaving.current = { next: null }
			history.go(-stepsIn())
		} else history.replaceState(null, '', linkTo(board, null))
		setPage(path)
	}, [board])

	useEffect(() => {
		const onMove = () => {
			const next = leaving.current?.next
			leaving.current = null
			if (read().get('board') !== board) return
			setPage(read().get('page') || null)
			if (next) open(next)
		}
		addEventListener('popstate', onMove)
		return () => removeEventListener('popstate', onMove)
	}, [board, open])
	return [page, open] as const
}
