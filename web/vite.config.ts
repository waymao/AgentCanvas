import { cpSync } from 'node:fs'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const api = process.env.BOARD_SERVER ?? 'http://127.0.0.1:4310'

/** Fonts and decoders that some PDFs need. pdf.js fetches them by name. */
function pdfFiles(): Plugin {
	let out = ''
	return {
		name: 'pdf-files', apply: 'build',
		configResolved: (c) => { out = resolve(c.root, c.build.outDir) },
		writeBundle: () => { for (const dir of ['cmaps', 'standard_fonts', 'wasm']) cpSync(join(import.meta.dirname, 'node_modules/pdfjs-dist', dir), join(out, 'pdfjs', dir), { recursive: true }) },
	}
}

export default defineConfig({
	plugins: [react(), pdfFiles()],
	server: {
		host: '127.0.0.1',
		port: 4311,
		strictPort: true,
		// Keeps the original Host header, which the board server compares with Origin.
		proxy: { '/api': { target: api, ws: true, changeOrigin: false } },
	},
	// Its `?url` imports must be handled by Vite itself, not by dependency pre-bundling.
	optimizeDeps: { exclude: ['@tldraw/assets'] },
	build: { chunkSizeWarningLimit: 4000, rollupOptions: { input: ['index.html', 'render.html'] } },
})
