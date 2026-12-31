import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('people see and choose which agents are in a conversation', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, [{ name: 'one' }, { name: 'two' }, { name: 'three' }])
	await addNote(ana, 500, 300, 'Topic')
	await select(ana, 'Topic')
	await ana.keyboard.press('c')
	const row = ana.getByRole('group', { name: 'Agents in this conversation' })
	const add = row.getByRole('combobox', { name: 'Add an agent to the conversation' })
	const box = ana.getByLabel('Comment', { exact: true })
	await box.fill('@one hello\n!say Hi.')
	await expect(row.locator('.agent', { hasText: '@one' })).toBeVisible()
	await add.selectOption('@two')
	await expect(row.getByText('@two will start when someone mentions it.')).toBeVisible()
	await ana.screenshot({ path: info.outputPath('new.png') })
	await box.press('Control+Enter')

	await expect(ana.getByText('Hi.', { exact: true })).toBeVisible({ timeout: 15_000 })
	const remove = (name: string) => row.getByRole('button', { name: `Take ${name} out of the conversation` })
	await expect(remove('one')).toBeVisible()
	await expect(remove('two')).toBeVisible()
	await add.selectOption('@three')
	await expect(remove('three')).toBeVisible()
	await ana.screenshot({ path: info.outputPath('thread.png') })
	await ana.setViewportSize({ width: 390, height: 800 })
	await ana.screenshot({ path: info.outputPath('phone.png') })
	await ana.setViewportSize({ width: 1280, height: 800 })

	// Without the agent asked last, a reply no longer starts with its name.
	await expect(ana.getByLabel('Reply')).toHaveValue('@one ')
	await remove('one').click()
	await expect(row.locator('.agent', { hasText: '@one' })).toHaveCount(0)
	await expect(ana.getByLabel('Reply')).toHaveValue('')
	await ana.getByLabel('Reply').fill('@one are you there?')
	await expect(row.locator('.agent', { hasText: '@one' })).toBeVisible()
	expect(board.pageErrors).toEqual([])
})
