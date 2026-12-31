import { expect, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('the icons load without signing in', async ({ page }) => {
	await page.goto(board.ownerLink)
	const icons = await page.locator('link[rel="icon"], link[rel="apple-touch-icon"]').evaluateAll((all) => all.map((l) => (l as HTMLLinkElement).href))
	expect(icons).toHaveLength(3)
	const sizes = await page.evaluate((urls) => Promise.all(urls.map(async (url) => {
		const image = new Image()
		image.src = url
		await image.decode()
		return image.naturalWidth
	})), icons)
	expect(sizes[0]).toBe(32)
	expect(sizes[2]).toBe(180)
})
