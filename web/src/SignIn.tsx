import { type Member, PASSWORD_MIN_LENGTH } from '@ai-board/shared'
import { type FormEvent, useState } from 'react'
import { api, messageOf } from './api.ts'

export function SignIn({ invite, onSignedIn }: { invite: string | null; onSignedIn(member: Member): void }) {
	const [name, setName] = useState('')
	const [password, setPassword] = useState('')
	const [error, setError] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)

	const submit = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			onSignedIn(await (invite ? api.acceptInvite(invite, name, password) : api.login(name, password)))
		} catch (err) {
			setError(messageOf(err))
			setBusy(false)
		}
	}

	return (
		<div className="center">
			<form className="sign-in" onSubmit={submit}>
				<h1>{invite ? 'Join the board' : 'Sign in to the board'}</h1>
				<label>
					Name
					<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} autoComplete="username" autoFocus />
				</label>
				<label>
					Password
					<input
						type="password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						required
						minLength={invite ? PASSWORD_MIN_LENGTH : undefined}
						autoComplete={invite ? 'new-password' : 'current-password'}
					/>
					{invite && <span className="muted">At least {PASSWORD_MIN_LENGTH} characters</span>}
				</label>
				{error && <p className="error" role="alert">{error}</p>}
				<button className="primary" disabled={busy}>{invite ? 'Create account' : 'Sign in'}</button>
				{!invite && <p className="muted">New here? Ask the administrator for an invite link.</p>}
			</form>
		</div>
	)
}
