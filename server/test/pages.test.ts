import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'

// What Linux answers when a user has no file watchers left.
vi.mock('node:fs', async (original) => ({
	...(await original<typeof import('node:fs')>()),
	watch: () => { throw Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' }) },
}))

test('without file watchers, pages still open and outside edits still arrive', async () => {
	const { Pages } = await import('../src/pages.ts')
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	const dir = mkdtempSync(join(tmpdir(), 'ai-board-pages-'))
	const seen: string[] = []
	const pages = new Pages(dir, (path) => seen.push(path))
	try {
		await pages.open()
		for (const name of ['a.md', 'b.md']) {
			writeFileSync(join(dir, name), 'From vim\n')
			await expect.poll(() => seen, { timeout: 6000 }).toContain(name)
		}
		expect(warn).toHaveBeenCalledTimes(1)
	} finally {
		await pages.close()
		rmSync(dir, { recursive: true, force: true })
	}
}, 15_000)
