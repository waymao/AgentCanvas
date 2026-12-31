import type { TLPage } from '@tldraw/tlschema'
import type { Board } from './board.ts'
import { Canvas } from './canvas.ts'
import type { Renderer } from './render.ts'

const MAX_SIDE = 640

/** Small pictures of the boards for the main page. Drawn when somebody looks, and again only after a change. */
export class Previews {
	private readonly renderer: Renderer
	private readonly made = new Map<string, { version: number; picture: Promise<Buffer | null> }>()

	constructor(renderer: Renderer) {
		this.renderer = renderer
	}

	/** Null for a board without items. */
	get(board: Board): Promise<Buffer | null> {
		const known = this.made.get(board.id)
		if (known?.version === board.version) return known.picture
		const entry = { version: board.version, picture: this.draw(board) }
		this.made.set(board.id, entry)
		// A failure may be gone next time.
		entry.picture.catch(() => { if (this.made.get(board.id) === entry) this.made.delete(board.id) })
		return entry.picture
	}

	private async draw(board: Board) {
		const canvas = new Canvas(board)
		const records = canvas.all()
		const shapes = canvas.shapes()
		const pages = records.filter((r): r is TLPage => r.typeName === 'page').sort((a, b) => (a.index < b.index ? -1 : 1))
		// The first page of the canvas that has anything on it.
		for (const page of pages) {
			const ids = shapes.filter((s) => s.parentId === page.id).map((s) => s.id)
			if (ids.length) return Buffer.from(await this.renderer.picture(records, ids, MAX_SIDE), 'base64')
		}
		return null
	}
}
