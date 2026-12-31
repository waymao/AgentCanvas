import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Page, test } from '@playwright/test'
import { invite, TestBoard } from './board.ts'

// Browsers switch off some features on plain HTTP unless the address is localhost.
test.use({ launchOptions: async ({ launchOptions }, use) => use({ ...launchOptions, args: ['--host-resolver-rules=MAP board.test 127.0.0.1'] }) })

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

type Shape = { typeName: string; type: string; x: number; meta: { createdBy?: string } }

function savedShapes() {
	const db = new DatabaseSync(join(board.dataDir, 'boards/main.db'), { readOnly: true })
	const rows = db.prepare('SELECT state FROM documents').all() as { state: Uint8Array | string }[]
	db.close()
	return rows
		.map(({ state }) => JSON.parse(typeof state === 'string' ? state : Buffer.from(state).toString()) as Shape)
		.filter((r) => r.typeName === 'shape')
}

let forgeries = 0
/** Makes a browser claim, in every change it sends, that somebody else created the item. */
const forgeCreator = (page: Page) =>
	page.routeWebSocket(/\/sync/, (ws) => {
		const server = ws.connectToServer()
		ws.onMessage((raw) => {
			const message = JSON.parse(String(raw))
			for (const [id, op] of Object.entries<any>(message.type === 'push' ? (message.diff ?? {}) : {})) {
				if (!id.startsWith('shape:') || op[0] === 'remove') continue
				if (op[0] === 'put') op[1].meta = { createdBy: 'forged' }
				else op[1].meta = ['put', { createdBy: 'forged' }]
				forgeries++
			}
			server.send(JSON.stringify(message))
		})
	})

test('works from another address, shares pictures, and records who made an item', async ({ browser }) => {
	const ana = await board.join(browser, board.ownerLink.replace('127.0.0.1', 'board.test'), 'Ana')
	expect(await ana.evaluate(() => isSecureContext)).toBe(false)
	const link = await invite(ana, 'Ana')
	expect(link).toContain('http://board.test:')
	const ben = await board.join(browser, link, 'Ben', forgeCreator)

	const chooser = ana.waitForEvent('filechooser')
	await ana.getByTestId('tools.asset').click()
	await (await chooser).setFiles({ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') })
	const picture = ben.locator('.tl-shape[data-shape-type="image"] img')
	await expect(picture.first()).toHaveAttribute('src', /^\/api\/assets\//)
	await expect.poll(() => picture.first().evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)

	// The server records the creator. Ben's tampered browser cannot blame Ana for his own note,
	// and an edit that also tries to change a picture's creator is refused.
	const idOf = (page: Page) => page.evaluate(async () => (await (await fetch('/api/me')).json()).member.id as string)
	const saved = (type: string) => savedShapes().find((s) => s.type === type)
	const before = saved('image')!
	expect(before.meta.createdBy).toBe(await idOf(ana))
	await ben.locator('.tl-canvas').click({ position: { x: 640, y: 400 } })
	await ben.keyboard.press('ArrowRight')
	await ben.keyboard.press('n')
	await ben.locator('.tl-canvas').click({ position: { x: 300, y: 300 } })
	await expect.poll(() => saved('note')?.meta.createdBy).toBe(await idOf(ben))
	expect(saved('image')).toEqual(before)
	expect(forgeries).toBeGreaterThanOrEqual(2)

	expect(board.pageErrors).toEqual([])
	expect(board.outside).toEqual([])
})
