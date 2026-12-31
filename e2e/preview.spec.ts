import { execFileSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { addNote, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('pictures and videos from agents open in a preview', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const { lab } = await board.startAgent(ana, [{ name: 'worker', level: 'read', workspace: 'lab' }])
	const make = (...args: string[]) => execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=10', ...args])
	make('-frames:v', '1', join(lab, 'plot.png'))
	make('-c:v', 'libvpx', join(lab, 'run.webm'))
	writeFileSync(join(lab, 'log.txt'), 'log')
	await addNote(ana, 500, 300, 'Task')
	await select(ana, 'Task')
	await ana.keyboard.press('c')
	await ana.getByLabel('Comment', { exact: true }).fill('@worker\n!attach_file {"path":"plot.png"}\n!attach_file {"path":"run.webm"}\n!attach_file {"path":"log.txt"}\n!say Here.')
	await ana.keyboard.press('Control+Enter')
	await ana.getByRole('button', { name: 'Open plot.png' }).click({ timeout: 15_000 })
	const preview = ana.locator('dialog.preview-dialog')
	await expect(preview.getByRole('img', { name: 'plot.png' })).toBeVisible()
	await ana.screenshot({ path: info.outputPath('picture.png') })
	await ana.keyboard.press('ArrowRight')
	const video = preview.locator('video')
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.2)
	await expect(preview.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'run.webm')
	await ana.screenshot({ path: info.outputPath('video.png') })
	await ana.keyboard.press('Escape')
	await expect(preview).toHaveCount(0)
	await expect(ana.getByRole('link', { name: '📎 log.txt' })).toBeVisible()

	// A click beside the picture closes it too.
	await ana.getByRole('button', { name: 'Open plot.png' }).click()
	await preview.locator('.stage').click({ position: { x: 5, y: 200 } })
	await expect(preview).toHaveCount(0)

	// Videos from before the board knew their type, and players that ask for a part.
	const url = (await ana.locator('.thumb video').getAttribute('src'))!.split(/[?#]/)[0]!
	expect(readdirSync(join(board.dataDir, 'assets'))).toContain(`${url.split('/').at(-1)}.type`)
	writeFileSync(join(board.dataDir, 'assets', `${url.split('/').at(-1)}.type`), 'application/octet-stream')
	const part = await ana.request.get(`http://127.0.0.1:${board.port}${url}`, { headers: { range: 'bytes=0-9' } })
	expect([part.status(), part.headers()['content-type'], (await part.body()).length]).toEqual([206, 'video/webm', 10])
	expect(board.pageErrors).toEqual([])
})
