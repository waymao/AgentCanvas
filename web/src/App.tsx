import type { Member } from '@ai-board/shared'
import { useCallback, useEffect, useState } from 'react'
import { ApiError, api, messageOf } from './api.ts'
import { BoardScreen } from './BoardScreen.tsx'
import { SignIn } from './SignIn.tsx'

type State = { at: 'loading' } | { at: 'error'; message: string } | { at: 'signed-out' } | { at: 'in'; member: Member }

/** The invite is in the URL fragment, which browsers never send to a server or its logs. */
const readInvite = () => new URLSearchParams(location.hash.slice(1)).get('invite')

export function App() {
	const [state, setState] = useState<State>({ at: 'loading' })
	const [invite, setInvite] = useState(readInvite)

	const load = useCallback(() => {
		setState({ at: 'loading' })
		api.me().then(
			(member) => setState({ at: 'in', member }),
			(e) => setState(e instanceof ApiError && e.status === 401 ? { at: 'signed-out' } : { at: 'error', message: messageOf(e) })
		)
	}, [])
	useEffect(load, [load])
	useEffect(() => {
		const onHash = () => setInvite(readInvite())
		addEventListener('hashchange', onHash)
		return () => removeEventListener('hashchange', onHash)
	}, [])

	const onSignedIn = (member: Member) => {
		// Keeps a link to a board that brought the person here.
		if (readInvite()) history.replaceState(null, '', location.pathname)
		setInvite(null)
		setState({ at: 'in', member })
	}
	const onSignedOut = useCallback(() => setState({ at: 'signed-out' }), [])

	switch (state.at) {
		case 'loading':
			return <div className="center muted">Opening the board…</div>
		case 'error':
			return (
				<div className="center">
					<p>{state.message}</p>
					<button className="primary" onClick={load}>Try again</button>
				</div>
			)
		case 'signed-out':
			return <SignIn invite={invite} onSignedIn={onSignedIn} />
		case 'in':
			return <BoardScreen key={state.member.id} me={state.member} onSignedOut={onSignedOut} />
	}
}
