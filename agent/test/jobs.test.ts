import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { dir, server, ann, startAgent, killAgent, session, board, note, say, thread, until } from './system.ts'

test('a job outlives the agent server, reports its result, and stays in its folder', async () => {
	session('worker', 'work', 'plain')
	const command = `cat ${join(dir, 'secret.txt')} || echo blocked; curl -sS -m 3 http://example.com > /dev/null 2>&1 || echo offline; sleep 4; echo result 42 | tee result.txt`
	const id = say(null, `@worker\n!start_job ${JSON.stringify({ title: 'Measure', command })}\n!reply {"markdown":"Started"}`, [note('A')])
	await expect.poll(() => thread(id).jobs[0]?.state, { timeout: 12_000 }).toBe('running')
	await until(id, 'done')
	await killAgent()
	await new Promise((r) => setTimeout(r, 1000))
	await startAgent()
	await expect.poll(() => thread(id).jobs[0]!.state, { timeout: 15_000 }).toBe('done')
	const { log } = thread(id).jobs[0]!
	expect(log).toContain('result 42')
	expect(log).toContain('blocked')
	expect(log).toContain('offline')
	expect(log).not.toContain('SECRET-TEXT')
	expect(readFileSync(join(dir, 'plain/result.txt'), 'utf8')).toBe('result 42\n')
	await until(id, 'done,done')
	expect(thread(id).comments.at(-1)!.body).toContain('result 42')
}, 60_000)

test('a job can be stopped, and a failing one says so', async () => {
	session('worker', 'work', 'plain')
	const id = say(null, `@worker\n!start_job {"title":"Long","command":"sleep 600"}\n!start_job {"title":"Bad","command":"echo oops; exit 7"}\n!reply {"markdown":"Started"}`, [note('A')])
	const job = (title: string) => thread(id).jobs.find((j) => j.title === title)
	await expect.poll(() => job('Long')?.state, { timeout: 12_000 }).toBe('running')
	await expect.poll(() => job('Bad')?.state, { timeout: 12_000 }).toBe('failed')
	expect(job('Bad')).toMatchObject({ exitCode: 7, log: 'oops\n' })
	server.runs.stopJob(ann, job('Long')!.id)
	await expect.poll(() => job('Long')?.state, { timeout: 8000 }).toBe('stopped')
	expect(() => execFileSync('systemctl', ['--user', 'is-active', `ai-board-job-${job('Long')!.id}`], { stdio: 'ignore' })).toThrow()
}, 40_000)
