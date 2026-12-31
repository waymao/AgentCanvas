import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

const system = '/usr/bin/chromium'

export default defineConfig({
	testDir: 'e2e',
	// Uses your real CLI logins, so it only runs with `pnpm test:real`.
	testIgnore: process.env.REAL_CLIS ? [] : ['real-clis.spec.ts'],
	// Each file has its own board, so the files run side by side.
	workers: 4,
	timeout: 60_000,
	reporter: 'list',
	expect: { timeout: 10_000 },
	use: {
		actionTimeout: 10_000,
		browserName: 'chromium',
		viewport: { width: 1280, height: 800 },
		launchOptions: existsSync(system) ? { executablePath: system } : {},
		screenshot: 'only-on-failure',
	},
})
