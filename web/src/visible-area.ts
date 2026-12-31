/**
 * An iPhone's keyboard covers the page instead of shrinking it, and Safari slides the page up behind it.
 * This tells the styles which part is visible, so that full-screen panes stay inside it.
 */
export function followVisibleArea() {
	const area = window.visualViewport
	if (!area || !matchMedia('(pointer: coarse)').matches) return
	const update = () => {
		const { style } = document.documentElement
		style.setProperty('--visible-top', `${area.offsetTop}px`)
		style.setProperty('--visible-height', `${area.height}px`)
	}
	area.addEventListener('resize', update)
	area.addEventListener('scroll', update)
	update()
}
