import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { ann, dir, git, note, say, server, session, thread, until } from './system.ts'

test('the owner merges what an agent committed, and never loses own work', async () => {
	const repo = join(dir, 'repo')
	const read = (file: string) => readFileSync(join(repo, file), 'utf8')
	writeFileSync(join(repo, 'b.txt'), 'b\n')
	git(repo, 'add', '-A')
	git(repo, 'commit', '-qm', 'second')
	git(repo, 'branch', 'release')
	git(repo, 'config', 'user.name', 'Ann')
	git(repo, 'config', 'user.email', 'ann@example.com')
	session('worker', 'work', 'repo')
	const id = say(null, '@worker\n!sh echo agent > a.txt && git commit -qam Change', [note('A')])
	await until(id, 'done')
	const { runs } = server
	const diff = () => thread(id).diff!
	expect(diff()).toMatchObject({ ownerId: ann.id, merged: [], commit: git(repo, 'rev-parse', diff().branch) })
	const merge = (into: string, commit = diff().commit!) => runs.merge(ann, id, into, commit)
	const branches = async () => Object.fromEntries((await runs.branches(ann, id)).map((b) => [b.name, [b.current, b.merged]]))
	expect(await branches()).toEqual({ main: [true, false], release: [false, false] })

	// Refused: somebody else, a branch that is not there, other changes than the ones looked at.
	await expect(runs.merge({ ...ann, id: 'other' }, id, 'main', null)).rejects.toThrow('Only the owner')
	await expect(merge('nowhere')).rejects.toThrow('no branch nowhere')
	await expect(merge('--help')).rejects.toThrow('no branch --help')
	await expect(merge('main', 'f'.repeat(40))).rejects.toThrow('has changed since')

	// Uncommitted work in the same file stops it. In another file it stays as it is.
	const start = git(repo, 'rev-parse', 'main')
	writeFileSync(join(repo, 'a.txt'), 'mine\n')
	await expect(merge('main')).rejects.toThrow(/uncommitted changes to a\.txt/)
	expect([read('a.txt'), git(repo, 'rev-parse', 'main')]).toEqual(['mine\n', start])
	git(repo, 'checkout', '-q', 'a.txt')
	writeFileSync(join(repo, 'b.txt'), 'mine too\n')
	expect(await merge('main')).toEqual({ into: 'main', commit: diff().commit })
	expect([read('a.txt'), read('b.txt'), git(repo, 'status', '--porcelain')]).toEqual(['agent\n', 'mine too\n', 'M b.txt'])
	expect(await branches()).toEqual({ main: [true, true], release: [false, false] })

	// Into a branch that is not checked out and went on by itself: a merge commit, and the folder is not touched.
	const other = join(dir, 'other')
	git(repo, 'worktree', 'add', '-q', other, 'release')
	writeFileSync(join(other, 'c.txt'), 'c\n')
	git(other, 'add', '-A')
	git(other, 'commit', '-qm', 'third')
	git(repo, 'worktree', 'remove', other)
	const { commit } = await merge('release')
	expect(git(repo, 'log', '-1', '--format=%an|%s|%P', commit).split('|')).toEqual(['Ann', `Merge branch '${diff().branch}' into release`, expect.stringContaining(diff().commit!)])
	expect(git(repo, 'ls-tree', '--name-only', 'release').split('\n')).toEqual(['a.txt', 'b.txt', 'c.txt'])
	expect(read('b.txt')).toBe('mine too\n')
	expect(diff().merged!.map((m) => [m.into, m.by])).toEqual([['main', 'Ann'], ['release', 'Ann']])

	// The agent goes on. The old merges no longer count, and a conflict changes nothing.
	say(id, '@worker\n!sh echo again > a.txt && git commit -qam Again')
	await until(id, 'done,done')
	expect(diff().merged).toEqual([])
	git(repo, 'checkout', '-q', 'b.txt')
	writeFileSync(join(repo, 'a.txt'), 'other\n')
	git(repo, 'commit', '-qam', 'mine')
	const before = git(repo, 'rev-parse', 'main')
	await expect(merge('main')).rejects.toThrow(/same parts of a\.txt/)
	expect([git(repo, 'rev-parse', 'main'), git(repo, 'status', '--porcelain')]).toEqual([before, ''])

	// The agent can solve it, because it can read the original.
	say(id, `@worker\n!sh git fetch -q ${repo} main && (git merge -q FETCH_HEAD > /dev/null; echo solved > a.txt; git commit -qam Solved) && echo fine`)
	await until(id, 'done,done,done')
	expect(thread(id).comments.at(-1)!.body).toBe('ok fine')
	await merge('main')
	expect(read('a.txt')).toBe('solved\n')
}, 60_000)
