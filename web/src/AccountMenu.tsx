import type { Member } from '@ai-board/shared'
import { useRef, useState } from 'react'
import { api, messageOf } from './api.ts'

export function AccountMenu({ me, onSignedOut }: { me: Member; onSignedOut(): void }) {
	const dialog = useRef<HTMLDialogElement>(null)
	const [link, setLink] = useState<string | null>(null)
	const [copied, setCopied] = useState(false)
	const [error, setError] = useState<string | null>(null)

	const run = (action: () => Promise<void>) => {
		setError(null)
		action().catch((e) => setError(messageOf(e)))
	}
	const invite = () =>
		run(async () => {
			setLink(`${location.origin}/#invite=${await api.createInvite()}`)
			setCopied(false)
		})
	const copy = () =>
		run(async () => {
			// The clipboard is only available on HTTPS and localhost.
			if (!navigator.clipboard) throw new Error('Copying is not available here. Select the link and copy it yourself.')
			await navigator.clipboard.writeText(link!)
			setCopied(true)
		})
	const signOut = () =>
		run(async () => {
			await api.logout()
			onSignedOut()
		})
	const open = () => {
		setLink(null)
		setError(null)
		dialog.current?.showModal()
	}

	return (
		<>
			<button className="chip" onClick={open}>
				<span className="dot" style={{ background: me.color }} />
				{me.name}
			</button>
			{/* Typing here must not trigger the board's keyboard shortcuts. */}
			<dialog ref={dialog} aria-label="Account" onKeyDown={(e) => e.stopPropagation()}>
				<h2>{me.name}</h2>
				{me.role === 'owner' && (
					<section>
						<h3>Invite someone</h3>
						{link ? (
							<>
								<p className="muted">Send this link to one person. It works once and expires in 7 days.</p>
								<input readOnly aria-label="Invite link" value={link} onFocus={(e) => e.target.select()} />
								<button className="primary" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
							</>
						) : (
							<button className="primary" onClick={invite}>Create invite link</button>
						)}
					</section>
				)}
				{error && <p className="error" role="alert">{error}</p>}
				<footer>
					<button className="quiet" onClick={signOut}>Sign out</button>
					<button className="quiet" onClick={() => dialog.current?.close()}>Close</button>
				</footer>
			</dialog>
		</>
	)
}
