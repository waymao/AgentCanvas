import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

// Each file has its own board and agent server, so the files run side by side.
export default defineConfig({ test: {
		// Never the real one.
		env: { AI_BOARD_STATE: join(tmpdir(), `ai-board-test-${process.pid}`) }, include: ['test/*.test.ts'], bail: 3, maxWorkers: 6, execArgv: ['--disable-warning=ExperimentalWarning'] } })
