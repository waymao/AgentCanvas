import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, said, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('pages are edited as formatted text, and agents are asked about a selection', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, [{ name: 'editor' }, { name: 'second' }])
	const text = ana.getByLabel('Page text')
	const shot = (name: string) => ana.screenshot({ path: info.outputPath(`${name}.png`) })
	const file = (name: string) => readFileSync(join(board.dataDir, 'pages', name), 'utf8')

	await addNote(ana, 330, 250, 'Report')
	await select(ana, 'Report')
	await ana.getByRole('button', { name: 'Add details' }).click()
	await ana.getByRole('button', { name: 'Create page' }).click()
	await expect(text).toContainText('Report')

	// Written like in Notion: Markdown shortcuts, the / menu, and shortcuts for formatting.
	await text.click()
	await ana.keyboard.press('Control+End')
	await ana.keyboard.press('Enter')
	await ana.keyboard.type('We compare **three** rates.')
	await ana.keyboard.press('Enter')
	await ana.keyboard.type('/')
	await expect(ana.getByText('Bullet List')).toBeVisible()
	await shot('slash')
	await ana.keyboard.type('heading 2')
	await expect(ana.getByText('Bullet List')).toBeHidden()
	await ana.keyboard.press('Enter')
	await ana.keyboard.type('Results')
	await ana.keyboard.press('Enter')
	await ana.keyboard.type('- 0.03 is best')
	await ana.keyboard.press('Enter')
	await ana.keyboard.type('0.1 is worst')
	await expect(text.locator('h2')).toHaveText('Results')
	await expect(text.locator('strong')).toHaveText('three')
	await expect.poll(() => file('report.md')).toMatch(/^# Report\n\nWe compare \*\*three\*\* rates\.\n\n## Results\n\n[*-] 0\.03 is best\n+[*-] 0\.1 is worst\n$/)

	// A picture that is pasted becomes a file beside the pages.
	const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
	await ana.keyboard.press('Enter')
	await ana.keyboard.press('Enter')
	await text.evaluate((el, data) => {
		const files = new DataTransfer()
		files.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'plot.png', { type: 'image/png' }))
		el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }))
	}, png)
	await expect(text.locator('img[src*="/page/picture"]')).toHaveCount(1)
	await expect.poll(() => file('report.md')).toMatch(/!\[.*\]\(files\/[0-9a-f]{16}\.png/)
	expect(file('report.md')).not.toContain('blob:')

	// Formatting that this editor would not write itself stays as it is, also after an edit elsewhere.
	const odd = '---\ntitle: x\n---\n\nTitle\n=====\n\n+ one\n+ two\n\n|a|b|\n|-|:-:|\n|1|2|\n\nFirst   paragraph with *stars* and __bars__.\n\nThe loss is 0.2 here.\n\nLast: the loss is 0.2 here.\n'
	writeFileSync(join(board.dataDir, 'pages/report.md'), odd)
	await expect(text).toContainText('Last: the loss')
	await ana.waitForTimeout(1800)
	expect(file('report.md')).toBe(odd) // Only looking changes nothing.
	await text.getByText('Last: the loss').click()
	await ana.keyboard.press('End')
	await ana.keyboard.type(' Really.')
	await expect.poll(() => file('report.md')).toBe(odd.replace(/here\.\n$/, 'here. Really.\n'))

	// Somebody else changes another passage in the middle of a sentence. Both are kept, and the cursor stays.
	await ana.keyboard.type(' And')
	writeFileSync(join(board.dataDir, 'pages/report.md'), odd.replace(/here\.\n$/, 'here. Really.\n').replace('First   paragraph', 'Changed paragraph'))
	await ana.keyboard.type(' this goes on and on', { delay: 60 })
	await expect(text).toContainText('Changed paragraph')
	await ana.keyboard.type(' until the end.')
	await expect.poll(() => file('report.md')).toBe(odd.replace(/here\.\n$/, 'here. Really. And this goes on and on until the end.\n').replace('First   paragraph', 'Changed paragraph'))

	// Also when the change arrives in a new, still empty line.
	await ana.keyboard.press('Enter')
	await ana.waitForTimeout(300)
	writeFileSync(join(board.dataDir, 'pages/report.md'), file('report.md').replace('Changed paragraph', 'New paragraph'))
	await expect(text).toContainText('New paragraph')
	await ana.keyboard.type('A line of its own.')
	await expect.poll(() => file('report.md')).toMatch(/New paragraph[\s\S]*until the end\.\n\nA line of its own\.\n$/)

	// Selecting text offers to ask an agent. It gets the selection, its place and the whole page.
	await text.getByText('Last: the loss').dblclick({ position: { x: 90, y: 10 } })
	const picked = await ana.evaluate(() => getSelection()!.toString().trim())
	expect(picked).toMatch(/^\w+$/)
	const askButton = ana.getByRole('button', { name: 'Ask an agent about this' })
	await expect(askButton).toBeVisible()
	await shot('selection')
	await askButton.click()
	await expect(ana.locator('.about q')).toHaveText(picked)
	const agents = ana.getByRole('listbox', { name: 'Agents' }).getByRole('option')
	await expect(agents).toHaveCount(3)
	await expect(askButton).toBeHidden()
	await shot('ask')
	await agents.filter({ hasText: '@editor' }).click()
	await ana.keyboard.type('is this right?')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(said(ana, 'All done.')).toBeVisible()
	const memory = join(board.agentDir, 'state/fake-cli')
	const prompt = readdirSync(memory).map((f) => readFileSync(join(memory, f), 'utf8')).join()
	expect(prompt).toContain(`## Selected passage`)
	expect(prompt).toContain(`\n> ${picked}\n`)
	expect(prompt).toContain('> Last: the loss is 0.2 here. Really. And this')
	expect(prompt).toContain(`<page>\n${file('report.md')}\n</page>`)

	// The whole screen, with the comments still beside it.
	const width = async (name: string) => (await ana.locator(name).boundingBox())!.width
	await ana.getByRole('button', { name: 'Full screen' }).click()
	expect(await width('.page-pane') + await width('.panel')).toBeCloseTo(1280, 0)
	await expect(ana.getByRole('textbox', { name: 'Reply' })).toBeInViewport()
	await shot('full')
	await text.click()
	await ana.keyboard.press('Escape')
	await expect(ana.getByRole('button', { name: 'Full screen' })).toBeVisible()

	// The comments can be dragged to another width, which is remembered.
	const drag = async (name: string, by: number) => {
		const box = (await ana.getByRole('separator', { name }).boundingBox())!
		await ana.mouse.move(box.x + 4, 500)
		await ana.mouse.down()
		await ana.mouse.move(box.x + 4 + by, 500, { steps: 5 })
		await ana.mouse.up()
	}
	const panel = await width('.panel')
	await drag('Resize comments', 60)
	expect(await width('.panel')).toBeCloseTo(panel - 60, -1)
	await shot('resized')
	await ana.reload()
	await ana.getByRole('button', { name: 'Close page' }).click()
	await ana.getByRole('button', { name: /^Comments/ }).click()
	expect(await width('.panel')).toBeCloseTo(panel - 60, -1)

	expect(board.pageErrors).toEqual([])
	expect(board.outside, 'requests to other servers').toEqual([])
})
