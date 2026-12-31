import { expect, test } from 'vitest'
import { Canvas } from '../../server/src/canvas.ts'
import { textOf } from '../../server/src/geometry.ts'
import { ann, session, board, texts, note, say, states } from './system.ts'

test('two people and three agents change the same items at once, and nothing is lost', async () => {
	const names = ['one', 'two', 'three']
	for (const n of names) session(n)
	const shared = [note('Shared A'), note('Shared B')]
	await board().pages.change('log.md', ann, 'Create', () => 'top\n')
	new Canvas(board()).link(shared[0]!, 'log.md')
	const script = (n: string) => Array.from({ length: 8 }, (_, i) => [
		`!add_items {"items":[{"type":"note","text":"${n} ${i}"}]}`,
		`!read_board {"ids":["${shared[i % 2]}"]}`,
		`!edit_items {"edits":[{"id":"$id","v":"$v","text":"${n} was here ${i}"}]}`,
		`!edit_page {"path":"log.md","edits":[{"old_text":"top\\n","new_text":"top\\n${n} ${i}\\n"}]}`,
	].join('\n')).join('\n')
	const ids = names.map((n) => say(null, `@${n}\n${script(n)}\n!say finished`, shared))

	// Two people move the same notes and add their own while the agents work.
	let moves = 0
	const people = ['p1', 'p2']
	await expect.poll(() => ids.map(states).join(), { timeout: 10_000 }).toContain('running')
	while (ids.some((id) => ['queued', 'running'].includes(states(id)))) {
		for (const p of people) {
			const canvas = new Canvas(board())
			const s = canvas.shape(shared[moves % 2]!)!
			board().storage.transaction((txn) => void txn.set(s.id, { ...s, rotation: (moves % 60) / 100 }))
			if (moves < 40) note(`${p} ${moves}`)
			moves++
		}
		await new Promise((r) => setTimeout(r, 20))
	}
	for (const id of ids) expect(states(id)).toBe('done')
	const all = texts()
	for (const n of names) for (let i = 0; i < 8; i++) expect(all.filter((t) => t === `${n} ${i}`), `${n} ${i}`).toHaveLength(1)
	for (let i = 0; i < Math.min(moves, 40); i++) expect(all).toContain(`${people[i % 2]} ${i}`)
	const page = (await board().pages.read('log.md'))!.text.trim().split('\n')
	expect(page).toHaveLength(1 + 3 * 8)
	expect(new Set(page).size).toBe(page.length)
	expect((await board().pages.history('log.md')).length).toBe(1 + 3 * 8)
	// Every edit was either applied or refused with a reason.
	for (const s of shared) expect(textOf(new Canvas(board()).shape(s)!)).toMatch(/^(Shared [AB]|\w+ was here \d)$/)
}, 60_000)
