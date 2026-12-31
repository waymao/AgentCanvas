import { execFile } from 'node:child_process'
import type { BranchInfo, MergeResult } from '@ai-board/shared'
import type { Workspace } from './config.ts'
import { isGit } from './config.ts'

/** Branches that agents' work is copied to. See folders.ts. */
const AGENT_BRANCH = /^board\/thread-\d+-[0-9a-f]{8}$/

interface Done { code: number; out: string; err: string }
/** Your own repository, so your Git settings count. Hooks stay off: nobody watches them here. */
const git = (cwd: string, ...args: string[]) =>
	new Promise<Done>((resolve) => {
		const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }
		execFile('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { env, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (e, out, err) =>
			resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: out.trim(), err: err.trim() || (e?.message ?? '') }))
	})
async function must(cwd: string, ...args: string[]) {
	const r = await git(cwd, ...args)
	if (r.code) throw new Error(r.err.slice(0, 800))
	return r.out
}
const commitOf = async (cwd: string, branch: string) => {
	const r = await git(cwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`)
	return r.code ? null : r.out
}

function mustBeAgents(w: Workspace, branch: string) {
	if (!isGit(w)) throw new Error(`${w.name} is not a Git repository.`)
	if (!AGENT_BRANCH.test(branch)) throw new Error('Only branches made by agents can be merged from the board.')
}

/** The branches that an agent's branch can be merged into, the newest first. */
export async function branches(w: Workspace, branch: string): Promise<BranchInfo[]> {
	mustBeAgents(w, branch)
	if (!(await commitOf(w.path, branch))) throw new Error(`The branch ${branch} is no longer in ${w.name}.`)
	const [list, having, current] = await Promise.all([
		must(w.path, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads'),
		must(w.path, 'for-each-ref', '--format=%(refname:lstrip=2)', `--contains=refs/heads/${branch}`, 'refs/heads'),
		git(w.path, 'symbolic-ref', '--short', '-q', 'HEAD'),
	])
	const merged = new Set(having.split('\n'))
	return list.split('\n').filter((name) => name && !AGENT_BRANCH.test(name)).slice(0, 200).map((name) => ({ name, current: name === current.out, merged: merged.has(name) }))
}

/**
 * Merges an agent's branch into one of yours. The result is worked out beside your files first, so a conflict never
 * leaves anything half done. If the branch is checked out, your files follow, unless that would touch your own
 * uncommitted changes.
 */
export async function merge(w: Workspace, o: { branch: string; commit: string | null; into: string }): Promise<MergeResult> {
	mustBeAgents(w, o.branch)
	const [from, target] = await Promise.all([commitOf(w.path, o.branch), commitOf(w.path, o.into)])
	if (!from) throw new Error(`The branch ${o.branch} is no longer in ${w.name}.`)
	if (!target || AGENT_BRANCH.test(o.into)) throw new Error(`There is no branch ${o.into} to merge into.`)
	if (o.commit && o.commit !== from) throw new Error('The branch has changed since you looked at it. Look at the new changes, then merge again.')
	const contains = async (outer: string, inner: string) => (await git(w.path, 'merge-base', '--is-ancestor', inner, outer)).code === 0
	if (await contains(target, from)) return { into: o.into, commit: target }

	const next = (await contains(from, target)) ? from : await combine(w.path, o, target, from)
	const checkedOut = (await must(w.path, 'for-each-ref', '--format=%(worktreepath)', `refs/heads/${o.into}`)) || null
	// Neither of these can lose anything: both refuse when the branch is no longer an ancestor of the result.
	const r = checkedOut
		? await git(checkedOut, 'merge', '--ff-only', '-q', next)
		: await git(w.path, 'fetch', '-q', '--no-write-fetch-head', '.', `${next}:refs/heads/${o.into}`)
	if (r.code) {
		const files = [...r.err.matchAll(/^\t(.+)$/gm)].map((m) => m[1]!)
		if (checkedOut && files.length) throw new Error(`Nothing was merged, because it would overwrite your own uncommitted changes to ${list(files)} in ${checkedOut}. Commit or stash them, then merge again.`)
		throw new Error(`Nothing was merged. Git says: ${r.err.slice(0, 600)}`)
	}
	return { into: o.into, commit: next }
}

async function combine(path: string, o: { branch: string; into: string }, target: string, from: string) {
	const r = await git(path, 'merge-tree', '--write-tree', '--name-only', '--no-messages', target, from)
	const [tree, ...conflicts] = r.out.split('\n')
	if (r.code === 1 && conflicts.length) throw new Error(`Nothing was merged, because ${o.into} and the agent changed the same parts of ${list(conflicts)}. Ask the agent to merge ${o.into} into its branch, then try again.`)
	if (r.code) throw new Error(`Nothing was merged. Git says: ${r.err.slice(0, 600)}`)
	return must(path, 'commit-tree', tree!, '-p', target, '-p', from, '-m', `Merge branch '${o.branch}' into ${o.into}`)
}

const list = (files: string[]) => files.slice(0, 5).join(', ') + (files.length > 5 ? ` and ${files.length - 5} more files` : '')
