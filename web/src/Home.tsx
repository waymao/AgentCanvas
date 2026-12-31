import type { BoardView, Member } from '@ai-board/shared'
import { useEffect, useRef, useState } from 'react'
import { AccountMenu } from './AccountMenu.tsx'
import { api, messageOf } from './api.ts'
import { boardLink } from './BoardScreen.tsx'
import { BoardSettings, NewBoard, ownership } from './BoardSettings.tsx'
import { Act } from './Cards.tsx'

const REFRESH_MS = 20_000

interface Props {
	me: Member
	boards: BoardView[]
	refresh(): Promise<void>
	onSignedOut(): void
}

/** The main page: every board as a card with a picture. */
export function Home({ me, boards, refresh, onSignedOut }: Props) {
	const dialog = useRef<HTMLDialogElement>(null)
	/** What the dialog is about: the settings of a board, or a new one. */
	const [open, setOpen] = useState<BoardView | 'new' | null>(null)
	const [offline, setOffline] = useState<string | null>(null)

	// This page has no live connection, so it looks for changes itself.
	useEffect(() => {
		document.title = 'Boards · AI board'
		const look = () => {
			if (!document.hidden) refresh().then(() => setOffline(null), (e) => setOffline(messageOf(e)))
		}
		look()
		const timer = setInterval(look, REFRESH_MS)
		document.addEventListener('visibilitychange', look)
		return () => {
			clearInterval(timer)
			document.removeEventListener('visibilitychange', look)
		}
	}, [refresh])

	const show = (what: BoardView | 'new') => {
		setOpen(what)
		dialog.current?.showModal()
	}
	const close = () => dialog.current?.close()
	const archived = boards.filter((b) => b.archived)

	return (
		<div className="home">
			<header>
				<h1>Boards</h1>
				<AccountMenu me={me} onSignedOut={onSignedOut} />
			</header>
			{offline && <p className="error" role="alert">{offline}</p>}
			<ul className="board-grid" aria-label="Boards">
				{boards.filter((b) => !b.archived).map((b) => (
					<li key={b.id} className="board-card">
						{b.canOpen ? <a href={boardLink(b.id)} aria-label={b.name}><Preview board={b} /></a> : <div className="closed"><Preview board={b} /></div>}
						<div className="board-about">
							<div className="board-line">
								<strong title={b.name}>{b.name}</strong>
								<span className="muted">{ownership(b, me)}{b.openThreads > 0 && ` · ${b.openThreads} open comment${b.openThreads === 1 ? '' : 's'}`}</span>
							</div>
							{b.yours && <button className="quiet" aria-label={`Settings of ${b.name}`} title="Settings" onClick={() => show(b)}>•••</button>}
						</div>
					</li>
				))}
				<li className="board-card new"><button onClick={() => show('new')}><span aria-hidden>+</span>New board</button></li>
			</ul>
			{archived.length > 0 && (
				<details>
					<summary className="muted">Archived · {archived.length}</summary>
					<ul className="archived">
						{archived.map((b) => (
							<li key={b.id} className="row">
								<div className="board-line"><strong>{b.name}</strong><span className="muted">{ownership(b, me)}</span></div>
								{b.yours && <Act label={`Restore ${b.name}`} onAct={async () => { await api.updateBoard(b.id, { archived: false }); await refresh() }}>Restore</Act>}
							</li>
						))}
					</ul>
				</details>
			)}
			<dialog ref={dialog} aria-label={open === 'new' ? 'New board' : 'Board settings'} onClose={() => setOpen(null)}>
				{open === 'new' ? (
					<>
						<h2>New board</h2>
						<NewBoard onCancel={close} onCreated={async (id) => { await refresh(); location.hash = boardLink(id) }} />
					</>
				) : open && (
					<>
						<h2>Settings</h2>
						<BoardSettings key={open.id} me={me} board={open} onChanged={refresh} onClose={close} />
					</>
				)}
			</dialog>
		</div>
	)
}

/** A picture of the board, or the first letter of its name while there is none. */
function Preview({ board }: { board: BoardView }) {
	const src = board.canOpen ? `/api/boards/${board.id}/preview?v=${board.version}` : null
	const [failed, setFailed] = useState<string | null>(null)
	return (
		<div className="board-picture">
			{src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : <span aria-hidden>{[...board.name][0]}</span>}
		</div>
	)
}
