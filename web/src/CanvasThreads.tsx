import { mentionsIn } from '@ai-board/shared'
import { type TLShape, useActions, useEditor, useValue } from 'tldraw'
import { Act, STATUS } from './Cards.tsx'
import { useBoard } from './BoardPage.tsx'
import { boundsInView, itemsOf } from './items.ts'
import { type Pdf, pdfOf } from './pdf.ts'

const BADGE_STEP = 30
const LINK_STEP = 26

/** Thread badges and the Comment button. Drawn over the canvas, so they are never part of it. */
export function CanvasThreads() {
	const editor = useEditor()
	const { threads, panel, setPanel } = useBoard()

	const badges = useValue(
		'thread badges',
		() => {
			const view = editor.getViewportScreenBounds()
			const taken = new Map<string, number>()
			return [...threads.byId.values()].flatMap((thread) => {
				if (thread.resolved) return []
				const b = boundsInView(editor, itemsOf(editor, thread.shapeIds))
				if (!b) return []
				// Threads on the same items sit side by side.
				const spot = `${Math.round(b.maxX)},${Math.round(b.y)}`
				const n = taken.get(spot) ?? 0
				taken.set(spot, n + 1)
				const x = b.maxX + n * BADGE_STEP
				if (x < -40 || b.y < -40 || x > view.w + 40 || b.y > view.h + 40) return []
				return [{ thread, x, y: b.y }]
			})
		},
		[editor, threads.byId]
	)

	return (
		<>
			{badges.map(({ thread, x, y }) => (
				<button
					key={thread.id}
					className={`badge ${thread.status}`}
					title={STATUS[thread.status] ?? undefined}
					style={{ transform: `translate(${x}px, ${y}px) translate(-6px, -100%)` }}
					aria-label={`Comments: ${thread.comments[0]?.body.slice(0, 80)}`}
					aria-pressed={panel.at === 'thread' && panel.id === thread.id}
					onPointerDown={(e) => editor.markEventAsHandled(e)}
					onClick={() => setPanel({ at: 'thread', id: thread.id })}
				>
					{thread.status === 'waiting' ? '? ' : thread.status === 'failed' || thread.status === 'approval' ? '! ' : ''}{thread.comments.length}
				</button>
			))}
			<PageLinks />
			<SelectionMenu />
		</>
	)
}

/** Links under every item that is a PDF or has a Markdown page. */
function PageLinks() {
	const editor = useEditor()
	const { openPage, openPdf, agents } = useBoard()
	const links = useValue('page links', () =>
		editor.getCurrentPageShapes().flatMap((shape) => {
			const path = typeof shape.meta.page === 'string' ? shape.meta.page : null
			const pdf = pdfOf(shape)
			const b = (path || pdf) && boundsInView(editor, [shape.id])
			if (!b || b.maxX < 0 || b.maxY < 0) return []
			const view = editor.getViewportScreenBounds()
			return b.x > view.w || b.y > view.h ? [] : [{ id: shape.id, path, pdf, x: b.x, y: b.maxY }]
		}), [editor])
	const link = (key: string, x: number, y: number, title: string, text: string, open: () => void) => (
		<button key={key} className="page-link" style={{ transform: `translate(${x}px, ${y + 2}px)` }} title={title} onPointerDown={(e) => editor.markEventAsHandled(e)} onClick={open}>{text}</button>
	)
	return links.flatMap(({ id, path, pdf, x, y }) => [
		pdf && link(`${id}-pdf`, x, y, pdf.name, `📕 ${pdf.name}${pdf.pages ? ` · ${pdf.pages} ${pdf.pages === 1 ? 'page' : 'pages'}` : ''}`, () => openPdf(pdf)),
		path && link(id, x, pdf ? y + LINK_STEP : y, path, `📄 ${agents.pages.find((p) => p.path === path)?.title ?? path}`, () => openPage(path)),
	])
}

/** What can be done with the selected items. */
function SelectionMenu() {
	const editor = useEditor()
	const { setPanel, openPage, openPdf, agents, threads } = useBoard()
	const comment = useActions()['comment-on-selection']
	const spot = useValue(
		'selection menu',
		() => {
			if (!editor.isIn('select.idle')) return null
			const shapeIds = editor.getSelectedShapeIds()
			const b = boundsInView(editor, shapeIds)
			if (!b) return null
			const view = editor.getViewportScreenBounds()
			const only: TLShape | null = editor.getOnlySelectedShape()
			// Kept clear of the top menus and the bottom toolbar when the selection is larger than the view.
			return {
				x: clamp(b.midX, 170, view.w - 170), y: clamp(b.maxY + 16 + (only?.meta.page ? 16 : 0) + (only?.meta.pdf ? (only.meta.page ? LINK_STEP : 16) : 0), 60, view.h - 110), shapeIds,
				only: only && { id: only.id, page: only.meta.page as string | undefined, pdf: pdfOf(only) as Pdf | null, text: editor.getShapeUtil(only).getText(only) ?? '' },
			}
		},
		[editor]
	)
	if (!spot) return null
	const { only, shapeIds } = spot
	const asked = only ? mentionsIn(only.text, agents.sessions.map((s) => s.name)) : []
	return (
		<div className="selection-menu" style={{ transform: `translate(${spot.x}px, ${spot.y}px) translate(-50%, 0)` }} onPointerDown={(e) => editor.markEventAsHandled(e)}>
			{asked.length > 0 && (
				<Act className="send" onAct={async () => {
					const thread = await threads.create({ shapeIds, body: only!.text })
					setPanel({ at: 'thread', id: thread.id })
				}}>Send to @{asked.join(', @')}</Act>
			)}
			<button onClick={() => comment?.onSelect('unknown')}>Comment <kbd>C</kbd></button>
			{only?.pdf && <button onClick={() => openPdf(only.pdf!)}>Open PDF</button>}
			{only && (only.page
				? <button onClick={() => openPage(only.page!)}>Open page</button>
				: <button onClick={() => setPanel({ at: 'new-page', itemId: only.id, suggested: slug(only.text) })}>Add details</button>)}
			{agents.sessions.length > 1 && <button onClick={() => setPanel({ at: 'debate', shapeIds })}>Debate</button>}
		</div>
	)
}

const slug = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '')
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
