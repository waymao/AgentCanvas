import { expect, test } from '@playwright/test'
import { TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('a key made on the board lets a program in the terminal change it', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await ana.getByRole('button', { name: 'Agents', exact: true }).click()
	const dialog = ana.getByRole('dialog', { name: 'Agents' })
	await dialog.getByRole('button', { name: 'Use from a terminal' }).click()
	await dialog.getByLabel('Name').fill('ana-claude')
	await dialog.getByRole('button', { name: 'Make a key' }).click()
	const command = await dialog.getByLabel('Claude Code command').innerText()
	await ana.screenshot({ path: info.outputPath('key.png') })
	const [, url, key] = /ai-board (\S+\/mcp) --header "Authorization: Bearer (\S+)"$/.exec(command)!
	const res = await fetch(url!, {
		method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_items', arguments: { items: [{ type: 'note', text: 'From the terminal' }] } } }),
	})
	expect(res.status).toBe(200)
	await expect(ana.locator('.tl-shape').getByText('From the terminal')).toBeAttached()
	await dialog.getByRole('button', { name: 'Done' }).click()
	await dialog.getByRole('button', { name: 'Remove ana-claude' }).click()
	await expect(dialog.getByText('Your keys')).toHaveCount(0)
	expect((await fetch(url!, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)
	expect(board.pageErrors).toEqual([])
})
