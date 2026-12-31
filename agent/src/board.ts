import type { AgentConfig } from './config.ts'

export class BoardError extends Error {
	readonly status: number
	constructor(status: number, message: string) {
		super(message)
		this.status = status
	}
}

export interface Download { name: string; type: string; author: string; data: Buffer }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Calls the board. The token stays in this process and never reaches a CLI. */
export class BoardClient {
	private readonly url: string
	private readonly token: string
	constructor(config: Pick<AgentConfig, 'board' | 'token'>) {
		this.url = `${config.board}/agent`
		this.token = config.token
	}

	async post<T>(path: string, body: unknown, timeoutMs = 20_000): Promise<T> {
		const file = Buffer.isBuffer(body)
		let res: Response
		try {
			res = await fetch(this.url + path, {
				method: 'POST',
				headers: { authorization: `Bearer ${this.token}`, 'content-type': file ? 'application/octet-stream' : 'application/json' },
				body: file ? new Uint8Array(body) : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			})
		} catch {
			throw new BoardError(0, `Could not reach the board at ${this.url}.`)
		}
		const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
		if (!res.ok || !data) throw new BoardError(res.status, data?.error ?? `The board answered with status ${res.status}.`)
		return data
	}

	async download(path: string, timeoutMs = 300_000): Promise<Download> {
		let res: Response
		try {
			res = await fetch(this.url + path, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(timeoutMs) })
		} catch {
			throw new BoardError(0, `Could not reach the board at ${this.url}.`)
		}
		if (!res.ok) throw new BoardError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `The board answered with status ${res.status}.`)
		const header = (name: string) => decodeURIComponent(res.headers.get(name) ?? '')
		return { name: header('x-file-name'), author: header('x-file-author'), type: res.headers.get('content-type') ?? '', data: Buffer.from(await res.arrayBuffer()) }
	}

	/** Repeats a call while the board is unreachable or broken. Only for calls that are safe to send twice. */
	async postSafely<T>(path: string, body: unknown, options: { giveUpAfterMs?: number; timeoutMs?: number } = {}): Promise<T> {
		const until = Date.now() + (options.giveUpAfterMs ?? Number.POSITIVE_INFINITY)
		for (let wait = 250; ; wait = Math.min(wait * 2, 10_000)) {
			try {
				return await this.post<T>(path, body, options.timeoutMs)
			} catch (e) {
				if (!(e instanceof BoardError) || (e.status > 0 && e.status < 500) || Date.now() + wait > until) throw e
				await sleep(wait)
			}
		}
	}
}
