import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { HOME } from './config.ts'

export interface Mount {
	path: string
	write?: boolean
	/** Where it really is, when that differs from where the program sees it. */
	from?: string
}

/** Lets an agent commit without your Git settings, and shows who made the commit. */
export const gitIdentity = (agent: string) => {
	const email = `${agent}@ai-board.invalid`
	return { GIT_AUTHOR_NAME: `${agent} (AI board)`, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: `${agent} (AI board)`, GIT_COMMITTER_EMAIL: email }
}

/** The Node installation that runs this program. CLIs and the tool bridge use the same one. */
export const NODE_DIR = resolve(dirname(realpathSync(process.execPath)), '..')

/** Python versions installed by uv. The environments in projects only link to them. */
const UV_PYTHON = resolve(HOME, '.local/share/uv/python')

interface Options {
	mounts: Mount[]
	/** Empty folders to create, so a session can start in the folder it remembers. */
	emptyDirs?: string[]
	cwd: string
	network: boolean
	gpu?: boolean
	env?: Record<string, string>
}

/**
 * Wraps a command so that it sees the system's programs and only the listed folders.
 * The home folder is empty apart from those.
 */
export function sandboxed(command: string[], o: Options): string[] {
	const args = [
		'bwrap', '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
		...(o.network ? [] : ['--unshare-net']),
		'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run',
		'--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
		'--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
		'--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve',
		'--tmpfs', HOME, '--ro-bind', NODE_DIR, NODE_DIR, '--ro-bind-try', UV_PYTHON, UV_PYTHON,
	]
	if (o.gpu) {
		args.push('--ro-bind', '/sys', '/sys')
		for (const name of readdirSync('/dev')) if (/^(nvidia|dri$)/.test(name)) args.push('--dev-bind', `/dev/${name}`, `/dev/${name}`)
	}
	for (const dir of o.emptyDirs ?? []) args.push('--dir', dir)
	// Outer folders first, so a mount inside another one stays visible.
	for (const m of [...o.mounts].sort((a, b) => a.path.length - b.path.length)) {
		const from = m.from ?? m.path
		if (existsSync(from)) args.push(m.write ? '--bind' : '--ro-bind', from, m.path)
	}
	const env = { HOME, PATH: `${NODE_DIR}/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin`, LANG: 'C.UTF-8', TERM: 'dumb', USER: process.env.USER ?? 'user', ...o.env }
	args.push('--clearenv')
	for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value)
	args.push('--chdir', o.cwd, '--', ...command)
	return args
}
