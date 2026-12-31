import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { addNote, note, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

const buttons = (page: Page, of: 'board' | 'page') => [page.getByRole('button', { name: `Undo on the ${of}` }), page.getByRole('button', { name: `Redo on the ${of}` })] as const

test('undo and redo buttons for the board and for pages', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const [undo, redo] = buttons(ana, 'board')
	await expect(undo).toBeDisabled()
	await expect(redo).toBeDisabled()
	await addNote(ana, 500, 400, 'A thought')
	await ana.screenshot({ path: info.outputPath('board.png') })
	while (await undo.isEnabled()) await undo.click()
	await expect(note(ana, 'A thought')).toHaveCount(0)
	while (await redo.isEnabled()) await redo.click()
	await expect(note(ana, 'A thought')).toBeVisible()

	// A page, as formatted text.
	const file = () => readFileSync(join(board.dataDir, 'pages/notes.md'), 'utf8')
	await board.api(ana, 'PUT', '/boards/main/page', { path: 'notes.md', text: '# Notes\n\nFirst line.\n\nMiddle.\n\nLast line.\n', version: null })
	await ana.getByRole('button', { name: /^Comments/ }).click()
	await ana.getByRole('button', { name: 'Pages', exact: true }).click()
	await ana.getByRole('button', { name: 'notes.md' }).first().click()
	const text = ana.getByLabel('Page text')
	const [back, again] = buttons(ana, 'page')
	await expect(text).toContainText('Last line.')
	await expect(back).toBeDisabled()
	await expect(again).toBeDisabled()
	const someoneElse = async (from: string, to: string) => {
		const { page } = await board.api(ana, 'GET', '/boards/main/page?path=notes.md')
		await board.api(ana, 'PUT', '/boards/main/page', { path: 'notes.md', text: page.text.replace(from, to), version: page.version })
	}
	await text.getByText('First line.').click()
	await ana.keyboard.press('End')
	await ana.keyboard.type(' Typed.')
	await expect.poll(file).toContain('First line. Typed.')
	await ana.screenshot({ path: info.outputPath('page.png') })
	// What others write meanwhile stays.
	await someoneElse('Last line.', 'Last line, by an agent.')
	await expect(text).toContainText('by an agent')
	await back.click()
	await expect.poll(file).toBe('# Notes\n\nFirst line.\n\nMiddle.\n\nLast line, by an agent.\n')
	await expect(back).toBeDisabled()
	await again.click()
	await expect.poll(file).toBe('# Notes\n\nFirst line. Typed.\n\nMiddle.\n\nLast line, by an agent.\n')
	await expect(again).toBeDisabled()

	// The same page, as Markdown.
	await ana.getByRole('button', { name: 'Markdown', exact: true }).click()
	const area = ana.locator('textarea.page-editor')
	await expect(back).toBeDisabled()
	const at = async (word: string) => area.evaluate((el: HTMLTextAreaElement, w) => { el.focus(); el.setSelectionRange(el.value.indexOf(w) + w.length, el.value.indexOf(w) + w.length) }, word)
	await at('Middle')
	await ana.keyboard.type(' one')
	await ana.waitForTimeout(700)
	await ana.keyboard.type(' two')
	await expect.poll(file).toContain('Middle one two.')
	await someoneElse('by an agent', 'by two agents')
	await expect(area).toHaveValue(/two agents/)
	await back.click()
	await expect(area).toHaveValue(/Middle one\.\n\nLast line, by two agents/)
	expect(await area.evaluate((el: HTMLTextAreaElement) => el.value.slice(0, el.selectionStart).endsWith('Middle one'))).toBe(true)
	await ana.keyboard.press('Control+z')
	await expect(area).toHaveValue(/Middle\./)
	await expect(back).toBeDisabled()
	await ana.keyboard.press('Control+Shift+z')
	await ana.keyboard.press('Control+y')
	await expect.poll(file).toContain('Middle one two.\n\nLast line, by two agents.')
	await expect(again).toBeDisabled()
	// A line that somebody else has changed since is not touched.
	await someoneElse('Middle one two.', 'Rewritten.')
	await expect(area).toHaveValue(/Rewritten/)
	await back.click()
	await expect(ana.getByRole('alert')).toContainText('Somebody has changed the same lines since')
	await expect(area).toHaveValue(/Rewritten/)
	expect(board.pageErrors).toEqual([])
})
