import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'aib-ws-'))
vi.stubEnv('AI_BOARD_CONFIG', join(dir, 'agents.toml'))
const { loadConfig, workspaceOf } = await import('../src/config.ts')

beforeAll(() => {
	for (const d of ['code/.git', 'code/.hidden/x', 'code/app/.git', 'code/app/src/deep', 'code/app/lib/.git', 'code/plain/a/repo/.git', 'code/plain/a/b/c/.git', 'code/venv', 'code/node_modules/x/.git', 'outside/.git']) {
		mkdirSync(join(dir, d), { recursive: true })
	}
	writeFileSync(join(dir, 'code/venv/pyvenv.cfg'), '')
	symlinkSync(join(dir, 'outside'), join(dir, 'code/link'))
	writeFileSync(join(dir, 'agents.toml'), `
[agents.a]
cli = "fake"
board = "http://127.0.0.1:1"
token = "t"
[workspaces.code]
path = "${dir}/code"
projects = true
max_hours = 2
[workspaces.special]
path = "${dir}/code/app/lib"
gpu = true
`)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('a folder with projects offers each of them, and sessions find the one they were started in', () => {
	const { workspaces } = loadConfig('a')
	expect([...workspaces.keys()]).toEqual(['code', 'special', 'code/app', 'code/plain', 'code/plain/a/repo'])
	expect(workspaces.get('code/app')).toMatchObject({ path: join(dir, 'code/app'), max_hours: 2, gpu: false })

	const of = (folder: string | null) => workspaceOf(workspaces, folder && join(dir, folder))
	expect(of('code/app/src/deep')).toBe('code/app')
	expect(of('code/app/lib')).toBe('special')
	expect(of('code')).toBe('code')
	expect(of('outside')).toBeNull()
	expect(of('code/link')).toBeNull() // A link does not lead out.
	expect(of('code/gone')).toBeNull()
	expect(of(null)).toBeNull()
})
