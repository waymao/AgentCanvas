import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('three agents debate, hear a comment from a person, and finish with a summary', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, ['ann-ai', 'bob-ai', 'cy-ai', 'judge'].map((name) => ({ name })))
	await addNote(ana, 400, 250, 'Is bigger better?')
	await select(ana, 'Is bigger better?')
	await ana.getByRole('button', { name: 'Debate', exact: true }).click()
	await ana.getByLabel('Question').fill('Is a bigger model better here?\n!debate_sleep 900')
	for (const n of ['@ann-ai', '@bob-ai', '@cy-ai']) await ana.getByRole('checkbox', { name: n }).check()
	await ana.getByLabel('Summary written by').selectOption({ label: '@judge' })
	await ana.getByRole('button', { name: 'Start debate' }).click()

	await expect(ana.getByText('My opening view after 0 others.')).toHaveCount(3)
	await ana.getByLabel('Reply').fill('What about cost? PINEAPPLE')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.getByText(/My 2 view after 3 others. I heard PINEAPPLE/)).toHaveCount(3)
	await ana.screenshot({ path: info.outputPath('debate.png') })
	await expect(ana.getByText(/My final view/)).toHaveCount(3)
	await expect(ana.getByText('Finished', { exact: true })).toBeVisible()
	await ana.getByRole('button', { name: /^debates\/thread-1\.md$/ }).click()
	await expect(ana.getByRole('heading', { name: 'Debate summary' })).toBeVisible()

	// Stop, from the browser.
	await ana.getByRole('button', { name: 'Close page' }).click()
	await select(ana, 'Is bigger better?')
	await ana.getByRole('button', { name: 'Debate', exact: true }).click()
	await ana.getByLabel('Question').fill('Again?\n!debate_sleep 20000')
	for (const n of ['@ann-ai', '@bob-ai']) await ana.getByRole('checkbox', { name: n }).check()
	await ana.getByRole('button', { name: 'Start debate' }).click()
	await expect(ana.getByText('Opening', { exact: false }).first()).toBeVisible()
	await ana.locator('.card', { hasText: 'Debate' }).getByRole('button', { name: 'Stop' }).first().click()
	await expect(ana.getByText('Stopped', { exact: true })).toBeVisible()
	expect(board.pageErrors).toEqual([])
})
