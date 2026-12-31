import type { Step } from '@ai-board/shared'
import type { StepChange } from './adapters/adapter.ts'

/** Long output keeps its beginning and its end, where the errors are. */
export function cut(text: string, max: number) {
	if (text.length <= max) return text
	const end = Math.floor(max / 2)
	return `${text.slice(0, max - end)}\n… ${text.length - max} characters left out …\n${text.slice(-end)}`
}
/** Terminal colors and the like say nothing outside a terminal. */
const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\0', '').replaceAll('\r\n', '\n')
const MAX = { text: 8000, input: 8000, output: 16_000 }
/** How much one heartbeat carries, in characters and in steps. */
const BATCH = { size: 400_000, steps: 50 }

/** What a turn did so far, and which of it the board does not know yet. */
export class Steps {
	private readonly known = new Map<string, Step>()
	private unsent = new Map<string, Step>()
	private part = 0

	/** Some CLIs count their steps from 0 again each time they start. */
	nextPart() {
		this.part++
	}

	/** Returns a line for people if this is a new step, or has a new name. */
	apply(change: StepChange): string | null {
		const id = `${this.part}:${change.id}`.slice(0, 200)
		const old = this.known.get(id)
		if (!old && !change.text && !change.moreText) return null // The end of something that was not worth showing.
		const state = change.state ?? old?.state ?? 'running'
		const step: Step = {
			id, kind: change.kind ?? old?.kind ?? 'tool',
			text: plain(change.text ?? (old?.text ?? '') + (change.moreText ?? '')).slice(0, MAX.text),
			input: change.input === undefined ? (old?.input ?? null) : cut(plain(change.input), MAX.input) || null,
			output: change.output === undefined ? (old?.output ?? null) : cut(plain(change.output), MAX.output) || null,
			state, startedAt: old?.startedAt ?? Date.now(), endedAt: state === 'running' ? null : (old?.endedAt ?? Date.now()),
		}
		this.known.set(id, step)
		this.unsent.set(id, step)
		return change.text && change.text !== old?.text && step.kind !== 'thought' ? change.text : null
	}

	/** The next steps to send. */
	take(): Step[] {
		const batch: Step[] = []
		let size = 0
		for (const [id, s] of this.unsent) {
			if (batch.length === BATCH.steps || size > BATCH.size) break
			size += s.text.length + (s.input?.length ?? 0) + (s.output?.length ?? 0)
			batch.push(s)
			this.unsent.delete(id)
		}
		return batch
	}
	/** They did not arrive. Anything newer about the same steps wins. */
	putBack(steps: Step[]) {
		this.unsent = new Map([...steps.map((s) => [s.id, s] as const), ...this.unsent])
	}
}
