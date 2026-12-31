import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('the message box is empty after sending, and keeps the text if sending fails', async ({ browser }) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, [{ name: 'one' }, { name: 'two' }])
	await addNote(ana, 500, 300, 'Task')
	await select(ana, 'Task')
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('@one hello')
	await ana.keyboard.press('Control+Enter')
	const box = ana.getByLabel('Reply', { exact: true })
	await expect(box).toHaveValue('@one ')
	// Asking another agent puts its name in the box for the next reply.
	await box.fill('@two and you?')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.locator('article', { hasText: '@two and you?' })).toBeVisible()
	await expect(box).toHaveValue('@two ')
	await box.fill('thanks')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(box).toHaveValue('@two ')
	await ana.route('**/comments', (r) => r.abort())
	await box.click()
	await box.fill('@one lost?')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.locator('.composer .error')).toBeVisible()
	await expect(box).toHaveValue('@one lost?')
})
