import type { BoardView, Member } from '@ai-board/shared'
import { useCallback, useEffect, useState } from 'react'
import { ApiError, api, messageOf } from './api.ts'
import { BoardPage } from './BoardPage.tsx'
import { Home } from './Home.tsx'

const readId = () => new URLSearchParams(location.hash.slice(1)).get('board')
export const boardLink = (id: string) => `#board=${encodeURIComponent(id)}`

/** The main page with all boards, or the board in the address. */
export function BoardScreen({ me, onSignedOut }: { me: Member; onSignedOut(): void }) {
	const [boards, setBoards] = useState<BoardView[] | null>(null)
	const [id, setId] = useState(readId)
	const [error, setError] = useState<string | null>(null)
	const refresh = useCallback(async () => {
		try {
			setBoards(await api.boards())
		} catch (e) {
			if (e instanceof ApiError && e.status === 401) onSignedOut()
			throw e
		}
	}, [onSignedOut])

	const load = useCallback(() => {
		setError(null)
		refresh().catch((e) => setError(messageOf(e)))
	}, [refresh])
	useEffect(load, [load])
	useEffect(() => {
		const onHash = () => setId(readId())
		addEventListener('hashchange', onHash)
		return () => removeEventListener('hashchange', onHash)
	}, [])

	const board = boards?.find((b) => b.id === id)
	const usable = !!board && board.canOpen && !board.archived
	useEffect(() => { if (usable) document.title = `${board.name} · AI board` }, [usable, board?.name])

	if (error) {
		return (
			<div className="center">
				<p>{error}</p>
				<button className="primary" onClick={load}>Try again</button>
			</div>
		)
	}
	if (!boards) return <div className="center muted">Opening…</div>
	if (!id) return <Home me={me} boards={boards} refresh={refresh} onSignedOut={onSignedOut} />
	if (!usable) {
		return (
			<div className="center">
				<p>{board?.archived ? `The board “${board.name}” is archived.` : board ? `“${board.name}” is private. Ask ${board.owner?.name ?? 'its owner'} to let you in.` : 'That board does not exist, or it is private.'}</p>
				<a href="#">All boards</a>
				<button className="quiet" onClick={load}>Look again</button>
			</div>
		)
	}
	// A new key starts fresh, so nothing of one board can show up on another.
	return <BoardPage key={board.id} me={me} board={board} refreshBoards={refresh} onSignedOut={onSignedOut} />
}
