import { expect, test } from '@playwright/test'
import { addNote, invite, note, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('a person changes an earlier comment and sends it again', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')
	await board.startAgent(ana, [{ name: 'helper' }])
	await addNote(ana, 500, 300, 'Topic')
	await select(ana, 'Topic')
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('@helper add ideas\n!add_items {"items":[{"type":"note","text":"Bad idea"}]}\n!say First answer.')
	await ana.keyboard.press('Control+Enter')
	await expect(ana.getByText('First answer.', { exact: true })).toBeVisible({ timeout: 15_000 })
	await expect(note(ben, 'Bad idea')).toBeVisible()
	await ana.getByLabel('Reply').fill('Thanks')
	await ana.keyboard.press('Control+Enter')
	await expect(ana.getByText('Thanks', { exact: true })).toBeVisible()

	await ana.getByRole('button', { name: 'Edit and resend' }).first().click()
	const form = ana.getByRole('region', { name: 'Edit and resend' })
	await expect(form.getByText('Removes the 2 messages after this one')).toBeVisible()
	await expect(form.getByLabel(/Also undo/)).toBeChecked()
	await ana.screenshot({ path: info.outputPath('edit.png') })
	await form.getByRole('button', { name: 'Cancel' }).click()
	await expect(ana.getByText('First answer.', { exact: true })).toBeVisible()

	await ana.getByRole('button', { name: 'Edit and resend' }).first().click()
	await form.getByLabel('Edit your comment').fill('@helper once more\n!say Second answer.')
	await form.getByRole('button', { name: 'Resend' }).click()
	await expect(ana.getByText('Second answer.', { exact: true })).toBeVisible({ timeout: 15_000 })
	await expect(ana.getByText('First answer.', { exact: true })).toHaveCount(0)
	await expect(ana.getByText('Thanks', { exact: true })).toHaveCount(0)
	await expect(note(ben, 'Bad idea')).toHaveCount(0)
	await ana.screenshot({ path: info.outputPath('after.png') })

	// Others see the same, and can only change their own comments.
	await ben.getByRole('button', { name: /^Comments/ }).first().click()
	await ben.getByText('@helper once more').click()
	await expect(ben.getByText('Second answer.', { exact: true })).toBeVisible()
	await expect(ben.getByRole('button', { name: 'Edit and resend' })).toHaveCount(0)
	expect(board.pageErrors).toEqual([])
})
