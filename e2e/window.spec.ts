import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('a page opens in a fixed window over a grey board, or full screen', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const shot = (name: string) => ana.screenshot({ path: info.outputPath(`${name}.png`) })
	const file = () => readFileSync(join(board.dataDir, 'pages/notes.md'), 'utf8')
	await board.api(ana, 'PUT', '/boards/main/page', { path: 'notes.md', text: '# Notes\n\nSome text to select here, long enough to read.\n\nAnother line.\n', version: null })
	const open = async () => {
		await ana.getByRole('button', { name: /^Comments/ }).click()
		await ana.getByRole('button', { name: 'Pages', exact: true }).click()
		await ana.getByRole('button', { name: 'notes.md' }).first().click()
		await expect(ana.getByLabel('Page text')).toContainText('Another line')
	}
	const box = async () => (await ana.locator('.page-pane').boundingBox())!
	await open()

	// It is in the middle of the greyed board, beside the open panel, and does not move.
	const panel = (await ana.locator('.panel').boundingBox())!
	const beside = await box()
	expect(beside.x + beside.width).toBeLessThan(panel.x)
	await ana.locator('.panel').getByRole('button', { name: 'Close comments' }).click()
	const last = await box()
	expect(last).toEqual({ x: 180, y: 32, width: 920, height: 736 })
	await ana.mouse.move(last.x + 200, last.y + 20)
	await ana.mouse.down()
	await ana.mouse.move(last.x + 50, last.y + 90, { steps: 5 })
	await ana.mouse.up()
	expect(await box()).toEqual(last)
	await shot('floating')

	// Keys do not reach the items behind it, and a click on the grey closes it.
	await ana.mouse.click(60, 300)
	await expect(ana.locator('.page-pane')).toHaveCount(0)
	await ana.keyboard.press('n')
	await ana.mouse.click(300, 400)
	await ana.keyboard.type('Behind')
	await ana.keyboard.press('Escape')
	await expect(ana.locator('.tl-shape')).toHaveCount(1)
	await open()
	await ana.keyboard.press('Delete')
	await ana.waitForTimeout(300)
	await expect(ana.locator('.tl-shape')).toHaveCount(1)
	await ana.locator('.panel').getByRole('button', { name: 'Close comments' }).click()

	// The bar at a selection.
	const text = ana.getByLabel('Page text')
	const bar = ana.locator('.milkdown-toolbar')
	const button = (name: string) => bar.getByRole('button', { name, exact: true })
	const line = text.getByText('Some text')
	await line.click({ clickCount: 3 })
	await expect(bar).toBeVisible()
	await shot('selected')
	for (const b of await bar.getByRole('button').all()) await expect(b).toBeInViewport({ ratio: 1 })
	await button('Heading 2').click()
	await expect.poll(file).toContain('\n## Some text to select here')
	await expect(button('Heading 2')).toHaveClass(/active/)
	await button('Heading 2').click()
	await expect.poll(file).toContain('\nSome text to select here')
	await button('List').click()
	await expect.poll(file).toMatch(/\n[-*] Some text to select here/)
	await button('List').click()
	await expect.poll(file).toContain('\nSome text to select here')
	await button('Quote').click()
	await expect.poll(file).toContain('\n> Some text to select here')
	await button('Quote').click()
	await expect.poll(file).toContain('\nSome text to select here')
	await button('Comment on this').click()
	await expect(ana.locator('.panel')).toContainText('Some text to select here')
	await expect(bar).toBeHidden()

	// Full screen and back, by button, double-click and Escape. Both are remembered.
	await ana.locator('.panel').getByRole('button', { name: 'Close comments' }).click()
	await ana.getByRole('button', { name: 'Full screen' }).click()
	expect(await box()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
	await shot('full')
	await ana.locator('.page-pane h2').dblclick()
	expect(await box()).toEqual(last)
	await ana.locator('.page-pane h2').dblclick()
	expect((await box()).width).toBe(1280)
	await text.click()
	await ana.keyboard.press('Escape')
	expect(await box()).toEqual(last)
	await ana.reload()
	await open()
	await ana.locator('.panel').getByRole('button', { name: 'Close comments' }).click()
	expect(await box()).toEqual(last)
	expect(board.pageErrors).toEqual([])
})
