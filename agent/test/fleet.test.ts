import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { ann, dir, killAgent, note, say, server, thread, until } from './system.ts'

const running: ChildProcess[] = []
afterEach(() => { for (const p of running.splice(0)) p.kill('SIGKILL') })

function fleet(...names: string[]) {
	const p = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'start', ...names], {
		cwd: join(import.meta.dirname, '..'), env: { ...process.env, AI_BOARD_CONFIG: join(dir, 'agents.toml'), AI_BOARD_STATE: join(dir, 'state'), AI_BOARD_BEAT_MS: '150' },
	})
	running.push(p)
	const out = { text: '' }
	for (const s of [p.stdout!, p.stderr!]) s.on('data', (d) => (out.text += d))
	return out
}

test('one process runs every connected agent, also ones that are connected later', async () => {
	await killAgent()
	const file = join(dir, 'agents.toml')
	const board = /board = .*/.exec(readFileSync(file, 'utf8'))![0]
	const connect = (name: string, cli = 'fake') => {
		const { id, token } = server.agents.addServer(ann, name, cli as 'fake')
		writeFileSync(file, `${readFileSync(file, 'utf8')}\n[agents.${name}]\ncli = "${cli}"\n${board}\ntoken = "${token}"\n`)
		server.agents.add(ann, { serverId: id, name, level: 'discuss', workspace: null, model: null, instructions: '' })
	}
	connect('one')
	connect('two')
	const out = fleet()
	await expect.poll(() => out.text, { timeout: 8000 }).toMatch(/one: Connected[^]*two: Connected|two: Connected[^]*one: Connected/)
	expect(out.text).toContain('desk: Connected')

	// Both answer at the same time.
	const id = say(null, '@one @two\n!sleep 800\n!reply {"markdown":"Here."}', [note('A')])
	await until(id, 'running,running')
	await until(id, 'done,done')
	expect(thread(id).comments.slice(1).map((c) => c.author.name).sort()).toEqual(['one', 'two'])

	connect('three')
	await expect.poll(() => out.text, { timeout: 8000 }).toContain('three: Connected')
	const later = say(null, '@three\n!reply {"markdown":"Me too."}', [note('B')])
	await until(later, 'done')

	// A half-written config file does not stop anything.
	const good = readFileSync(file, 'utf8')
	writeFileSync(file, '[agents.')
	await expect.poll(() => out.text, { timeout: 8000 }).toMatch(/agents\.toml|TOML/i)
	writeFileSync(file, good)
	const still = say(null, '@one\n!reply {"markdown":"Still here."}', [note('C')])
	await until(still, 'done')

	// The same agent twice would lose turns, so a second process leaves it alone.
	const second = fleet('one')
	await expect.poll(() => second.text, { timeout: 8000 }).toContain('one: already running')
}, 60_000)
