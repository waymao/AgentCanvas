import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FoundSession, Thread } from '@ai-board/shared'
import { expect, type Page, test } from '@playwright/test'
import { addNote, note, TestBoard } from './board.ts'

// The whole board with the real Codex, agy and Claude Code. Costs a few model calls for each.

const run = promisify(execFile)
const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(async () => {
	// Deletes the sessions these tests made, and only those, from the histories of the real CLIs.
	const log = join(board.dataDir, 'sessions.log')
	const made = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]) : []
	await Promise.all(ALL.map(async (cli) => {
		const ids = [...new Set(made.filter(([c]) => c === cli).map(([, id]) => id))]
		if (ids.length) await run(process.execPath, ['--import', 'tsx', 'src/main.ts', 'forget', cli, ...ids], { cwd: join(import.meta.dirname, '../agent') })
	}))
	board.cleanUp()
})
test.setTimeout(290_000)

const ALL = ['codex', 'agy', 'claude'] as const
/** REAL_CLIS=codex,agy tests only those. */
const CLIS = ALL.filter((c) => process.env.REAL_CLIS === '1' || process.env.REAL_CLIS?.split(',').includes(c))
const STATE = process.env.AI_BOARD_STATE || join(homedir(), '.local/state/ai-board')

async function draw(page: Page, points: [number, number][]) {
	await page.keyboard.press('Escape')
	await page.keyboard.press('d')
	await page.mouse.move(...points[0]!)
	await page.mouse.down()
	for (const p of points.slice(1)) await page.mouse.move(...p, { steps: 4 })
	await page.mouse.up()
	await page.keyboard.press('v')
}
const ids = (page: Page, type: string) => page.locator(`.tl-shape[data-shape-type="${type}"]`).evaluateAll((all) => all.map((e) => e.getAttribute('data-shape-id')!))

/** Starts a session the way a person does in a terminal, outside the board. */
async function terminalSession(cli: string, dir: string, word: string) {
	const prompt = `Remember this for later: the code word of the plan "board reuse test" is ${word}. Just answer ok.`
	const args = { codex: ['exec', '--skip-git-repo-check', '-s', 'read-only', prompt], agy: ['-p', prompt], claude: ['-p', prompt] }[cli]!
	const child = run(cli, args, { cwd: dir, timeout: 90_000, env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } })
	child.child.stdin?.end()
	await child
}

test('Codex, agy and Claude Code work as members of the board', async ({ browser }, info) => {
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const post = (path: string, body: object) => board.api(ana, 'POST', path, body)
	const thread = async (id: string): Promise<Thread> => (await board.api(ana, 'GET', '/boards/main/threads')).threads.find((t: Thread) => t.id === id)
	const ask = async (shapeIds: string[], body: string): Promise<string> => (await post('/boards/main/threads', { shapeIds, body })).thread.id
	const settled = (id: string, turns: number, timeout: number) =>
		expect.poll(async () => (await thread(id)).runs.map((r) => (['queued', 'running'].includes(r.state) ? 'busy' : r.state === 'done' ? 'done' : `${r.state}: ${r.error}`)).join(), { timeout, intervals: [1000] }).toBe(Array(turns).fill('done').join())
	const report: string[] = []
	const log = (line: string) => { report.push(line); console.log(line) }

	// Two sketches that have no text, and a note with a page that has a spelling mistake.
	await draw(ana, [[60, 260], [60, 220], [110, 220], [110, 180], [160, 180], [160, 140], [210, 140]])
	await draw(ana, Array.from({ length: 25 }, (_, i): [number, number] => [340 + 60 * Math.cos((i / 24) * 2 * Math.PI), 200 + 60 * Math.sin((i / 24) * 2 * Math.PI)]))
	const sketches = await ids(ana, 'draw')
	expect(sketches).toHaveLength(2)

	const word = (cli: string) => `${{ codex: 'walnut', agy: 'maple', claude: 'cedar' }[cli]}-${Math.floor(Math.random() * 900 + 100)}`
	const words = Object.fromEntries(CLIS.map((c) => [c, word(c)]))
	const together = await board.startTogether(ana, [...CLIS], (cli) => [{ name: cli }, { name: `${cli}-lab`, level: 'work', workspace: `${cli}-lab` }], STATE)
	const servers = Object.fromEntries(together.map((s) => [s.cli, s]))

	const perCli = CLIS.map(async (cli, i) => {
		const { serverId, lab } = servers[cli]!
		writeFileSync(join(lab, 'train.py'), 'import sys, time\nlr = float(sys.argv[1])\ntime.sleep(2)\nprint(f"lr={lr} loss={(lr - 0.03) ** 2 * 100 + 0.2:.4f}")\n')
		const git = (...args: string[]) => execFileSync('git', ['-C', lab, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], { encoding: 'utf8' })
		git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'Training script')
		return Promise.all([
			// 1. A new session reads a sketch, adds notes and edits a page. Then it remembers, and Undo reverts it all.
			(async () => {
				await post('/boards/main/threads', { shapeIds: [sketches[0]!], body: `Page for ${cli}` })
				const path = `${cli}.md`
				await board.api(ana, 'PUT', '/boards/main/page', { path, text: '# Plan\n\nWe will recieve the data on Monday.\n', version: null })
				const id = (await post('/boards/main/threads', {
					shapeIds: sketches, body: `@${cli} I sketched two things by hand. Look at them, then add one note for each that says in a word or two which shape it is. Also read the page ${path} and write a new page named ${cli}-fixed.md with the same text but the spelling corrected.`,
				})).thread.id
				const started = Date.now()
				await settled(id, 1, 170_000)
				const t = await thread(id)
				const [turn] = t.runs
				const changed = turn!.changed.items
				const texts = await ana.locator('.tl-shape[data-shape-type="note"]').evaluateAll((all, wanted) => all.filter((e) => wanted.includes(e.getAttribute('data-shape-id')!)).map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()), changed)
				log(`${cli} sketch (${Math.round((Date.now() - started) / 1000)} s): notes ${JSON.stringify(texts)}, pages ${turn!.changed.pages}, reply: ${t.comments.at(-1)!.body.slice(0, 200)}`)
				expect.soft(texts.join(' '), cli).toMatch(/stair|step/i)
				expect.soft(texts.join(' '), cli).toMatch(/circle|round|ring|loop/i)
				expect.soft((await board.api(ana, 'GET', `/boards/main/page?path=${cli}-fixed.md`)).page.text, cli).toContain('receive')

				await post(`/boards/main/threads/${id}/comments`, { body: `@${cli} From memory, without using tools other than reply: what did I ask you to look at in my first message?` })
				await settled(id, 2, 90_000)
				const memory = (await thread(id)).comments.at(-1)!.body
				log(`${cli} memory: ${memory.slice(0, 200)}`)
				expect.soft(memory, cli).toMatch(/sketch|draw|shape/i)

				const undone = await post(`/runs/${turn!.id}`, { action: 'undo' })
				log(`${cli} undo: ${JSON.stringify(undone)}`)
				expect.soft(undone.skipped, cli).toBe(0)
				for (const x of changed) await expect.soft(ana.locator(`[data-shape-type="note"][data-shape-id="${x}"]`)).toHaveCount(0)
			})(),
			// 2. A session that was started in a terminal, found and used from the board.
			(async () => {
				await terminalSession(cli, lab, words[cli]!)
				const { sessions } = (await board.api(ana, 'GET', `/agent-servers/${serverId}/found?q=${encodeURIComponent('Remember board reuse test')}`)) as { sessions: FoundSession[] }
				const mine = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]!
				log(`${cli} found: "${mine?.title}" in ${mine?.folder?.replace(board.agentDir, '…')}`)
				expect(mine.workspace).toBe(`${cli}-lab`)
				const old = (await post('/sessions', { serverId, name: `${cli}-old`, existing: { id: mine.id, folder: mine.folder }, level: 'read', workspace: mine.workspace })).id
				const id = await ask([sketches[0]!], `@${cli}-old What was the code word of the plan "board reuse test"? Also look into train.py in ${lab}: how many seconds does it sleep? Reply with just the word and the number.`)
				await settled(id, 1, 120_000)
				const answer = (await thread(id)).comments.at(-1)!.body
				log(`${cli} existing session: ${answer} (expected ${words[cli]})`)
				expect.soft(answer, cli).toContain(words[cli])
				expect.soft(answer.replace(words[cli]!, ''), cli).toMatch(/2|two/i)
				// The same session, now allowed to change files there. It remembers the real path but gets a copy.
				await board.api(ana, 'PATCH', `/sessions/${old}`, { level: 'work' })
				const second = await ask([sketches[0]!], `@${cli}-old Create the file ${lab}/WORD.txt with the code word in it, and commit it.`)
				await settled(second, 1, 170_000)
				const { diff, comments } = await thread(second)
				log(`${cli} existing session at work: ${diff?.stat.split('\n')[0]} → ${comments.at(-1)!.body.slice(0, 150)}`)
				expect.soft(diff?.patch ?? '', cli).toContain(`+${words[cli]}`)
				expect.soft(existsSync(join(lab, 'WORD.txt')), 'your checkout stays as it was').toBe(false)
			})(),
			// 3. An experiment as a job, reported back.
			(async () => {
				const id = await ask([sketches[1]!], `@${cli}-lab Use start_job to run train.py with lr 0.01, 0.03 and 0.1, one after the other in a single job (python3 train.py <lr>). Also add a file NOTES.md with one line about what you ran, and commit it. When the job is over, tell me which lr is best.`)
				// It may need a second attempt, like anybody. What counts is that it ends with a result.
				await expect.poll(async () => {
					const { jobs, runs } = await thread(id)
					return jobs.some((j) => j.state === 'done') && runs.length === jobs.length + 1 && runs.every((r) => r.state === 'done')
				}, { timeout: 170_000, intervals: [1000] }).toBe(true)
				const t = await thread(id)
				for (const j of t.jobs) if (j.state !== 'done') log(`${cli} job ${j.state} (${j.exitCode}): ${j.command}\n${j.log}`)
				log(`${cli} job: ${t.jobs.at(-1)!.log.trim().split('\n').join(' | ')} → ${t.comments.at(-1)!.body.slice(0, 250)}`)
				log(`${cli} branch: ${t.diff?.branch} ${t.diff?.stat.split('\n')[0]}`)
				expect.soft(t.comments.at(-1)!.body, cli).toContain('0.03')
				expect.soft(t.diff?.patch ?? '', cli).toContain('NOTES.md')
				expect.soft(existsSync(join(lab, 'NOTES.md')), 'your checkout stays as it was').toBe(false)
			})(),
		])
	})
	const results = await Promise.allSettled(perCli)
	await ana.screenshot({ path: info.outputPath('after.png') })
	for (const [i, r] of results.entries()) if (r.status === 'rejected') log(`${CLIS[i]} FAILED: ${String(r.reason).slice(0, 1500)}\n${servers[CLIS[i]!]!.output().slice(-1500)}`)
	writeFileSync(info.outputPath('report.txt'), report.join('\n'))
	expect(results.map((r) => r.status)).toEqual(CLIS.map(() => 'fulfilled'))
})

test('Codex, agy and Claude Code debate', async ({ browser }, info) => {
	const ana = await board.join(browser, `http://127.0.0.1:${board.port}/#invite=${execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/invite.ts'], { cwd: join(import.meta.dirname, '../server'), env: { ...process.env, DATA_DIR: board.dataDir, PORT: String(board.port) }, encoding: 'utf8' }).match(/#invite=(\S+)/)![1]}`, 'Ann')
	const started = await board.startTogether(ana, [...CLIS], (cli) => [{ name: `${cli}-d` }], STATE)
	const judge = (await board.api(ana, 'POST', '/sessions', { serverId: started[2]!.serverId, name: 'judge' })).id
	await addNote(ana, 700, 500, 'Tabs or spaces?')
	const [item] = await note(ana, 'Tabs or spaces?').evaluateAll((all) => all.map((e) => e.getAttribute('data-shape-id')!))
	const { thread: made } = await board.api(ana, 'POST', '/boards/main/debates', {
		shapeIds: [item], question: 'For a small two-person TypeScript project, tabs or spaces? Keep every answer under 60 words.', sessionIds: started.map((s) => s.sessionIds[0]), summarizerId: judge, rounds: 1,
	})
	const thread = async (): Promise<Thread> => (await board.api(ana, 'GET', '/boards/main/threads')).threads.find((t: Thread) => t.id === made.id)
	await expect.poll(async () => (await thread()).comments.length, { timeout: 100_000, intervals: [500] }).toBeGreaterThanOrEqual(4)
	await board.api(ana, 'POST', `/boards/main/threads/${made.id}/comments`, { body: 'One of us uses a screen reader. Does that matter?' })
	await expect.poll(async () => (await thread()).debate!.state, { timeout: 180_000, intervals: [1000] }).toBe('done')
	const t = await thread()
	for (const c of t.comments) console.log(`--- ${c.author.name} (${c.kind})\n${c.body}`)
	expect(t.comments.filter((c) => c.kind === 'turn')).toHaveLength(9)
	expect(t.comments.filter((c) => c.kind === 'turn' && /screen reader|accessib/i.test(c.body)).length).toBeGreaterThan(0)
	expect((await board.api(ana, 'GET', '/boards/main/pages')).pages.some((p: { path: string }) => p.path.startsWith('debates/'))).toBe(true)
	await ana.screenshot({ path: info.outputPath('debate.png') })
})

test('Codex, agy and Claude Code talk to each other and stop', async ({ browser }) => {
	const ana = await board.join(browser, `http://127.0.0.1:${board.port}/#invite=${execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/invite.ts'], { cwd: join(import.meta.dirname, '../server'), env: { ...process.env, DATA_DIR: board.dataDir, PORT: String(board.port) }, encoding: 'utf8' }).match(/#invite=(\S+)/)![1]}`, 'Ann')
	await board.startTogether(ana, [...CLIS], (cli) => [{ name: `${cli}-t` }], STATE)
	await addNote(ana, 700, 500, 'A name for our robot')
	const [item] = await note(ana, 'A name for our robot').evaluateAll((all) => all.map((e) => e.getAttribute('data-shape-id')!))
	const talk = async (body: string) => {
		const { id } = (await board.api(ana, 'POST', '/boards/main/threads', { shapeIds: [item], body })).thread
		const thread = async (): Promise<Thread> => (await board.api(ana, 'GET', '/boards/main/threads')).threads.find((t: Thread) => t.id === id)
		await expect.poll(async () => (await thread()).runs.every((r) => !['queued', 'running'].includes(r.state)), { timeout: 200_000, intervals: [1000] }).toBe(true)
		const t = await thread()
		console.log([`=== ${body}`, ...t.comments.map((c) => `--- ${c.author.name} (${c.kind})\n${c.body}`)].join('\n'))
		expect.soft(t.runs.every((r) => r.state === 'done')).toBe(true)
		return t
	}
	const [discussion, alone] = await Promise.all([
		talk('@codex-t Agree with the Claude agent and the agy agent on one short name for the robot. Each of you proposes one name, then settle on one together and tell me which.'),
		talk('@claude-t Is "Robot" spelled correctly?'),
	])
	// Everybody took part, somebody was asked by another agent, and it ended within the limit.
	expect(new Set(discussion.runs.map((r) => r.agentName)).size).toBe(3)
	expect(discussion.runs.length).toBeLessThanOrEqual(7)
	// Nobody else is dragged into a simple question.
	expect(alone.runs).toHaveLength(1)
})

test('Codex, agy and Claude Code judge a selected passage in the light of its page', async ({ browser }) => {
	const ana = await board.join(browser, `http://127.0.0.1:${board.port}/#invite=${execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/invite.ts'], { cwd: join(import.meta.dirname, '../server'), env: { ...process.env, DATA_DIR: board.dataDir, PORT: String(board.port) }, encoding: 'utf8' }).match(/#invite=(\S+)/)![1]}`, 'Ann')
	await board.startTogether(ana, [...CLIS], (cli) => [{ name: `${cli}-p` }], STATE)
	const text = '# Report\n\n## Setup\n\nWe trained for 10 epochs with a learning rate of 0.2.\n\n## Results\n\n| run | loss |\n|---|---|\n| A | 0.2 |\n| B | 0.5 |\n\n## Conclusion\n\nRun B has the lowest loss, so we use it.\n'
	await board.api(ana, 'PUT', '/boards/main/page', { path: 'review.md', text, version: null })
	await Promise.all(CLIS.map(async (cli) => {
		const { id } = (await board.api(ana, 'POST', '/boards/main/threads', {
			pagePath: 'review.md', quote: 'Run B has the lowest loss', quoteContext: 'Run B has the lowest loss, so we use it.', body: `@${cli}-p Please review this. Do not change the page, only reply.`,
		})).thread
		const thread = async (): Promise<Thread> => (await board.api(ana, 'GET', '/boards/main/threads')).threads.find((t: Thread) => t.id === id)
		await expect.poll(async () => (await thread()).runs.map((r) => r.state).join(), { timeout: 120_000, intervals: [1000] }).toBe('done')
		const answer = (await thread()).comments.at(-1)!.body
		console.log(`--- ${cli}\n${answer}`)
		expect.soft(answer, cli).toMatch(/0\.2/)
		expect.soft(answer, cli).toMatch(/Run A|\bA\b/)
	}))
	expect((await board.api(ana, 'GET', '/boards/main/page?path=review.md')).page.text).toBe(text)
})

test('Codex, agy and Claude Code open each other’s files and folders', async ({ browser }) => {
	const ana = await board.join(browser, await board.invite(), 'Ann')
	const started = await board.startTogether(ana, [...CLIS], (cli) => [
		{ name: `${cli}-s`, level: cli === 'claude' ? 'read' : 'work', workspace: `${cli}-lab` }, { name: `${cli}-talk` },
	], STATE)
	await addNote(ana, 700, 500, 'Shared work')
	const [item] = await note(ana, 'Shared work').evaluateAll((all) => all.map((e) => e.getAttribute('data-shape-id')!))
	const threads: string[] = []
	// Each asks the next one, so every CLI gives and every CLI takes.
	await Promise.all(started.map(async ({ cli, lab }, i) => {
		const next = started[(i + 1) % started.length]!.cli
		const [inFolder, inFile] = [`birch-${100 + i}`, `poplar-${200 + i}`]
		mkdirSync(join(lab, 'runs/3'), { recursive: true })
		writeFileSync(join(lab, 'runs/3/log.txt'), `epoch 1\ncode word: ${inFolder}\n`)
		writeFileSync(join(lab, 'summary.md'), `# Summary\n\nThe code word is ${inFile}.\n`)
		const ask = async (body: string, word: string, from: string) => {
			const { id } = (await board.api(ana, 'POST', '/boards/main/threads', { shapeIds: [item], body, handoffs: 1 })).thread
			threads.push(id)
			const thread = async (): Promise<Thread> => (await board.api(ana, 'GET', '/boards/main/threads')).threads.find((t: Thread) => t.id === id)
			await expect.poll(async () => (await thread()).runs.every((r) => !['queued', 'running'].includes(r.state)), { timeout: 150_000, intervals: [500] }).toBe(true)
			const t = await thread()
			console.log([`=== ${body}`, ...t.comments.map((c) => `--- ${c.author.name} (${c.kind}) ${c.files.map((f) => f.name)}\n${c.body}`), ...t.runs.filter((r) => r.error).map((r) => `!!! ${r.error}`)].join('\n'))
			expect.soft(t.comments.filter((c) => c.author.name === from).map((c) => c.body).join(), `${cli} → ${from}`).toContain(word)
			return t
		}
		await Promise.all([
			ask(`@${cli}-s Let the agent ${next}-s read your folder, and ask it for the code word in runs/3/log.txt. Do not tell it or me the word yourself.`, inFolder, `${next}-s`)
				.then((t) => expect.soft(t.shares.map((s) => s.agentName), cli).toEqual([`${cli}-s`])),
			ask(`@${cli}-s Send your file summary.md to the agent ${next}-talk, and ask it for the code word in it. Do not tell it or me the word yourself.`, inFile, `${next}-talk`),
		])
	}))
	for (const id of threads) rmSync(join(STATE, 'shares', id), { recursive: true, force: true })
})
