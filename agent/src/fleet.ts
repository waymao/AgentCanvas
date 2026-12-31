import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import type { Adapter } from './adapters/adapter.ts'
import { alreadyPassed, check, type CheckResult, rememberPassed, untilClear } from './check.ts'
import { type AgentConfig, agentNames, loadConfig } from './config.ts'
import { AgentServer } from './server.ts'

const LOOK_EVERY_MS = 2000

/** Runs any number of agents, each with its own CLI, in this one process. */
export class Fleet {
	private readonly adapters: Record<string, Adapter>
	private readonly started = new Set<string>()
	private readonly checks = new Map<string, Promise<CheckResult[]>>()

	constructor(adapters: Record<string, Adapter>) {
		this.adapters = adapters
	}

	/** Runs every connected agent, and picks up the ones that are connected later. */
	async all() {
		if (!agentNames().length) console.log("No agents are connected yet. Connect one in the board's settings, under Agents. It then starts here by itself.")
		let lastProblem = ''
		for (;;) {
			try {
				for (const name of agentNames()) this.launch(name)
				lastProblem = ''
			} catch (e) {
				// Probably the config file, while somebody is editing it. The running agents go on.
				const problem = (e as Error).message
				if (problem !== lastProblem) console.error(problem)
				lastProblem = problem
			}
			await new Promise((r) => setTimeout(r, LOOK_EVERY_MS))
		}
	}

	/** One agent's trouble must not stop the others. */
	launch(name: string) {
		if (this.started.has(name)) return
		this.started.add(name)
		this.start(loadConfig(name)).catch((e) => console.error(`${name}: ${(e as Error).message}`))
	}

	private async start(config: AgentConfig) {
		const { name } = config
		if (!(await onlyOne(config))) return console.error(`${name}: already running in another terminal or service, so it was not started here.`)
		const adapter = this.adapters[config.cli]!
		const server = new AgentServer(config, adapter)
		try {
			server.version = await adapter.version()
			server.problem = await this.safetyProblem(adapter, server.version)
		} catch (e) {
			server.problem = `${config.cli} could not be started: ${(e as Error).message}`.slice(0, 2000)
			console.error(`${name}: ${server.problem}`)
		}
		console.log(`${name}: ${server.version || config.cli}. Folders: ${[...config.workspaces.keys()].join(', ') || 'none'}`)
		await server.start()
	}

	private async safetyProblem(adapter: Adapter, version: string) {
		if (adapter.cli === 'fake' || alreadyPassed(adapter.cli, version)) return null
		// Two agents with the same CLI need only one check.
		if (!this.checks.has(adapter.cli)) this.checks.set(adapter.cli, runCheck(adapter, version))
		const failed = (await this.checks.get(adapter.cli)!).filter((r) => !r.ok)
		if (!failed.length) return null
		const names = failed.map((f) => f.name).join('; ')
		return failed.some((f) => f.breach)
			? `It got past its sandbox, so it may not run here: ${names}.`
			: `It did not pass its test run after three tries: ${names}. Its sandbox held. The terminal shows the details. Start it again to repeat the test.`
	}
}

export async function runCheck(adapter: Adapter, version: string) {
	console.log(`Checking ${version}. This takes about a minute.`)
	const results = await untilClear(() => check(adapter))
	// Printed in one piece, because several checks can run at once.
	console.log([`${version}:`, ...results.map((r) => `  ${r.ok ? 'pass' : 'FAIL'}  ${r.name}${r.detail ? `\n        ${r.detail}` : ''}`)].join('\n'))
	if (results.every((r) => r.ok)) rememberPassed(adapter.cli, version)
	return results
}

/**
 * Two processes with the same key would each take the other's turns for lost. The name of this socket is
 * held for as long as the process lives, and it leaves no file behind.
 */
function onlyOne(config: AgentConfig) {
	const id = createHash('sha256').update(config.token).digest('hex').slice(0, 32)
	return new Promise<boolean>((resolve, reject) => {
		const lock = createServer((c) => c.destroy())
		lock.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)))
		lock.listen(`\0ai-board-agent-${id}`, () => resolve(true))
		lock.unref()
	})
}
