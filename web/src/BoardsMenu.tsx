import { useRef, useState } from 'react'
import { useBoard } from './BoardPage.tsx'
import { BoardSettings, ownership } from './BoardSettings.tsx'

/** The way back to all boards, and the name of this one. Click the name for its settings. */
export function BoardsMenu() {
	const { me, board, refreshBoards } = useBoard()
	const dialog = useRef<HTMLDialogElement>(null)
	const [open, setOpen] = useState(false)
	const close = () => dialog.current?.close()

	return (
		<div className="boards-menu">
			<a className="chip" href="#" aria-label="All boards" title="All boards">
				<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.500" aria-hidden><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></svg>
			</a>
			<button className="chip" aria-label={`Board ${board.name}`} title={board.yours ? 'Board settings' : 'About this board'} onClick={() => { setOpen(true); dialog.current?.showModal() }}>
				<span className="board-name">{board.name}</span>
			</button>
			{/* Typing here must not trigger the board's keyboard shortcuts. */}
			<dialog ref={dialog} aria-label="Board settings" onKeyDown={(e) => e.stopPropagation()} onClose={() => setOpen(false)}>
				{open && (board.yours ? (
					<>
						<h2>Settings</h2>
						<BoardSettings me={me} board={board} onChanged={refreshBoards} onClose={close} />
					</>
				) : (
					<>
						<h2>{board.name}</h2>
						<p>{ownership(board, me)}</p>
						<footer><span /><button className="quiet" onClick={close}>Close</button></footer>
					</>
				))}
			</dialog>
		</div>
	)
}
