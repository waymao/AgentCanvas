import type { PDFDocumentProxy } from 'pdfjs-dist'
import 'pdfjs-dist/legacy/web/pdf_viewer.css'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { openPdf, type Pdf, pdfProblem } from './pdf.ts'
import { DownloadIcon } from './Player.tsx'

type Pdfjs = Awaited<ReturnType<typeof openPdf>>['pdfjs']
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3]

/** Reads a PDF in a window over the board. */
export function PdfView({ pdf, onClose }: { pdf: Pdf; onClose(): void }) {
	const dialog = useRef<HTMLDialogElement>(null)
	const list = useRef<HTMLDivElement>(null)
	const [loaded, setLoaded] = useState<{ pdfjs: Pdfjs; doc: PDFDocumentProxy; ratio: number } | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [zoom, setZoom] = useState(1)
	const [room, setRoom] = useState(0)
	const [at, setAt] = useState(1)

	useEffect(() => { dialog.current?.showModal() }, [])
	useEffect(() => {
		let closed = false
		let end: (() => void) | undefined
		openPdf({ url: pdf.url }).then(async ({ pdfjs, task, doc }) => {
			end = () => void task.destroy()
			if (closed) return end()
			// Pages keep this shape until they are drawn, so that the scroll bar is about right.
			const { width, height } = (await doc.getPage(1)).getViewport({ scale: 1 })
			if (!closed) setLoaded({ pdfjs, doc, ratio: height / width })
		}).catch((e) => { if (!closed) setProblem(`This PDF cannot be shown: ${pdfProblem(e)}.`) })
		return () => {
			closed = true
			end?.()
		}
	}, [pdf.url])
	useLayoutEffect(() => {
		const el = list.current!
		const measure = () => setRoom(el.clientWidth)
		measure()
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [])
	// Zooming keeps the place in the document.
	const place = useRef(0)
	const width = Math.round(Math.max(200, Math.min(900, room - 24)) * zoom)
	useLayoutEffect(() => {
		const el = list.current!
		el.scrollTop = place.current * el.scrollHeight
	}, [width])

	const pages = loaded?.doc.numPages ?? pdf.pages
	const step = (by: number) => setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom) + by))]!)
	return (
		<dialog ref={dialog} className="preview-dialog pdf-dialog" aria-label={pdf.name} onClose={(e) => { e.stopPropagation(); onClose() }} onKeyDown={(e) => e.stopPropagation()}
			onClick={(e) => { if (e.target === e.currentTarget || e.target === list.current) dialog.current?.close() }}>
			<header>
				<span className="name">{pdf.name}{pages && <span className="muted"> · page {at} of {pages}</span>}</span>
				<button type="button" className="quiet" aria-label="Smaller" disabled={zoom === ZOOMS[0]} onClick={() => step(-1)}>−</button>
				<button type="button" className="quiet" aria-label="Larger" disabled={zoom === ZOOMS.at(-1)} onClick={() => step(1)}>+</button>
				<a className="download" href={pdf.url} download={pdf.name}><DownloadIcon /> Download</a>
				<button type="button" className="quiet" aria-label="Close PDF" onClick={() => dialog.current?.close()}>✕</button>
			</header>
			<div ref={list} className="pdf-pages" tabIndex={0} autoFocus onScroll={(e) => {
				const el = e.currentTarget
				place.current = el.scrollTop / el.scrollHeight
				const middle = el.getBoundingClientRect().top + el.clientHeight / 2
				const n = [...el.children].findLastIndex((c) => c.getBoundingClientRect().top <= middle)
				setAt(Math.max(1, n + 1))
			}}>
				{problem ? <p className="note">{problem} You can still download it.</p> : !loaded && <p className="note">Loading…</p>}
				{loaded && room > 0 && Array.from({ length: loaded.doc.numPages }, (_, i) => <Page key={i} {...loaded} number={i + 1} width={width} />)}
			</div>
		</dialog>
	)
}

/** One page. It is drawn when it comes near, and let go when it is far away, because phones have little memory for pictures. */
function Page({ pdfjs, doc, ratio, number, width }: { pdfjs: Pdfjs; doc: PDFDocumentProxy; ratio: number; number: number; width: number }) {
	const box = useRef<HTMLDivElement>(null)
	const [near, setNear] = useState(false)
	const [shape, setShape] = useState(ratio)
	useEffect(() => {
		const observer = new IntersectionObserver(([e]) => setNear(e!.isIntersecting), { root: box.current!.parentElement, rootMargin: '100% 0px' })
		observer.observe(box.current!)
		return () => observer.disconnect()
	}, [])
	useEffect(() => {
		if (!near) return
		const el = box.current!
		let stop = () => {}
		let closed = false
		const draw = async () => {
			const page = await doc.getPage(number)
			if (closed) return
			const size = page.getViewport({ scale: 1 })
			setShape(size.height / size.width)
			const viewport = page.getViewport({ scale: width / size.width })
			// Sharp on fine screens, within what iPhones allow for one canvas.
			const fine = Math.min(devicePixelRatio || 1, 2, Math.sqrt(16_000_000 / (viewport.width * viewport.height)))
			const canvas = document.createElement('canvas')
			canvas.width = Math.floor(viewport.width * fine)
			canvas.height = Math.floor(viewport.height * fine)
			const text = document.createElement('div')
			text.className = 'textLayer'
			el.style.setProperty('--total-scale-factor', String(viewport.scale))
			const drawing = page.render({ canvas, viewport, transform: [fine, 0, 0, fine, 0, 0] })
			const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport })
			stop = () => {
				drawing.cancel()
				layer.cancel()
			}
			await drawing.promise
			if (closed) return
			el.replaceChildren(canvas, text)
			await layer.render()
		}
		draw().catch((e) => { if (!closed) console.error(e) })
		return () => {
			closed = true
			stop()
			el.replaceChildren()
		}
	}, [near, doc, number, width, pdfjs])
	return <div ref={box} className="pdf-page" role="region" aria-label={`Page ${number}`} style={{ width, height: width * shape }} />
}
