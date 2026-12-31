import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** All .jsonl files below a folder, newest first. */
export async function sessionFiles(dir: string) {
	const names = await readdir(dir, { recursive: true }).catch(() => [] as string[])
	const files = await Promise.all(names.filter((n) => n.endsWith('.jsonl')).map(async (name) => {
		const path = join(dir, name)
		const info = await stat(path).catch(() => null)
		return info?.isFile() && info.size > 0 ? { path, updatedAt: info.mtimeMs } : null
	}))
	return files.filter((f) => f !== null).sort((a, b) => b.updatedAt - a.updatedAt)
}

/** The first records of a session file. Enough for its folder and first message, without reading megabytes. */
export async function firstRecords(path: string, bytes = 256 * 1024): Promise<any[]> {
	const file = await open(path)
	try {
		const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, 0)
		const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
		if (bytesRead === bytes) lines.pop() // Probably cut in the middle.
		return lines.flatMap((line) => {
			try {
				return [JSON.parse(line)]
			} catch {
				return []
			}
		})
	} finally {
		await file.close()
	}
}

export async function collect<T, R>(items: T[], limit: number, read: (item: T) => Promise<R | null>): Promise<R[]> {
	const found: R[] = []
	for (let i = 0; i < items.length && found.length < limit; i += 25) {
		for (const r of await Promise.all(items.slice(i, i + 25).map((x) => read(x).catch(() => null)))) if (r) found.push(r)
	}
	return found.slice(0, limit)
}
