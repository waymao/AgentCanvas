import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('people see which folder an agent shares, and can stop it', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const { lab } = await board.startAgent(ana, [{ name: 'sender', level: 'work', workspace: 'lab' }, { name: 'reader', level: 'read', workspace: 'lab' }])
	mkdirSync(join(lab, 'out'), { recursive: true })
	writeFileSync(join(lab, 'out/results.csv'), 'run,loss\na,0.2\n')
	await addNote(ana, 500, 300, 'Results')
	await select(ana, 'Results')
	await ana.keyboard.press('c')
	const box = ana.getByLabel('Comment', { exact: true })
	await box.fill('@sender please share\n!attach_file {"path":"out/results.csv"}\n!share_folder {}\n!say Here you are.')
	await box.press('Control+Enter')
	const note = ana.getByText('@sender lets your other agents read its folder lab in this thread.')
	await expect(note).toBeVisible({ timeout: 15_000 })
	await expect(ana.getByText('📎 results.csv')).toBeVisible()
	await ana.screenshot({ path: info.outputPath('shared.png') })
	await ana.getByRole('button', { name: 'Stop sharing' }).click()
	await expect(note).toHaveCount(0)
	expect(readdirSync(join(lab, 'out'))).toEqual(['results.csv'])
	expect(board.pageErrors).toEqual([])
})
