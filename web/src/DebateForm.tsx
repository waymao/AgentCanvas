import { type FormEvent, useState } from 'react'
import { useBoard } from './BoardPage.tsx'
import { useAction } from './useAction.ts'

export function DebateForm({ shapeIds }: { shapeIds: string[] }) {
	const { agents, threads, setPanel, openAgents } = useBoard()
	const [question, setQuestion] = useState('')
	const [chosen, setChosen] = useState<string[]>([])
	const [rounds, setRounds] = useState(2)
	const [summarizerId, setSummarizer] = useState('')
	const [useMemory, setUseMemory] = useState(false)
	const { busy, error, run } = useAction()
	const usable = agents.sessions.filter((s) => !s.paused)
	const toggle = (id: string) => {
		setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))
		if (id === summarizerId) setSummarizer('')
	}
	const start = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => {
			const thread = await threads.debate({ shapeIds, question, sessionIds: chosen, rounds, summarizerId: summarizerId || null, useMemory })
			setPanel({ at: 'thread', id: thread.id })
		})
	}
	if (usable.length < 2) {
		return <div className="pad stack"><p>A debate needs at least two agent sessions.</p><button className="primary" onClick={openAgents}>Add agents</button></div>
	}
	return (
		<form className="pad stack scroll" onSubmit={start}>
			<label>Question<textarea rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} autoFocus /></label>
			<fieldset>
				<legend>Who debates</legend>
				{usable.map((s) => (
					<label key={s.id} className="check"><input type="checkbox" checked={chosen.includes(s.id)} onChange={() => toggle(s.id)} /> @{s.name}{s.state === 'offline' && <span className="muted"> offline</span>}</label>
				))}
			</fieldset>
			<label>Rebuttal rounds<input type="number" min={0} max={5} value={rounds} onChange={(e) => setRounds(e.target.valueAsNumber || 0)} /></label>
			<label>
				Summary written by
				<select value={summarizerId} onChange={(e) => setSummarizer(e.target.value)}>
					<option value="">nobody</option>
					{usable.filter((s) => !chosen.includes(s.id)).map((s) => <option key={s.id} value={s.id}>@{s.name}</option>)}
				</select>
			</label>
			<label className="check"><input type="checkbox" checked={useMemory} onChange={(e) => setUseMemory(e.target.checked)} /> Use what these sessions already know</label>
			<p className="muted">Up to {chosen.length * (rounds + 2) + (summarizerId ? 1 : 0)} agent turns. You can comment while it runs; the agents see it in their next round.</p>
			{error && <p className="error" role="alert">{error}</p>}
			<button className="primary" disabled={busy || chosen.length < 2 || !question.trim()}>Start debate</button>
		</form>
	)
}
