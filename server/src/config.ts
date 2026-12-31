import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../..', import.meta.url))

export interface Config {
	dataDir: string
	/** Built web app to serve, or null when Vite serves it. */
	webDir: string | null
	host: string
	port: number
	/** Where people open the board. Used only to print links. */
	publicUrl: string
	/** Browser used to make pictures of the board for agents. */
	chromium: string
	/** How long an agent server may stay silent before its turn counts as lost. */
	leaseMs?: number
}

export function loadConfig(env = process.env): Config {
	const host = env.HOST || '127.0.0.1'
	const port = Number(env.PORT || 4310)
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT: ${env.PORT}`)
	return {
		dataDir: resolve(root, env.DATA_DIR || 'data'),
		webDir: resolve(root, env.WEB_DIR || 'web/dist'),
		host,
		port,
		chromium: env.CHROMIUM || '/usr/bin/chromium',
		publicUrl: (env.PUBLIC_URL || `http://${host}:${port}`).replace(/\/$/, ''),
	}
}
