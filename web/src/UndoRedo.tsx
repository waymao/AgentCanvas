const icon = (d: string) => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
const UNDO = icon('M6 3 2.500 6.500 6 10M3 6.500h7.500a4.250 4.250 0 0 1 0 8.500H6')
const REDO = icon('m12 3 3.500 3.500L12 10M15 6.500H7.500a4.250 4.250 0 0 0 0 8.500H12')
const KEY = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'

interface Props {
	/** What the buttons work on, for people who cannot see where they are. */
	of: string
	canUndo: boolean
	canRedo: boolean
	onUndo(): void
	onRedo(): void
}

/** The same two buttons for the board and for a page. */
export function UndoRedo({ of, canUndo, canRedo, onUndo, onRedo }: Props) {
	// Keeps the cursor, and on a phone the keyboard, where they are.
	const stay = (e: React.PointerEvent) => e.preventDefault()
	return (
		<div className="undo-redo" role="group" aria-label={`Undo and redo on the ${of}`}>
			<button aria-label={`Undo on the ${of}`} title={`Undo your last change (${KEY}Z)`} disabled={!canUndo} onPointerDown={stay} onClick={onUndo}>{UNDO}</button>
			<button aria-label={`Redo on the ${of}`} title={`Redo (${KEY === '⌘' ? '⇧⌘Z' : 'Ctrl+Shift+Z'})`} disabled={!canRedo} onPointerDown={stay} onClick={onRedo}>{REDO}</button>
		</div>
	)
}
