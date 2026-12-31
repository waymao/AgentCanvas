import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, invite, said, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('an item gets a Markdown page that people and agents edit', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')
	await board.startAgent(ana, [{ name: 'editor' }])

	await addNote(ana, 330, 250, 'Paper plan')
	await select(ana, 'Paper plan')
	await ana.getByRole('button', { name: 'Add details' }).click()
	await expect(ana.getByLabel('Name', { exact: true })).toHaveValue('paper-plan')
	await ana.getByRole('button', { name: 'Create page' }).click()
	const text = ana.getByLabel('Page text')
	const markdown = (page: typeof ana) => page.getByRole('button', { name: 'Markdown', exact: true }).click()
	await markdown(ana)
	await text.fill('# Paper plan\n\nFirst we meazure.\n\n| lr | loss |\n|---|---|\n| 0.1 | 2.0 |\n\n<script>window.hacked = 1</script>\n\n![far](https://evil.example/x.png)\n\nText with ![far](https://evil.example/y.png) inside.\n')
	await expect(ana.locator('.page-pane').getByRole('status')).toHaveText('Saved')
	await markdown(ana)
	await expect(ana.getByRole('cell', { name: '0.1' })).toBeVisible()

	// Everybody sees the link on the item, and changes appear live.
	await ben.getByRole('button', { name: '📄 Paper plan' }).click()
	await expect(ben.getByText('First we meazure.')).toBeVisible()

	// A comment on a passage, answered by an agent that edits the page.
	await ana.getByText('First we meazure.').click({ clickCount: 3 })
	await ana.getByRole('button', { name: 'Comment on selection' }).click()
	await expect(ana.locator('q', { hasText: 'First we meazure.' }).first()).toBeVisible()
	await ana.getByLabel('Comment', { exact: true }).fill('@editor fix\n!edit_page {"path":"paper-plan.md","edits":[{"old_text":"meazure","new_text":"measure"}]}\n!reply {"markdown":"Fixed."}')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ben.getByText('First we measure.')).toBeVisible()
	await expect(said(ana, 'Fixed.')).toBeVisible()
	await ana.screenshot({ path: info.outputPath('page.png') })

	// Two people edit at once: the second one is told, and nothing is lost.
	await markdown(ana)
	await markdown(ben)
	const start = await text.inputValue()
	await Promise.all([
		text.fill(start.replace('# Paper plan', '# Plan by Ana')),
		ben.getByLabel('Page text').fill(`${start}\nBen adds a line.\n`),
	])
	// Different lines: both are kept, for both.
	for (const page of [ana, ben]) await expect(page.getByLabel('Page text')).toHaveValue(/# Plan by Ana[\s\S]*Ben adds a line\./)
	// The same line: the second one is asked.
	await expect(ana.locator('.page-pane').getByRole('status')).toHaveText('Saved')
	await expect(ben.locator('.page-pane').getByRole('status')).toHaveText('Saved')
	await Promise.all([
		text.fill('# Paper plan\n\nAna wrote this.\n'),
		ben.getByLabel('Page text').fill('# Paper plan\n\nBen was faster.\n'),
	])
	const [loser, winner] = await expect.poll(async () => (await ana.locator('.conflict').isVisible()) ? 'ana' : (await ben.locator('.conflict').isVisible()) ? 'ben' : null).not.toBeNull()
		.then(async () => ((await ana.locator('.conflict').isVisible()) ? [ana, ben] : [ben, ana]))
	await expect(loser.locator('.conflict pre')).toContainText(winner === ben ? 'Ben was faster.' : 'Ana wrote this.')
	await loser.getByRole('button', { name: 'Continue with my text' }).click()
	await expect(winner.getByLabel('Page text')).toHaveValue(winner === ben ? /Ana wrote this/ : /Ben was faster/)
	await text.fill('# Paper plan\n\nBen was faster.\n\nAna wrote this.\n\n@editor please check\n')
	await expect(ben.getByLabel('Page text')).toHaveValue(/Ana wrote this/)
	await markdown(ana)
	await markdown(ben)
	await expect(ben.getByText('Ana wrote this.')).toBeVisible()

	// A mention in a page waits for Send.
	await ana.getByRole('button', { name: 'Send to @editor' }).click()
	await expect(said(ana, 'All done.')).toBeVisible()

	// Another editor on the machine.
	writeFileSync(join(board.dataDir, 'pages/paper-plan.md'), '# Paper plan\n\nWritten in vim.\n')
	await expect(ana.getByText('Written in vim.')).toBeVisible()
	await ana.getByRole('button', { name: 'History' }).click()
	await expect(ana.getByText('Edited outside the board').first()).toBeVisible()
	await ana.getByText('Create paper-plan.md').click()
	await expect(ana.getByRole('button', { name: 'Restore this version' })).toBeVisible()

	expect(await ana.evaluate(() => 'hacked' in window)).toBe(false)
	expect(board.pageErrors).toEqual([])
	expect(board.outside, 'requests to other servers').toEqual([])
})
