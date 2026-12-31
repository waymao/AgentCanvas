import { expect, test } from '@playwright/test'
import { addNote, note, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('typing @ in a new comment shows every agent', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const names = ['agy-conceptual', 'claude-conceptual', 'codex-conceptual', 'fourth', 'fifth', 'sixth']
	await board.startAgent(ana, names.map((name) => ({ name })))
	const agents = ana.getByRole('listbox', { name: 'Agents' }).getByRole('option')
	await addNote(ana, 400, 250, 'Idea')
	await select(ana, 'Idea')
	await ana.keyboard.press('c')
	await ana.getByRole('textbox', { name: 'Comment' }).pressSequentially('@')
	await expect(agents).toHaveCount(names.length + 1)
	await ana.screenshot({ path: info.outputPath('menu.png') })
	// Each one can really be seen and clicked, not only found in the page.
	const covered = () => agents.evaluateAll((all) => all.filter((e) => {
		const r = e.getBoundingClientRect()
		return !e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
	}).map((e) => e.textContent))
	expect(await covered()).toEqual([])

	// The reply box is at the bottom, so there the list opens above it.
	await agents.filter({ hasText: 'codex-conceptual' }).click()
	await expect(ana.getByRole('textbox', { name: 'Comment' })).toHaveValue('@codex-conceptual ')
	// How far agents may go on by themselves is chosen here, and kept in the thread.
	const limit = ana.getByRole('combobox', { name: 'Agents may ask each other' })
	await expect(limit).toHaveValue('6')
	await limit.selectOption('3')
	// The cursor is right after the name at once, so that fast typing goes there.
	const comment = ana.getByRole('textbox', { name: 'Comment' })
	await comment.fill('Ask  about it')
	await comment.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4))
	await comment.pressSequentially('@cod')
	await expect(agents).toHaveCount(2)
	const caret = await comment.evaluate((el: HTMLTextAreaElement) => {
		el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
		return [el.value, el.selectionStart]
	})
	expect(caret).toEqual(['Ask @codex-conceptual about it', 'Ask @codex-conceptual '.length])
	await ana.getByRole('textbox', { name: 'Comment' }).fill('Hello')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.getByRole('textbox', { name: 'Reply' })).toBeVisible()
	await expect(limit).toHaveValue('3')
	await limit.selectOption('0')
	await expect(limit).toHaveValue('0')
	await ana.getByRole('textbox', { name: 'Reply' }).pressSequentially('@')
	await expect(agents).toHaveCount(names.length + 1)
	await ana.screenshot({ path: info.outputPath('reply.png') })
	expect(await covered()).toEqual([])
})
