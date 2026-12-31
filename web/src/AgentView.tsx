import type { ActivityRun, RunActivity, Step } from '@ai-board/shared'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, messageOf } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { Act, duration, useNow } from './Cards.tsx'
import { Markdown } from './Markdown.tsx'
import { when } from './ThreadPanel.tsx'

const STATES: Record<ActivityRun['state'], string> = { approval: 'waits for approval', queued: 'starts soon', running: 'working', done: 'done', failed: 'failed', interrupted: 'interrupted', cancelled: 'stopped' }
const isOver = (run: ActivityRun) => !['approval', 'queued', 'running'].includes(run.state)

/** Asks again and again while the view is open, one request at a time. */
function usePoll(ask: () => Promise<boolean | void>, everyMs: number) {
	const [error, setError] = useState<string | null>(null)
	const latest = useRef(ask)
	latest.current = ask
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout>
		let closed = false
		const go = async () => {
			let finished: boolean | void = false
			try {
				finished = await latest.current()
				if (!closed) setError(null)
			} catch (e) {
				if (!closed) setError(messageOf(e))
			}
			if (!closed && !finished) timer = setTimeout(go, everyMs)
		}
		void go()
		return () => {
			closed = true
			clearTimeout(timer)
		}
	}, [everyMs])
	return error
}

/** What one agent is doing, and did in its earlier turns. */
export function AgentView({ sessionId, runId, onClose }: { sessionId: string; runId: string | null; onClose(): void }) {
	const { agents } = useBoard()
	const dialog = useRef<HTMLDialogElement>(null)
	const [runs, setRuns] = useState<ActivityRun[] | null>(null)
	const [picked, setPicked] = useState(runId)
	useEffect(() => { dialog.current?.showModal() }, [])
	const error = usePoll(async () => setRuns(await api.sessionRuns(sessionId)), 2000)
	const session = agents.sessions.find((s) => s.id === sessionId)
	// Until somebody picks a turn, the view goes along to the newest one.
	const shown = picked ?? (runs?.find((r) => r.state === 'running') ?? runs?.[0])?.id
	return (
		<dialog ref={dialog} className="agent-view" aria-label="Agent activity" onClose={onClose} onKeyDown={(e) => e.stopPropagation()} onClick={(e) => { if (e.target === e.currentTarget) dialog.current?.close() }}>
			<div className="frame">
				<header>
					{session && <span className="dot" style={{ background: session.color }} />}
					<h2>@{session?.name ?? runs?.[0]?.agentName ?? '…'}</h2>
					{session && <span className="muted clip-line">{[session.workspace, session.model, session.state === 'offline' && 'offline', session.state === 'paused' && 'paused'].filter(Boolean).join(' · ')}</span>}
					<button type="button" className="quiet" aria-label="Close activity" autoFocus onClick={() => dialog.current?.close()}>✕</button>
				</header>
				<nav aria-label="Turns">
					{runs?.map((r) => (
						<button key={r.id} type="button" aria-current={r.id === shown} onClick={() => setPicked(r.id)}>
							<span>{r.state === 'running' && <span className="pulse" />} Thread #{r.threadNumber}</span>
							<span className="muted">{STATES[r.state]} · {when(r.endedAt ?? r.startedAt ?? r.createdAt)}</span>
							<span className="muted clip-line">{r.boardName}</span>
						</button>
					))}
				</nav>
				{shown ? <Turn key={shown} id={shown} onLeave={() => dialog.current?.close()} />
					: <p className="muted pad">{error ?? (runs ? 'It has not worked on anything yet. Mention it in a comment to start.' : 'Loading…')}</p>}
			</div>
		</dialog>
	)
}

function Turn({ id, onLeave }: { id: string; onLeave(): void }) {
	const { board, setPanel } = useBoard()
	const [activity, setActivity] = useState<Omit<RunActivity, 'steps' | 'rev'> | null>(null)
	const [steps, setSteps] = useState<ReadonlyMap<string, Step>>(new Map())
	const [all, setAll] = useState(false)
	const rev = useRef(0)
	const list = useRef<HTMLDivElement>(null)
	/** Stays at the newest step, until the person scrolls up to read. */
	const follow = useRef(true)
	const error = usePoll(async () => {
		const news = await api.runSteps(id, rev.current)
		rev.current = news.rev
		setActivity({ run: news.run, full: news.full })
		// Starting over after a lost connection to the agent begins with a new request.
		if (news.steps.length) setSteps((old) => new Map([...old, ...news.steps.map((s) => [s.id, s] as const)]))
		return isOver(news.run)
	}, 1000)
	const run = activity?.run
	const now = useNow(run?.state === 'running')
	useLayoutEffect(() => {
		if (follow.current && run && !isOver(run)) list.current?.scrollTo({ top: list.current.scrollHeight })
	}, [steps, run])
	if (!run) return <p className="muted pad">{error ?? 'Loading…'}</p>
	const shown = [...steps.values()]
	const took = run.startedAt && duration((run.endedAt ?? now) - run.startedAt)
	return (
		<div className="turn">
			<div className="turn-bar">
				<span>
					{run.state === 'running' && <span className="pulse" />} <strong>{STATES[run.state]}</strong>{' '}
					<span className="muted">{[took, `asked by ${run.requestedBy}`].filter(Boolean).join(' · ')}</span>
				</span>
				<span className="row">
					{activity.full && <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Open all steps</label>}
					{run.boardId === board.id && <button type="button" className="quiet" onClick={() => { setPanel({ at: 'thread', id: run.threadId }); onLeave() }}>Go to thread</button>}
					{!isOver(run) && <Act onAct={() => api.run(run.id, 'stop')}>Stop</Act>}
				</span>
			</div>
			<div ref={list} className="steps" role="log" aria-label="Steps" tabIndex={0} onScroll={(e) => {
				const { scrollTop, scrollHeight, clientHeight } = e.currentTarget
				follow.current = scrollHeight - scrollTop - clientHeight < 60
			}}>
				{!activity.full && <p className="muted">Commands, files and their output are only shown to the owner of this agent.</p>}
				{shown.length === 0 && <p className="muted">{isOver(run) ? 'No steps were kept for this turn.' : 'Nothing yet.'}</p>}
				{shown.map((s) => <StepView key={s.id} step={s} open={all} live={run.state === 'running'} now={now} />)}
				{run.state === 'running' && !shown.some((s) => s.state === 'running') && <p className="muted"><span className="pulse" /> Thinking</p>}
				{run.error && <p className="error pre">{run.error}</p>}
				{error && <p className="error" role="alert">{error}</p>}
			</div>
		</div>
	)
}

function StepView({ step: s, open, live, now }: { step: Step; open: boolean; live: boolean; now: number }) {
	if (s.kind === 'message') return <div className="step-message"><Markdown text={s.text} /></div>
	if (s.kind === 'thought') return <p className="step-thought">{s.text}</p>
	const running = s.state === 'running' && live
	const ms = (s.endedAt ?? (running ? now : s.startedAt)) - s.startedAt
	const title = (
		<>
			<span className={`mark ${running ? 'pulse' : s.state}`} role="img" aria-label={running ? 'Running' : s.state === 'failed' ? 'Failed' : s.state === 'ok' ? 'Done' : 'Not finished'} />
			<span className={s.kind === 'command' ? 'what code' : 'what'}>{s.kind === 'command' ? s.text.replace(/^Running /, '') : s.text}</span>
			{ms >= 1000 && <span className="muted">{duration(ms)}</span>}
		</>
	)
	if (!s.input && !s.output) return <div className="step">{title}</div>
	return (
		<details className="step" open={open}>
			<summary>{title}</summary>
			{s.input && <pre aria-label="Input">{s.input}</pre>}
			{s.output && <pre aria-label="Output" className="output">{s.output}</pre>}
		</details>
	)
}
