import { type KeyboardEvent, type PointerEvent, useState } from 'react'

const SIDES = {
	panel: { css: '--panel-w', label: 'Resize comments', width: 360, min: 280 },
}
type Side = keyof typeof SIDES
const key = (side: Side) => `width-${side}`

function set(side: Side, width: number) {
	const { min, css } = SIDES[side]
	// Always leaves a part of the board to drag back from.
	const fits = Math.round(Math.max(min, Math.min(width, innerWidth - 320)))
	document.documentElement.style.setProperty(css, `${fits}px`)
	return fits
}
const saved = (side: Side) => Number(localStorage.getItem(key(side))) || SIDES[side].width
for (const side of Object.keys(SIDES) as Side[]) set(side, saved(side))

/** The left edge of a side pane. Drag it, use the arrow keys, or double-click for the first width. */
export function Resizer({ side }: { side: Side }) {
	const [width, setWidth] = useState(() => saved(side))
	const keep = (w: number) => {
		const fits = set(side, w)
		localStorage.setItem(key(side), String(fits))
		setWidth(fits)
	}
	const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
		e.preventDefault()
		const handle: HTMLElement = e.currentTarget
		const right = handle.parentElement!.getBoundingClientRect().right
		handle.setPointerCapture(e.pointerId)
		let now = handle.parentElement!.offsetWidth
		const over = new AbortController()
		const end = () => {
			over.abort()
			keep(now)
		}
		handle.addEventListener('pointermove', (m) => { now = set(side, right - m.clientX) }, { signal: over.signal })
		for (const event of ['pointerup', 'pointercancel']) handle.addEventListener(event, end, { signal: over.signal })
	}
	const onKeyDown = (e: KeyboardEvent) => {
		const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key]
		if (!step) return
		e.preventDefault()
		keep(width + step)
	}
	return (
		<div className="resizer" role="separator" aria-orientation="vertical" aria-label={SIDES[side].label} aria-valuenow={width} aria-valuemin={SIDES[side].min} tabIndex={0}
			title="Drag to resize" onPointerDown={onPointerDown} onKeyDown={onKeyDown} onDoubleClick={() => keep(SIDES[side].width)} />
	)
}
