import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, type FSWatcher, readFileSync, realpathSync, watch } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { PageInfo, PageRevision, PageView } from '@ai-board/shared'
import { HttpError } from './errors.ts'

const run = promisify(execFile)
const PAGE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*(\/[\p{L}\p{N}_][\p{L}\p{N}_ .-]*)*$/u

export interface Author {
	id: string
	name: string
}
const POLL_MS = 3000
type Listener = (path: string, version: string | null, by: string) => void

const versionOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12)
const titleOf = (path: string, text: string) => /^#\s+(.+)$/m.exec(text)?.[1]?.trim() || path.replace(/^.*\//, '').replace(/\.md$/, '')

/** Markdown pages in a folder that is also a Git repository. Every save is a commit. */
export class Pages {
	readonly dir: string
	private readonly onChange: Listener
	/** One for each folder. Watching folders keeps working when a file is replaced, as many editors do. */
	private readonly watchers = new Map<string, FSWatcher>()
	private timer: NodeJS.Timeout | null = null
	private polling = false
	private closed = false
	/** Work on the folder happens one step at a time, so a save can check and write without a gap. */
	private queue: Promise<unknown> = Promise.resolve()

	constructor(dir: string, onChange: Listener) {
		this.dir = dir
		this.onChange = onChange
	}

	async open() {
		await mkdir(this.dir, { recursive: true, mode: 0o700 })
		if (!existsSync(join(this.dir, '.git'))) await this.git('init', '-q', '-b', 'main')
		await this.locked(() => this.commitOutsideEdits())
		await this.watchFolders()
		// Catches anything saved before the watching began.
		await this.locked(() => this.commitOutsideEdits())
	}

	private async watchFolders() {
		const entries = await readdir(this.dir, { recursive: true, withFileTypes: true })
		const inside = entries.filter((e) => e.isDirectory()).map((e) => join(e.parentPath, e.name))
		const folders = new Set([this.dir, ...inside.filter((p) => !`${p}${sep}`.startsWith(join(this.dir, '.git') + sep))])
		for (const [path, watcher] of this.watchers) {
			if (folders.has(path)) continue
			watcher.close()
			this.watchers.delete(path)
		}
		for (const path of folders) {
			if (this.watchers.has(path)) continue
			let watcher: FSWatcher
			try {
				watcher = watch(path, (_event, file) => {
					if (file !== '.git') this.lookSoon(300)
				})
			} catch (e) {
				// Linux allows each user a limited number of watchers, and editors use many. Look now and then instead.
				if (!this.polling) console.warn(`Changes made to pages outside the board will show up after a few seconds, because ${this.dir} cannot be watched: ${(e as Error).message}`)
				this.polling = true
				return this.lookSoon(POLL_MS)
			}
			watcher.on('error', () => this.watchers.delete(path)) // The folder is gone.
			this.watchers.set(path, watcher)
		}
	}

	private lookSoon(ms: number) {
		if (this.closed) return
		if (this.timer) clearTimeout(this.timer)
		this.timer = setTimeout(() => void this.locked(async () => {
			await this.commitOutsideEdits()
			await this.watchFolders()
		}).catch(console.error), ms)
	}

	async close() {
		this.closed = true
		if (this.timer) clearTimeout(this.timer)
		await this.queue.catch(() => {})
		if (this.timer) clearTimeout(this.timer)
		for (const watcher of this.watchers.values()) watcher.close()
	}

	async list(): Promise<PageInfo[]> {
		const { stdout } = await this.git('ls-files', '-z')
		const paths = stdout.split('\0').filter((p) => p.endsWith('.md')).sort()
		return Promise.all(paths.map(async (path) => ({ path, title: titleOf(path, (await this.text(path)) ?? '') })))
	}

	async read(path: string): Promise<PageView | null> {
		const text = await this.text(check(path))
		return text === null ? null : { path, title: titleOf(path, text), text, version: versionOf(text) }
	}

	/** The same, for places that cannot wait. */
	readNow(path: string): PageView | null {
		const file = join(this.dir, check(path))
		if (!existsSync(file) || !realpathSync(file).startsWith(realpathSync(this.dir) + sep)) return null
		const text = readFileSync(file, 'utf8')
		return { path, title: titleOf(path, text), text, version: versionOf(text) }
	}

	/**
	 * Changes one page. `change` gets the current text (null if there is no page) and returns the new
	 * text, or null to delete the page. It may throw to leave everything as it is.
	 */
	async change(path: string, author: Author, message: string, change: (current: PageView | null) => string | null, options: { join?: boolean } = {}) {
		check(path)
		return this.locked(async () => {
			await this.commitOutsideEdits()
			const current = await this.read(path)
			const next = change(current)
			if (next === (current?.text ?? null)) return { before: current?.text ?? null, after: next }
			const file = join(this.dir, path)
			await this.insideOnly(file)
			if (next === null) await rm(file)
			else {
				await mkdir(dirname(file), { recursive: true })
				const temp = join(this.dir, '.git', 'board-save.tmp')
				await writeFile(temp, next)
				await rename(temp, file)
			}
			await this.commit([path], author, message, options.join)
			this.onChange(path, next === null ? null : versionOf(next), author.name)
			return { before: current?.text ?? null, after: next }
		})
	}

	async history(path: string): Promise<PageRevision[]> {
		const { stdout } = await this.git('log', '-n', '200', '--format=%H%x1f%an%x1f%at%x1f%s', '--', check(path)).catch(() => ({ stdout: '' }))
		return stdout.split('\n').filter(Boolean).map((line) => {
			const [commit, author, at, message] = line.split('\x1f') as [string, string, string, string]
			return { commit, author, at: Number(at) * 1000, message }
		})
	}

	async revision(path: string, commit: string) {
		if (!/^[0-9a-f]{40}$/.test(commit)) throw new HttpError(400, 'That is not a version of this page.')
		const { stdout } = await this.git('show', `${commit}:${check(path)}`).catch(() => {
			throw new HttpError(404, 'The page did not exist in that version.')
		})
		return stdout
	}

	/** A photo or video that a page shows, such as files/plot.png. */
	async picture(path: string) {
		if (!PAGE.test(path) || !['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.mp4', '.webm', '.mov'].includes(extname(path).toLowerCase())) return null
		const file = join(this.dir, path)
		if (!existsSync(file)) return null
		await this.insideOnly(file)
		return file
	}

	/** Saves a photo or video for use in pages and returns its path. */
	async addPicture(data: Buffer, type: string, author: Author) {
		const kind = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[type]
		if (!kind || !data.length) throw new HttpError(415, 'Pages can show PNG, JPEG, GIF and WebP pictures, and MP4, WebM and MOV videos.')
		const path = `files/${createHash('sha256').update(data).digest('hex').slice(0, 16)}.${kind}`
		return this.locked(async () => {
			const file = join(this.dir, path)
			await this.insideOnly(file)
			if (!existsSync(file)) {
				await mkdir(dirname(file), { recursive: true })
				await writeFile(file, data)
				await this.commit([path], author, `Add ${path}`)
			}
			return path
		})
	}

	private async text(path: string) {
		const file = join(this.dir, path)
		if (!existsSync(file)) return null
		await this.insideOnly(file)
		return readFile(file, 'utf8')
	}

	/** Refuses links that lead out of the pages folder. */
	private async insideOnly(file: string) {
		let existing = file
		while (!existsSync(existing)) existing = dirname(existing)
		const root = await realpath(this.dir)
		const real = await realpath(existing)
		if (real !== root && !real.startsWith(root + sep)) throw new HttpError(403, 'That path leads outside the pages folder.')
	}

	private async commitOutsideEdits() {
		const { stdout } = await this.git('status', '--porcelain', '-z', '-uall', '--no-renames')
		const paths = stdout.split('\0').filter(Boolean).map((line) => line.slice(3))
		if (!paths.length) return
		await this.commit(paths, { id: 'outside', name: 'Edited outside the board' }, 'Edited outside the board')
		for (const path of paths) {
			if (!path.endsWith('.md')) continue
			const text = await this.text(path)
			this.onChange(path, text === null ? null : versionOf(text), 'another editor')
		}
	}

	private async commit(paths: string[], author: Author, message: string, join = false) {
		await this.git('add', '-A', '--', ...paths)
		const name = author.name.replace(/[<>\n]/g, ' ').trim() || 'Unknown'
		const subject = message.slice(0, 200) || 'Edit'
		// The editor saves every few words. Edits by one person within ten minutes become one version.
		const last = join ? (await this.git('log', '-1', '--format=%ae%x1f%at%x1f%s').catch(() => ({ stdout: '' }))).stdout.trim().split('\x1f') : []
		const same = last[0] === `${author.id}@board` && last[2] === subject && Date.now() / 1000 - Number(last[1]) < 600
		if (same) await this.git('commit', '-q', '--amend', '--allow-empty', '--no-edit')
		else await this.git('commit', '-q', '--allow-empty', `--author=${name} <${author.id}@board>`, '-m', subject)
	}

	private locked<T>(step: () => Promise<T>): Promise<T> {
		const result = this.queue.then(step, step)
		this.queue = result.catch(() => {})
		return result
	}

	private git(...args: string[]) {
		const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'commit.gpgSign=false']
		return run('git', ['--literal-pathspecs', ...safe, ...args], {
			cwd: this.dir,
			maxBuffer: 64 * 1024 * 1024,
			env: { PATH: process.env.PATH, HOME: this.dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_COMMITTER_NAME: 'AI board', GIT_COMMITTER_EMAIL: 'board@localhost' },
		})
	}
}

function check(path: string) {
	if (!PAGE.test(path) || !path.endsWith('.md') || path.length > 200) {
		throw new HttpError(400, 'Page paths look like notes.md or paper/outline.md.')
	}
	return path
}
