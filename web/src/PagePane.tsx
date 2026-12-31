import { mentionsIn, type PageRevision, type PageView } from '@ai-board/shared'
import { type FormEvent, lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ApiError, api, messageOf } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { Act } from './Cards.tsx'
import { Markdown } from './Markdown.tsx'
import { merge } from './merge.ts'
import type { EditorHandle, Insert, Selected } from './PageEditor.tsx'
import { PageWindow } from './PageWindow.tsx'
import { when } from './ThreadPanel.tsx'
import { UndoRedo } from './UndoRedo.tsx'
import { useAction } from './useAction.ts'

const PageEditor = lazy(() => import('./PageEditor.tsx'))

/** Text that is not saved yet, with the saved text it started from. Kept while the page is closed. */
interface Draft {
	text: string
	version: string
	base: string
}
const drafts = new Map<string, Draft>()
const SAVE_AFTER_MS = 1000
/** One undo step in the Markdown view. */
interface Step {
	before: string
	after: string
	at: number
}
/** Typing with shorter pauses than this is undone together. */
const PAUSE_MS = 500

const icon = (d: string) => <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
const FULL = icon('M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10')
const FLOATING = icon('M2.5 6.5v-4h7M5.5 5.5h8v8h-8z')
const CLOSE = icon('m4 4 8 8M12 4l-8 8')
const large = (children: ReactNode) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.700" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
const SIGMA = 'M17 7V4H7l6 8-6 8h10v-3'
const INSERT: [Insert, string, string, ReactNode][] = [
	['photo', 'Photo', 'Insert a photo', large(<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.500" cy="9.500" r="1.500" /><path d="m4 18 5-5 3 3 4-5 5 6" /></>)],
	['video', 'Video', 'Insert a video', large(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m10 9 5 3-5 3z" /></>)],
	['formula', 'Formula', 'Insert a formula on its own line', large(<path d={SIGMA} />)],
	['inline-formula', 'Inline formula', 'Insert a formula in the text', large(<><path d="M2 12h2M20 12h2" /><path d={SIGMA} transform="translate(3.300 3.300) scale(.72)" /></>)],
]
const MARKDOWN = large(<><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 15V9l2.500 3L11 9v6M16.500 9v6m-2.300-2.300 2.300 2.300 2.300-2.300" /></>)
const HISTORY = large(<><path d="M4 5v4h4" /><path d="M4.300 9A8.300 8.300 0 1 1 3.700 12.500" /><path d="M12 8v4.500l3 1.800" /></>)

/** One Markdown page in a window over the board, or full screen. Saves by itself. */
export function PagePane({ path }: { path: string }) {
	const { board, openPage, pageVersion, threads, setPanel, agents } = useBoard()
	const [page, setPage] = useState<PageView | null>(null)
	const [missing, setMissing] = useState<string | null>(null)
	const [draft, setDraft] = useState(drafts.get(path) ?? null)
	const [theirs, setTheirs] = useState<PageView | null>(null)
	const [history, setHistory] = useState<PageRevision[] | null>(null)
	const [old, setOld] = useState<{ revision: PageRevision; text: string } | null>(null)
	const [source, setSource] = useState(false)
	const [hasSelection, setHasSelection] = useState(false)
	const [failed, setFailed] = useState<string | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const { error, run } = useAction()
	const editor = useRef<EditorHandle>(null)
	const area = useRef<HTMLTextAreaElement>(null)
	const latest = useRef(draft)
	const [can, setCan] = useState({ undo: false, redo: false })
	/** For the Markdown view. The formatted view keeps its own. */
	const steps = useRef<{ undo: Step[]; redo: Step[] }>({ undo: [], redo: [] })
	const shown = useRef(page)
	shown.current = page
	const saving = useRef(false)
	const closed = useRef(false)

	const load = useCallback(() => {
		api.page(board.id, path).then(
			(p) => { setPage(p); setMissing(null) },
			(e) => setMissing(messageOf(e))
		)
	}, [board.id, path])
	// Loads again whenever somebody saves the page.
	useEffect(load, [load, pageVersion])

	const put = (next: Draft | null) => {
		latest.current = next
		if (next) drafts.set(path, next)
		else drafts.delete(path)
		setDraft(next)
	}
	/** Brings a newer version of the page into the text being edited. */
	const combine = (newer: PageView) => {
		const d = latest.current
		if (!d || d.version === newer.version) return
		const text = merge(d.text, d.base, newer.text)
		if (text === null) return setTheirs(newer)
		put(text === newer.text ? null : { text, version: newer.version, base: newer.text })
	}
	const save = async (): Promise<void> => {
		const d = latest.current
		if (!d || saving.current) return
		saving.current = true
		try {
			const saved = await api.savePage(board.id, { path, text: d.text, version: d.version })
			setPage(saved)
			setFailed(null)
			const typed = latest.current
			if (typed?.version === d.version) put(typed.text === d.text ? null : { text: typed.text, version: saved.version, base: saved.text })
		} catch (e) {
			const newer = e instanceof ApiError && e.status === 409 ? (e.data as { page?: PageView }).page : undefined
			if (newer) {
				setPage(newer)
				combine(newer)
			} else setFailed(messageOf(e))
		} finally {
			saving.current = false
		}
		if (closed.current && latest.current && latest.current !== d) await save()
	}
	const edit = (typed: string, from?: string) => {
		const d = latest.current
		const page = shown.current
		const current = d?.text ?? page?.text
		// Typed into an older text: keep what has arrived since.
		const text = from !== undefined && current !== undefined && from !== current ? (merge(typed, from, current) ?? typed) : typed
		if (d) put({ ...d, text })
		else if (page && text !== page.text) put({ text, version: page.version, base: page.text })
		if (closed.current) void save()
	}

	useEffect(() => { if (page) combine(page) }, [page])
	useEffect(() => {
		if (!draft || theirs) return
		const timer = setTimeout(() => void save(), failed ? 5000 : SAVE_AFTER_MS)
		return () => clearTimeout(timer)
	}, [draft, theirs, failed])
	useEffect(() => {
		closed.current = false
		const warn = (e: BeforeUnloadEvent) => { if (latest.current) e.preventDefault() }
		addEventListener('beforeunload', warn)
		return () => {
			removeEventListener('beforeunload', warn)
			closed.current = true
			void save()
		}
	}, [])

	const text = draft?.text ?? page?.text ?? null
	const reading = !!(history || old)

	const onHistory = useCallback((next: typeof can) => setCan((c) => (c.undo === next.undo && c.redo === next.redo ? c : next)), [])
	const showSteps = () => onHistory({ undo: steps.current.undo.length > 0, redo: steps.current.redo.length > 0 })
	const type = (after: string) => {
		const { undo } = steps.current
		const last = undo.at(-1)
		if (last && last.after === text && Date.now() - last.at < PAUSE_MS) Object.assign(last, { after, at: Date.now() })
		else undo.push({ before: text!, after, at: Date.now() })
		steps.current.redo = []
		showSteps()
		edit(after)
	}
	const step = (way: 'undo' | 'redo') => {
		if (!source) return editor.current?.[way]()
		const s = steps.current[way].at(-1)
		if (!s || text === null) return
		const [to, from] = way === 'undo' ? [s.before, s.after] : [s.after, s.before]
		// Keeps what others have changed since.
		const next = merge(to, from, text)
		if (next === null) return setProblem(`Somebody has changed the same lines since, so this cannot be ${way === 'undo' ? 'undone' : 'redone'} here. Older versions are under History.`)
		steps.current[way].pop()
		steps.current[way === 'undo' ? 'redo' : 'undo'].push({ ...s, at: 0 })
		showSteps()
		flushSync(() => edit(next))
		// The cursor goes to the end of what changed.
		let same = 0
		while (same < Math.min(text.length, next.length) && text[same] === next[same]) same++
		let tail = 0
		while (tail < Math.min(text.length, next.length) - same && text.at(-1 - tail) === next.at(-1 - tail)) tail++
		area.current?.setSelectionRange(next.length - tail, next.length - tail)
	}
	const ask = (selected: Selected | null, agent: boolean) => {
		void save() // So the agent reads what is on your screen.
		setPanel({ at: 'new', shapeIds: [], pagePath: path, quote: selected?.quote || null, quoteContext: selected?.context, ask: agent })
	}
	const selected = (): Selected | null => {
		if (!source) return editor.current?.selected() ?? null
		const { value, selectionStart: from, selectionEnd: to } = area.current!
		if (from === to) return null
		const start = value.lastIndexOf('\n\n', from - 1)
		const end = value.indexOf('\n\n', to)
		return { quote: value.slice(from, to).trim(), context: value.slice(start < 0 ? 0 : start, end < 0 ? undefined : end).trim() }
	}

	const about = [...threads.byId.values()].filter((t) => t.pagePath === path && !t.resolved)
	const names = agents.sessions.map((s) => s.name)
	const mentions = (page?.text ?? '').split(/\n{2,}/).filter((p) => mentionsIn(p, names).length > 0)
		.filter((p) => ![...threads.byId.values()].some((t) => t.pagePath === path && t.quote === p.trim()))

	return (
		<PageWindow onClose={() => openPage(null)}>
			{({ full, canFloat, toggle }) => (
			<section className="page-pane" aria-label={`Page ${path}`}>
				<header onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest('button')) toggle() }}>
					<h2 title={path}>{path}</h2>
					{!reading && !missing && page && (
						<>
							<span className="muted" role="status">{theirs ? 'Not saved' : failed ? 'Not saved, trying again' : draft ? 'Saving…' : 'Saved'}</span>
							<button className="quiet" onPointerDown={(e) => e.preventDefault()} aria-label={hasSelection ? 'Comment on selection' : 'Comment on this page'} title={hasSelection ? 'Comment on the selected text' : 'Comment on the whole page'}
								onClick={() => ask(hasSelection ? selected() : null, false)}>Comment</button>
						</>
					)}
					{reading && <button className="quiet" onClick={() => (old ? setOld(null) : setHistory(null))}>‹ Back</button>}
					{canFloat && <button className="quiet icon" aria-label={full ? 'Floating window' : 'Full screen'} title={full ? 'Floating window (Esc)' : 'Full screen'} onClick={toggle}>{full ? FLOATING : FULL}</button>}
					<button className="quiet icon" aria-label="Close page" title="Close" onClick={() => openPage(null)}>{CLOSE}</button>
				</header>
				{!reading && !missing && page && (
					<div className="insert">
						<UndoRedo of="page" canUndo={can.undo} canRedo={can.redo} onUndo={() => step('undo')} onRedo={() => step('redo')} />
						{!source && (
							<div role="toolbar" aria-label="Insert">
								{INSERT.map(([what, label, title, picture]) => <button key={what} className="quiet icon" aria-label={label} title={title} onPointerDown={(e) => e.preventDefault()} onClick={() => { setProblem(null); editor.current?.insert(what) }}>{picture}</button>)}
							</div>
						)}
						<div className="page-views">
							<button className="quiet icon" aria-label="Markdown" aria-pressed={source} title={source ? 'Back to formatted text' : 'Edit the Markdown text of the file'} onClick={() => { steps.current = { undo: [], redo: [] }; onHistory({ undo: false, redo: false }); setSource(!source); setHasSelection(false) }}>{MARKDOWN}</button>
							<Act className="quiet icon" label="History" title="Older versions of this page" onAct={async () => { await save(); setHistory(await api.pageHistory(board.id, path)) }}>{HISTORY}</Act>
						</div>
					</div>
				)}
				{(error || failed) && <p className="error pad" role="alert">{error ?? failed}</p>}
				{problem && <p className="error pad" role="alert">{problem} <button className="quiet" onClick={() => setProblem(null)}>OK</button></p>}
				{missing && <p className="pad">{missing}</p>}
				{missing && draft && <details className="pad"><summary>Your unsaved text</summary><pre>{draft.text}</pre></details>}
				{theirs && draft && (
					<div className="card attention conflict">
						<p>Somebody changed the same lines while you were editing. Nothing is lost: compare both, then choose.</p>
						<details open><summary>Their version</summary><pre>{theirs.text}</pre></details>
						<div className="row">
							<button className="quiet" onClick={() => { put({ text: draft.text, version: theirs.version, base: theirs.text }); setTheirs(null) }}>Continue with my text</button>
							<button className="quiet" onClick={() => { put(null); setPage(theirs); setTheirs(null) }}>Continue with their text</button>
						</div>
					</div>
				)}
				{old ? (
					<div className="page-body">
						<div className="card"><p>Version by {old.revision.author}, {new Date(old.revision.at).toLocaleString()}</p>
							<div className="row"><button className="quiet" onClick={() => { edit(old.text); setOld(null); setHistory(null) }}>Restore this version</button></div></div>
						<Markdown text={old.text} page={path} />
					</div>
				) : history ? (
					<ul className="thread-list">
						{history.map((r) => (
							<li key={r.commit}><button onClick={() => void run(async () => setOld({ revision: r, text: await api.pageRevision(board.id, path, r.commit) }))}><span>{r.message}</span><span className="muted">{r.author} · {when(r.at)}</span></button></li>
						))}
					</ul>
				) : text !== null && !missing && (
					<>
						{source ? (
							<textarea className="page-editor" aria-label="Page text" ref={area} value={text} spellCheck onChange={(e) => type(e.target.value)}
								onKeyDown={(e) => {
									const key = e.key.toLowerCase()
									if (!(e.ctrlKey || e.metaKey) || e.altKey || (key !== 'z' && key !== 'y')) return
									e.preventDefault()
									step(key === 'y' || e.shiftKey ? 'redo' : 'undo')
								}}
								onSelect={(e) => setHasSelection(e.currentTarget.selectionStart !== e.currentTarget.selectionEnd)} />
						) : (
							<div className="page-body">
								<Suspense fallback={<p className="muted pad">Opening…</p>}>
									<PageEditor ref={editor} path={path} text={text} onChange={edit} onSelect={setHasSelection} onAsk={ask} onProblem={setProblem} onHistory={onHistory} />
								</Suspense>
							</div>
						)}
						{(mentions.length > 0 || about.length > 0) && (
							<footer>
								{mentions.map((p) => (
									<div className="card" key={p}>
										<p className="clip">{p}</p>
										<div className="row"><Act className="primary" onAct={async () => {
											await save()
											const t = await threads.create({ pagePath: path, quote: p.trim().slice(0, 20_000), body: p.trim().slice(0, 10_000) })
											setPanel({ at: 'thread', id: t.id })
										}}>Send to @{mentionsIn(p, names).join(', @')}</Act></div>
									</div>
								))}
								{about.map((t) => (
									<button key={t.id} className="page-thread" onClick={() => setPanel({ at: 'thread', id: t.id })}>
										{t.quote && <q>{t.quote.slice(0, 80)}</q>} <span>{t.comments[0]!.body.slice(0, 100)}</span> <span className="muted">{t.comments.length}</span>
									</button>
								))}
							</footer>
						)}
					</>
				)}
			</section>
			)}
		</PageWindow>
	)
}

export function NewPage({ itemId, suggested }: { itemId?: string; suggested?: string }) {
	const { board, openPage, setPanel, agents } = useBoard()
	const [path, setPath] = useState(suggested ?? '')
	const { busy, error, run } = useAction()
	const full = path.trim() && `${path.trim().replace(/\.md$/, '')}.md`
	const exists = agents.pages.some((p) => p.path === full)
	const create = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => {
			if (exists && itemId) {
				const page = await api.page(board.id, full)
				await api.savePage(board.id, { path: full, text: page.text, version: page.version, itemId })
			} else {
				const title = full.replace(/^.*\//, '').replace(/\.md$/, '').replace(/[-_]/g, ' ')
				await api.savePage(board.id, { path: full, text: `# ${title[0]!.toUpperCase()}${title.slice(1)}\n`, version: null, itemId })
			}
			setPanel({ at: 'closed' })
			openPage(full)
		})
	}
	return (
		<form className="pad stack" onSubmit={create}>
			<label>Name<input value={path} onChange={(e) => setPath(e.target.value)} placeholder="paper/outline" autoFocus list="page-names" /></label>
			{itemId && <datalist id="page-names">{agents.pages.map((p) => <option key={p.path} value={p.path} />)}</datalist>}
			<p className="muted">Saved as {full || 'name.md'} in the board’s pages folder. Use / for folders.{itemId && ' You can also pick an existing page.'}</p>
			{error && <p className="error" role="alert">{error}</p>}
			<button className="primary" disabled={busy || !full || (exists && !itemId)}>{exists ? (itemId ? 'Link this page' : 'This page exists') : 'Create page'}</button>
		</form>
	)
}
