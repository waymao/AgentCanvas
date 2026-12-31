import type { BoardView } from '@ai-board/shared'
import { useRef, useState } from 'react'
import { api } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { boardLink } from './BoardScreen.tsx'
import { BoardSettings, NewBoard } from './BoardSettings.tsx'
import { useAction } from './useAction.ts'

/** The name of the open board. Click it to switch or add boards, and to change their settings. */
export function BoardsMenu() {
	const { me, board, boards, refreshBoards } = useBoard()
	const dialog = useRef<HTMLDialogElement>(null)
	const [settings, setSettings] = useState<string | null>(null)
	const { busy, error, run } = useAction()

	const open = () => {
		setSettings(null)
		dialog.current?.showModal()
		void run(refreshBoards)
	}
	const archived = boards.filter((b) => b.archived)
	const about = (b: BoardView) => (
		<span className="muted">{b.owner?.id === me.id ? 'Yours' : b.owner ? `Owner: ${b.owner.name}` : 'No owner'}{b.private && ' · Private'}</span>
	)

	return (
		<div className="boards-menu">
			<button className="chip" aria-label={`Boards. Open now: ${board.name}`} onClick={open}><span className="board-name">{board.name}</span> ▾</button>
			{/* Typing here must not trigger the board's keyboard shortcuts. */}
			<dialog ref={dialog} aria-label="Boards" onKeyDown={(e) => e.stopPropagation()}>
				<h2>Boards</h2>
				<ul className="boards">
					{boards.filter((b) => !b.archived).map((b) => (
						<li key={b.id}>
							<div className="row">
								<div className="board-line">
									{b.canOpen ? (
										<a href={boardLink(b.id)} aria-current={b.id === board.id ? 'page' : undefined} onClick={() => dialog.current?.close()}>
											{b.name}{b.openThreads > 0 && <span className="muted"> · {b.openThreads} open</span>}
										</a>
									) : <span>{b.name}</span>}
									{about(b)}
								</div>
								{b.yours && <button className="quiet" aria-label={`Settings of ${b.name}`} aria-expanded={settings === b.id} onClick={() => setSettings(settings === b.id ? null : b.id)}>Settings</button>}
							</div>
							{settings === b.id && b.yours && <BoardSettings me={me} board={b} onChanged={refreshBoards} onClose={() => setSettings(null)} />}
						</li>
					))}
				</ul>
				<NewBoard onCreated={async (id) => {
					await refreshBoards()
					dialog.current?.close()
					location.hash = boardLink(id)
				}} />
				{archived.length > 0 && (
					<details>
						<summary className="muted">Archived · {archived.length}</summary>
						<ul className="boards">
							{archived.map((b) => (
								<li key={b.id}>
									<div className="row">
										<div className="board-line"><span>{b.name}</span>{about(b)}</div>
										{b.yours && <button className="quiet" aria-label={`Restore ${b.name}`} disabled={busy} onClick={() => void run(async () => { await api.updateBoard(b.id, { archived: false }); await refreshBoards() })}>Restore</button>}
									</div>
								</li>
							))}
						</ul>
					</details>
				)}
				{error && <p className="error" role="alert">{error}</p>}
				<footer>
					<button className="quiet" onClick={() => dialog.current?.close()}>Close</button>
				</footer>
			</dialog>
		</div>
	)
}
