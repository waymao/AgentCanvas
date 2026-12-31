import { expect, type Page, test } from '@playwright/test'
import { addNote, invite, note, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('two people draw and comment together, and everything survives a restart', async ({ browser }, info) => {
	const shot = (page: Page, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) })

	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')

	// Both draw, and each sees the other's note.
	await addNote(ana, 400, 300, 'Idea from Ana')
	await expect(note(ben, 'Idea from Ana')).toBeVisible()
	await addNote(ben, 800, 300, 'Idea from Ben')
	await expect(note(ana, 'Idea from Ben')).toBeVisible()

	// Ana comments on her note with the keyboard shortcut; Ben gets it live and replies.
	await select(ana, 'Idea from Ana')
	await shot(ana, 'selected')
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('Does this make sense?')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	const badge = (page: Page) => page.getByRole('button', { name: 'Comments: Does this make sense?' })
	await expect(badge(ben)).toHaveText('1')
	await badge(ben).click()
	await ben.getByLabel('Reply').fill('Yes, but check the numbers')
	await ben.keyboard.press('Control+Enter')
	await expect(ana.getByText('Yes, but check the numbers')).toBeVisible()
	await expect(badge(ana)).toHaveText('2')
	await shot(ben, 'thread')

	// The badge follows its note when somebody moves it.
	const before = (await badge(ben).boundingBox())!
	const at = (await note(ana, 'Idea from Ana').boundingBox())!
	await ana.mouse.move(at.x + 20, at.y + 20)
	await ana.mouse.down()
	await ana.mouse.move(at.x + 60, at.y + 160, { steps: 8 })
	await ana.mouse.up()
	await expect.poll(async () => Math.round((await badge(ben).boundingBox())!.y - before.y)).toBeGreaterThan(100)

	// Restart. Open pages reconnect by themselves, and a fresh load still has everything.
	await board.stop()
	await board.start()
	expect(board.output).not.toContain('No accounts yet')
	await ana.reload()
	await expect(note(ana, 'Idea from Ana')).toBeVisible()
	await expect(note(ana, 'Idea from Ben')).toBeVisible()
	await expect(badge(ana)).toHaveText('2')
	await badge(ana).click()
	await ana.getByLabel('Reply').fill('Checked')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ben.getByText('Checked')).toBeVisible({ timeout: 30_000 })
	await addNote(ana, 250, 600, 'After restart')
	await expect(note(ben, 'After restart')).toBeVisible()

	// Deleting the item keeps the conversation.
	await select(ana, 'Idea from Ana')
	await ana.keyboard.press('Delete')
	await expect(badge(ben)).toHaveCount(0)
	await expect(ben.getByText('The item was deleted')).toBeVisible()
	await expect(ben.getByText('Does this make sense?')).toBeVisible()
	await ben.getByRole('button', { name: 'Resolve' }).click()
	await expect(ana.getByRole('button', { name: 'Reopen' })).toBeVisible()
	await ana.getByRole('button', { name: '‹ All' }).click()
	await shot(ana, 'list')

	// Signing out ends access.
	await ben.getByRole('button', { name: 'Ben', exact: true }).click()
	await ben.getByRole('button', { name: 'Sign out' }).click()
	await expect(ben.getByRole('heading', { name: 'Sign in to the board' })).toBeVisible()
	await ben.reload()
	await expect(ben.getByRole('heading', { name: 'Sign in to the board' })).toBeVisible()

	expect(board.pageErrors, 'errors in the page').toEqual([])
	expect(board.outside, 'requests to other servers').toEqual([])
})
