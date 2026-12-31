import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { invite, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('a PDF can be put on the board, read by people, and read by agents', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')
	const { lab } = await board.startAgent(ana, [{ name: 'reader', level: 'read', workspace: 'lab' }])
	const maker = await browser.newPage()
	await maker.setContent(`<h1>Walnut report</h1><p>The loss was 0.42.</p>${Array.from({ length: 11 }, (_, i) => `<h2 style="break-before:page">Section ${i + 2}</h2>`).join('')}`)
	const data = await maker.pdf()
	await maker.close()
	writeFileSync(join(lab, 'result.pdf'), data)

	// From the toolbar, together with a file that only claims to be a PDF.
	ana.on('filechooser', () => {})
	const chooser = ana.waitForEvent('filechooser')
	await ana.keyboard.press('Control+u')
	await (await chooser).setFiles([{ name: 'walnut.pdf', mimeType: 'application/pdf', buffer: data }, { name: 'fake.pdf', mimeType: 'application/pdf', buffer: Buffer.from('no') }])
	await expect(ana.getByRole('alert')).toContainText('fake.pdf was not added: it is damaged or not a PDF.', { timeout: 15_000 })
	await ana.getByRole('alert').getByRole('button', { name: 'OK' }).click()
	const card = ana.locator('.tl-shape[data-shape-type="image"]')
	await expect(card).toHaveCount(1)
	await expect(card.locator('img')).toBeVisible()
	await expect(ana.getByRole('button', { name: 'Open PDF' })).toBeVisible()
	await expect(ana.getByTestId('tool.image-crop')).toHaveCount(0)
	await ana.screenshot({ path: info.outputPath('board.png') })

	// Someone else opens it from its name.
	await ben.getByRole('button', { name: '📕 walnut.pdf · 12 pages' }).click()
	const view = ben.getByRole('dialog', { name: 'walnut.pdf' })
	await expect(view.getByText('The loss was 0.42.')).toBeAttached()
	await expect(view.locator('canvas').first()).toBeVisible()
	await ben.screenshot({ path: info.outputPath('view.png') })
	await view.getByRole('region', { name: 'Page 12' }).scrollIntoViewIfNeeded()
	await expect(view.getByText('Section 12')).toBeAttached()
	await expect(view.getByText('page 12 of 12')).toBeVisible()
	await expect(view.getByRole('region', { name: 'Page 1', exact: true }).locator('canvas')).toHaveCount(0)
	await view.getByRole('button', { name: 'Larger' }).click()
	await expect(view.getByText('page 12 of 12')).toBeVisible()
	const saved = ben.waitForEvent('download')
	await view.getByRole('link', { name: 'Download' }).click()
	expect((await saved).suggestedFilename()).toBe('walnut.pdf')
	await ben.setViewportSize({ width: 390, height: 700 })
	await ben.waitForTimeout(500)
	await ben.screenshot({ path: info.outputPath('phone.png') })
	await ben.keyboard.press('Escape')
	await expect(view).toHaveCount(0)

	// A double click opens it instead of cropping it.
	const own = ana.getByRole('dialog', { name: 'walnut.pdf' })
	await card.dblclick()
	await expect(own.getByText('The loss was 0.42.')).toBeAttached()
	await own.getByRole('button', { name: 'Close PDF' }).click()

	// An agent reads it, and its own PDFs open in the same window.
	await expect(ana.getByRole('button', { name: 'Open PDF' })).toBeVisible()
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('@reader\n!read_board {}\n!attach_file {"path":"result.pdf"}\n!read_board {}\n!open_file {"id":"$pdf"}\n!reply {"markdown":"Read it: $last"}')
	await ana.keyboard.press('Control+Enter')
	await expect(ana.locator('.markdown', { hasText: 'Read it:' }).last()).toContainText('The loss was 0.42', { timeout: 15_000 })
	await ana.getByRole('button', { name: '📕 result.pdf' }).click()
	await expect(ana.getByRole('dialog', { name: 'result.pdf' }).getByText('Section 2', { exact: true })).toBeAttached()
	await ana.keyboard.press('Escape')

	// One undo takes it away again.
	await ana.getByRole('button', { name: 'Undo on the board' }).click()
	await expect(card).toHaveCount(0)
	expect(board.pageErrors).toEqual([])
})
