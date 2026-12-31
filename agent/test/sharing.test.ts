import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { dir, note, say, session, thread, until } from './system.ts'

// The stand-in CLI also repeats the lines of earlier comments that are new to it. Where it may not, they just fail.

test('an agent opens a file that another one attached', async () => {
	session('sender', 'work', 'repo')
	session('reader', 'read', 'plain')
	session('talker')
	const id = say(null, '@sender\n!attach_file {"path":"a.txt"}\n!say Here it is.', [note('A')])
	await until(id, 'done')
	const file = thread(id).comments.at(-1)!.files[0]!
	expect(file.name).toBe('a.txt')
	const last = () => thread(id).comments.at(-1)!.body

	say(id, `@talker\n!open_file {"id":"${file.id}"}\n!show`)
	await until(id, 'done,done')
	expect(last()).toMatch(/^a\.txt, 4 bytes, sent by sender\. .*\n\none$/)
	const heard = readdirSync(join(dir, 'state/fake-cli')).map((f) => readFileSync(join(dir, 'state/fake-cli', f), 'utf8')).join()
	expect(heard).toContain(`a.txt (id: ${file.id})`)

	// With a folder, the file is also there for the agent's other tools, but only during the turn.
	say(id, `@reader\n!open_file {"id":"${file.id}"}\n!sh cat ~/ai-board-files/${file.id}/a.txt`)
	await until(id, 'done,done,done')
	expect(last()).toBe('ok one')
	say(id, `@reader\n!sh cat ~/ai-board-files/${file.id}/a.txt`)
	await until(id, 'done,done,done,done')
	expect(last()).toContain('No such file')
	say(id, '@reader\n!open_file {"id":"../../secret"}')
	await until(id, 'done,done,done,done,done')
	expect(last()).toContain('error: There is no such file')
}, 40_000)

test('an agent reads the folder of another one, also in a job, and cannot change it', async () => {
	session('sender', 'work', 'repo')
	session('reader', 'work', 'plain')
	const inside = join(dir, 'state/clones/repo/*/files')
	const look = `cat ${inside}/new.txt && git -C ${inside} log --format=%s -1`
	const id = say(null, '@sender\n!sh echo two > new.txt && git add -A && git commit -qm Results', [note('A')])
	await until(id, 'done')
	say(id, `@reader\n!sh ${look}`)
	await until(id, 'done,done')
	expect(thread(id).comments.at(-1)!.body).toContain('No such file')

	say(id, '@sender\n!share_folder {}\n!say Shared.')
	await until(id, 'done,done,done')
	expect(thread(id).shares).toMatchObject([{ agentName: 'sender', workspace: 'repo' }])
	say(id, `@reader\n!sh ${look}`)
	await until(id, 'done,done,done,done')
	expect(thread(id).comments.at(-1)!.body).toBe('ok two\nResults')
	say(id, `@reader\n!sh cd ${inside} && touch mine.txt`)
	await until(id, 'done,done,done,done,done')
	expect(thread(id).comments.at(-1)!.body).toContain('Read-only file system')
	// The original comes along, for what is not in Git. Nothing beside it does.
	say(id, `@reader\n!sh cat ${join(dir, 'repo/a.txt')} && cat ${join(dir, 'secret.txt')}`)
	await until(id, 'done,done,done,done,done,done')
	expect(thread(id).comments.at(-1)!.body).toContain('No such file')

	say(id, `@reader\n!start_job {"title":"Copy","command":"cat ${inside}/new.txt > got.txt; cd ${inside} && touch mine.txt"}`)
	await expect.poll(() => existsSync(join(dir, 'plain/got.txt')) && readFileSync(join(dir, 'plain/got.txt'), 'utf8'), { timeout: 15_000 }).toBe('two\n')
	await expect.poll(() => thread(id).jobs[0]!.state, { timeout: 15_000 }).toBe('failed')
	const clone = join(dir, 'state/clones/repo', readdirSync(join(dir, 'state/clones/repo'))[0]!, 'files')
	expect(existsSync(join(clone, 'mine.txt'))).toBe(false)
}, 60_000)
