import { expect, test } from 'vitest'
import { server, startAgent, killAgent, session, texts, note, say, thread, until } from './system.ts'

test('killing the agent server in the middle loses nothing and posts nothing twice', async () => {
	session('helper')
	const a = note('Start')
	// Killed before it changed anything: runs again by itself, once.
	const first = say(null, '@helper\n!read_board {}\n!sleep 1500\n!add_items {"items":[{"type":"note","text":"Only once"}]}\n!reply {"markdown":"Reply once"}', [a])
	await until(first, 'running')
	await new Promise((r) => setTimeout(r, 600))
	await killAgent()
	await startAgent()
	await until(first, 'done')
	expect(texts().filter((t) => t === 'Only once')).toHaveLength(1)
	expect(thread(first).comments.filter((c) => c.body === 'Reply once')).toHaveLength(1)

	// Killed after a change: stops and says so, instead of doing it again.
	const second = say(null, '@helper\n!add_items {"items":[{"type":"note","text":"Half"}]}\n!sleep 20000\n!reply {"markdown":"Never"}', [a])
	await expect.poll(texts, { timeout: 8000 }).toContain('Half')
	await killAgent()
	await startAgent()
	await until(second, 'interrupted')
	expect(texts().filter((t) => t === 'Half')).toHaveLength(1)
}, 60_000)
