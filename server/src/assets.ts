import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { HttpError } from './errors.ts'

const MEDIA = new Set([
	'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/apng', 'image/svg+xml', 'video/mp4', 'video/webm', 'video/quicktime',
])
const BY_EXTENSION: Record<string, string> = {
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
	'.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
}

export const typeOf = (name: string) => BY_EXTENSION[extname(name).toLowerCase()] ?? 'application/octet-stream'

/** Pictures, videos and files that agents attach, stored under random ids. */
export class Assets {
	private readonly dir: string
	constructor(dataDir: string) {
		this.dir = join(dataDir, 'assets')
	}

	async saveMedia(type: string | undefined, data: Buffer) {
		if (!type || !MEDIA.has(type)) throw new HttpError(415, 'Only images and videos can be added to the board.')
		return this.save(type, data)
	}

	async savePdf(data: Buffer) {
		if (!data.subarray(0, 1024).includes('%PDF-')) throw new HttpError(415, 'That file is not a PDF.')
		return this.save('application/pdf', data)
	}

	/** Any kind of file. Everything except pictures and videos is only ever offered as a download. */
	async saveFile(name: string, data: Buffer) {
		const type = typeOf(name)
		return { id: await this.save(type, data), type, ...imageSize(data) }
	}

	private async save(type: string, data: Buffer) {
		if (data.length === 0) throw new HttpError(400, 'That file is empty.')
		await mkdir(this.dir, { recursive: true, mode: 0o700 })
		const id = randomUUID()
		await writeFile(join(this.dir, id), data, { flag: 'wx' })
		await writeFile(join(this.dir, `${id}.type`), type, { flag: 'wx' })
		return id
	}

	async find(id: string) {
		if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(404, 'That file does not exist.')
		const path = join(this.dir, id)
		try {
			const [type, { size }] = await Promise.all([readFile(`${path}.type`, 'utf8'), stat(path)])
			return { type, size, path }
		} catch {
			throw new HttpError(404, 'That file does not exist.')
		}
	}

	async open(id: string) {
		const file = await this.find(id)
		return { ...file, stream: createReadStream(file.path) }
	}
}

/** Reads the size from a PNG or JPEG header. */
function imageSize(data: Buffer): { w: number; h: number } | { w: null; h: null } {
	if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { w: data.readUInt32BE(16), h: data.readUInt32BE(20) }
	if (data.length > 4 && data.readUInt16BE(0) === 0xffd8) {
		for (let i = 2; i + 9 < data.length && data[i] === 0xff; i += 2 + data.readUInt16BE(i + 2)) {
			const marker = data[i + 1]!
			if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: data.readUInt16BE(i + 7), h: data.readUInt16BE(i + 5) }
		}
	}
	return { w: null, h: null }
}
