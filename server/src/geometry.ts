import { b64Vecs, type TLArrowBinding, type TLRecord, type TLShape } from '@tldraw/tlschema'

export interface Rect {
	x: number
	y: number
	w: number
	h: number
}
interface Point {
	x: number
	y: number
}
interface Transform extends Point {
	r: number
}

export const union = (rects: Rect[]): Rect | null => {
	if (!rects.length) return null
	const x = Math.min(...rects.map((r) => r.x))
	const y = Math.min(...rects.map((r) => r.y))
	return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y }
}
export const overlaps = (a: Rect, b: Rect, gap = 0) =>
	a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
export const contains = (a: Rect, b: Rect) => b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h
export const center = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })

const FONT = { s: 18, m: 24, l: 36, xl: 44 } as const
const LINE = 1.35
export const NOTE = 200

/** Rough text height. Only browsers measure text exactly, so this errs on the tall side. */
export function textHeight(text: string, width: number, size: keyof typeof FONT) {
	const perLine = Math.max(4, Math.floor(width / (FONT[size] * 0.56)))
	let lines = 0
	for (const paragraph of text.split('\n')) {
		let used = 0
		lines++
		for (const word of paragraph.split(' ')) {
			if (used > 0 && used + 1 + word.length > perLine) {
				lines++
				used = 0
			}
			lines += Math.floor(Math.max(0, word.length - 1) / perLine)
			used += (used ? 1 : 0) + (word.length % perLine || Math.min(word.length, perLine))
		}
	}
	return Math.ceil(lines * FONT[size] * LINE)
}
export const noteGrowth = (text: string) => Math.max(0, textHeight(text, NOTE - 32, 's') + 32 - NOTE)

export function plainText(node: unknown): string {
	const n = node as { type?: string; text?: string; content?: unknown[] } | null
	if (!n) return ''
	if (n.type === 'text') return n.text ?? ''
	if (n.type === 'hardBreak') return '\n'
	const blocks = n.type === 'doc' || n.type?.endsWith('List') || n.type === 'listItem' || n.type === 'taskItem'
	const inner = (n.content ?? []).map(plainText).join(blocks ? '\n' : '')
	return n.type === 'listItem' || n.type === 'taskItem' ? `- ${inner}` : inner
}

export function textOf(shape: TLShape): string {
	const props = shape.props as Record<string, unknown>
	if (props.richText) return plainText(props.richText)
	return String(shape.type === 'frame' ? (props.name ?? '') : (props.text ?? props.altText ?? ''))
}

/** Works out where items are, using the same rules as the canvas closely enough to place and describe them. */
export class Geometry {
	private readonly get: (id: string) => TLRecord | undefined
	private readonly children = new Map<string, TLShape[]>()
	private readonly bindings = new Map<string, TLArrowBinding[]>()

	constructor(records: Iterable<TLRecord>, get: (id: string) => TLRecord | undefined) {
		this.get = get
		for (const r of records) {
			if (r.typeName === 'shape') push(this.children, r.parentId, r)
			else if (r.typeName === 'binding' && r.type === 'arrow') push(this.bindings, r.fromId, r as TLArrowBinding)
		}
	}

	childrenOf = (id: string) => this.children.get(id) ?? []
	bindingsOf = (arrowId: string) => this.bindings.get(arrowId) ?? []

	/** The item and everything inside it. */
	within(id: string): string[] {
		return [id, ...this.childrenOf(id).flatMap((c) => this.within(c.id))]
	}

	transform(shape: TLShape): Transform {
		const parent = this.get(shape.parentId)
		if (parent?.typeName !== 'shape') return { x: shape.x, y: shape.y, r: shape.rotation }
		const t = this.transform(parent)
		return { ...apply(t, shape), r: t.r + shape.rotation }
	}

	/** Turns a position on the canvas page into one relative to the given parent. */
	toLocal(parentId: string, p: Point): Point {
		const parent = this.get(parentId)
		if (parent?.typeName !== 'shape') return p
		const t = this.transform(parent)
		const dx = p.x - t.x
		const dy = p.y - t.y
		return { x: dx * Math.cos(-t.r) - dy * Math.sin(-t.r), y: dx * Math.sin(-t.r) + dy * Math.cos(-t.r) }
	}

	bounds(shape: TLShape): Rect {
		if (shape.type === 'group') return union(this.childrenOf(shape.id).map((c) => this.bounds(c))) ?? { ...point(shape), w: 0, h: 0 }
		if (shape.type === 'arrow') {
			const ends = this.bindingsOf(shape.id).flatMap((b) => {
				const target = this.get(b.toId)
				return target?.typeName === 'shape' && target.type !== 'arrow' ? [{ ...center(this.bounds(target)), w: 0, h: 0 }] : []
			})
			if (ends.length === 2) return union(ends)!
		}
		const t = this.transform(shape)
		const b = localBox(shape)
		const corners = [
			{ x: b.x, y: b.y },
			{ x: b.x + b.w, y: b.y },
			{ x: b.x, y: b.y + b.h },
			{ x: b.x + b.w, y: b.y + b.h },
		].map((p) => ({ ...apply(t, p), w: 0, h: 0 }))
		return union(corners)!
	}
}

const point = (s: TLShape): Point => ({ x: s.x, y: s.y })
const apply = (t: Transform, p: Point): Point => ({
	x: t.x + p.x * Math.cos(t.r) - p.y * Math.sin(t.r),
	y: t.y + p.x * Math.sin(t.r) + p.y * Math.cos(t.r),
})
function push<T>(map: Map<string, T[]>, key: string, value: T) {
	const list = map.get(key)
	if (list) list.push(value)
	else map.set(key, [value])
}

function localBox(shape: TLShape): Rect {
	// Item types differ; read the few numbers that matter and fall back to a plain box.
	const p = shape.props as Record<string, any>
	const scale = typeof p.scale === 'number' ? p.scale : 1
	const at = (w: number, h: number): Rect => ({ x: 0, y: 0, w, h })
	switch (shape.type) {
		case 'note':
			return at(NOTE * scale, (NOTE + p.growY) * scale)
		case 'text': {
			const text = textOf(shape)
			const size = p.size as keyof typeof FONT
			const longest = Math.max(1, ...text.split('\n').map((l) => l.length))
			const w = p.autoSize ? longest * FONT[size] * 0.56 * scale : p.w * scale
			return at(w, textHeight(text, w / scale, size) * scale)
		}
		case 'draw':
		case 'highlight': {
			const points: Point[] = p.segments.flatMap((s: { path?: string; points?: Point[]; dim?: 2 | 3 }) => {
				try {
					return s.points ?? b64Vecs.decodePoints(s.path ?? '', s.dim)
				} catch {
					return []
				}
			})
			return union(points.map((q) => ({ x: q.x * (p.scaleX ?? 1), y: q.y * (p.scaleY ?? 1), w: 0, h: 0 }))) ?? at(1, 1)
		}
		case 'line':
			return union(Object.values(p.points as Record<string, Point>).map((q) => ({ x: q.x, y: q.y, w: 0, h: 0 }))) ?? at(1, 1)
		case 'arrow':
			return union([p.start, p.end].map((q: Point) => ({ x: q.x, y: q.y, w: 0, h: 0 })))!
		default:
			return at(p.w ?? 100, (p.h ?? 100) + (p.growY ?? 0))
	}
}
