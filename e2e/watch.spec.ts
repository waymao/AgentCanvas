import { type ChildProcess, spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

// Works on a copy of the code, so it never touches the real one or a board that is running.

const root = join(import.meta.dirname, '..')
let dir = ''
let watch: ChildProcess
let output = ''

test.beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'ai-board-watch-'))
	symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
	for (const file of ['package.json', 'tsconfig.base.json', 'scripts', 'shared']) cpSync(join(root, file), join(dir, file), { recursive: true, verbatimSymlinks: true, filter: (f) => !f.endsWith('node_modules') })
	symlinkSync(join(root, 'shared/node_modules'), join(dir, 'shared/node_modules'))
	for (const part of ['server', 'web']) {
		mkdirSync(join(dir, part))
		cpSync(join(root, part), join(dir, part), { recursive: true, filter: (f) => !/\/(node_modules|dist|dist\.next)$/.test(f) })
		symlinkSync(join(root, part, 'node_modules'), join(dir, part, 'node_modules'))
	}
})
test.afterAll(async () => {
	if (watch && watch.exitCode === null) {
		const gone = new Promise((r) => watch.once('exit', r))
		watch.kill('SIGTERM')
		await gone
	}
	rmSync(dir, { recursive: true, force: true })
})

test('pnpm start:watch uses changed code, but not code that is broken', async ({ page }) => {
	test.setTimeout(60_000)
	const port = 20_000 + Math.floor(Math.random() * 20_000)
	watch = spawn(process.execPath, ['scripts/watch.mjs'], { cwd: dir, env: { ...process.env, WEB_DIR: '', PORT: String(port), HOST: '127.0.0.1', PUBLIC_URL: '', DATA_DIR: join(dir, 'data') } })
	for (const stream of [watch.stdout!, watch.stderr!]) stream.on('data', (d) => (output += d))
	const says = (text: string | RegExp, timeout = 25_000) => expect.poll(() => output, { timeout }).toMatch(text)
	await says(/#invite=/)
	const edit = (file: string, from: string, to: string) => {
		const path = join(dir, file)
		const text = readFileSync(path, 'utf8')
		expect(text).toContain(from)
		output = ''
		writeFileSync(path, text.replace(from, to))
	}
	await page.goto(output.match(/http:\S+#invite=\S+/)![0])
	await page.getByLabel('Name').fill('Ana')
	await page.getByLabel('Password').fill('correct horse battery')
	await page.getByRole('button', { name: 'Create account' }).click()
	await page.getByRole('link', { name: 'Main board' }).click()
	await expect(page.locator('.tl-canvas')).toBeVisible()
	const notice = page.getByText('The board was updated.')
	await expect(notice).toHaveCount(0)

	// The web app: built again, and people decide when to reload.
	edit('web/src/ThreadPanel.tsx', "list: 'Comments'", "list: 'Remarks'")
	await says('Built the web app again')
	await expect(notice).toBeVisible()
	await page.getByRole('button', { name: 'Reload' }).click()
	await expect(page.locator('.tl-canvas')).toBeVisible()
	await expect(notice).toHaveCount(0)
	await page.getByRole('button', { name: 'Comments' }).click()
	await expect(page.getByRole('heading', { name: 'Remarks' })).toBeVisible()

	// Broken code: the old version stays up.
	const build = () => page.request.get(`http://127.0.0.1:${port}/api/build`)
	edit('server/src/app.ts', "app.get('/api/build', async () => ({", "app.get('/api/build', async () => ({ oops: nothingLikeThis,")
	await says('does not compile')
	expect((await build()).status()).toBe(200)

	// Fixed: the server restarts, and the open page connects again by itself.
	edit('server/src/app.ts', 'oops: nothingLikeThis,', 'fresh: true,')
	await says('Restarted with your changes')
	await expect.poll(async () => (await build().then((r) => r.json()).catch(() => ({}))).fresh).toBe(true)
	await expect(page.locator('.tl-canvas')).toBeVisible()
})
