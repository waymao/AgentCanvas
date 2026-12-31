import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'

const config = loadConfig()
const { app, accounts } = await buildApp(config)
await app.listen({ host: config.host, port: config.port })
console.log(`Board server listening on http://${config.host}:${config.port}`)

if (!accounts.hasMembers()) {
	console.log(`\nNo accounts yet. Open this link to create the owner account:\n`)
	console.log(`  ${config.publicUrl}/#invite=${accounts.createInvite('owner', null)}\n`)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.once(signal, () => void app.close().then(() => process.exit(0)))
}
