import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Diff } from '@ai-board/shared'
import type { z } from 'zod'
import { isGit, STATE_DIR, type Workspace } from './config.ts'
import { type Mount, sandboxed } from './sandbox.ts'

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout.trim()

/** The folder a turn or job works in. */
export interface WorkFolder {
	path: string
	mounts: Mount[]
	/** For Git folders: the branch, where it started, and the repository's files that the copy relies on. */
	branch: { name: string; base: string; objects?: string; original?: string } | null
}

/** For reading: the real folder, without write access. */
export const readOnly = (w: Workspace): WorkFolder => ({
	path: w.path,
	mounts: [{ path: w.path }, ...w.read.map((path) => ({ path }))],
	branch: null,
})

/**
 * For working: a Git folder gets its own copy and branch for each thread, so your checkout and your
 * repository's settings stay as they are. It can also read the original, for what Git leaves out: a Python
 * environment, data, weights. Other folders are used directly.
 * Thread numbers repeat when there is more than one board, so copies and branches carry the thread's id.
 */
export async function writable(w: Workspace, thread: { id: string; number: number }): Promise<WorkFolder> {
	const extra = w.read.map((path) => ({ path }))
	if (!isGit(w)) return { path: w.path, mounts: [{ path: w.path, write: true }, ...extra], branch: null }

	const id = createHash('sha256').update(`${w.path}\n${thread.id}`).digest('hex').slice(0, 8)
	const name = `board/thread-${thread.number}-${id}`
	const home = join(STATE_DIR, 'clones', w.name, `thread-${thread.number}-${id}`)
	if (!existsSync(home)) await copy(w, name, home)
	const dir = join(home, 'files')
	const shared = resolve(w.path, await git(w.path, 'rev-parse', '--git-common-dir'), 'objects')
	return {
		path: dir,
		mounts: [{ path: dir, write: true }, { path: shared }, { path: w.path }, ...extra],
		branch: { name, base: (await readFile(join(home, 'base'), 'utf8')).trim(), objects: shared, original: w.path },
	}
}

/** Makes the copy next to its place and then moves it there, because two agents can start in one thread at once. */
async function copy(w: Workspace, name: string, home: string) {
	const head = await git(w.path, 'rev-parse', 'HEAD').catch(() => {
		throw new Error(`The repository ${w.name} has no commits yet. Make a first commit, then retry.`)
	})
	const earlier = await git(w.path, 'rev-parse', '--verify', '-q', `refs/heads/${name}`).catch(() => null)
	await mkdir(dirname(home), { recursive: true, mode: 0o700 })
	const draft = await mkdtemp(`${home}.new-`)
	try {
		const dir = join(draft, 'files')
		await run('git', ['clone', '-q', '--shared', '--no-checkout', '--template=', w.path, dir])
		if (earlier) await git(dir, 'fetch', '-q', 'origin', `refs/heads/${name}`)
		await git(dir, 'checkout', '-q', '-b', name, earlier ?? head)
		await git(dir, 'remote', 'remove', 'origin')
		await writeFile(join(draft, 'base'), earlier ? await git(w.path, 'merge-base', head, earlier) : head)
		await rename(draft, home).catch((e) => {
			if (!existsSync(home)) throw e // Otherwise the other agent was first, and its copy is used.
		})
	} finally {
		await rm(draft, { recursive: true, force: true })
	}
}

/** What the thread shows about the agent's commits. A problem is shown there too, so work never seems to be missing. */
export async function changes(w: Workspace, folder: WorkFolder): Promise<z.output<typeof Diff> | null> {
	try {
		return (await collect(w, folder))?.diff ?? null
	} catch (e) {
		console.error('Could not collect the changes:', e)
		const reason = (e as Error).message.slice(0, 2000)
		return { branch: folder.branch!.name, workspace: w.name, stat: `The changes could not be copied into your repository. They are still in ${folder.path}\n${reason}`, patch: '' }
	}
}

/**
 * Copies the agent's commits into your repository as a branch, and describes them.
 * Git runs in the sandbox here, because the agent could have changed the copy's Git settings.
 */
export async function collect(w: Workspace, folder: WorkFolder): Promise<{ commit: string; diff: z.output<typeof Diff> | null } | null> {
	if (!folder.branch) return null
	const { name, base } = folder.branch
	const out = await mkdtemp(join(tmpdir(), 'aib-git-'))
	try {
		const script = `set -e
			g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
			g rev-parse HEAD > /out/head
			g status --porcelain | wc -l > /out/dirty
			[ "$(g rev-parse HEAD)" = "$1" ] && exit 0
			g branch -f board-export HEAD && g bundle create -q /out/bundle "$1..board-export" && g branch -q -D board-export
			g diff --no-ext-diff --no-textconv --stat "$1" HEAD | tail -c 15000 > /out/stat
			g diff --no-ext-diff --no-textconv "$1" HEAD | head -c 250000 > /out/patch`
		const argv = sandboxed(['sh', '-c', script, 'sh', base], { cwd: folder.path, network: false, mounts: [...folder.mounts, { path: '/out', from: out, write: true }] })
		await run(argv[0]!, argv.slice(1), { timeout: 60_000 })
		const read = async (file: string) => (existsSync(join(out, file)) ? readFile(join(out, file), 'utf8') : '')
		const commit = (await read('head')).trim()
		const dirty = Number(await read('dirty'))
		if (!existsSync(join(out, 'bundle'))) return { commit, diff: null }
		let note = dirty ? `\n(${dirty} more files are changed but not committed.)` : ''
		await git(w.path, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', join(out, 'bundle'), `+refs/heads/board-export:refs/heads/${name}`).catch(() => {
			note += `\n(The branch ${name} in your repository was not updated. Is it checked out?)`
		})
		return { commit, diff: { commit, branch: name, workspace: w.name, stat: (await read('stat')).trimEnd() + note, patch: await read('patch') } }
	} finally {
		await rm(out, { recursive: true, force: true })
	}
}
