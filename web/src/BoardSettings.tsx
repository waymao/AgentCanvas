import type { BoardView, Member } from '@ai-board/shared'
import { type FormEvent, useEffect, useState } from 'react'
import { api } from './api.ts'
import { useAction } from './useAction.ts'

/** Who a board belongs to, in a few words. */
export const ownership = (b: BoardView, me: Member) => `${b.owner?.id === me.id ? 'Yours' : b.owner ? `Owner: ${b.owner.name}` : 'No owner'}${b.private ? ' · Private' : ''}`

interface Props {
	me: Member
	board: BoardView
	/** Loads the boards again. */
	onChanged(): Promise<void>
	onClose(): void
}

/** The name and owner of a board, and who may open it. */
export function BoardSettings({ me, board, onChanged, onClose }: Props) {
	const [name, setName] = useState(board.name)
	const [ownerId, setOwnerId] = useState(board.owner?.id ?? '')
	const [isPrivate, setPrivate] = useState(board.private)
	const [people, setPeople] = useState(new Set(board.people))
	const [members, setMembers] = useState<Member[]>([])
	const { busy, error, run } = useAction()
	const mine = board.owner?.id === me.id

	useEffect(() => void run(async () => setMembers((await api.members()).filter((m) => m.kind === 'person'))), [])

	const change = (what: Parameters<typeof api.updateBoard>[1]) =>
		run(async () => {
			await api.updateBoard(board.id, what)
			await onChanged()
			onClose()
		})
	const save = (e: FormEvent) => {
		e.preventDefault()
		void change({
			name,
			...(ownerId && ownerId !== board.owner?.id && { ownerId }),
			...(mine && { private: isPrivate, people: isPrivate ? [...people] : [] }),
		})
	}
	const newOwner = ownerId !== (board.owner?.id ?? '') ? members.find((m) => m.id === ownerId) : undefined
	const others = members.filter((m) => m.id !== me.id)

	return (
		<form className="board-settings stack" aria-label={`Settings of ${board.name}`} onSubmit={save}>
			<label>Name<input autoFocus maxLength={60} required value={name} onChange={(e) => setName(e.target.value)} /></label>
			<label>
				Owner
				<select value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
					{!members.some((m) => m.id === board.owner?.id) && <option value={board.owner?.id ?? ''}>{board.owner?.name ?? 'Nobody'}</option>}
					{members.map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === me.id && ' (you)'}</option>)}
				</select>
			</label>
			{newOwner && newOwner.id !== me.id && <p className="muted">{newOwner.name} will decide who may open this board. {mine && 'You can open it until they remove you.'}</p>}
			{mine ? (
				<>
					<label>
						Who can open it
						<select value={isPrivate ? 'chosen' : 'everyone'} onChange={(e) => setPrivate(e.target.value === 'chosen')}>
							<option value="everyone">Everyone with an account</option>
							<option value="chosen">Only me and people I choose</option>
						</select>
					</label>
					{isPrivate && (
						<>
							{others.length > 0 && (
								<fieldset>
									<legend className="muted">People who can also open it</legend>
									{others.map((m) => (
										<label className="check" key={m.id}>
											<input type="checkbox" checked={people.has(m.id)} onChange={(e) => {
												const next = new Set(people)
												if (e.target.checked) next.add(m.id)
												else next.delete(m.id)
												setPeople(next)
											}} />
											{m.name}
										</label>
									))}
								</fieldset>
							)}
							<p className="muted">Only agents of people who can open the board work on it. They remember what they read here, so don’t share those agents with others.</p>
						</>
					)}
				</>
			) : board.private && !board.canOpen ? (
				<p className="muted">This board is private. To open it, ask {board.owner?.name ?? 'its owner'}, or make yourself the owner. {board.owner?.name ?? 'The owner'} will see that.</p>
			) : null}
			{error && <p className="error" role="alert">{error}</p>}
			<div className="row">
				<button className="primary" disabled={busy}>Save</button>
				<button type="button" className="quiet" onClick={onClose}>Cancel</button>
				<button type="button" className="quiet archive" disabled={busy} onClick={() => void change({ archived: true })}>Archive board</button>
			</div>
		</form>
	)
}

/** Makes a board and opens it. */
export function NewBoard({ onCreated, onCancel }: { onCreated(id: string): Promise<void>; onCancel(): void }) {
	const [name, setName] = useState('')
	const [isPrivate, setPrivate] = useState(false)
	const { busy, error, run } = useAction()
	const create = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => onCreated(await api.createBoard(name, isPrivate)))
	}
	return (
		<form className="stack" onSubmit={create}>
			<label>Name<input autoFocus maxLength={60} required value={name} onChange={(e) => setName(e.target.value)} /></label>
			<label className="check"><input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} /> Private: only you and people you choose can open it</label>
			{error && <p className="error" role="alert">{error}</p>}
			<div className="row">
				<button className="primary" disabled={busy}>Create</button>
				<button type="button" className="quiet" onClick={onCancel}>Cancel</button>
			</div>
		</form>
	)
}
