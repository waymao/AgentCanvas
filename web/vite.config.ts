import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const api = process.env.BOARD_SERVER ?? 'http://127.0.0.1:4310'

export default defineConfig({
	plugins: [react()],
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
