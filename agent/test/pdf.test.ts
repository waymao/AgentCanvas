import { expect, test } from 'vitest'
import { readPdf } from '../src/pdf.ts'
import { openFile } from '../src/sharing.ts'

/** A small PDF with one line of text on each page. */
export function makePdf(...lines: string[]) {
	const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count ${lines.length}/Kids[${lines.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>']
	for (const [i, line] of lines.entries()) {
		const content = line && `BT /F1 24 Tf 40 200 Td (${line}) Tj ET`
		objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 300]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`, `<</Length ${content.length}>>stream\n${content}\nendstream`)
	}
	return Buffer.from(`%PDF-1.4\n${objects.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join('')}trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF`)
}
const ID = '00000000-0000-4000-8000-000000000000'

test('agents get the text of a PDF, and a picture of a page', async () => {
	const file = { name: 'paper.pdf', type: 'application/pdf', author: 'Ann', data: makePdf('The loss is 0.42', 'Page two says maple') }
	const all = await openFile(ID, file, {}, null)
	expect(all.error).toBeFalsy()
	expect(all.text).toContain('--- Page 1 of 2 ---\nThe loss is 0.42')
	expect(all.text).toContain('--- Page 2 of 2 ---\nPage two says maple')
	const one = await openFile(ID, file, { page: 2 }, null)
	expect(one.text).toContain('page 2 of 2')
	expect(Buffer.from(one.image!, 'base64').readUInt32BE(16)).toBe(1200)
	expect(await openFile(ID, file, { page: 3 }, null)).toMatchObject({ error: true, text: expect.stringContaining('only 2 pages') })
	expect((await openFile(ID, { ...file, data: makePdf('', '') }, {}, null)).text).toContain('probably scanned')
	expect((await readPdf(Buffer.from('%PDF-1.4 nothing here'))).error).toBeTruthy()
}, 30_000)
