import type { BranchInfo, DebateView, DiffView, JobView, MonitorView, RunView, SuggestionView, Thread } from '@ai-board/shared'
import { type ReactNode, useEffect, useState } from 'react'
import { api } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { useAction } from './useAction.ts'

/** A button for something that can fail. Shows the error next to it. */
export function Act({ children, className = 'quiet', label, title, onAct }: { children: ReactNode; className?: string; label?: string; title?: string; onAct(): Promise<unknown> }) {
	const { busy, error, run } = useAction()
	return (
		<>
			<button type="button" className={className} aria-label={label} title={title} disabled={busy} onClick={() => void run(onAct)}>{children}</button>
			{error && <span className="error" role="alert">{error}</span>}
		</>
	)
}

/** Redraws every second, for running clocks. */
export function useNow(active: boolean) {
	const [now, setNow] = useState(Date.now)
	useEffect(() => {
		if (!active) return
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [active])
	return now
}
export const duration = (ms: number) => {
	const s = Math.max(0, Math.round(ms / 1000))
	return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
}

export function RunCard({ run }: { run: RunView }) {
	const { me, agents, inspect } = useBoard()
	const now = useNow(run.state === 'running')
	const session = agents.sessions.find((s) => s.id === run.sessionId)
	const mine = session?.ownerId === me.id
	const stop = <Act onAct={() => api.run(run.id, 'stop')}>Stop</Act>
	const look = () => inspect(run.sessionId, run.id)
	const asked = run.via && ` · asked by @${run.via}`
	switch (run.state) {
		case 'approval':
			return (
				<div className="card attention">
					<p><strong>@{run.agentName}</strong> {mine ? 'needs your approval to change files and run commands for this request.' : `waits for ${session?.ownerName ?? 'its owner'} to approve this request.`}</p>
					<div className="row">
						{mine && <><Act className="primary" onAct={() => api.run(run.id, 'approve')}>Allow</Act><Act onAct={() => api.run(run.id, 'deny')}>Decline</Act></>}
						{!mine && stop}
					</div>
				</div>
			)
		case 'queued':
			return <div className="card"><p><strong>@{run.agentName}</strong> <span className="muted">{session?.state === 'offline' ? 'is offline. It starts when its agent server is back.' : 'starts soon'}{asked}</span></p><div className="row">{stop}</div></div>
		case 'running':
			return (
				<div className="card" aria-live="polite">
					<button type="button" className="watch" title="See what it is doing" onClick={look}>
						<span><span className="pulse" /> <strong>@{run.agentName}</strong> <span className="muted">{duration(now - (run.startedAt ?? now))}{asked}</span></span>
						<span className="muted clip">{run.progress.at(-1) ?? 'Thinking'}</span>
					</button>
					<div className="row"><button type="button" className="quiet" onClick={look}>Watch</button>{stop}</div>
				</div>
			)
		case 'failed':
		case 'interrupted':
		case 'cancelled':
			return (
				<div className={run.state === 'cancelled' ? 'card' : 'card attention'}>
					<p><strong>@{run.agentName}</strong> {run.state === 'cancelled' ? 'was stopped.' : run.state === 'failed' ? 'could not finish.' : 'was interrupted.'}</p>
					{run.error && <p className="muted pre">{run.error}</p>}
					<div className="row">{run.kind !== 'debate' && <Act onAct={() => api.run(run.id, 'retry')}>Retry</Act>}{run.startedAt && <button type="button" className="quiet" onClick={look}>See steps</button>}</div>
				</div>
			)
	}
	return null
}

/** What a finished turn changed, with Keep and Undo. */
export function ChangesBar({ run }: { run: RunView }) {
	const { show, openPage } = useBoard()
	const [result, setResult] = useState<string | null>(null)
	const { items, pages } = run.changed
	if (!items.length && !pages.length) return null
	if (run.review === 'undone') return <p className="muted changes">Changes undone. {result}</p>
	const parts = [items.length && `${items.length} ${items.length === 1 ? 'item' : 'items'}`, pages.length && `${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`].filter(Boolean)
	return (
		<div className="changes">
			<span className="muted">Changed {parts.join(' and ')}</span>
			{items.length > 0 && <button className="quiet" onClick={() => show(items)}>Show</button>}
			{pages.map((p) => <button key={p} className="quiet" onClick={() => openPage(p)}>{p}</button>)}
			{run.review === 'open' && run.state !== 'running' && (
				<>
					<Act onAct={() => api.run(run.id, 'keep')}>Keep</Act>
					<Act onAct={async () => {
						const { skipped = 0 } = await api.run(run.id, 'undo')
						setResult(skipped ? `${skipped} ${skipped === 1 ? 'was' : 'were'} left alone because somebody edited ${skipped === 1 ? 'it' : 'them'} since.` : null)
					}}>Undo</Act>
				</>
			)}
		</div>
	)
}

export function SuggestionCard({ suggestion: s }: { suggestion: SuggestionView }) {
	const { show, openPage } = useBoard()
	const { target } = s
	return (
		<div className="card">
			<p>
				<strong>@{s.agentName}</strong> suggests a change to{' '}
				{'page' in target ? <button className="link" onClick={() => openPage(target.page)}>{target.page}</button> : <button className="link" onClick={() => show([target.itemId])}>an item</button>}
			</p>
			{s.reason && <p className="muted">{s.reason}</p>}
			{s.action && <p>{s.action}</p>}
			{s.oldText !== s.newText && (
				<div className="change">
					{s.oldText && <del>{s.oldText}</del>}
					{s.newText && <ins>{s.newText}</ins>}
				</div>
			)}
			{s.state === 'open' ? (
				<div className="row">
					<Act className="primary" onAct={() => api.suggestion(s.id, 'accept')}>Accept</Act>
					<Act onAct={() => api.suggestion(s.id, 'reject')}>Reject</Act>
				</div>
			) : (
				<p className="muted">{{ accepted: 'Accepted', rejected: 'Rejected', outdated: 'Not applied, because the text changed since' }[s.state]}</p>
			)}
		</div>
	)
}

const JOB_STATE = { queued: 'waiting to start', running: 'running', done: 'finished', failed: 'failed', stopped: 'stopped', lost: 'lost, probably because the machine restarted' }
export function JobCard({ job }: { job: JobView }) {
	const active = job.state === 'queued' || job.state === 'running'
	const now = useNow(job.state === 'running')
	return (
		<div className={job.state === 'failed' || job.state === 'lost' ? 'card attention' : 'card'}>
			<p>{job.state === 'running' && <span className="pulse" />} <strong>{job.title}</strong> <span className="muted">{JOB_STATE[job.state]}{job.exitCode ? ` with code ${job.exitCode}` : ''}{job.startedAt && ` · ${duration((job.endedAt ?? now) - job.startedAt)}`}{job.gpu && ' · GPU'}</span></p>
			<details open={job.state === 'running'}>
				<summary className="muted">Command and log</summary>
				<pre>{job.command}</pre>
				{job.log && <pre className="log">{job.log.split('\n').slice(-60).join('\n')}</pre>}
			</details>
			{active && <div className="row"><Act onAct={() => api.stopJob(job.id)}>Stop</Act></div>}
		</div>
	)
}

const clock = (at: number) =>
	new Date(at).toLocaleString(undefined, { ...(new Date(at).toDateString() !== new Date().toDateString() && { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' })
const every = (minutes: number) => (minutes === 60 ? 'every hour' : minutes % 60 ? `every ${minutes} min` : `every ${minutes / 60} hours`)
export function MonitorCard({ threadId, monitor: m }: { threadId: string; monitor: MonitorView }) {
	const late = m.nextAt < Date.now()
	return (
		<div className="card">
			<p><strong>@{m.agentName}</strong> <span className="muted">monitors this {every(m.minutes)} · next check {late ? 'soon' : `at ${clock(m.nextAt)}`}</span></p>
			{m.lastAt && <p>{m.lastStatus} <span className="muted">· {clock(m.lastAt)}</span></p>}
			<details>
				<summary className="muted">What it watches</summary>
				<p>{m.note}</p>
				<p className="muted">Until {clock(m.until)} at the latest.</p>
			</details>
			<div className="row"><Act onAct={() => api.stopMonitoring(threadId, m.sessionId)}>Stop monitoring</Act></div>
		</div>
	)
}

export function DiffCard({ threadId, diff }: { threadId: string; diff: DiffView }) {
	const { me } = useBoard()
	return (
		<div className="card">
			<p>Code changes on <code>{diff.branch}</code> <span className="muted">in {diff.workspace}</span></p>
			<pre>{diff.stat}</pre>
			{diff.patch && <><details>
				<summary className="muted">Show changes</summary>
				<pre className="patch">{diff.patch.split('\n').map((l, i) => <span key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : undefined}>{l}{'\n'}</span>)}</pre>
			</details>
			{diff.merged?.map((m) => <p key={m.into}>✓ Merged into <code>{m.into}</code> <span className="muted">by {m.by} · {m.commit.slice(0, 7)}</span></p>)}
			{diff.ownerId === me.id
				? <Merge key={diff.commit} threadId={threadId} diff={diff} />
				: <p className="muted">The owner of the agent can merge them.</p>}</>}
		</div>
	)
}

/** Merges the agent's branch into one of the owner's branches. */
function Merge({ threadId, diff }: { threadId: string; diff: DiffView }) {
	const [branches, setBranches] = useState<BranchInfo[] | null>(null)
	const [into, setInto] = useState('')
	const { busy, error, run } = useAction()
	const load = async () => {
		const list = await api.branches(threadId)
		setBranches(list)
		const open = list.filter((b) => !b.merged)
		setInto((open.find((b) => b.current) ?? open[0])?.name ?? '')
	}
	if (!branches) return <div className="row"><Act className="primary" onAct={load}>Merge into a branch…</Act></div>
	return (
		<form className="merge" onSubmit={(e) => {
			e.preventDefault()
			void run(async () => {
				await api.merge(threadId, into, diff.commit ?? null)
				setBranches(null)
			})
		}}>
			<label>Merge into
				<select value={into} onChange={(e) => setInto(e.target.value)}>
					{!into && <option value="">No branch left</option>}
					{branches.map((b) => <option key={b.name} value={b.name} disabled={b.merged}>{b.name}{b.current ? ' (checked out)' : ''}{b.merged ? ' · already merged' : ''}</option>)}
				</select>
			</label>
			<div className="row">
				<button className="primary" disabled={busy || !into}>{busy ? 'Merging…' : 'Merge'}</button>
				<button type="button" className="quiet" onClick={() => setBranches(null)}>Cancel</button>
			</div>
			{error && <p className="error" role="alert">{error}</p>}
		</form>
	)
}

export function DebateCard({ debate: d }: { debate: DebateView }) {
	const over = d.state === 'done' || d.state === 'stopped'
	return (
		<div className="card">
			<p><strong>Debate</strong> <span className="muted">{d.participants.map((p) => `@${p.name}`).join(', ')}</span></p>
			<p className="muted">
				{d.state === 'done' ? 'Finished' : d.state === 'stopped' ? 'Stopped' : `${d.stageName}${d.state === 'paused' ? ' · paused after this round' : ''}`}
				{!over && d.waitingFor.length > 0 && ` · waiting for ${d.waitingFor.map((n) => `@${n}`).join(', ')}`}
			</p>
			{!over && (
				<div className="row">
					{d.state === 'paused' ? <Act onAct={() => api.debate(d.id, 'resume')}>Resume</Act> : <Act onAct={() => api.debate(d.id, 'pause')}>Pause</Act>}
					{d.stage <= d.rounds && <Act onAct={() => api.debate(d.id, 'skip')}>Go to final round</Act>}
					<Act onAct={() => api.debate(d.id, 'stop')}>Stop</Act>
				</div>
			)}
		</div>
	)
}

/** Short text for lists and badges. */
export const STATUS: Record<Thread['status'], string | null> = {
	open: null, approval: 'Needs approval', queued: 'Agent starts soon', running: 'Agent is working', waiting: 'Waits for your answer', experiment: 'Experiment running', reported: 'Agent answered', failed: 'Agent had a problem',
}
