import { execFile } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentJob, BeatResponse, JobState, JobUpdate } from '@ai-board/shared'
import type { z } from 'zod'
import type { BoardClient } from './board.ts'
import { type AgentConfig, STATE_DIR } from './config.ts'
import { changes, collect, type WorkFolder, writable } from './folders.ts'
import { gitIdentity, type Mount, sandboxed } from './sandbox.ts'

const run = promisify(execFile)
const DIR = join(STATE_DIR, 'jobs')
const GPU_LOCK = join(DIR, 'gpu.lock')

interface Saved extends AgentJob {
	agent: string
	state: JobState
	folder: WorkFolder
	commit: string | null
	createdAt: number
	startedAt: number | null
	endedAt: number | null
	exitCode: number | null
	/** The board has been told how it ended. */
	reported: boolean
}

/**
 * Long commands. Each runs as its own systemd service, so it goes on when the CLI turn ends and when
 * this program restarts. Everything needed to pick it up again is in its folder.
 */
export class Jobs {
	private readonly config: AgentConfig
	private readonly board: BoardClient
	private readonly jobs = new Map<string, Saved>()
	private busy = false

	constructor(config: AgentConfig, board: BoardClient) {
		this.config = config
		this.board = board
		for (const id of existsSync(DIR) ? readdirSync(DIR) : []) {
			const file = join(DIR, id, 'job.json')
			if (!existsSync(file)) continue
			const job = JSON.parse(readFileSync(file, 'utf8')) as Saved
			if (job.agent === config.name && !job.reported) this.jobs.set(job.id, job)
		}
	}

	ids = () => [...this.jobs.keys()]

	/** Extra mounts are the folders that other agents shared with the turn. */
	async add(job: AgentJob, extra: Mount[] = []) {
		if (this.jobs.has(job.id)) return
		const workspace = this.config.workspaces.get(job.workspace)
		if (!workspace) throw new Error(`The folder ${job.workspace} is not registered here.`)
		const folder = await writable(workspace, { id: job.threadId, number: job.threadNumber })
		folder.mounts.push(...extra)
		await mkdir(join(DIR, job.id), { recursive: true, mode: 0o700 })
		this.save({ ...job, agent: this.config.name, state: 'queued', folder, commit: null, createdAt: Date.now(), startedAt: null, endedAt: null, exitCode: null, reported: false })
	}

	private save(job: Saved) {
		this.jobs.set(job.id, job)
		const file = join(DIR, job.id, 'job.json')
		writeFileSync(`${file}.tmp`, JSON.stringify(job, null, '\t'))
		renameSync(`${file}.tmp`, file)
	}

	/** Starts, watches and reports jobs. Called every couple of seconds. */
	async tick() {
		if (this.busy) return
		this.busy = true
		try {
			for (const job of [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) await this.step(job).catch((e) => console.error(`Job ${job.id}:`, e))
		} finally {
			this.busy = false
		}
	}

	private async step(job: Saved) {
		if (job.state === 'queued' && this.takeGpu(job)) await this.start(job)
		else if (job.state === 'running') await this.watch(job)
		const over = job.state !== 'queued' && job.state !== 'running'
		const log = await this.tail(job.id)
		const diff = over ? await changes(this.config.workspaces.get(job.workspace)!, job.folder) : null
		const update: z.input<typeof JobUpdate> = { state: job.state, exitCode: job.exitCode, commit: job.commit, log, startedAt: job.startedAt, endedAt: job.endedAt, diff }
		const { stop } = await this.board.post<BeatResponse>(`/jobs/${job.id}`, update)
		if (over) {
			this.save({ ...job, reported: true })
			this.jobs.delete(job.id)
		} else if (stop) await this.stop(job)
	}

	private unit = (id: string) => `ai-board-job-${id}`

	private async start(job: Saved) {
		const workspace = this.config.workspaces.get(job.workspace)!
		const dir = join(DIR, job.id)
		job.commit = (await collect(workspace, job.folder))?.commit ?? null
		const command = sandboxed(['bash', '-c', job.command], { cwd: job.folder.path, network: workspace.network, gpu: job.gpu, mounts: job.folder.mounts, env: gitIdentity(job.agentName) })
		// The exit code is written outside the sandbox, so the job cannot fake it.
		const wrapper = '"$@" > "$AI_BOARD_JOB/log" 2>&1; echo $? > "$AI_BOARD_JOB/exit"'
		try {
			await run('systemd-run', [
				'--user', '--quiet', '--collect', `--unit=${this.unit(job.id)}`, `--description=AI board job in ${job.workspace}`,
				`--property=RuntimeMaxSec=${Math.ceil(job.hours * 3600)}`, `--setenv=AI_BOARD_JOB=${dir}`, `--setenv=PATH=/usr/bin`, '--', '/bin/sh', '-c', wrapper, 'sh', ...command,
			])
			this.save(Object.assign(job, { state: 'running', startedAt: Date.now() }))
		} catch (e) {
			writeFileSync(join(dir, 'log'), `The job could not start: ${(e as Error).message}`)
			this.finish(job, 'failed', null)
		}
	}

	private async watch(job: Saved) {
		const exitFile = join(DIR, job.id, 'exit')
		const active = await run('systemctl', ['--user', 'is-active', this.unit(job.id)]).then(() => true, () => false)
		if (active) return
		if (existsSync(exitFile)) {
			const code = Number(readFileSync(exitFile, 'utf8'))
			return this.finish(job, code === 0 ? 'done' : 'failed', code)
		}
		// It ended without writing an exit code: over its time limit, or the machine went down.
		const tooLong = Date.now() - job.startedAt! >= job.hours * 3600_000
		if (tooLong) writeFileSync(join(DIR, job.id, 'log'), `\n(Stopped after its limit of ${job.hours} h.)\n`, { flag: 'a' })
		this.finish(job, tooLong ? 'failed' : 'lost', null)
	}

	private async stop(job: Saved) {
		if (job.state === 'running') await run('systemctl', ['--user', 'stop', this.unit(job.id)]).catch(() => {})
		this.finish(job, 'stopped', null)
	}

	private finish(job: Saved, state: JobState, exitCode: number | null) {
		if (job.gpu && this.gpuOwner() === job.id) rmSync(GPU_LOCK, { force: true })
		this.save(Object.assign(job, { state, exitCode, startedAt: job.startedAt ?? Date.now(), endedAt: Date.now() }))
	}

	/** One GPU job at a time on this machine, across all agent servers. */
	private takeGpu(job: Saved): boolean {
		if (!job.gpu) return true
		const owner = this.gpuOwner()
		if (owner && owner !== job.id) {
			const file = join(DIR, owner, 'job.json')
			const other = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Saved) : null
			if (other?.state === 'running' || other?.state === 'queued') return false
			rmSync(GPU_LOCK, { force: true })
		}
		try {
			const lock = openSync(GPU_LOCK, 'wx')
			writeFileSync(lock, job.id)
			closeSync(lock)
			return true
		} catch {
			return this.gpuOwner() === job.id
		}
	}
	private gpuOwner = () => (existsSync(GPU_LOCK) ? readFileSync(GPU_LOCK, 'utf8') : null)

	private async tail(id: string, bytes = 16_000) {
		const path = join(DIR, id, 'log')
		if (!existsSync(path)) return ''
		const file = await open(path)
		try {
			const { size } = await file.stat()
			const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, Math.max(0, size - bytes))
			// Progress bars redraw one line many times. Keep only what a terminal would show.
			return buffer.subarray(0, bytesRead).toString('utf8').split('\n').map((l) => l.split('\r').findLast((x) => x) ?? '').join('\n')
		} finally {
			await file.close()
		}
	}
}
