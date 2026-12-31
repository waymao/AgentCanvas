import { type Editor, AssetRecordType, createShapeId, ImageShapeUtil, type TLImageShape, type TLShape, type VecLike } from 'tldraw'
import { PDF_MAX_BYTES } from '@ai-board/shared'
import { api } from './api.ts'

/** A PDF on the board is a picture of its first page that knows its file. */
export interface Pdf { name: string; url: string; pages?: number }

export const isPdfName = (name: string) => /\.pdf$/i.test(name)
export const pdfOf = (shape: TLShape | null | undefined): Pdf | null => {
	const pdf = shape?.meta.pdf as { file?: unknown; name?: unknown; pages?: unknown } | undefined
	return typeof pdf?.file === 'string' && typeof pdf.name === 'string' ? { name: pdf.name, url: `/api/assets/${encodeURIComponent(pdf.file)}`, pages: Number(pdf.pages) || undefined } : null
}

/** Loaded only when somebody uses a PDF. */
export async function openPdf(source: { url: string } | { data: Uint8Array }) {
	const [pdfjs, worker] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')])
	pdfjs.GlobalWorkerOptions.workerSrc = worker.default
	const files = import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : '/pdfjs/'
	const task = pdfjs.getDocument({ ...source, cMapUrl: `${files}cmaps/`, standardFontDataUrl: `${files}standard_fonts/`, wasmUrl: `${files}wasm/` })
	return { pdfjs, task, doc: await task.promise }
}
export const pdfProblem = (e: unknown) => ((e as Error)?.name === 'PasswordException' ? 'it is protected with a password' : (e as Error)?.name === 'InvalidPDFException' ? 'it is damaged or not a PDF' : e instanceof Error ? e.message : String(e))

const WIDTH = 320

/** Puts PDFs on the board, side by side around a point. */
export async function addPdfs(editor: Editor, files: File[], point: VecLike) {
	const problems: string[] = []
	let x = point.x - (files.length * (WIDTH + 24) - 24) / 2
	for (const file of files) {
		try {
			if (file.size > PDF_MAX_BYTES) throw new Error(`it is larger than ${PDF_MAX_BYTES / 1024 / 1024} MB`)
			const { task, doc } = await openPdf({ data: new Uint8Array(await file.arrayBuffer()) })
			const pages = doc.numPages
			const page = await doc.getPage(1)
			const size = page.getViewport({ scale: 1 })
			const viewport = page.getViewport({ scale: Math.min(3, 1000 / Math.max(size.width, size.height)) })
			const canvas = document.createElement('canvas')
			canvas.width = Math.ceil(viewport.width)
			canvas.height = Math.ceil(viewport.height)
			await page.render({ canvas, viewport }).promise
			const cover = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
			void task.destroy()
			if (!cover) throw new Error('its first page could not be drawn')
			const [src, id] = await Promise.all([api.uploadAsset(new File([cover], 'cover.png', { type: 'image/png' })), api.uploadPdf(file)])
			const asset = AssetRecordType.create({
				id: AssetRecordType.createId(), type: 'image', meta: {},
				props: { name: file.name, src: `asset:${src}`, w: canvas.width, h: canvas.height, mimeType: 'image/png', isAnimated: false, fileSize: cover.size },
			})
			const shape = createShapeId()
			const h = (WIDTH * canvas.height) / canvas.width
			editor.markHistoryStoppingPoint('add a PDF')
			editor.run(() => {
				editor.createAssets([asset])
				editor.createShape({ id: shape, type: 'image', x, y: point.y - h / 2, props: { assetId: asset.id, w: WIDTH, h, altText: file.name }, meta: { pdf: { file: id, name: file.name, pages } } })
				editor.select(shape)
			})
			x += WIDTH + 24
		} catch (e) {
			problems.push(`${file.name} was not added: ${pdfProblem(e)}.`)
		}
	}
	return problems
}

/** Files that are dropped or chosen. PDFs are ours, and everything else goes to tldraw. */
export function handlePdfs(editor: Editor, add: (files: File[], point: VecLike) => void) {
	// tldraw keeps this field out of its types.
	const others = (editor as unknown as { externalContentHandlers: { files: null | ((content: object) => void) } }).externalContentHandlers.files
	editor.registerExternalContentHandler('files', (content) => {
		const isPdf = (f: File) => f.type === 'application/pdf' || isPdfName(f.name)
		const pdfs = content.files.filter(isPdf)
		if (pdfs.length) add(pdfs, content.point ?? editor.getViewportPageBounds().center)
		if (pdfs.length < content.files.length) others?.({ ...content, files: content.files.filter((f) => !isPdf(f)) })
	})
}

const MEDIA = 'image/jpeg,image/png,image/gif,image/apng,image/avif,image/svg+xml,image/webp,video/mp4,video/webm,video/quicktime,application/pdf,.pdf'
/** The toolbar's button, which offers PDFs too. */
export function chooseMedia(editor: Editor) {
	const input = document.createElement('input')
	input.type = 'file'
	input.multiple = true
	input.accept = MEDIA
	input.style.display = 'none'
	input.addEventListener('cancel', () => input.remove())
	input.addEventListener('change', () => {
		const files = [...(input.files ?? [])]
		input.remove()
		if (!files.length) return
		editor.markHistoryStoppingPoint('insert media')
		void editor.putExternalContent({ type: 'files', files, point: editor.getViewportPageBounds().center })
	})
	document.body.append(input)
	input.click()
}

/** A double click on a picture crops it, but on a PDF it opens the document. */
export class BoardImageUtil extends ImageShapeUtil {
	override canCrop(shape: TLImageShape) {
		return !pdfOf(shape) && super.canCrop(shape)
	}
	override onDoubleClick(shape: TLImageShape) {
		const pdf = pdfOf(shape)
		if (!pdf) return
		dispatchEvent(new CustomEvent('board-open-pdf', { detail: pdf }))
		// A change, even an empty one, tells tldraw that this was handled. Otherwise it adds a text here.
		return { id: shape.id, type: shape.type }
	}
}
