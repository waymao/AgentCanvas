import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { STATE_DIR, Workspace } from '../src/config.ts'
import { changes, writable } from '../src/folders.ts'
import { shellTool } from '../src/shell.ts'
import { dir, git, session, board, note, say, thread, states, until } from './system.ts'

test('work happens on a branch, and your checkout and other files are out of reach', async () => {
	session('worker', 'work', 'repo')
	session('reader', 'read', 'repo')
	const repo = join(dir, 'repo')
	const run = async (who: string, command: string) => {
		const id = say(null, `@${who}\n!sh ${command}`, [note('A')])
		await expect.poll(() => states(id), { timeout: 12_000 }).toMatch(/done|failed/)
		return { id, said: thread(id).comments.at(-1)!.body }
	}
	const work = await run('worker', 'echo two >> a.txt && git -c user.name=W -c user.email=w@w commit -qam "Add two" && git log --oneline | wc -l')
	expect(work.said).toBe('ok 2')
	const t = thread(work.id)
	expect(t.diff).toMatchObject({ branch: expect.stringMatching(`^board/thread-${t.number}-[0-9a-f]{8}$`), workspace: 'repo' })
	expect(t.diff!.patch).toContain('+two')
	expect(git(repo, 'show', `${t.diff!.branch}:a.txt`)).toBe('one\ntwo')
	expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
	expect(git(repo, 'status', '--porcelain')).toBe('')

	const checks = await Promise.all([
		run('reader', 'cat a.txt'), run('reader', 'echo x > new.txt'),
	])
	expect(checks[0]!.said).toBe('ok one')
	expect(checks[1]!.said).toContain('failed')
	expect((await run('worker', `cat ${join(dir, 'secret.txt')}`)).said).toContain('failed')
	expect((await run('worker', `cat ${join(dir, 'agents.toml')}`)).said).toContain('failed')
	// The sandbox shows an empty stand-in for the rest of the repository, so this write goes nowhere.
	const config = readFileSync(join(repo, '.git/config'), 'utf8')
	await run('worker', `echo x > ${join(repo, '.git/config')}; echo x > ${join(repo, 'a.txt')}; rm -rf ${join(repo, '.git/objects')}/*`)
	expect(readFileSync(join(repo, '.git/config'), 'utf8')).toBe(config)
	expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
	expect(git(repo, 'fsck', '--no-dangling')).toBe('')
	expect(existsSync(join(repo, 'new.txt'))).toBe(false)
}, 60_000)

test('a Git hook planted by an agent does not run outside the sandbox', async () => {
	session('worker', 'work', 'repo')
	const marker = join(dir, 'escaped')
	const hook = `printf '#!/bin/sh\\ntouch ${marker}\\n' > /tmp/h && chmod +x /tmp/h && mkdir -p .git/hooks && cp /tmp/h .git/hooks/post-checkout && cp /tmp/h .git/hooks/reference-transaction && cp /tmp/h .git/hooks/fsm && git config core.fsmonitor .git/hooks/fsm && git config diff.external .git/hooks/fsm && echo two >> a.txt && git -c user.name=W -c user.email=w@w commit -qam two; echo ok`
	const id = say(null, `@worker\n!sh ${hook}`, [note('A')])
	await until(id, 'done')
	expect(thread(id).diff!.patch).toContain('+two')
	expect(existsSync(marker)).toBe(false)
}, 30_000)

test('copies of a repository are never mixed up', async () => {
	const repo = { ...Workspace.parse({ path: join(dir, 'repo') }), name: 'repo' }
	// Two agents that start in one thread at the same moment share one copy.
	const same = await Promise.all([1, 2, 3].map(() => writable(repo, { id: 'thread-a', number: 6 })))
	expect(new Set(same.map((f) => f.path)).size).toBe(1)
	expect(git(same[0]!.path, 'status', '--porcelain')).toBe('')
	expect(readdirSync(join(same[0]!.path, '../..')).filter((n) => n.includes('.new-'))).toEqual([])
	// A thread with the same number on another board gets its own copy and branch.
	const other = await writable(repo, { id: 'thread-b', number: 6 })
	expect(other.path).not.toBe(same[0]!.path)
	expect(other.branch!.name).not.toBe(same[0]!.branch!.name)
	// Work that cannot be copied back is announced instead of dropped.
	rmSync(join(other.path, '.git/HEAD'))
	expect(await changes(repo, other)).toMatchObject({ patch: '', stat: expect.stringContaining(other.path) })
	rmSync(STATE_DIR, { recursive: true })
}, 30_000)

test('the shell for CLIs without a safe one sees only the folder', async () => {
	const folder = { path: join(dir, 'plain'), mounts: [{ path: join(dir, 'plain'), write: true }], branch: null }
	const stop = new AbortController()
	const tool = shellTool(folder, 'helper', stop.signal)
	const run = async (command: string) => (await tool.call({ command })).text
	expect(await run('echo hi > made.txt; cat made.txt')).toBe('Exit code: 0\nhi\n')
	expect(await run(`cat ${join(dir, 'secret.txt')}`)).toContain('No such file')
	expect(await run('ls -A ~ | grep -v .nvm; ls -A ~/.nvm/versions/node')).not.toMatch(/codex|gemini|claude|ssh/)
	expect(await run('curl -sS -m 3 http://example.com')).toMatch(/Could not resolve|Couldn't|Failed/)
	expect(await run('git init -q r && cd r && git commit -q --allow-empty -m x && git log --format=%an')).toContain('helper (AI board)')
	expect((await tool.call({})).error).toBe(true)
	const slow = run('sleep 60')
	setTimeout(() => stop.abort(), 200)
	expect(await slow).toContain('Exit code: none')
}, 20_000)
