// Runs the board server and keeps it up to date: when its code changes, the web app is built again and the server
// restarts. A version that does not compile is reported and not used, so the board stays up.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PARTS = {
	web: ['web/src', 'web/index.html', 'web/render.html', 'web/vite.config.ts', 'web/package.json', 'shared/src'],
	server: ['server/src', 'server/package.json', 'shared/src'],
}
const DIST = join(ROOT, 'web/dist')
const NEXT = join(ROOT, 'web/dist.next')
const LOOK_EVERY = 500
const say = (text) => console.log(`[watch] ${text}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Name, time and size of every file. Compared instead of fs.watch, which misses changes on some systems. */
function look(paths) {
	const lines = []
	const visit = (path) => {
		let s
		try {
			s = statSync(path)
		} catch {
			return // Being replaced right now.
		}
		if (s.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name))
		else lines.push(`${path} ${s.mtimeMs} ${s.size}`)
	}
	for (const p of paths) visit(join(ROOT, p))
	return lines.join('\n')
}

const run = (dir, args) =>
	new Promise((resolve) => {
		const child = spawn('npx', ['--no-install', ...args], { cwd: join(ROOT, dir), stdio: ['ignore', 'pipe', 'pipe'] })
		let output = ''
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d))
		child.on('error', (e) => resolve(e.message))
		child.on('close', (code) => resolve(code ? output.trim().slice(-3000) || `exit code ${code}` : null))
	})

/** Mistakes in tests do not matter for running the board. */
const withoutTests = (output) => {
	const errors = output?.split('\n').filter((l) => /^\S.*error TS/.test(l)) ?? []
	return errors.length && errors.every((l) => l.startsWith('test/')) ? null : output
}

const assetsIn = (dir) => (existsSync(join(dir, 'assets')) ? readdirSync(join(dir, 'assets')) : [])
/** Puts a finished build in place. Pages that are open may still load parts of the build before it. */
function publish() {
	const before = assetsIn(DIST).map((name) => ({ name, at: statSync(join(DIST, 'assets', name)).mtimeMs }))
	const newest = Math.max(0, ...before.map((f) => f.at))
	const fresh = new Set(assetsIn(NEXT))
	mkdirSync(DIST, { recursive: true })
	if (fresh.size) cpSync(join(NEXT, 'assets'), join(DIST, 'assets'), { recursive: true })
	for (const f of before) if (!fresh.has(f.name) && newest - f.at > 60_000) rmSync(join(DIST, 'assets', f.name), { force: true })
	cpSync(NEXT, DIST, { recursive: true, filter: (from) => from !== join(NEXT, 'assets') })
	rmSync(NEXT, { recursive: true, force: true })
}

let server = null
let stopping = false
function start() {
	const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/main.ts'], { cwd: join(ROOT, 'server'), stdio: 'inherit' })
	server = child
	child.on('exit', (code) => {
		if (server !== child) return
		server = null
		if (stopping) return
		if (firstStart) process.exit(code ?? 1)
		say(`The board server stopped (${code ?? 'killed'}). It starts again after the next change.`)
	})
}
async function stop() {
	const child = server
	if (!child) return
	server = null
	const gone = new Promise((r) => child.once('exit', r))
	child.kill('SIGTERM')
	const late = setTimeout(() => child.kill('SIGKILL'), 15_000)
	await gone
	clearTimeout(late)
}
for (const signal of ['SIGINT', 'SIGTERM']) {
	process.on(signal, () => {
		if (stopping) return
		stopping = true
		void stop().then(() => process.exit(0))
	})
}

/** What is in use now, and what was tried last. They differ after a version that did not compile. */
const used = { web: look(PARTS.web), server: look(PARTS.server) }
let tried = JSON.stringify(used)
let seen = tried
let firstStart = true

const problem = await run('web', ['vite', 'build', '--outDir', NEXT, '--emptyOutDir'])
if (problem) {
	console.error(problem)
	process.exit(1)
}
publish()
start()
setTimeout(() => (firstStart = false), 5000)
say('Watching for changes.')

while (!stopping) {
	await sleep(LOOK_EVERY)
	const now = { web: look(PARTS.web), server: look(PARTS.server) }
	const key = JSON.stringify(now)
	// Waits until two looks in a row are the same, so half-saved work is not used.
	const settled = key === seen
	seen = key
	if (!settled || key === tried) continue
	tried = key
	const changed = { web: now.web !== used.web, server: now.server !== used.server }
	if (!changed.web && !changed.server) continue
	const [web, code] = await Promise.all([
		changed.web ? run('web', ['vite', 'build', '--outDir', NEXT, '--emptyOutDir']) : null,
		changed.server ? run('server', ['tsc', '-p', '.', '--noEmit', '--pretty', 'false']).then(withoutTests) : null,
	])
	if (stopping) break
	if (web || code) {
		say(`This version does not compile, so the board keeps running the one before:\n${[web, code].filter(Boolean).join('\n')}`)
		continue
	}
	if (changed.web) publish()
	if (changed.server || !server) {
		await stop()
		if (stopping) break
		start()
	}
	Object.assign(used, now)
	say(changed.server ? 'Restarted with your changes.' : 'Built the web app again.')
}
