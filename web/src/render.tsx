import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import { createRoot, type Root } from 'react-dom/client'
import { createTLStore, type Editor, Tldraw, type TLRecord, type TLShapeId } from 'tldraw'
import 'tldraw/tldraw.css'

// Loaded only by the board server's hidden browser, which calls window.draw to get pictures for agents and for the main page.

const assetUrls = getAssetUrlsByImport()

async function draw(json: string): Promise<string> {
	const { records, ids, maxSide } = JSON.parse(json) as { records: TLRecord[]; ids: TLShapeId[]; maxSide: number }
	const store = createTLStore({
		assets: {
			upload: () => Promise.reject(new Error('Read only')),
			resolve: (asset) => asset.props.src?.replace(/^asset:/, '/api/assets/') ?? null,
		},
	})
	store.put(records)
	let root: Root | null = null
	try {
		const editor = await new Promise<Editor>((resolve) => {
			root = createRoot(document.getElementById('root')!)
			root.render(<Tldraw store={store} hideUi assetUrls={assetUrls} onMount={resolve} />)
		})
		const page = editor.getAncestorPageId(ids[0]!)
		if (page) editor.setCurrentPage(page)
		const boxes = ids.flatMap((id) => editor.getShapePageBounds(id) ?? [])
		const w = Math.max(...boxes.map((b) => b.maxX)) - Math.min(...boxes.map((b) => b.x))
		const h = Math.max(...boxes.map((b) => b.maxY)) - Math.min(...boxes.map((b) => b.y))
		const scale = Math.min(1.5, maxSide / (Math.max(w, h) + 64))
		const { blob } = await editor.toImage(ids, { format: 'png', background: true, scale, pixelRatio: 1, darkMode: false })
		return await new Promise((resolve, reject) => {
			const reader = new FileReader()
			reader.onload = () => resolve((reader.result as string).split(',')[1]!)
			reader.onerror = () => reject(reader.error)
			reader.readAsDataURL(blob)
		})
	} finally {
		;(root as Root | null)?.unmount()
	}
}

Object.assign(window, { draw })
