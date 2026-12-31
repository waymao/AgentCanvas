import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('photos, videos and formulas can be put in a page', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const text = ana.getByLabel('Page text')
	const file = () => readFileSync(join(board.dataDir, 'pages/report.md'), 'utf8')
	const clip = info.outputPath('clip.webm')
	const photo = info.outputPath('photo.png')
	const make = (...args: string[]) => execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=10', ...args])
	make('-c:v', 'libvpx', clip)
	make('-frames:v', '1', photo)

	await addNote(ana, 330, 250, 'Report')
	await select(ana, 'Report')
	await ana.getByRole('button', { name: 'Add details' }).click()
	await ana.getByRole('button', { name: 'Create page' }).click()
	await expect(text).toContainText('Report')
	await text.click()
	await ana.keyboard.press('Control+End')
	await ana.keyboard.press('Enter')

	// Listens from the start. Otherwise a key press can open the dialog before Playwright watches for it.
	ana.on('filechooser', () => {})

	// From the row above the page.
	const insert = ana.getByRole('toolbar', { name: 'Insert' })
	const pick = async (open: () => Promise<void>, path: string) => {
		const chooser = ana.waitForEvent('filechooser')
		await open()
		await (await chooser).setFiles(path)
	}
	await pick(() => insert.getByRole('button', { name: 'Photo' }).click(), photo)
	await expect(text.locator('img[src*="/page/picture"]')).toHaveCount(1)
	await expect.poll(() => text.locator('img[src*="/page/picture"]').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320)

	// From the / menu.
	await ana.keyboard.type('/')
	await expect(ana.getByText('Bullet List')).toBeVisible()
	await ana.keyboard.type('video')
	await expect(ana.getByText('Bullet List')).toBeHidden()
	await pick(() => ana.keyboard.press('Enter'), clip)
	const player = text.locator('video')
	await expect(player).toHaveCount(1)
	await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(320)
	await player.evaluate(async (el: HTMLVideoElement) => { el.muted = true; await el.play() })
	await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0.3)
	await expect.poll(file).toMatch(/!\[.*\]\(files\/[0-9a-f]{16}\.png.*\)\n\n!\[.*\]\(files\/[0-9a-f]{16}\.webm.*\)\n/)
	expect(file()).not.toContain('/video')

	// Typed formulas, and one from the row.
	await ana.keyboard.type('Energy is $E=mc^2$ here.')
	await expect(text.locator('[data-type="math_inline"] .katex')).toHaveCount(1)
	await ana.keyboard.press('Enter')
	await insert.getByRole('button', { name: 'Formula', exact: true }).click()
	await ana.keyboard.type('\\frac{a}{b}')
	await expect(text.locator('.katex-display')).toHaveCount(1)
	// As dark as the text, and not much larger.
	const formula = await text.locator('.katex-display .katex').evaluate((el) => ({ size: parseFloat(getComputedStyle(el).fontSize), color: getComputedStyle(el).color }))
	expect(formula).toMatchObject({ color: await text.evaluate((el) => getComputedStyle(el).color) })
	expect(formula.size).toBeLessThan(28)
	await expect.poll(file).toContain('Energy is $E=mc^2$ here.')
	await expect.poll(file).toContain('$$\n\\frac{a}{b}\n$$')
	await ana.screenshot({ path: info.outputPath('media.png') })
	// Its LaTeX is only shown while it is edited.
	const source = text.locator('.codemirror-host')
	await expect(source).toHaveCSS('opacity', '1')
	await text.getByText('Energy is').click()
	await expect(source).toHaveCSS('opacity', '0')
	await ana.screenshot({ path: info.outputPath('formula.png') })
	await text.locator('.katex-display').click()
	await expect(source).toHaveCSS('opacity', '1')
	await ana.keyboard.press('Control+End')
	await ana.keyboard.type('+1')
	await expect.poll(file).toContain('$$\n\\frac{a}{b}+1\n$$')
	await text.getByText('Energy is').click()
	await ana.getByRole('button', { name: 'Full screen' }).click()
	await ana.screenshot({ path: info.outputPath('large.png') })
	await ana.getByRole('button', { name: 'Floating window' }).click()

	// Written by an agent or another editor. Money is not a formula.
	const other = `${file()}\nIt costs $5 and $10 today.\n`
	writeFileSync(join(board.dataDir, 'pages/report.md'), other)
	await expect(text).toContainText('It costs $5 and $10 today.')
	await ana.waitForTimeout(1500)
	expect(file()).toBe(other)

	// A formula in the middle of a sentence, from the row.
	await text.getByText('It costs').click()
	await ana.keyboard.press('End')
	await ana.keyboard.press('Enter')
	await insert.getByRole('button', { name: 'Inline formula' }).click()
	await expect.poll(file).toMatch(/\$x\$\n$/)
	await ana.screenshot({ path: info.outputPath('inline.png') })

	// Dropped and pasted files work like chosen ones.
	const before = await text.locator('video').count()
	await text.evaluate((el, data) => {
		const files = new DataTransfer()
		files.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'clip.webm', { type: 'video/webm' }))
		el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }))
	}, readFileSync(clip).toString('base64'))
	await expect(text.locator('video')).toHaveCount(before + 1)

	// Comments show formulas too.
	await text.getByText('It costs').click()
	await ana.getByRole('button', { name: 'Comment on this page' }).click()
	await ana.getByRole('textbox', { name: /comment/i }).fill('Is $a^2$ right? It costs $5 and $10. See $HOME/$USER.\n\n$$\na^2 + b^2\n$$')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.locator('.panel .katex-display')).toHaveCount(1)
	await expect(ana.locator('.panel .katex')).toHaveCount(2)
	await expect(ana.locator('.panel .markdown').first()).toContainText('It costs $5 and $10. See $HOME/$USER.')
	await ana.screenshot({ path: info.outputPath('comment.png') })
	expect(board.pageErrors).toEqual([])
	expect(board.outside, 'requests to other servers').toEqual([])
})
