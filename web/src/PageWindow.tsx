import { type ReactNode, useState, useSyncExternalStore } from 'react'

const phone = matchMedia('(max-width: 700px)')
const onPhoneChange = (changed: () => void) => {
	phone.addEventListener('change', changed)
	return () => phone.removeEventListener('change', changed)
}

export interface WindowControls {
	full: boolean
	/** Phones only have room for a full screen. */
	canFloat: boolean
	toggle(): void
}

/** A window over the board: in the middle with the board greyed out, or filling the screen. Remembers which. */
export function PageWindow({ onClose, children }: { onClose(): void; children(controls: WindowControls): ReactNode }) {
	const [wantsFull, setWantsFull] = useState(() => localStorage.getItem('page-mode') === 'full')
	const canFloat = !useSyncExternalStore(onPhoneChange, () => phone.matches)
	const full = wantsFull || !canFloat
	const toggle = () => {
		if (!canFloat) return
		setWantsFull(!full)
		localStorage.setItem('page-mode', full ? 'floating' : 'full')
	}
	return (
		<div
			className={full ? 'page-place full' : 'page-place'}
			// Only a press on the grey itself, not a selection that ends there.
			onPointerDown={(e) => { if (e.target === e.currentTarget) onClose() }}
			onKeyDownCapture={(e) => {
				// The editor has a use for Escape too, but only while one of its menus is open.
				if (!full || !canFloat || e.key !== 'Escape' || e.currentTarget.querySelector('.milkdown-slash-menu[data-show="true"], .milkdown-link-edit[data-show="true"]')) return
				e.stopPropagation()
				toggle()
			}}
		>
			{children({ full, canFloat, toggle })}
		</div>
	)
}
