import { type ItemEdit, isDeepStrictEqualJson, type NewItem } from '@ai-board/shared'
import {
	createShapeId,
	createTLSchema,
	type TLArrowBinding,
	type TLRecord,
	type TLShape,
	toRichText,
} from '@tldraw/tlschema'
import { getIndexAbove, type IndexKey } from '@tldraw/utils'
import type { Board } from './board.ts'
import { center, contains, Geometry, NOTE, noteGrowth, overlaps, type Rect, textHeight, textOf, union } from './geometry.ts'

/** A problem the agent can fix itself. The text is shown to the model. */
export class ToolError extends Error {}

export interface ItemChange {
	id: string
	before: TLRecord | null
	after: TLRecord | null
}
export interface Picture {
	id: string
	name: string
	type: string
	size: number
	w: number
	h: number
}

const schema = createTLSchema()
const types = schema.types as unknown as Record<string, { validate(record: unknown): TLRecord }>
const validate = (record: TLRecord) => types[record.typeName]!.validate(record)

const DEFAULTS = {
	note: { color: 'yellow', labelColor: 'black', size: 's', font: 'sans', fontSizeAdjustment: 1, align: 'middle', verticalAlign: 'middle', growY: 0, url: '', scale: 1, textLastEditedBy: null },
	text: { color: 'black', size: 's', font: 'sans', textAlign: 'start', w: 300, scale: 1, autoSize: false },
	geo: { geo: 'rectangle', dash: 'draw', url: '', w: 200, h: 100, growY: 0, scale: 1, flipX: false, flipY: false, labelColor: 'black', color: 'black', fill: 'none', size: 's', font: 'sans', align: 'middle', verticalAlign: 'middle' },
	frame: { w: 600, h: 400, name: '', color: 'black' },
	arrow: { kind: 'arc', labelColor: 'black', color: 'black', fill: 'none', dash: 'draw', size: 's', arrowheadStart: 'none', arrowheadEnd: 'arrow', font: 'sans', start: { x: 0, y: 0 }, end: { x: 2, y: 0 }, bend: 0, labelPosition: 0.5, scale: 1, elbowMidPoint: 0.5 },
	image: { w: 400, h: 300, playing: true, url: '', assetId: null, crop: null, flipX: false, flipY: false, altText: '' },
} as const

const round = (r: Rect) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) })

/** One consistent look at the board, plus the changes agents and Undo may make to it. */
export class Canvas {
	private readonly board: Board
	private readonly records = new Map<string, TLRecord>()
	private readonly versions = new Map<string, number>()
	readonly geometry: Geometry

	constructor(board: Board) {
		this.board = board
		for (const d of board.storage.getSnapshot().documents) {
			const record = d.state as TLRecord
			this.records.set(record.id, record)
			this.versions.set(record.id, d.lastChangedClock)
		}
		this.geometry = new Geometry(this.records.values(), (id) => this.records.get(id))
	}

	shape(id: string): TLShape | undefined {
		const r = this.records.get(id)
		return r?.typeName === 'shape' ? r : undefined
	}
	shapes() {
		return [...this.records.values()].filter((r): r is TLShape => r.typeName === 'shape')
	}
	all() {
		return [...this.records.values()]
	}
	/** The canvas page an item is on. */
	pageOf(id: string): string | null {
		let r = this.records.get(id)
		while (r?.typeName === 'shape') r = this.records.get(r.parentId)
		return r?.typeName === 'page' ? r.id : null
	}
	/** The given items and everything inside them. */
	closure(ids: string[]) {
		return new Set(ids.filter((id) => this.shape(id)).flatMap((id) => this.geometry.within(id)))
	}
	boundsOf(ids: string[]) {
		return union(ids.flatMap((id) => (this.shape(id) ? [this.geometry.bounds(this.shape(id)!)] : [])))
	}
	/** Items on the same canvas page that are close to the given area. */
	around(area: Rect, pageId: string, reach = 600) {
		return this.shapes().filter((s) => this.pageOf(s.id) === pageId && overlaps(this.geometry.bounds(s), area, reach))
	}

	/** An item the way agents see it. */
	describe(shape: TLShape, nameOf: (memberId: string) => string) {
		const p = shape.props as Record<string, unknown>
		const ends = shape.type === 'arrow' ? this.geometry.bindingsOf(shape.id) : []
		const end = (t: 'start' | 'end') => ends.find((b) => b.props.terminal === t)?.toId
		return JSON.stringify({
			id: shape.id,
			v: this.versions.get(shape.id),
			type: shape.meta.pdf ? 'pdf' : shape.type === 'geo' ? p.geo : shape.type,
			text: textOf(shape) || undefined,
			...round(this.geometry.bounds(shape)),
			color: p.color,
			in: this.shape(shape.parentId) ? shape.parentId : undefined,
			from: end('start'),
			to: end('end'),
			page: shape.meta.page,
			pdf: shape.meta.pdf,
			by: typeof shape.meta.createdBy === 'string' ? nameOf(shape.meta.createdBy) : undefined,
		})
	}

	// --- changes

	add(items: NewItem[], agentId: string, selection: string[], picture: (file: string) => Picture) {
		const changes = new Changes(this.records)
		const refs = new Map<string, string>()
		const find = (ref: string) => {
			const shape = changes.shape(refs.get(ref) ?? ref)
			if (!shape) throw new ToolError(`There is no item "${ref}". Use an id from read_board, or a ref from this call.`)
			return shape
		}
		const anchor = selection.find((id) => this.shape(id))
		const homePage = (anchor && this.pageOf(anchor)) ?? [...this.records.values()].find((r) => r.typeName === 'page')!.id
		const created: { ref?: string; id: string }[] = []

		// Frames come first, then what goes inside them, so that a frame has its full size before anything is
		// placed next to it. Arrows come last, when both of their ends exist.
		const order = (item: NewItem) => (item.type === 'frame' ? 0 : item.type === 'arrow' ? 3 : item.in ? 1 : 2)
		const sorted = [...items].sort((a, b) => order(a) - order(b))
		let framesSettled = false
		// Arrows and their labels need room.
		const gap = items.some((i) => i.type === 'arrow') ? 90 : 20
		for (const item of sorted) {
			if (order(item) > 1 && !framesSettled) {
				framesSettled = true
				this.settleFrames(changes, created, sorted)
			}
			const id = createShapeId()
			if (item.ref) refs.set(item.ref, id)
			const color = item.color ? { color: item.color } : {}
			const richText = toRichText(item.text ?? '')
			const make = (type: string, props: object, at: { x: number; y: number }, parentId: string) =>
				changes.put({
					id, typeName: 'shape', type, x: at.x, y: at.y, rotation: 0, index: changes.topIndex(parentId), parentId,
					isLocked: false, opacity: 1, props, meta: { createdBy: agentId },
				} as unknown as TLRecord)

			if (item.type === 'arrow') {
				if (!item.from || !item.to) throw new ToolError('An arrow needs both from and to.')
				const [from, to] = [find(item.from), find(item.to)]
				const geometry = changes.geometry()
				const [a, b] = [center(geometry.bounds(from)), center(geometry.bounds(to))]
				const parentId = this.pageOf(from.id) ?? homePage
				make('arrow', { ...DEFAULTS.arrow, ...color, richText, end: { x: b.x - a.x, y: b.y - a.y } }, a, parentId)
				for (const [terminal, toId] of [['start', from.id], ['end', to.id]] as const) {
					changes.put({
						id: `binding:${id.slice(6)}-${terminal}`, typeName: 'binding', type: 'arrow', fromId: id, toId, meta: {},
						props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: 'none' },
					} as unknown as TLRecord)
				}
				created.push({ ref: item.ref, id })
				continue
			}

			let type: string = item.type
			let props: Record<string, unknown>
			const text = item.text ?? ''
			switch (item.type) {
				case 'note':
					props = { ...DEFAULTS.note, ...color, richText, growY: noteGrowth(text), textLastEditedBy: agentId }
					break
				case 'text':
					props = { ...DEFAULTS.text, ...color, richText, w: item.w ?? Math.min(400, Math.max(120, text.length * 11)) }
					break
				case 'frame':
					props = { ...DEFAULTS.frame, ...color, name: text, w: item.w ?? 600, h: item.h ?? 400 }
					break
				case 'image': {
					if (!item.file) throw new ToolError('An image needs file: the id returned by attach_file.')
					const pic = picture(item.file)
					const assetId = `asset:${pic.id}`
					changes.put({
						id: assetId, typeName: 'asset', type: 'image', meta: {},
						props: { w: pic.w, h: pic.h, name: pic.name, isAnimated: false, mimeType: pic.type, src: `asset:${pic.id}`, fileSize: pic.size },
					} as unknown as TLRecord)
					const w = item.w ?? Math.min(600, pic.w)
					props = { ...DEFAULTS.image, assetId, altText: text, w, h: item.h ?? (w * pic.h) / pic.w }
					break
				}
				default: {
					type = 'geo'
					const w = item.w ?? 220
					const h = item.h ?? Math.max(80, textHeight(text, w - 32, 's') + 32)
					props = { ...DEFAULTS.geo, ...color, richText, geo: item.type === 'ellipse' ? 'ellipse' : 'rectangle', w, h }
				}
			}
			const size = { w: (props.w as number | undefined) ?? NOTE, h: heightOf(type, props, text) }
			const place = this.place(changes, item, size, find, anchor, homePage, gap)
			make(type, props, place.at, place.parentId)
			created.push({ ref: item.ref, id })
		}
		if (!framesSettled) this.settleFrames(changes, created, sorted)
		const list = changes.commit(this.board)
		const now = new Canvas(this.board)
		return {
			changes: list,
			created: created.map((c) => ({ ...c, v: now.versions.get(c.id), ...round(now.geometry.bounds(now.shape(c.id)!)) })),
		}
	}

	/** Moves new frames that grew with their contents, if they now cover something. Their contents move along. */
	private settleFrames(changes: Changes, created: { id: string }[], items: NewItem[]) {
		for (const [i, { id }] of created.entries()) {
			const frame = changes.shape(id)
			if (frame?.type !== 'frame' || changes.shape(frame.parentId)) continue
			const { x, y } = items[i]!
			if (x !== undefined || y !== undefined) continue
			const geometry = changes.geometry()
			const others = geometry.childrenOf(frame.parentId).filter((s) => s.id !== id && !['arrow', 'line', 'highlight'].includes(s.type)).map((s) => geometry.bounds(s))
			const { w, h } = frame.props
			changes.put({ ...frame, ...freeSpot(frame, { w, h }, others, () => true) })
		}
	}

	/** Finds an empty spot for a new item, inside the wanted frame or near the wanted item. */
	private place(
		changes: Changes,
		item: NewItem,
		size: { w: number; h: number },
		find: (ref: string) => TLShape,
		anchor: string | undefined,
		homePage: string,
		gap: number
	): { at: { x: number; y: number }; parentId: string } {
		const geometry = changes.geometry()
		const siblings = (parentId: string) =>
			geometry.childrenOf(parentId).filter((s) => s.type !== 'arrow' && s.type !== 'line' && s.type !== 'highlight').map((s) => geometry.bounds(s))

		if (item.in) {
			const frame = find(item.in)
			if (frame.type !== 'frame') throw new ToolError(`"${item.in}" is not a frame.`)
			const area = geometry.bounds(frame)
			const origin = { x: item.x ?? area.x + 24, y: item.y ?? area.y + 24 }
			const fits = (r: Rect) => r.x >= area.x && r.x + r.w <= Math.max(area.x + area.w, origin.x + r.w)
			const spot = freeSpot(origin, size, siblings(frame.id), fits, gap)
			// A frame made in this same call grows to hold what is put in it.
			if (changes.isNew(frame.id)) {
				const need = { w: spot.x + size.w + 24 - area.x, h: spot.y + size.h + 24 - area.y }
				const props = frame.props as { w: number; h: number }
				changes.put({ ...frame, props: { ...props, w: Math.max(props.w, need.w), h: Math.max(props.h, need.h) } } as TLRecord)
			}
			return { at: geometry.toLocal(frame.id, spot), parentId: frame.id }
		}

		const near = item.near ? find(item.near) : anchor ? this.shape(anchor) : undefined
		const pageId = near ? (changes.pageOf(near.id) ?? homePage) : homePage
		const beside = near ? geometry.bounds(near) : null
		const exact = item.x !== undefined || item.y !== undefined
		const origin = {
			x: item.x ?? (beside ? beside.x + beside.w + Math.max(40, gap) : 0),
			y: item.y ?? beside?.y ?? 0,
		}
		// Next to something in a frame: stay in that frame if there is room.
		const frame = near && changes.shape(near.parentId)
		if (frame?.type === 'frame') {
			const area = geometry.bounds(frame)
			const spot = freeSpot(origin, size, siblings(frame.id), (r) => contains(area, r), gap, exact)
			if (contains(area, { ...spot, ...size })) return { at: geometry.toLocal(frame.id, spot), parentId: frame.id }
		}
		// A new frame may be drawn around existing items on purpose, when its position is given.
		const obstacles = item.type === 'frame' && exact ? [] : siblings(pageId)
		return { at: freeSpot(origin, size, obstacles, () => true, gap, exact), parentId: pageId }
	}

	/** Applies an edit. Checks that the item is still the one the agent read. */
	edit(edit: ItemEdit, agentId: string | null) {
		const shape = this.shape(edit.id)
		if (!shape) throw new ToolError(`There is no item ${edit.id}. It may have been deleted.`)
		if (this.versions.get(edit.id) !== edit.v) {
			throw new ToolError(`${edit.id} changed since you read it. Read it again, then decide whether your edit still makes sense.`)
		}
		const changes = new Changes(this.records)
		if (edit.delete) {
			for (const id of this.geometry.within(edit.id)) this.remove(changes, id)
			return changes.commit(this.board)
		}
		changes.put(this.edited(shape, edit, agentId))
		return changes.commit(this.board)
	}

	versionOf = (id: string) => this.versions.get(id)

	private edited(shape: TLShape, edit: ItemEdit, agentId: string | null): TLRecord {
		const props: Record<string, unknown> = { ...shape.props }
		const next = { ...shape, props } as TLShape
		if (edit.text !== undefined) {
			if (shape.type === 'frame') props.name = edit.text
			else if ('richText' in props) props.richText = toRichText(edit.text)
			else if ('altText' in props) props.altText = edit.text
			else throw new ToolError(`${shape.id} is a ${shape.type}, which has no text.`)
			if (shape.type === 'note') {
				// Browsers work out the exact size again when somebody edits the note.
				Object.assign(props, { size: 's', fontSizeAdjustment: 1, growY: noteGrowth(edit.text), textLastEditedBy: agentId ?? props.textLastEditedBy })
			}
			if (shape.type === 'geo') {
				const w = (edit.w ?? props.w) as number
				const h = (edit.h ?? props.h) as number
				props.growY = Math.max(0, textHeight(edit.text, w - 32, props.size as 's') + 32 - h)
			}
		}
		if (edit.color) {
			if (!('color' in props)) throw new ToolError(`${shape.id} is a ${shape.type}, which has no color.`)
			props.color = edit.color
		}
		if (edit.w !== undefined || edit.h !== undefined) {
			if (typeof props.w !== 'number') throw new ToolError(`${shape.id} is a ${shape.type}, which cannot be resized.`)
			if (edit.w !== undefined) props.w = edit.w
			if (edit.h !== undefined && 'h' in props) props.h = edit.h
			if (shape.type === 'text') props.autoSize = false
		}
		if (edit.x !== undefined || edit.y !== undefined) {
			const t = this.geometry.transform(shape)
			Object.assign(next, this.geometry.toLocal(shape.parentId, { x: edit.x ?? t.x, y: edit.y ?? t.y }))
		}
		return next
	}

	private remove(changes: Changes, id: string) {
		for (const r of this.records.values()) {
			if (r.typeName !== 'binding' || (r.fromId !== id && r.toId !== id)) continue
			// An arrow that loses its target keeps pointing at the same place.
			const arrow = r.toId === id ? changes.shape(r.fromId) : undefined
			if (arrow?.type === 'arrow' && r.type === 'arrow') {
				const at = center(this.geometry.bounds(this.shape(id)!))
				const t = this.geometry.transform(arrow)
				const terminal = (r as TLArrowBinding).props.terminal
				changes.put({ ...arrow, props: { ...arrow.props, [terminal]: { x: at.x - t.x, y: at.y - t.y } } } as TLRecord)
			}
			changes.delete(r.id)
		}
		changes.delete(id)
	}

	/** Puts records back the way they were. Skips any item that somebody changed afterwards. */
	undo(list: ItemChange[]) {
		const changes = new Changes(this.records)
		let undone = 0
		let skipped = 0
		for (const { id, before, after } of list.filter((c) => !c.id.startsWith('binding:'))) {
			const current = this.records.get(id) ?? null
			if (!sameContent(current, after)) {
				skipped++
				continue
			}
			if (before) {
				if (before.typeName === 'shape' && !this.records.has(before.parentId) && !list.some((c) => c.id === before.parentId)) {
					skipped++
					continue
				}
				changes.put(before)
			} else if (current?.typeName === 'shape') {
				// Things people put inside an agent's frame stay on the board.
				for (const child of this.geometry.childrenOf(id)) {
					if (list.some((c) => c.id === child.id)) continue
					const t = this.geometry.transform(child)
					const parentId = this.pageOf(id)!
					changes.put({ ...child, x: t.x, y: t.y, rotation: t.r, parentId, index: changes.topIndex(parentId) } as TLRecord)
				}
				this.remove(changes, id)
			} else if (current) changes.delete(id)
			undone++
		}
		for (const { id, before, after } of list.filter((c) => c.id.startsWith('binding:'))) {
			if (before?.typeName === 'binding' && changes.shape(before.fromId) && changes.shape(before.toId)) changes.put(before)
			else if (after && !before) changes.delete(id)
		}
		changes.commit(this.board)
		return { undone, skipped }
	}

	/** Links an item to a Markdown page. */
	link(id: string, page: string) {
		const shape = this.shape(id)
		if (!shape) return []
		const changes = new Changes(this.records)
		changes.put({ ...shape, meta: { ...shape.meta, page } } as TLRecord)
		return changes.commit(this.board)
	}
}

function heightOf(type: string, props: Record<string, unknown>, text: string) {
	if (type === 'note') return NOTE + (props.growY as number)
	if (type === 'text') return textHeight(text, props.w as number, 's')
	return props.h as number
}

/** Whether nobody changed the item since. Arrows are redrawn as their ends move, so only their content counts. */
function sameContent(a: TLRecord | null, b: TLRecord | null) {
	if (!a || !b) return a === b
	if (a.typeName !== 'shape' || b.typeName !== 'shape') return true
	const pick = (s: TLShape) =>
		s.type === 'arrow'
			? { t: textOf(s), c: s.props.color }
			: { props: s.props, x: s.x, y: s.y, parentId: s.parentId, rotation: s.rotation, page: s.meta.page ?? null }
	return isDeepStrictEqualJson(pick(a), pick(b))
}

/** The closest free place to `from`: first right and down, then in every direction. */
function freeSpot(from: { x: number; y: number }, size: { w: number; h: number }, taken: Rect[], allowed: (r: Rect) => boolean, room = 20, exact = false) {
	const gap = exact ? 0 : room
	const free = (r: Rect) => !taken.some((t) => overlaps(r, t, gap)) && allowed(r)
	const step = { x: (size.w + room) / 2, y: (size.h + room) / 2 }
	const reach = 24
	const spots: { x: number; y: number; d: number }[] = []
	for (let i = exact ? -reach : 0; i <= reach; i++) {
		for (let j = exact ? -reach : 0; j <= reach; j++) spots.push({ x: from.x + i * step.x, y: from.y + j * step.y, d: Math.hypot(i * step.x, j * step.y) })
	}
	spots.sort((a, b) => a.d - b.d)
	const spot = spots.find((s) => free({ ...s, ...size }))
	if (spot) return { x: spot.x, y: spot.y }
	const all = union(taken)
	return all ? { x: from.x, y: all.y + all.h + 40 } : from
}

/** Collects edits on top of a snapshot, then applies them together. */
class Changes {
	private readonly base: Map<string, TLRecord>
	private readonly next = new Map<string, TLRecord | null>()
	constructor(base: Map<string, TLRecord>) {
		this.base = base
	}

	get = (id: string) => (this.next.has(id) ? (this.next.get(id) ?? undefined) : this.base.get(id))
	shape(id: string): TLShape | undefined {
		const r = this.get(id)
		return r?.typeName === 'shape' ? r : undefined
	}
	isNew = (id: string) => !this.base.has(id)
	put(record: TLRecord) {
		this.next.set(record.id, record)
	}
	delete(id: string) {
		this.next.set(id, null)
	}
	private *records() {
		for (const [id, r] of this.base) if (!this.next.has(id)) yield r
		for (const r of this.next.values()) if (r) yield r
	}
	geometry = () => new Geometry(this.records(), this.get)
	pageOf(id: string) {
		let r = this.get(id)
		while (r?.typeName === 'shape') r = this.get(r.parentId)
		return r?.typeName === 'page' ? r.id : null
	}
	topIndex(parentId: string) {
		let top: IndexKey | null = null
		for (const r of this.records()) if (r.typeName === 'shape' && r.parentId === parentId && (!top || r.index > top)) top = r.index
		return getIndexAbove(top)
	}

	commit(board: Board): ItemChange[] {
		const list = [...this.next].map(([id, after]) => ({ id, before: this.base.get(id) ?? null, after: after && validate(after) }))
		board.storage.transaction((txn) => {
			for (const { id, after } of list) {
				if (after) txn.set(id, after)
				else txn.delete(id)
			}
		})
		return list.filter((c) => c.before || c.after)
	}
}
