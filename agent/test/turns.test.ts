import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { ann, dir, server, serverId, startBoard, session, board, texts, note, say, thread, until } from './system.ts'

test('a mention goes through the CLI and its tools to the board, with memory', async () => {
	session('helper')
	const a = note('Start')
	const id = say(null, '@helper go\n!read_board {}\n!add_items {"items":[{"type":"note","text":"From the agent"}]}\n!reply {"markdown":"Added one."}', [a])
	await until(id, 'done')
	expect(texts()).toContain('From the agent')
	expect(thread(id).comments.at(-1)!.body).toBe('Added one.')
	say(id, '@helper\n!recall')
	await until(id, 'done,done')
	expect(thread(id).comments.at(-1)!.body).toBe('Earlier turns: 1')
	// A turn that ends without a word gets one reminder.
	const silent = say(null, '@helper\n!silent', [a])
	await until(silent, 'done')
	expect(thread(silent).comments.map((c) => c.body)).toEqual(['@helper\n!silent', 'Sorry, here it is.'])
	// The tool answers mistakes with what it expects.
	say(id, '@helper\n!reply {"content":"wrong"}')
	await until(id, 'done,done,done')
	expect(thread(id).comments.at(-1)!.body).toContain('Expected')
}, 30_000)

test('a turn survives a board restart', async () => {
	session('helper')
	const id = say(null, '@helper\n!sleep 1500\n!add_items {"items":[{"type":"note","text":"After the restart"}]}\n!reply {"markdown":"Done anyway"}', [note('A')])
	await until(id, 'running')
	await new Promise((r) => setTimeout(r, 500))
	server.app.server.closeAllConnections()
	await server.app.close()
	await startBoard()
	await until(id, 'done')
	expect(texts().filter((t) => t === 'After the restart')).toHaveLength(1)
	expect(thread(id).comments.at(-1)!.body).toBe('Done anyway')
}, 40_000)

test('a crash or an error of the CLI is shown, and Stop ends the process', async () => {
	session('helper')
	const crash = say(null, '@helper\n!crash', [note('A')])
	await until(crash, 'failed')
	expect(thread(crash).runs[0]!.error).toContain('exit code 3')
	const fail = say(null, '@helper\n!fail', [note('B')])
	await until(fail, 'failed')
	expect(thread(fail).runs[0]!.error).toContain('on purpose')
	const slow = say(null, '@helper\n!sleep 60000', [note('C')])
	await until(slow, 'running')
	server.runs.stopThread(slow)
	await until(slow, 'cancelled', 5000)
}, 40_000)

test('an existing session reads or works in the folder it was started in', async () => {
	const [found] = await server.agents.findSessions(ann, serverId, 'x')
	expect(found).toMatchObject({ id: 'found-1', workspace: 'repo' })
	const id = server.agents.add(ann, { serverId, name: 'old', level: 'read', workspace: found!.workspace!, model: null, instructions: '', existing: { id: found!.id, folder: found!.folder } })
	const a = note('A')
	const read = say(null, '@old\n!sh cat a.txt\n!sh touch new.txt', [a])
	await until(read, 'done')
	expect(existsSync(join(dir, 'repo/new.txt'))).toBe(false)

	server.agents.update(ann, id, { level: 'work' })
	const work = say(null, '@old\n!sh echo two > new.txt && git add -A && git commit -qm new', [a])
	await until(work, 'done')
	expect(thread(work).diff!.patch).toContain('+two')
	expect(existsSync(join(dir, 'repo/new.txt'))).toBe(false)
	// What Git leaves out can be read in the original, and sent from there, but not changed.
	writeFileSync(join(dir, 'repo/weights.pt'), 'WEIGHTS')
	say(work, `@old\n!attach_file {"path":"${join(dir, 'repo/weights.pt')}"}\n!sh cat ${join(dir, 'repo/weights.pt')} && cd ${join(dir, 'repo')} && touch mine`)
	await until(work, 'done,done')
	expect(thread(work).comments.at(-1)!).toMatchObject({ body: expect.stringContaining('Read-only file system'), files: [{ name: 'weights.pt' }] })
	say(work, `@old\n!attach_file {"path":"${join(dir, 'secret.txt')}"}`)
	await until(work, 'done,done,done')
	expect(thread(work).comments.at(-1)!).toMatchObject({ body: expect.stringContaining('There is no file'), files: [] })
	const prompts = readdirSync(join(dir, 'state/fake-cli')).map((f) => readFileSync(join(dir, 'state/fake-cli', f), 'utf8')).join()
	expect(prompts).toContain(`Work in ${join(dir, 'state/clones/repo')}`)
}, 30_000)
