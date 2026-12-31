import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('an agent looks at something again and again, and people see it and stop it', async ({ browser }, info) => {
	test.setTimeout(60_000)
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, [{ name: 'watcher', level: 'work', workspace: 'lab' }])
	await addNote(ana, 500, 300, 'Run 7')
	await select(ana, 'Run 7')
	await ana.keyboard.press('c')
	const ask = { every_minutes: 30, note: '!nothing_new {"status":"Step 4,000 of 10,000, loss 0.31"}' }
	await ana.getByLabel('Comment', { exact: true }).fill(`@watcher watch it\n!monitor ${JSON.stringify(ask)}\n!reply {"markdown":"I look every 30 minutes."}`)
	await ana.keyboard.press('Control+Enter')
	const card = ana.locator('.card', { hasText: 'monitors this every 30 min' })
	await expect(card).toContainText('next check at', { timeout: 15_000 })

	// Half an hour passes.
	const db = new DatabaseSync(join(board.dataDir, 'board.db'))
	db.exec('PRAGMA busy_timeout = 5000')
	db.prepare('UPDATE monitors SET next_at = 0').run()
	db.close()
	await expect(card.locator('p', { hasText: /^Step 4,000 of 10,000, loss 0.31/ })).toBeVisible({ timeout: 30_000 })
	await expect(ana.locator('.comments article')).toHaveCount(2)
	await ana.screenshot({ path: info.outputPath('monitor.png') })
	await card.getByRole('button', { name: 'Stop monitoring' }).click()
	await expect(card).toHaveCount(0)
	expect(board.pageErrors).toEqual([])
})
