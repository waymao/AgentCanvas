import { Box, type Editor, type TLShapeId } from 'tldraw'

/** The listed items that are still on the board. */
export const itemsOf = (editor: Editor, shapeIds: string[]) =>
	(shapeIds as TLShapeId[]).filter((id) => editor.getShape(id))

/** Goes to the items' page, selects them, and moves the view only if they are out of sight. */
export function showItems(editor: Editor, ids: TLShapeId[]) {
	const pageId = ids[0] && editor.getAncestorPageId(ids[0])
	if (!pageId) return
	editor.setCurrentPage(pageId)
	editor.setSelectedShapes(ids.filter((id) => editor.getAncestorPageId(id) === pageId))
	const bounds = editor.getSelectionPageBounds()
	if (bounds && !editor.getViewportPageBounds().contains(bounds)) {
		editor.zoomToBounds(bounds, { targetZoom: Math.min(1, editor.getZoomLevel()), animation: { duration: 200 } })
	}
}

/** Where the items sit in the view, in pixels from its top left corner. */
export function boundsInView(editor: Editor, ids: TLShapeId[]): Box | null {
	const pageId = editor.getCurrentPageId()
	const bounds = ids
		.filter((id) => editor.getAncestorPageId(id) === pageId)
		.flatMap((id) => editor.getShapePageBounds(id) ?? [])
	if (!bounds.length) return null
	const b = Box.Common(bounds)
	const min = editor.pageToViewport(b.point)
	const zoom = editor.getZoomLevel()
	return new Box(min.x, min.y, b.w * zoom, b.h * zoom)
}
