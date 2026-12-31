import { type Comment, HANDOFFS, type SessionView, type Thread } from '@ai-board/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type Editor, useValue } from 'tldraw'
import { api } from './api.ts'
import { type Panel, useBoard } from './BoardPage.tsx'
import { Act, ChangesBar, DebateCard, DiffCard, JobCard, MonitorCard, RunCard, STATUS, SuggestionCard } from './Cards.tsx'
import { Composer } from './Composer.tsx'
import { DebateForm } from './DebateForm.tsx'
import { itemsOf } from './items.ts'
import { Markdown } from './Markdown.tsx'
import { Files } from './Media.tsx'
import { NewPage } from './PagePane.tsx'
import { Resizer } from './Resizer.tsx'
import { useAction } from './useAction.ts'

const TITLES: Record<Panel['at'], string> = { closed: '', list: 'Comments', pages: 'Pages', 'new-page': 'New page', new: 'New comment', debate: 'New debate', thread: 'Thread' }

export function ThreadPanel({ editor, problem, onRetry }: { editor: Editor; problem: string | null; onRetry(): void }) {
	const { panel, setPanel, threads, agents } = useBoard()
	const [handoffs, setHandoffs] = useState<number>(HANDOFFS)
	const [included, setIncluded] = useState<string[]>([])
	const thread = panel.at === 'thread' ? threads.byId.get(panel.id) : undefined
	const title = thread ? `Thread #${thread.number}` : TITLES[panel.at]
	return (
		<aside className="panel" aria-label={TITLES[panel.at]}>
			<Resizer side="panel" />
			<header>
				{panel.at !== 'list' && panel.at !== 'pages' && (
					<button className="quiet" onClick={() => setPanel({ at: panel.at === 'new-page' ? 'pages' : 'list' })}>‹ All</button>
				)}
				<h2>{title}</h2>
				<button className="quiet" aria-label="Close comments" onClick={() => setPanel({ at: 'closed' })}>✕</button>
			</header>
			{problem && <p className="error" role="alert">{problem} <button className="quiet" onClick={onRetry}>Try again</button></p>}
			{(panel.at === 'list' || panel.at === 'pages') && (
				<div className="tabs">
					<button aria-pressed={panel.at === 'list'} onClick={() => setPanel({ at: 'list' })}>Comments</button>
					<button aria-pressed={panel.at === 'pages'} onClick={() => setPanel({ at: 'pages' })}>Pages</button>
				</div>
			)}
			{panel.at === 'list' && <ThreadList editor={editor} />}
			{panel.at === 'pages' && <PageList />}
			{panel.at === 'new-page' && <NewPage itemId={panel.itemId} suggested={panel.suggested} />}
			{panel.at === 'debate' && <DebateForm shapeIds={panel.shapeIds} />}
			{panel.at === 'new' && (
				<>
					<About editor={editor} shapeIds={panel.shapeIds} pagePath={panel.pagePath ?? null} quote={panel.quote ?? null} />
					<Composer
						key={`${panel.shapeIds.join()}${panel.pagePath}${panel.quote}`}
						draftKey="new"
						label="Comment"
						start={panel.ask ? '@' : ''}
						onSend={async (body, suggestOnly) => {
							const created = await threads.create({ shapeIds: panel.shapeIds, pagePath: panel.pagePath, quote: panel.quote, quoteContext: panel.quoteContext, body, suggestOnly, handoffs, agents: included })
							setIncluded([])
							setPanel({ at: 'thread', id: created.id })
						}}
						below={(asked) => (
							<Included
								agents={agents.sessions.filter((s) => included.includes(s.id))}
								asked={asked}
								onAdd={(id) => setIncluded([...included, id])}
								onRemove={(id) => setIncluded(included.filter((x) => x !== id))}
							/>
						)}
					/>
					{agents.sessions.length > 1 && <Handoffs value={handoffs} onChange={setHandoffs} />}
				</>
			)}
			{thread && <OpenThread key={thread.id} editor={editor} thread={thread} />}
			{panel.at === 'thread' && !thread && <p className="muted pad">This thread is not available.</p>}
		</aside>
	)
}

function ThreadList({ editor }: { editor: Editor }) {
	const { threads, setPanel, show, openPage } = useBoard()
	const [showResolved, setShowResolved] = useState(false)
	const all = [...threads.byId.values()].sort((a, b) => b.rev - a.rev)
	const shown = all.filter((t) => t.resolved === showResolved)
	return (
		<>
			<div className="tabs sub">
				<button aria-pressed={!showResolved} onClick={() => setShowResolved(false)}>Open</button>
				<button aria-pressed={showResolved} onClick={() => setShowResolved(true)}>Resolved</button>
			</div>
			{shown.length === 0 && (
				<p className="muted pad">{showResolved ? 'No resolved threads.' : 'No open threads. Select something on the board and press C to comment on it.'}</p>
			)}
			<ul className="thread-list">
				{shown.map((t) => (
					<li key={t.id}>
						<button
							onClick={() => {
								show(t.shapeIds)
								if (t.pagePath) openPage(t.pagePath)
								setPanel({ at: 'thread', id: t.id })
							}}
						>
							<Byline comment={t.comments[0]!} />
							<span className="excerpt">{t.comments[0]!.body}</span>
							<span className="muted">
								{STATUS[t.status] && <strong className={`status ${t.status}`}>{STATUS[t.status]} · </strong>}
								{t.comments.length === 1 ? 'No replies' : t.comments.length === 2 ? '1 reply' : `${t.comments.length - 1} replies`}
								{t.pagePath ? ` · ${t.pagePath}` : <Deleted editor={editor} shapeIds={t.shapeIds} />}
							</span>
						</button>
					</li>
				))}
			</ul>
		</>
	)
}

function PageList() {
	const { agents, openPage, setPanel } = useBoard()
	return (
		<>
			<div className="pad"><button className="primary" onClick={() => setPanel({ at: 'new-page' })}>New page</button></div>
			{agents.pages.length === 0 && <p className="muted pad">No pages yet. Use “Add details” on an item, or make one here.</p>}
			<ul className="thread-list">
				{agents.pages.map((p) => (
					<li key={p.path}><button onClick={() => openPage(p.path)}><strong>{p.title}</strong><span className="muted">{p.path}</span></button></li>
				))}
			</ul>
		</>
	)
}

function OpenThread({ editor, thread: t }: { editor: Editor; thread: Thread }) {
	const { me, board, threads, agents } = useBoard()
	const { error, run } = useAction()
	const end = useRef<HTMLDivElement>(null)
	const [rewinding, setRewinding] = useState<string | null>(null)
	const [notice, setNotice] = useState<string | null>(null)
	const lastDebate = t.debate ? Math.max(0, ...t.runs.filter((r) => r.kind === 'debate').map((r) => r.createdAt)) : 0
	const debating = t.debate?.state === 'running' || t.debate?.state === 'paused'
	const mayRewind = (c: Comment) => c.author.id === me.id && c.kind === 'comment' && !debating && c.createdAt > lastDebate
	const active = t.runs.filter((r) => ['approval', 'queued', 'running'].includes(r.state))
	useEffect(() => {
		// No implicit return: newer browsers return a promise here, which React would take for a cleanup.
		end.current?.scrollIntoView({ block: 'nearest' })
	}, [t.comments.length, active.length, t.suggestions.length, t.jobs.length, t.monitors.length])

	// The reply starts with the agent that was asked last, unless it was taken out of the conversation.
	const session = agents.sessions.find((s) => s.id === t.sessionId && t.agents.some((a) => a.id === s.id))
	const last = (runId: string) => t.comments.findLast((c) => c.runId === runId)?.id
	const entries: { at: number; key: string; node: ReactNode }[] = [
		...t.comments.map((c) => {
			const turn = t.runs.find((r) => r.id === c.runId)
			return { at: c.createdAt, key: c.id, node: c.id === rewinding ? <Rewind thread={t} comment={c} onClose={() => setRewinding(null)} onDone={setNotice} /> : <CommentView comment={c} onRewind={mayRewind(c) ? () => { setNotice(null); setRewinding(c.id) } : undefined}>{turn && last(turn.id) === c.id && <ChangesBar run={turn} />}</CommentView> }
		}),
		...t.runs.filter((r) => !active.includes(r) && !last(r.id) && r.state !== 'done' && (r.kind !== 'check' || r === lastCheck)).map((r) => ({ at: r.endedAt ?? r.createdAt, key: r.id, node: <><RunCard run={r} /><ChangesBar run={r} /></> })),
		...t.jobs.map((j) => ({ at: j.createdAt, key: j.id, node: <JobCard job={j} /> })),
	].sort((a, b) => a.at - b.at)
	const suggestions = [...t.suggestions].sort((a, b) => Number(a.state === 'open') - Number(b.state === 'open'))
	const busy = active.length > 1 || t.jobs.some((j) => j.state === 'running' || j.state === 'queued') || t.monitors.length > 0
	// Of failed checks, only the newest matters.
	const lastCheck = t.runs.findLast((r) => r.kind === 'check')

	return (
		<>
			<div className="thread-bar">
				<About editor={editor} shapeIds={t.shapeIds} pagePath={t.pagePath} quote={t.quote} />
				<span>
					{busy && <Act onAct={() => api.stopThread(t.id)}>Stop all</Act>}
					<button className="quiet" onClick={() => void run(() => threads.update(t.id, { resolved: !t.resolved }))}>{t.resolved ? 'Reopen' : 'Resolve'}</button>
				</span>
			</div>
			{error && <p className="error pad-x" role="alert">{error}</p>}
			{t.shares.map((s) => (
				<p key={s.sessionId} className="muted share-note">
					<span>@{s.agentName} lets {s.ownerId === me.id ? 'your' : 'its owner’s'} other agents read its folder <strong>{s.workspace}</strong> in this thread.</span>
					{(s.ownerId === me.id || me.role === 'owner') && <Act onAct={() => api.stopSharing(board.id, t.id, s.sessionId)}>Stop sharing</Act>}
				</p>
			))}
			<div className="comments">
				{t.debate && <DebateCard debate={t.debate} />}
				{entries.map((e) => <div key={e.key}>{e.node}</div>)}
				{suggestions.map((s) => <SuggestionCard key={s.id} suggestion={s} />)}
				{t.diff && <DiffCard threadId={t.id} diff={t.diff} />}
				{t.monitors.map((m) => <MonitorCard key={m.sessionId} threadId={t.id} monitor={m} />)}
				{active.map((r) => <RunCard key={r.id} run={r} />)}
				{notice && <p className="muted system" role="status">{notice}</p>}
				<div ref={end} />
			</div>
			<Composer
				key={session?.name}
				draftKey={t.id}
				label="Reply"
				start={session && !session.paused && !t.debate ? `@${session.name} ` : ''}
				onSend={(body, suggestOnly) => threads.reply(t.id, body, suggestOnly)}
				below={(asked) => !t.debate && (
					<Included
						agents={t.agents}
						asked={asked}
						started={t.runs.map((r) => r.sessionId)}
						onAdd={(addAgent) => void run(() => threads.update(t.id, { addAgent }))}
						onRemove={(removeAgent) => void run(() => threads.update(t.id, { removeAgent }))}
					/>
				)}
			/>
			{agents.sessions.length > 1 && !t.debate && (
				<Handoffs value={t.handoffs} onChange={(handoffs) => void run(() => threads.update(t.id, { handoffs }))} />
			)}
		</>
	)
}

interface IncludedProps {
	agents: { id: string; name: string; color: string }[]
	/** Mentioned in the comment that is being written, which adds them. */
	asked: SessionView[]
	/** Agents that already had a turn here. */
	started?: string[]
	onAdd(id: string): void
	onRemove(id: string): void
}

/** Shows and changes which agents belong to a conversation. */
function Included({ agents: chosen, asked, started = [], onAdd, onRemove }: IncludedProps) {
	const { agents } = useBoard()
	if (agents.sessions.length < 2 && !chosen.length) return null
	const isAsked = (id: string) => asked.some((s) => s.id === id)
	const shown = [...chosen, ...asked.filter((s) => !chosen.some((a) => a.id === s.id))]
	const others = agents.sessions.filter((s) => !s.paused && !shown.some((a) => a.id === s.id))
	const waiting = chosen.filter((a) => !isAsked(a.id) && !started.includes(a.id))
	return (
		<div className="included" role="group" aria-label="Agents in this conversation">
			<span className="muted" title="These agents are told about each other. Mentioning an agent adds it.">In this conversation:</span>
			{shown.map((a) => (
				<span key={a.id} className="agent">
					<span className="dot square" style={{ background: a.color }} />@{a.name}
					{!isAsked(a.id) && <button type="button" aria-label={`Take ${a.name} out of the conversation`} onClick={() => onRemove(a.id)}>✕</button>}
				</span>
			))}
			{others.length > 0 && (
				<select aria-label="Add an agent to the conversation" value="" onChange={(e) => onAdd(e.target.value)}>
					<option value="" disabled>+ Add agent</option>
					{others.map((s) => <option key={s.id} value={s.id}>@{s.name}</option>)}
				</select>
			)}
			{waiting.length > 0 && <span className="muted hint">{waiting.map((a) => `@${a.name}`).join(', ')} will start when someone mentions {waiting.length === 1 ? 'it' : 'them'}.</span>}
		</div>
	)
}

/** How far agents may go on by themselves. */
function Handoffs({ value, onChange }: { value: number; onChange(turns: number): void }) {
	const choices = [...new Set([0, 3, 6, 12, value])].sort((a, b) => a - b)
	return (
		<label className="muted handoffs" title="Counted again after each comment by a person, for all agents together.">
			Agents may ask each other
			<select value={value} onChange={(e) => onChange(Number(e.target.value))}>
				{choices.map((n) => <option key={n} value={n}>{n ? `up to ${n} times` : 'never'}</option>)}
			</select>
		</label>
	)
}

/** Changes one of your comments and sends it again. What came after it goes away. */
function Rewind({ thread: t, comment: c, onClose, onDone }: { thread: Thread; comment: Comment; onClose(): void; onDone(notice: string | null): void }) {
	const { threads } = useBoard()
	const [undo, setUndo] = useState(true)
	const removed = t.comments.slice(t.comments.findIndex((x) => x.id === c.id) + 1).filter((x) => x.kind !== 'system')
	const others = [...new Set(removed.filter((x) => x.author.kind === 'person' && x.author.id !== c.author.id).map((x) => x.author.name))]
	const turns = t.runs.filter((r) => r.createdAt >= c.createdAt)
	const changed = turns.some((r) => (r.changed.items.length || r.changed.pages.length) && r.review !== 'undone')
	const code = turns.some((r) => r.level === 'work')
	return (
		<section className="rewind" aria-label="Edit and resend">
			<Composer
				draftKey={`rewind:${c.id}`}
				label="Edit your comment"
				initial={c.body}
				initialSuggestOnly={turns.some((r) => r.kind === 'message' && !r.via && r.suggestOnly && r.createdAt - c.createdAt < 1000)}
				sendLabel="Resend"
				onSend={async (body, suggestOnly) => {
					const skipped = await threads.rewind(t.id, { commentId: c.id, body, suggestOnly, undo })
					onDone(skipped ? `${skipped} ${skipped === 1 ? 'change was' : 'changes were'} not undone, because somebody edited ${skipped === 1 ? 'it' : 'them'} since.` : null)
					onClose()
				}}
				below={() => (
					<div className="stack">
						<p className="muted">
							{removed.length ? `Removes ${removed.length === 1 ? 'the message' : `the ${removed.length} messages`} after this one${others.length ? `, also from ${others.join(' and ')}` : ''}, and stops what was started since.` : 'Stops what was started since.'}
							{code && ' Files and commits stay as they are.'}
						</p>
						{changed && <label className="check"><input type="checkbox" checked={undo} onChange={(e) => setUndo(e.target.checked)} /> Also undo the changes agents made on the board and in pages</label>}
						<button type="button" className="quiet" onClick={onClose}>Cancel</button>
					</div>
				)}
			/>
		</section>
	)
}

function CommentView({ comment: c, onRewind, children }: { comment: Comment; onRewind?(): void; children?: ReactNode }) {
	if (c.kind === 'system') return <p className="muted system">{c.author.kind === 'agent' && `@${c.author.name}: `}{c.body}{children}</p>
	return (
		<article className={c.kind === 'question' ? 'question' : undefined}>
			<Byline comment={c}>{onRewind && <button type="button" className="quiet resend" onClick={onRewind}>Edit and resend</button>}</Byline>
			<Markdown text={c.body} />
			{c.files.length > 0 && <Files files={c.files} />}
			{children}
		</article>
	)
}

/** What a thread is about: items on the board, or a page. */
function About({ editor, shapeIds, pagePath, quote }: { editor: Editor; shapeIds: string[]; pagePath: string | null; quote: string | null }) {
	const { show, openPage } = useBoard()
	const left = useValue('items left', () => itemsOf(editor, shapeIds).length, [editor, shapeIds])
	if (pagePath) {
		return (
			<span className="about">
				<button className="quiet items" onClick={() => openPage(pagePath)}>{pagePath}</button>
				{quote && <q className="muted">{quote.length > 120 ? `${quote.slice(0, 120)}…` : quote}</q>}
			</span>
		)
	}
	if (left === 0) return <span className="muted pad-x">{shapeIds.length === 1 ? 'The item was deleted' : 'The items were deleted'}</span>
	return <button className="quiet items" onClick={() => show(shapeIds)}>Show {left === 1 ? 'item' : `${left} items`} on the board</button>
}

function Deleted({ editor, shapeIds }: { editor: Editor; shapeIds: string[] }) {
	const gone = useValue('items gone', () => itemsOf(editor, shapeIds).length === 0, [editor, shapeIds])
	return gone ? <> · item deleted</> : null
}

function Byline({ comment: { author, createdAt, kind, runId }, children }: { comment: Comment; children?: ReactNode }) {
	const { inspect } = useBoard()
	return (
		<span className="byline">
			<span className={author.kind === 'agent' ? 'dot square' : 'dot'} style={{ background: author.color }} />
			{author.kind === 'agent' && runId ? <button type="button" className="name" title="See what it did" onClick={() => inspect(author.id, runId)}>@{author.name}</button> : <strong>{author.name}</strong>}
			{author.kind === 'agent' && <span className="tag">AI</span>}
			{kind === 'question' && <span className="tag ask">needs an answer</span>}
			<time className="muted" dateTime={new Date(createdAt).toISOString()} title={new Date(createdAt).toLocaleString()}>{when(createdAt)}</time>
			{children}
		</span>
	)
}

export function when(at: number) {
	const minutes = Math.floor((Date.now() - at) / 60_000)
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${minutes} min ago`
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`
	return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}
