import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { WorkFolder } from '../src/folders.ts'
import { sshTools } from '../src/ssh.ts'

// A real SSH server on this computer, with keys and settings of its own.
let dir: string
let daemon: ChildProcess
const PORT = 20_000 + (process.pid % 20_000)
const path = process.env.PATH
beforeAll(async () => {
	dir = mkdtempSync(join(homedir(), '.cache/ai-board-ssh-'))
	for (const key of ['host', 'me']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, key)])
	writeFileSync(join(dir, 'sshd'), `Port ${PORT}\nListenAddress 127.0.0.1\nHostKey ${dir}/host\nAuthorizedKeysFile ${dir}/me.pub\nPidFile none\nStrictModes no\nUsePAM no\nPasswordAuthentication no\n`)
	writeFileSync(join(dir, 'known'), `[127.0.0.1]:${PORT} ${readFileSync(join(dir, 'host.pub'), 'utf8')}`)
	writeFileSync(join(dir, 'config'), `Host cluster other\n HostName 127.0.0.1\n Port ${PORT}\n User ${userInfo().username}\n IdentityFile ${dir}/me\n IdentitiesOnly yes\n UserKnownHostsFile ${dir}/known\nHost gone\n HostName 127.0.0.1\n Port 1\n`)
	mkdirSync(join(dir, 'bin'))
	writeFileSync(join(dir, 'bin/ssh'), `#!/bin/sh\nexec /usr/bin/ssh -F ${dir}/config "$@"\n`)
	chmodSync(join(dir, 'bin/ssh'), 0o755)
	process.env.PATH = `${dir}/bin:${path}`
	daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd')], { stdio: 'ignore' })
	mkdirSync(join(dir, 'work/results'), { recursive: true })
	mkdirSync(join(dir, 'far'))
	writeFileSync(join(dir, 'secret'), 'SECRET')
	writeFileSync(join(dir, 'work/train.py'), 'print(1)')
	await new Promise((r) => setTimeout(r, 500))
})
afterAll(() => {
	daemon?.kill()
	process.env.PATH = path
	rmSync(dir, { recursive: true, force: true })
})

const tools = (stop = new AbortController().signal) => {
	const folder: WorkFolder = { path: join(dir, 'work'), mounts: [{ path: join(dir, 'work'), write: true }], branch: null }
	const [run, copy] = sshTools(['cluster', 'gone'], folder, stop)
	return { run: (args: object) => run!.call(args), copy: (args: object) => copy!.call(args) }
}

test('commands run on the listed hosts only', async () => {
	const { run } = tools()
	expect(await run({ host: 'cluster', command: `echo "it's $((40+2))"; pwd` })).toEqual({ text: `it's 42\n${homedir()}`, error: false })
	expect(await run({ host: 'cluster', command: 'echo oops >&2; exit 3' })).toEqual({ text: 'oops\n(exit code 3)', error: true })
	for (const host of ['other', '-oProxyCommand=touch /tmp/x', undefined]) expect((await run({ host, command: 'true' })).text).toContain('Wrong arguments')
	const gone = await run({ host: 'gone', command: 'true' })
	expect(gone.error).toBe(true)
	expect(gone.text).toContain('SSH itself failed')
	const stop = new AbortController()
	setTimeout(() => stop.abort(), 500)
	const began = Date.now()
	expect((await tools(stop.signal).run({ host: 'cluster', command: 'sleep 20' })).error).toBe(true)
	expect(Date.now() - began).toBeLessThan(5000)
}, 30_000)

test('files are copied both ways, and only within the folder here', async () => {
	const { copy } = tools()
	const far = join(dir, "far/it's new")
	expect(await copy({ host: 'cluster', direction: 'to', local: 'train.py', remote: far })).toEqual({ text: 'Copied.', error: false })
	expect(readFileSync(join(far, 'train.py'), 'utf8')).toBe('print(1)')
	mkdirSync(join(far, 'out'))
	writeFileSync(join(far, 'out/log.txt'), 'done')
	expect(await copy({ host: 'cluster', direction: 'from', local: 'results', remote: `${far}/out/` })).toEqual({ text: 'Copied.', error: false })
	expect(readFileSync(join(dir, 'work/results/out/log.txt'), 'utf8')).toBe('done')
	// The sandbox hides everything else on this side.
	expect((await copy({ host: 'cluster', direction: 'to', local: '../secret', remote: far })).error).toBe(true)
	expect(existsSync(join(far, 'secret'))).toBe(false)
	await copy({ host: 'cluster', direction: 'from', local: '../escaped', remote: `${far}/out` })
	expect(existsSync(join(dir, 'escaped'))).toBe(false)
	expect((await copy({ host: 'cluster', direction: 'from', local: '.', remote: `${far}/nothing` })).error).toBe(true)
}, 30_000)
