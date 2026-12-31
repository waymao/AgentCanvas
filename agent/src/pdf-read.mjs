// Reads a PDF and prints JSON: its text, or a picture of one page. Runs in a sandbox without network, because
// a PDF can come from anywhere.   node pdf-read.mjs <file> [page]
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

const MAX_TEXT = 3_000_000
const MAX_SIDE = 1500
const [, , file, wanted] = process.argv
const print = (o) => process.stdout.write(JSON.stringify(o))
const data = (name) => `${join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), name)}/`

try {
	const doc = await getDocument({ data: new Uint8Array(readFileSync(file)), cMapUrl: data('cmaps'), standardFontDataUrl: data('standard_fonts'), wasmUrl: data('wasm'), verbosity: 0 }).promise
	const pages = doc.numPages
	if (wanted) {
		if (Number(wanted) > pages) print({ error: `It has only ${pages} pages.` })
		else {
			const page = await doc.getPage(Number(wanted))
			const { width, height } = page.getViewport({ scale: 1 })
			const viewport = page.getViewport({ scale: Math.min(3, MAX_SIDE / Math.max(width, height)) })
			const { canvas, context } = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height))
			await page.render({ canvas, canvasContext: context, viewport }).promise
			print({ pages, png: canvas.toBuffer('image/png').toString('base64') })
		}
	} else {
		let text = ''
		let letters = 0
		for (let n = 1; n <= pages && text.length < MAX_TEXT; n++) {
			const page = await doc.getPage(n)
			const { items } = await page.getTextContent()
			const own = items.map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join('').trim()
			letters += own.length
			text += `--- Page ${n} of ${pages} ---\n${own}\n\n`
			page.cleanup()
		}
		print({ pages, text, scanned: letters < pages * 10 })
	}
} catch (e) {
	print({ error: e?.name === 'PasswordException' ? 'It is protected with a password.' : 'It could not be read. It may be damaged.' })
}
