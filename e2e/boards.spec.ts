import { expect, test } from '@playwright/test'
import { addNote, invite, note, said, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('people switch between boards that stay separate', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')
	await board.startAgent(ana, [{ name: 'helper' }])
	const menu = (page: typeof ana) => page.getByRole('button', { name: /^Boards\. Open now/ })
	await expect(menu(ana)).toHaveText(/Main board/)
	await addNote(ana, 400, 300, 'On the main board')

	await menu(ana).click()
	await ana.getByLabel('Name of the new board').fill('Paper ideas')
	await ana.getByRole('button', { name: 'Create', exact: true }).click()
	await expect(menu(ana)).toHaveText(/Paper ideas/)
	await expect(ana).toHaveURL(/#board=paper-ideas$/)
	await expect(ana.locator('.tl-canvas')).toBeVisible()
	await expect(note(ana, 'On the main board')).toHaveCount(0)

	// An agent works on the new board.
	await addNote(ana, 400, 300, 'On the paper board')
	await select(ana, 'On the paper board')
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('@helper go\n!add_items {"items":[{"type":"note","text":"Agent was here"}]}\n!reply {"markdown":"Added."}')
	await ana.getByRole('button', { name: 'Send' }).click()
	await expect(said(ana, 'Added.')).toBeVisible()
	await expect(note(ana, 'Agent was here')).toBeVisible()
	await ana.screenshot({ path: info.outputPath('second-board.png') })

	// Ben is still on the main board and sees the new one in his list.
	await expect(note(ben, 'On the main board')).toBeVisible()
	await expect(note(ben, 'Agent was here')).toHaveCount(0)
	await menu(ben).click()
	await ben.screenshot({ path: info.outputPath('menu.png') })
	await expect(ben.getByRole('dialog', { name: 'Boards' })).toContainText('Owner: Ana')
	await expect(ben.getByRole('button', { name: 'Settings of Paper ideas' })).toHaveCount(0)
	await ben.getByRole('link', { name: 'Paper ideas · 1 open' }).click()
	await expect(note(ben, 'Agent was here')).toBeVisible()
	await expect(ben.getByRole('button', { name: 'Comments · 1' })).toBeVisible()

	// Back brings the last board, with its own things only.
	await ben.goBack()
	await expect(menu(ben)).toHaveText(/Main board/)
	await expect(note(ben, 'On the main board')).toBeVisible()
	await expect(ben.getByRole('button', { name: 'Comments', exact: true })).toBeVisible()
	await ben.goForward()
	await expect(note(ben, 'Agent was here')).toBeVisible()

	// A new name and archiving reach everyone live.
	await menu(ana).click()
	await ana.getByRole('button', { name: 'Settings of Paper ideas' }).click()
	await ana.getByLabel('Name', { exact: true }).fill('Paper 2027')
	await ana.getByRole('button', { name: 'Save' }).click()
	await expect(menu(ben)).toHaveText(/Paper 2027/)
	await ana.getByRole('button', { name: 'Settings of Paper 2027' }).click()
	await ana.getByRole('button', { name: 'Archive board' }).click()
	await expect(ben.getByText('The board “Paper 2027” is archived.')).toBeVisible()
	await ben.getByRole('link', { name: 'Open Main board' }).click()
	await expect(note(ben, 'On the main board')).toBeVisible()

	// Opening the plain address goes to the last board.
	await ben.goto(`http://127.0.0.1:${board.port}/`)
	await expect(menu(ben)).toHaveText(/Main board/)
	expect(board.pageErrors).toEqual([])
	expect(board.outside).toEqual([])
})

test('owners decide who can open a board, and can give it away', async ({ browser }, info) => {
	const cleo = await board.join(browser, await board.invite(), 'Cleo')
	const dan = await board.join(browser, await board.invite(), 'Dan')
	const menu = (page: typeof cleo) => page.getByRole('button', { name: /^Boards\. Open now/ })
	const dialog = (page: typeof cleo) => page.getByRole('dialog', { name: 'Boards' })
	await menu(cleo).click()
	await cleo.getByLabel('Name of the new board').fill('Thesis')
	await cleo.getByLabel('Private: only you').check()
	await cleo.getByRole('button', { name: 'Create', exact: true }).click()
	await expect(menu(cleo)).toHaveText(/Thesis/)
	await addNote(cleo, 400, 300, 'Draft idea')
	const address = cleo.url()

	await menu(dan).click()
	await expect(dialog(dan)).toContainText('Main board')
	await expect(dialog(dan)).not.toContainText('Thesis')
	await dan.goto(address)
	await expect(dan.getByText('That board does not exist, or it is private.')).toBeVisible()

	const settings = async (page: typeof cleo) => {
		await menu(page).click()
		await page.getByRole('button', { name: 'Settings of Thesis' }).click()
	}
	await settings(cleo)
	await cleo.getByRole('checkbox', { name: 'Dan' }).check()
	await cleo.screenshot({ path: info.outputPath('settings.png') })
	await cleo.getByRole('button', { name: 'Save' }).click()
	await expect(dialog(cleo)).toContainText('Yours · Private')
	await dan.getByRole('button', { name: 'Look again' }).click()
	await expect(note(dan, 'Draft idea')).toBeVisible()

	// Taking it back closes the board he has open.
	await cleo.getByRole('button', { name: 'Settings of Thesis' }).click()
	await cleo.getByRole('checkbox', { name: 'Dan' }).uncheck()
	await cleo.getByRole('button', { name: 'Save' }).click()
	await expect(dan.getByText('That board does not exist, or it is private.')).toBeVisible()
	await expect(note(dan, 'Draft idea')).toHaveCount(0)
	await dan.screenshot({ path: info.outputPath('closed.png') })

	// Dan becomes the owner. Cleo can still open the board, but no longer change its settings.
	await cleo.getByRole('button', { name: 'Settings of Thesis' }).click()
	await cleo.getByRole('combobox', { name: 'Owner' }).selectOption('Dan')
	await cleo.getByRole('button', { name: 'Save' }).click()
	await expect(dialog(cleo)).toContainText('Owner: Dan · Private')
	await expect(cleo.getByRole('button', { name: 'Settings of Thesis' })).toHaveCount(0)
	await dan.getByRole('button', { name: 'Look again' }).click()
	await expect(note(dan, 'Draft idea')).toBeVisible()
	await settings(dan)
	await expect(dan.getByRole('checkbox', { name: 'Cleo' })).toBeChecked()
	expect(board.pageErrors).toEqual([])
	expect(board.outside).toEqual([])
})
