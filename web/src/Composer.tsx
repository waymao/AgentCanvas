import { COMMENT_MAX_LENGTH, mentionsIn, type SessionView } from '@ai-board/shared'
import { type FormEvent, type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useBoard } from './BoardPage.tsx'
import { useAction } from './useAction.ts'

/** Unsent text, kept while the panel is closed or shows another thread. */
const drafts = new Map<string, string>()

interface Props {
	draftKey: string
	label: string
	/** Text to begin with, such as the @ name of the agent the thread talks to. */
	start?: string
	/** The text of a comment that is being changed. */
	initial?: string
	initialSuggestOnly?: boolean
	sendLabel?: string
	onSend(body: string, suggestOnly: boolean): Promise<unknown>
	/** Shown under the box, given the agents that the text mentions. */
	below?(asked: SessionView[]): ReactNode
}

export function Composer({ draftKey, label, start = '', initial = '', initialSuggestOnly = false, sendLabel = 'Send', onSend, below }: Props) {
	const { agents, openAgents } = useBoard()
	const [body, setBody] = useState(drafts.get(draftKey) || initial || start)
	const [suggestOnly, setSuggestOnly] = useState(initialSuggestOnly)
	const [menu, setMenu] = useState<{ from: number; query: string; index: number; below: boolean } | null>(
		// Opened to ask an agent: the list is there at once.
		start === '@' && !drafts.get(draftKey) ? { from: 1, query: '', index: 0, below: true } : null
	)
	const { busy, error, run } = useAction()
	const field = useRef<HTMLTextAreaElement>(null)

	const byName = useMemo(() => new Map(agents.sessions.map((s) => [s.name, s])), [agents.sessions])
	const asked = mentionsIn(body, byName.keys()).map((n) => byName.get(n)!)
	const choices = menu ? agents.sessions.filter((s) => s.name.includes(menu.query) && !s.paused) : []

	const change = (text: string) => {
		setBody(text)
		drafts.set(draftKey, text)
	}
	const updateMenu = (el: HTMLTextAreaElement) => {
		const before = el.value.slice(0, el.selectionStart)
		const m = /(?:^|[^\w@/.-])@([a-z0-9-]*)$/i.exec(before)
		setMenu(m ? { from: before.length - m[1]!.length, query: m[1]!.toLowerCase(), index: 0, below: roomBelow(el) } : null)
	}
	const pick = (session: SessionView | null) => {
		if (!menu) return
		setMenu(null)
		if (!session) return openAgents()
		const end = menu.from + menu.query.length
		// At once, so that fast typing does not end up in another place.
		flushSync(() => change(`${body.slice(0, menu.from)}${session.name} ${body.slice(end).replace(/^ /, '')}`))
		const caret = menu.from + session.name.length + 1
		field.current?.focus()
		field.current?.setSelectionRange(caret, caret)
	}
	const send = async (e?: FormEvent) => {
		e?.preventDefault()
		if (!hasText(body, start) || busy) return
		// Before sending: asking another agent replaces this box, and the new one would begin with the old draft.
		drafts.delete(draftKey)
		if (await run(() => onSend(body, suggestOnly && asked.length > 0))) {
			setBody(start)
			setMenu(null)
		} else drafts.set(draftKey, body)
	}
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) return void send()
		if (!menu) return
		const count = choices.length + 1
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') setMenu({ ...menu, index: (menu.index + (e.key === 'ArrowDown' ? 1 : -1) + count) % count })
		else if (e.key === 'Enter' || e.key === 'Tab') pick(choices[menu.index] ?? null)
		else if (e.key === 'Escape') setMenu(null)
		else return
		e.preventDefault()
		e.stopPropagation()
	}

	return (
		<>
		<form className="composer" onSubmit={send}>
			<div className="field">
				{menu && (
					<ul className={menu.below ? 'mention-menu below' : 'mention-menu'} role="listbox" aria-label="Agents">
						{[...choices, null].map((s, i) => (
							<li key={s?.id ?? 'new'} role="option" aria-selected={i === menu.index} ref={(e) => { if (i === menu.index) e?.scrollIntoView({ block: 'nearest' }) }} onPointerDown={(e) => { e.preventDefault(); pick(s) }}>
								{s ? <><span className="dot" style={{ background: s.color }} /> <strong>@{s.name}</strong> <SessionHint session={s} /></> : 'New session…'}
							</li>
						))}
					</ul>
				)}
				<textarea
					ref={field}
					aria-label={label}
					placeholder={`${label}… Type @ to ask an agent`}
					rows={3}
					maxLength={COMMENT_MAX_LENGTH}
					value={body}
					readOnly={busy}
					onChange={(e) => {
						change(e.target.value)
						updateMenu(e.target)
					}}
					onKeyDown={onKeyDown}
					onBlur={() => setMenu(null)}
					autoFocus
				onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
				/>
			</div>
			{asked.map((s) => <Notice key={s.id} session={s} />)}
			{error && <p className="error" role="alert">{error}</p>}
			<div>
				{asked.length > 0 ? (
					<label className="check"><input type="checkbox" checked={suggestOnly} onChange={(e) => setSuggestOnly(e.target.checked)} /> Suggest only</label>
				) : (
					<span className="muted">Ctrl+Enter to send</span>
				)}
				<button className="primary" disabled={busy || !hasText(body, start)}>{sendLabel}</button>
			</div>
		</form>
		{below?.(hasText(body, start) ? asked : [])}
		</>
	)
}

/** Whether the list of agents fits better under the box than above it. */
function roomBelow(el: HTMLElement) {
	const { top, bottom } = el.getBoundingClientRect()
	return innerHeight - bottom > top
}

/** A reply that holds nothing but the prefilled name is still empty. */
const hasText = (body: string, start: string) => body.trim() !== '' && body.trim() !== start.trim()

const LEVEL = { discuss: 'talks only', read: 'reads', work: 'works in' }
export function SessionHint({ session: s }: { session: SessionView }) {
	const level = s.yourLevel ?? 'discuss'
	return (
		<span className="muted">
			{LEVEL[level]}{level !== 'discuss' && ` ${s.workspace}`}
			{s.state !== 'idle' && ` · ${s.state === 'queued' ? 'busy' : s.state === 'running' ? 'working' : s.state}`}
		</span>
	)
}

function Notice({ session: s }: { session: SessionView }) {
	const { me, agents } = useBoard()
	const server = agents.servers.find((x) => x.id === s.serverId)
	if (s.state === 'offline') return <p className="muted">@{s.name} is offline. It will start when its agent server is back.</p>
	if (s.yourLevel === 'work' && s.ownerId !== me.id) return <p className="muted">{s.ownerName} has to approve this before @{s.name} starts.</p>
	if (server?.online && server.outdated) return <p className="muted">The agent server of @{s.name} runs an older version, so new features are missing. {s.ownerId === me.id ? 'Restart pnpm agent start.' : `Ask ${s.ownerName} to restart it.`}</p>
	if (s.state === 'running' || s.state === 'queued') return <p className="muted">@{s.name} is busy and will do this next.</p>
	return null
}
