import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import type { TLRecord } from '@tldraw/tlschema'
import { type Browser, chromium, type Page } from 'playwright-core'
import type { Assets } from './assets.ts'

const IDLE = 5 * 60_000
const TYPES: Record<string, string> = {
	'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png',
}

/** Draws pictures of the board in a hidden browser that has no network access. */
export class Renderer {
	private readonly webDir: string | null
	private readonly executablePath: string
	private readonly assets: Assets
	private page: Promise<Page> | null = null
	private browser: Browser | null = null
	private idle: NodeJS.Timeout | null = null
	private queue: Promise<unknown> = Promise.resolve()

	constructor(webDir: string | null, executablePath: string, assets: Assets) {
		this.webDir = webDir
		this.executablePath = executablePath
		this.assets = assets
	}

	/** Returns a base64 PNG of the given items, at most about `maxSide` pixels wide and high. */
	picture(records: TLRecord[], ids: string[], maxSide = 1400): Promise<string> {
		const result = this.queue.then(async () => {
			if (this.idle) clearTimeout(this.idle)
			try {
				this.page ??= this.start()
				const page = await this.page
				return await page.evaluate(
					(json) => (window as unknown as { draw(json: string): Promise<string> }).draw(json),
					JSON.stringify({ records, ids, maxSide })
				)
			} catch (e) {
				await this.close()
				throw e
			} finally {
				this.idle = setTimeout(() => void this.close(), IDLE)
				this.idle.unref()
			}
		})
		this.queue = result.catch(() => {})
		return result
	}

	async close() {
		if (this.idle) clearTimeout(this.idle)
		const browser = this.browser
		this.browser = null
		this.page = null
		await browser?.close().catch(() => {})
	}

	private async start(): Promise<Page> {
		const root = this.webDir
		if (!root || !existsSync(join(root, 'render.html'))) throw new Error('The web app is not built. Run pnpm build.')
		this.browser = await chromium.launch({ executablePath: this.executablePath, timeout: 20_000 })
		const page = await this.browser.newPage()
		page.setDefaultTimeout(20_000)
		await page.route('**/*', async (route) => {
			const url = new URL(route.request().url())
			if (url.hostname !== 'render.invalid') return route.abort()
			const asset = /^\/api\/assets\/([^/]+)$/.exec(url.pathname)?.[1]
			try {
				if (asset) {
					const { type, path } = await this.assets.find(asset)
					return await route.fulfill({ contentType: type, body: await readFile(path) })
				}
				const file = join(root, normalize(decodeURIComponent(url.pathname)))
				return await route.fulfill({ contentType: TYPES[extname(file)] ?? 'application/octet-stream', body: await readFile(file) })
			} catch {
				return route.abort()
			}
		})
		await page.goto('http://render.invalid/render.html')
		await page.waitForFunction(() => 'draw' in window)
		return page
	}
}
