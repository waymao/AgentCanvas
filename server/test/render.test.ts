import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Assets } from '../src/assets.ts'
import { Board } from '../src/board.ts'
import { Canvas } from '../src/canvas.ts'
import { Renderer } from '../src/render.ts'

const web = join(import.meta.dirname, '../..', process.env.WEB_DIR || 'web/dist')

test.skipIf(!existsSync(join(web, 'render.html')))('agents get a picture of the board', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'ai-board-render-'))
	const board = new Board(dir, 'main')
	const renderer = new Renderer(web, '/usr/bin/chromium', new Assets(dir))
	try {
		const { created } = new Canvas(board).add([
			{ type: 'note', text: 'A note', ref: 'a' }, { type: 'note', text: 'A longer note that goes on for a while', ref: 'b', color: 'light-blue' },
			{ type: 'arrow', from: 'a', to: 'b', text: 'leads to' }, { type: 'ellipse', text: 'Round', near: 'a' },
		], 'agent', [], () => { throw new Error('none') })
		const picture = Buffer.from(await renderer.picture(new Canvas(board).all(), created.map((c) => c.id)), 'base64')
		expect(picture.subarray(1, 4).toString()).toBe('PNG')
		const [w, h] = [picture.readUInt32BE(16), picture.readUInt32BE(20)]
		expect(Math.max(w, h)).toBeLessThanOrEqual(1500)
		expect(Math.min(w, h)).toBeGreaterThan(200)
		if (process.env.SAVE_PICTURE) writeFileSync(process.env.SAVE_PICTURE, picture)
		const second = await renderer.picture(new Canvas(board).all(), [created[0]!.id])
		const small = Buffer.from(await renderer.picture(new Canvas(board).all(), created.map((c) => c.id), 300), 'base64')
		expect(Math.max(small.readUInt32BE(16), small.readUInt32BE(20))).toBeLessThanOrEqual(301)
		expect(second.length).toBeLessThan(picture.toString('base64').length)
	} finally {
		await renderer.close()
		board.close()
		rmSync(dir, { recursive: true, force: true })
	}
}, 30_000)
