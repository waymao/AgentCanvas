import { expect, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('Back goes from a page to its board, and then to all boards', async ({ browser }) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	for (const [path, text] of [['one.md', '# One\n\nFirst page. [Next](two.md)\n'], ['two.md', '# Two\n\nSecond page.\n']]) await board.api(ana, 'PUT', '/boards/main/page', { path, text, version: null })
	await ana.goto(`${new URL(ana.url()).origin}/#`)
	const grid = ana.getByRole('link', { name: /Main board/ })
	await grid.click()
	await ana.getByRole('button', { name: /^Comments/ }).click()
	await ana.getByRole('button', { name: 'Pages', exact: true }).click()
	const pane = ana.locator('.page-pane')
	const canvas = ana.locator('.tl-canvas')
	const text = ana.getByLabel('Page text')
	const open = (name: string) => ana.locator('.panel').getByRole('button', { name }).first().click()

	await open('one.md')
	await expect(text).toContainText('First page')
	await expect(ana).toHaveURL(/#board=main&page=one\.md$/)
	// What was just typed is kept.
	await text.getByText('First page').click()
	await ana.keyboard.press('End')
	await ana.keyboard.type(' Typed.')
	await ana.goBack()
	await expect(pane).toHaveCount(0)
	await expect(canvas).toBeVisible()
	await ana.goForward()
	await expect(text).toContainText('Typed.')

	// From page to page, one step at a time.
	await open('two.md')
	await expect(text).toContainText('Second page')
	await ana.goBack()
	await expect(text).toContainText('First page')
	await open('two.md')
	await expect(text).toContainText('Second page')

	// Closing leaves no step behind that would open the page again.
	await ana.getByRole('button', { name: 'Close page' }).dblclick({ noWaitAfter: true }).catch(() => {})
	await expect(pane).toHaveCount(0)
	await expect(canvas).toBeVisible()
	await expect(ana).toHaveURL(/#board=main$/)
	await ana.goBack()
	await expect(grid).toBeVisible()

	// A link or a reload opens the page itself, and closing it shows the board.
	await ana.goto(`${new URL(ana.url()).origin}/#board=main&page=two.md`)
	await ana.reload()
	await expect(text).toContainText('Second page')
	await ana.getByRole('button', { name: 'Close page' }).click()
	await expect(pane).toHaveCount(0)
	await expect(canvas).toBeVisible()
	expect(board.pageErrors).toEqual([])
})
