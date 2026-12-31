import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, invite, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('the owner merges an agent’s branch from the thread', async ({ browser }, info) => {
	const lab = join(board.agentDir, 'fake-lab')
	mkdirSync(lab)
	const git = (...args: string[]) => execFileSync('git', ['-C', lab, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], { encoding: 'utf8' }).trim()
	git('init', '-q', '-b', 'main')
	writeFileSync(join(lab, 'a.txt'), 'one\n')
	git('add', '-A'); git('commit', '-qm', 'First'); git('branch', 'release')
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	await board.startAgent(ana, [{ name: 'worker', level: 'work', workspace: 'lab' }])
	await addNote(ana, 500, 300, 'Task')
	await select(ana, 'Task')
	await ana.keyboard.press('c')
	const box = ana.getByLabel('Comment', { exact: true })
	await box.fill('@worker\n!sh echo two > a.txt && git commit -qam Two')
	await box.press('Control+Enter')
	await ana.getByRole('button', { name: 'Merge into a branch…' }).click({ timeout: 15_000 })
	const into = ana.getByLabel('Merge into')
	await expect(into).toHaveValue('main')
	await ana.screenshot({ path: info.outputPath('merge.png') })

	writeFileSync(join(lab, 'a.txt'), 'mine\n')
	await ana.getByRole('button', { name: 'Merge', exact: true }).click()
	await expect(ana.getByText(/uncommitted changes to a\.txt/)).toBeVisible()
	await ana.screenshot({ path: info.outputPath('refused.png') })
	git('checkout', '-q', 'a.txt')
	await ana.getByRole('button', { name: 'Merge', exact: true }).click()
	await expect(ana.getByText('✓ Merged into main by Ana')).toBeVisible()
	expect(readFileSync(join(lab, 'a.txt'), 'utf8')).toBe('two\n')

	// Another branch is offered next. Other people see the result, but cannot merge.
	await ana.getByRole('button', { name: 'Merge into a branch…' }).click()
	await expect(into).toHaveValue('release')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')
	await ben.getByRole('button', { name: 'Comments · 1' }).click()
	await ben.locator('.thread-list button').first().click()
	await expect(ben.getByText('✓ Merged into main by Ana')).toBeVisible()
	await expect(ben.getByRole('button', { name: 'Merge into a branch…' })).toHaveCount(0)
	await ana.screenshot({ path: info.outputPath('merged.png') })
	expect(board.pageErrors).toEqual([])
})
