import { expect, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('people write in the sans font, unless they pick another', async ({ browser }) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const write = async (key: string, x: number, text: string) => {
		await ana.keyboard.press(key)
		await ana.mouse.click(x, 300)
		await ana.keyboard.type(text)
		await ana.keyboard.press('Escape')
	}
	const font = (text: string) => ana.locator('.tl-shape').getByText(text).evaluate((e) => getComputedStyle(e).fontFamily)
	await write('n', 250, 'A note')
	await write('t', 500, 'A text')
	await expect.poll(() => font('A note')).toContain('tldraw_sans')
	await expect.poll(() => font('A text')).toContain('tldraw_sans')
	await ana.getByTestId('style.font.serif').click()
	await write('t', 750, 'Another')
	await expect.poll(() => font('Another')).toContain('tldraw_serif')
	await expect.poll(() => font('A note')).toContain('tldraw_sans')
	expect(board.pageErrors).toEqual([])
})
