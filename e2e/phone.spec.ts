import { type Browser, expect, type Page, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
let ana: Page
test.beforeAll(async ({ browser }) => {
	await board.start()
	ana = await board.join(browser, board.ownerLink, 'Ana')
})
test.afterAll(() => board.cleanUp())

/** Text fields that an iPhone would zoom in on. */
const small = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('input:not([type=checkbox], [type=radio]), textarea, select, .page-pane [contenteditable=true]')]
	.filter((el) => !el.closest('.tl-container .tl-shape') && parseFloat(getComputedStyle(el).fontSize) < 16)
	.map((el) => `${el.tagName}.${el.className} ${getComputedStyle(el).fontSize}`))

/** The same person on a phone: touch, an iPhone's size and its name. */
const iPhone = async (browser: Browser, person: Page) => browser.newContext({
	storageState: await person.context().storageState(), viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
	userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
})

test('an iPhone does not zoom in on the text fields', async ({ browser }, info) => {
	await board.api(ana, 'PUT', '/boards/main/page', { path: 'notes.md', text: '# Notes\n\nSome text with $x^2$ in it.\n\n$$\na+b\n$$\n\n```js\nlet a = 1\n```\n', version: null })
	const url = ana.url()
	const phone = await iPhone(browser, ana)
	const page = await phone.newPage()
	await page.goto(url)
	await page.getByRole('button', { name: /^Comments/ }).tap()
	await page.screenshot({ path: info.outputPath('comments.png') })
	await page.getByRole('button', { name: 'Pages', exact: true }).tap()
	await page.getByRole('button', { name: 'notes.md' }).first().tap()
	const text = page.getByLabel('Page text')
	await expect(text).toContainText('Some text')
	await text.getByText('Some text').tap()
	await expect(page.locator('.cm-content')).toHaveCount(2)
	// An iPhone gives the handles of a selection the color of the cursor.
	await expect(page.locator('.page-pane .ProseMirror')).not.toHaveCSS('caret-color', 'rgba(0, 0, 0, 0)')
	expect(await small(page)).toEqual([])
	for (const button of await page.locator('.insert button').all()) await expect(button).toBeInViewport({ ratio: 1 })
	await page.screenshot({ path: info.outputPath('page.png') })
	await text.locator('[data-type="math_inline"]').tap()
	await page.waitForTimeout(300)
	expect(await small(page)).toEqual([])
	await page.getByRole('button', { name: 'Markdown', exact: true }).tap()
	await expect(page.locator('textarea.page-editor')).toBeVisible()
	expect(await small(page)).toEqual([])
	await phone.close()

})

test('on a phone only the canvas zooms and only lists and pages scroll', async ({ browser }, info) => {
	const long = Array.from({ length: 80 }, (_, i) => `Line ${i}`).join('\n\n')
	await board.api(ana, 'PUT', '/boards/main/page', { path: 'long.md', text: `# Long\n\n${long}\n`, version: null })
	const phone = await iPhone(browser, ana)
	const page = await phone.newPage()
	// Safari does not apply maximum-scale to pinching, so the other rules have to do without it.
	await page.addInitScript(() => new MutationObserver((_, watch) => {
		const meta = document.querySelector('meta[name=viewport]')
		if (!meta) return
		meta.setAttribute('content', 'width=device-width, initial-scale=1')
		watch.disconnect()
	}).observe(document, { childList: true, subtree: true }))
	await page.goto(ana.url())
	const cdp = await phone.newCDPSession(page)
	const middle = async (selector: string) => {
		const box = (await page.locator(selector).first().boundingBox())!
		return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
	}
	const pinch = async (selector: string) => {
		const { x, y } = await middle(selector)
		const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', apart?: number) =>
			cdp.send('Input.dispatchTouchEvent', { type, touchPoints: apart === undefined ? [] : [{ x: x - apart, y, id: 0 }, { x: x + apart, y, id: 1 }] })
		await touch('touchStart', 15)
		for (let apart = 20; apart <= Math.min(x, 390 - x, 120) - 2; apart += 5) {
			await touch('touchMove', apart)
			await page.waitForTimeout(16)
		}
		await touch('touchEnd')
		await page.waitForTimeout(150)
		return page.evaluate(() => visualViewport!.scale)
	}
	const swipeUp = async (selector: string) => {
		const { x, y } = await middle(selector)
		const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number) =>
			cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at === undefined ? [] : [{ x, y: at }] })
		await touch('touchStart', y)
		for (let moved = 15; moved <= 250; moved += 15) {
			await touch('touchMove', Math.max(1, y - moved))
			await page.waitForTimeout(16)
		}
		await touch('touchEnd')
		await page.waitForTimeout(300)
		return page.evaluate(() => [scrollY, visualViewport!.offsetTop, document.body.scrollTop])
	}
	const canvasZoom = () => page.locator('.tl-html-layer').first().evaluate((el) => el.style.transform)

	const comments = page.getByRole('button', { name: /^Comments/ })
	await expect(comments).toBeVisible()
	expect.soft(await pinch('.share-panel'), 'toolbar').toBe(1)
	const before = await canvasZoom()
	expect.soft(await pinch('.tl-canvas'), 'canvas, by the browser').toBe(1)
	await expect.poll(canvasZoom, 'the canvas still zooms').not.toBe(before)

	await comments.tap()
	expect.soft(await pinch('.panel > header'), 'panel header').toBe(1)
	await page.getByRole('button', { name: 'Pages', exact: true }).tap()
	await page.getByRole('button', { name: 'long.md' }).first().tap()
	await expect(page.getByLabel('Page text')).toContainText('Line 79')
	expect.soft(await pinch('.page-pane > header'), 'page header').toBe(1)
	expect.soft(await pinch('.page-body'), 'page text').toBe(1)
	expect.soft(await swipeUp('.page-pane > header')).toEqual([0, 0, 0])
	const scrolled = () => page.locator('.page-body').evaluate((el) => el.scrollTop)
	expect(await scrolled()).toBe(0)
	expect.soft(await swipeUp('.page-body')).toEqual([0, 0, 0])
	expect(await scrolled(), 'the page text scrolls').toBeGreaterThan(100)

	// What Safari reports while its keyboard is open.
	await page.evaluate(() => {
		Object.defineProperties(visualViewport!, { height: { value: 480, configurable: true }, offsetTop: { value: 90, configurable: true } })
		visualViewport!.dispatchEvent(new Event('resize'))
	})
	expect.soft(await page.locator('.page-pane').boundingBox()).toMatchObject({ y: 90, height: 480 })
	// The bar at a selection stays above the keyboard, clear of the phone's own bubble.
	await page.getByLabel('Page text').getByText('Line 9', { exact: true }).evaluate((el) => getSelection()!.selectAllChildren(el))
	await page.getByLabel('Page text').evaluate((el) => (el as HTMLElement).focus())
	const bar = page.locator('.milkdown-toolbar')
	await expect(bar).toBeVisible()
	const at = (await bar.boundingBox())!
	expect(at.x).toBeGreaterThanOrEqual(0)
	expect(at.x + at.width).toBeLessThanOrEqual(390)
	expect(at.y + at.height).toBeLessThanOrEqual(90 + 480)
	expect(at.y).toBeGreaterThan(90 + 480 - 110)
	await page.screenshot({ path: info.outputPath('keyboard.png') })
	// Proof that these touches do zoom a page that allows it.
	await page.addStyleTag({ content: '*, html { touch-action: auto !important }' })
	await page.waitForTimeout(300)
	expect(await pinch('.page-pane > header'), 'without the rules').toBeGreaterThan(1.5)
	await phone.close()
})

test('dialogs fit and scroll on a phone', async ({ browser }, info) => {
	const phone = await iPhone(browser, ana)
	const page = await phone.newPage()
	await page.goto(ana.url())
	const buttons = page.locator('.share-panel .chip, .board-name, .top-panel .undo-redo button')
	await expect(page.getByRole('button', { name: 'Agents', exact: true })).toBeVisible()
	await page.screenshot({ path: info.outputPath('top.png') })
	for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 })
	await page.getByRole('link', { name: 'All boards' }).tap()
	await expect(page.getByRole('link', { name: 'Main board' })).toBeInViewport({ ratio: 1 })
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
	await page.screenshot({ path: info.outputPath('home.png') })
	await page.getByRole('link', { name: 'Main board' }).tap()
	await page.getByRole('button', { name: 'Agents', exact: true }).tap()
	const dialog = page.getByRole('dialog', { name: 'Agents' })
	await expect(dialog).toBeVisible()
	const box = (await dialog.boundingBox())!
	expect(box.x).toBeGreaterThanOrEqual(0)
	expect(box.x + box.width).toBeLessThanOrEqual(390)
	expect(box.y + box.height).toBeLessThanOrEqual(844)
	await page.screenshot({ path: info.outputPath('dialog.png') })
	await phone.close()
})
