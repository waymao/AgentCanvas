import type { BoardView, Member } from '@ai-board/shared'
import { useCallback, useEffect, useState } from 'react'
import { ApiError, api, messageOf } from './api.ts'
import { BoardPage } from './BoardPage.tsx'
import { NewBoard } from './BoardSettings.tsx'

const LAST = 'last-board'
const readId = () => new URLSearchParams(location.hash.slice(1)).get('board')
export const boardLink = (id: string) => `#board=${encodeURIComponent(id)}`

/** Opens the board in the address, or else the one that was open last. */
export function BoardScreen({ me, onSignedOut }: { me: Member; onSignedOut(): void }) {
	const [boards, setBoards] = useState<BoardView[] | null>(null)
	const [wanted, setWanted] = useState(readId)
	const [error, setError] = useState<string | null>(null)
	const refresh = useCallback(async () => setBoards(await api.boards()), [])

	const load = useCallback(() => {
		setError(null)
		refresh().catch((e) => (e instanceof ApiError && e.status === 401 ? onSignedOut() : setError(messageOf(e))))
	}, [refresh, onSignedOut])
	useEffect(load, [load])
	useEffect(() => {
		const onHash = () => setWanted(readId())
		addEventListener('hashchange', onHash)
		return () => removeEventListener('hashchange', onHash)
	}, [])

	const usable = boards?.filter((b) => !b.archived && b.canOpen) ?? []
	const id = wanted ?? localStorage.getItem(LAST)
	const board = usable.find((b) => b.id === id) ?? (wanted ? undefined : usable[0])
	useEffect(() => {
		if (!board) return
		localStorage.setItem(LAST, board.id)
		document.title = `${board.name} · AI board`
		if (readId() !== board.id) history.replaceState(null, '', boardLink(board.id))
	}, [board])

	if (error) {
		return (
			<div className="center">
				<p>{error}</p>
				<button className="primary" onClick={load}>Try again</button>
			</div>
		)
	}
	if (!boards) return <div className="center muted">Opening the board…</div>
	if (!board) {
		const closed = boards.find((b) => b.id === wanted)
		return (
			<div className="center">
				<p>{closed?.archived ? `The board “${closed.name}” is archived.` : closed ? `“${closed.name}” is private. Ask ${closed.owner?.name ?? 'its owner'} to let you in.`
					: wanted ? 'That board does not exist, or it is private.' : 'There is no board you can open yet. Ask someone to let you in, or make one.'}</p>
				{usable.map((b) => <a key={b.id} href={boardLink(b.id)}>Open {b.name}</a>)}
				<button className="quiet" onClick={load}>Look again</button>
				{!usable.length && <NewBoard onCreated={async (id) => {
					await refresh()
					location.hash = boardLink(id)
				}} />}
			</div>
		)
	}
	// A new key starts fresh, so nothing of one board can show up on another.
	return <BoardPage key={board.id} me={me} board={board} boards={boards} refreshBoards={refresh} onSignedOut={onSignedOut} />
}
