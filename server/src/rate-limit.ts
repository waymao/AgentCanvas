import { HttpError } from './errors.ts'

/** Allows `max` attempts per key in each window. Slows down password guessing. */
export class RateLimit {
	private readonly max: number
	private readonly windowMs: number
	private readonly seen = new Map<string, { count: number; resetAt: number }>()

	constructor(max: number, windowMs: number) {
		this.max = max
		this.windowMs = windowMs
	}

	check(key: string) {
		const now = Date.now()
		for (const [k, v] of this.seen) if (v.resetAt <= now) this.seen.delete(k)
		const entry = this.seen.get(key) ?? { count: 0, resetAt: now + this.windowMs }
		entry.count++
		this.seen.set(key, entry)
		if (entry.count > this.max) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.')
	}
}
