import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Adapter } from './adapters/adapter.ts'
import { agy } from './adapters/agy.ts'
import { claude } from './adapters/claude.ts'
import { codex } from './adapters/codex.ts'
import { fake } from './adapters/fake.ts'
import { CONFIG_FILE, HOME, loadConfig, saveAgent, STATE_DIR } from './config.ts'
import { Fleet, runCheck } from './fleet.ts'

const ADAPTERS: Record<string, Adapter> = { codex, agy, claude, fake }

const HELP = `Usage:
  pnpm agent connect <name> <cli> <board address> <token>   save a connection made in the board's settings
  pnpm agent start [name...]                                run all connected agents, or only these
  pnpm agent check <cli>                                    test a CLI and its sandbox (codex, agy or claude)
  pnpm agent install [name]                                 write a systemd service that starts them for you

Folders for experiments go in ${CONFIG_FILE}. See the README.`

const [command, name, ...rest] = process.argv.slice(2)

switch (command) {
	case 'connect': {
		const [cli, board, token] = rest
		if (!name || !cli || !board || !token) throw new Error(HELP)
		saveAgent(name, { cli, board, token })
		console.log(`Saved to ${CONFIG_FILE}. If "pnpm agent start" is running, it starts by itself. Otherwise start it with: pnpm agent start`)
		break
	}
	case 'check': {
		const adapter = ADAPTERS[name ?? '']
		if (!adapter) throw new Error(HELP)
		const results = await runCheck(adapter, await adapter.version())
		process.exitCode = results.every((r) => r.ok) ? 0 : 1
		break
	}
	case 'start': {
		mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
		for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(0))
		const fleet = new Fleet(ADAPTERS)
		const names = name ? [name, ...rest] : []
		for (const n of names) loadConfig(n) // A wrong name should fail at once.
		if (names.length) for (const n of names) fleet.launch(n)
		else await fleet.all()
		break
	}
	case 'forget': {
		// Used by the tests with real CLIs, so it is not in the help.
		await ADAPTERS[name!]!.forget(rest)
		break
	}
	case 'install': {
		if (name) loadConfig(name)
		const unit = name ? `ai-board-${name}` : 'ai-board-agents'
		const root = resolve(import.meta.dirname, '../..')
		const dir = join(HOME, '.config/systemd/user')
		const file = join(dir, `${unit}.service`)
		mkdirSync(dir, { recursive: true })
		writeFileSync(file, `[Unit]
Description=AI board agents${name ? `: ${name}` : ''}
After=network-online.target

[Service]
WorkingDirectory=${root}/agent
Environment="PATH=${process.env.PATH}"
ExecStart=${process.execPath} --import tsx src/main.ts start${name ? ` ${name}` : ''}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`)
		console.log(`Wrote ${file}. Start it with:\n  systemctl --user daemon-reload && systemctl --user enable --now ${unit}`)
		break
	}
	default:
		console.log(HELP)
		process.exitCode = command ? 1 : 0
}
