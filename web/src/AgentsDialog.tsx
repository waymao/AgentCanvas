import { type AccessKeyView, type AgentServerView, CLI_NAMES, type Cli, type FoundSession, type Level, type Member, type SessionView } from '@ai-board/shared'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { Act } from './Cards.tsx'
import { SessionHint } from './Composer.tsx'
import { when } from './ThreadPanel.tsx'
import { useAction } from './useAction.ts'

const LEVELS: Record<Level, string> = { discuss: 'Discuss: board only, no files', read: 'Read: can read the folder', work: 'Work: can change files and run experiments' }
type View = { at: 'home' } | { at: 'connect' } | { at: 'terminal' } | { at: 'add'; server: AgentServerView } | { at: 'edit'; id: string }

/** Agent servers and the sessions people talk to. */
export function AgentsDialog({ onClose }: { onClose(): void }) {
	const { agents, me, threads, inspect } = useBoard()
	const doing = (sessionId: string) => [...threads.byId.values()].flatMap((t) => t.runs).find((r) => r.sessionId === sessionId && r.state === 'running')?.progress.at(-1)
	const dialog = useRef<HTMLDialogElement>(null)
	const [view, setView] = useState<View>({ at: 'home' })
	useEffect(() => { dialog.current?.showModal() }, [])
	const session = view.at === 'edit' ? agents.sessions.find((s) => s.id === view.id) : undefined
	return (
		<dialog ref={dialog} className="wide" aria-label="Agents" onClose={onClose} onKeyDown={(e) => e.stopPropagation()}>
			<h2>{view.at !== 'home' && <button className="quiet" onClick={() => setView({ at: 'home' })}>‹</button>} {view.at === 'connect' ? 'Connect an agent server' : view.at === 'terminal' ? 'Use the board from your terminal' : view.at === 'add' ? `Add a session from ${view.server.name}` : session ? `@${session.name}` : 'Agents'}</h2>
			{view.at === 'connect' && <Connect />}
			{view.at === 'terminal' && <Terminal />}
			{/* Its folders can arrive after the form was opened. */}
			{view.at === 'add' && <AddSession server={agents.servers.find((x) => x.id === view.server.id) ?? view.server} onAdded={() => setView({ at: 'home' })} />}
			{session && <EditSession key={session.id} session={session} onGone={() => setView({ at: 'home' })} />}
			{view.at === 'home' && (
				<>
					{agents.servers.length === 0 && <p>An agent server is a small program on your machine that runs Codex, agy or Claude Code for the board.</p>}
					{agents.servers.map((server) => (
						<section key={server.id}>
							<div className="row between">
								<h3><span className={server.online ? 'light on' : 'light'} /> {server.name} <span className="muted">{CLI_NAMES[server.cli]}{server.version && ` · ${server.version}`} · {server.online ? 'connected' : 'offline'}</span></h3>
								{server.ownerId === me.id && <button className="quiet" onClick={() => setView({ at: 'add', server })}>Add session</button>}
							</div>
							{server.online && server.outdated && <p className="error">It runs an older version than the board, so new features are missing. {server.ownerId === me.id ? 'Restart pnpm agent start in its terminal.' : 'Its owner has to restart it.'}</p>}
							{server.problem && <p className="error">{server.problem}</p>}
							<ul className="sessions">
								{agents.sessions.filter((s) => s.serverId === server.id).map((s) => (
									<li key={s.id}>
										<span className="dot square" style={{ background: s.color }} /> <strong>@{s.name}</strong> <SessionHint session={s} />
										<span className="row">
											{s.ownerId !== me.id && <span className="muted">{s.ownerName}’s</span>}
											<button className="quiet" aria-label={`Activity of ${s.name}`} onClick={() => inspect(s.id)}>{s.state === 'running' && <span className="pulse" />} Activity</button>
											{s.ownerId === me.id && <button className="quiet" onClick={() => setView({ at: 'edit', id: s.id })}>Settings</button>}
										</span>
										{s.state === 'running' && doing(s.id) && <span className="muted doing">{doing(s.id)}</span>}
									</li>
								))}
							</ul>
							{server.ownerId === me.id && !agents.sessions.some((s) => s.serverId === server.id) && <Act onAct={() => api.removeServer(server.id)}>Remove this server</Act>}
						</section>
					))}
				</>
			)}
			<footer>
				<span className="row">
					{view.at === 'home' && <button className="primary" onClick={() => setView({ at: 'connect' })}>Connect an agent server</button>}
					{view.at === 'home' && <button className="quiet" onClick={() => setView({ at: 'terminal' })}>Use from a terminal</button>}
					{view.at === 'home' && me.role === 'owner' && agents.sessions.length > 0 && <Act onAct={api.stopAll}>Stop all agents</Act>}
				</span>
				<button className="quiet" onClick={() => dialog.current?.close()}>Close</button>
			</footer>
		</dialog>
	)
}

/** Keys for the person's own Claude Code or Codex, which then reach the board over MCP. */
function Terminal() {
	const [keys, setKeys] = useState<AccessKeyView[] | null>(null)
	const [name, setName] = useState('my-claude')
	const [made, setMade] = useState<{ name: string; token: string } | null>(null)
	const { busy, error, run } = useAction()
	const load = () => api.keys().then(setKeys)
	useEffect(() => void run(load), [])
	const submit = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => {
			const { token } = await api.addKey(name)
			setMade({ name, token })
			await load()
		})
	}
	const url = `${location.origin}/mcp`
	return (
		<>
			{made ? (
				<section>
					<p>Run this once in a terminal, then start Claude Code:</p>
					<pre aria-label="Claude Code command">{`claude mcp add --transport http --scope user ai-board ${url} --header "Authorization: Bearer ${made.token}"`}</pre>
					<details>
						<summary className="muted">For Codex instead</summary>
						<pre>{`export AI_BOARD_KEY=${made.token}\ncodex mcp add ai-board --url ${url} --bearer-token-env-var AI_BOARD_KEY`}</pre>
						<p className="muted">AI_BOARD_KEY has to be set whenever you start Codex.</p>
					</details>
					<p className="muted">The key is shown only once. Whoever has it can read and change every board that you can open.</p>
					<button type="button" className="quiet" onClick={() => setMade(null)}>Done</button>
				</section>
			) : (
				<form className="stack" onSubmit={submit}>
					<p>Lets Claude Code, Codex or another MCP program in your terminal read and change your boards, pages and comments. Its work appears under the name you choose here.</p>
					<label>Name<input value={name} maxLength={40} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} required /></label>
					<button className="primary" disabled={busy}>Make a key</button>
				</form>
			)}
			{error && <p className="error" role="alert">{error}</p>}
			{!!keys?.length && (
				<section>
					<h3>Your keys</h3>
					<ul className="sessions">
						{keys.map((k) => (
							<li key={k.id}><strong>{k.name}</strong> <span className="muted">{k.usedAt ? `used ${when(k.usedAt)}` : 'not used yet'}</span>
								<span className="row"><Act label={`Remove ${k.name}`} onAct={async () => { await api.removeKey(k.id); await load() }}>Remove</Act></span></li>
						))}
					</ul>
				</section>
			)}
		</>
	)
}

function Connect() {
	const { agents } = useBoard()
	const [cli, setCli] = useState<Cli>('codex')
	const [name, setName] = useState('codex')
	const [made, setMade] = useState<{ id: string; token: string } | null>(null)
	const { busy, error, run } = useAction()
	const submit = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => setMade(await api.addServer(name, cli)))
	}
	if (made) {
		const online = agents.servers.find((s) => s.id === made.id)?.online
		return (
			<section>
				<p>Run these on the machine with {CLI_NAMES[cli]}, in the ai_board folder:</p>
				<pre>{`pnpm agent connect ${name} ${cli} ${location.origin} ${made.token}\npnpm agent start`}</pre>
				<p className="muted">One <code>pnpm agent start</code> runs all your agents. If it is already running, you only need the first line. The first start tests the sandbox with a few short model calls, which takes about a minute. This key is shown only once.</p>
				<p role="status">{online ? '✓ Connected. Go back to add a session.' : 'Waiting for it to connect…'}</p>
			</section>
		)
	}
	return (
		<form className="stack" onSubmit={submit}>
			<label>Program<select value={cli} onChange={(e) => { setCli(e.target.value as Cli); setName(e.target.value) }}>{(['codex', 'agy', 'claude'] as const).map((c) => <option key={c} value={c}>{CLI_NAMES[c]}</option>)}</select></label>
			<label>Name<input value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} required /></label>
			{error && <p className="error" role="alert">{error}</p>}
			<button className="primary" disabled={busy}>Continue</button>
		</form>
	)
}

function FolderAndAccess({ server, level, workspace, onChange }: { server: AgentServerView; level: Level; workspace: string | null; onChange(level: Level, workspace: string | null): void }) {
	const only = server.workspaces.length === 1 ? server.workspaces[0]!.name : null
	useEffect(() => {
		if (level !== 'discuss' && !workspace && only) onChange(level, only)
	}, [level, workspace, only, onChange])
	return (
		<>
			<label>Access<select value={level} onChange={(e) => onChange(e.target.value as Level, workspace)}>{Object.entries(LEVELS).map(([l, text]) => <option key={l} value={l}>{text}</option>)}</select></label>
			{level !== 'discuss' && (server.workspaces.length ? (
				<label>Folder<select value={workspace ?? ''} onChange={(e) => onChange(level, e.target.value || null)}><option value="">Choose…</option>{server.workspaces.map((w) => <option key={w.name} value={w.name}>{w.name}{w.git ? ' (Git)' : ''}{w.gpu ? ' (GPU)' : ''}</option>)}</select></label>
			) : <p className="muted">No folders are registered yet. Add one to ~/.config/ai-board/agents.toml and restart the agent server. The README shows how.</p>)}
		</>
	)
}

function AddSession({ server, onAdded }: { server: AgentServerView; onAdded(): void }) {
	const { agents, me } = useBoard()
	const [kind, setKind] = useState<'new' | 'existing' | 'copy'>('new')
	const [name, setName] = useState('')
	const [level, setLevel] = useState<Level>('discuss')
	const [workspace, setWorkspace] = useState<string | null>(null)
	const [instructions, setInstructions] = useState('')
	const [found, setFound] = useState<FoundSession[] | null>(null)
	const [query, setQuery] = useState('')
	const [existing, setExisting] = useState<FoundSession | null>(null)
	const [copyOf, setCopyOf] = useState('')
	const { busy, error, run } = useAction()
	const search = useAction()
	const copyable = agents.sessions.filter((s) => s.serverId === server.id && s.ownerId === me.id && s.hasMemory)
	const choose = (f: FoundSession) => {
		setExisting(f)
		// It continues in the folder it was started in, if the board may use that one.
		setWorkspace(f.workspace ?? null)
		setLevel(!f.workspace ? 'discuss' : level === 'discuss' ? 'read' : level)
	}
	const look = () => void search.run(async () => setFound(await api.findSessions(server.id, query)))
	const submit = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => {
			await api.addSession({
				serverId: server.id, name, level, workspace, instructions,
				existing: kind === 'existing' && existing ? { id: existing.id, folder: existing.folder } : undefined, copyOf: kind === 'copy' ? copyOf : undefined,
			})
			onAdded()
		})
	}
	const ready = name && (kind === 'new' || (kind === 'existing' ? existing : copyOf)) && (level === 'discuss' || workspace)
	return (
		<form className="stack" onSubmit={submit}>
			<div className="tabs">
				<button type="button" aria-pressed={kind === 'new'} onClick={() => setKind('new')}>New</button>
				<button type="button" aria-pressed={kind === 'existing'} onClick={() => { setKind('existing'); if (!found) look() }}>Existing</button>
				{server.cli !== 'agy' && copyable.length > 0 && <button type="button" aria-pressed={kind === 'copy'} onClick={() => setKind('copy')}>Copy</button>}
			</div>
			{kind === 'existing' && (
				<>
					<div className="row"><input aria-label="Search sessions" placeholder="Search by title or folder" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); look() } }} /><button type="button" className="quiet" disabled={search.busy} onClick={look}>Search</button></div>
					{search.busy && <p className="muted">Asking {server.name}…</p>}
					{search.error && <p className="error" role="alert">{search.error}</p>}
					<ul className="found">
						{found?.map((f) => (
							<li key={f.id}><label className="check"><input type="radio" name="existing" checked={existing?.id === f.id} onChange={() => choose(f)} /><span>{f.title}<br /><span className="muted">{f.folder ?? 'no folder'} · {when(f.updatedAt)}{f.active && ' · open in a terminal'}</span></span></label></li>
						))}
						{found?.length === 0 && <li className="muted">No other sessions found.</li>}
					</ul>
					{existing?.folder && !existing.workspace && <p className="muted">Its folder is not registered, so it can only talk. To let it read or work there, add {existing.folder} to ~/.config/ai-board/agents.toml and restart the agent server.</p>}
					{existing && <p className="muted">People you share this with can ask about its earlier work.{existing.active && ' It is open in a terminal: close it there first, or both may write to the same conversation.'}</p>}
				</>
			)}
			{kind === 'copy' && <label>Copy the memory of<select value={copyOf} onChange={(e) => setCopyOf(e.target.value)}><option value="">Choose…</option>{copyable.map((s) => <option key={s.id} value={s.id}>@{s.name}</option>)}</select></label>}
			<label>Name on the board<input value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="lr-sweep" required /></label>
			<FolderAndAccess server={server} level={level} workspace={workspace} onChange={(l, w) => { setLevel(l); setWorkspace(w) }} />
			<label>Standing instructions (optional)<textarea rows={2} value={instructions} onChange={(e) => setInstructions(e.target.value)} /></label>
			{error && <p className="error" role="alert">{error}</p>}
			<button className="primary" disabled={busy || !ready}>Add session</button>
		</form>
	)
}

function EditSession({ session: s, onGone }: { session: SessionView; onGone(): void }) {
	const { agents, me } = useBoard()
	const server = agents.servers.find((x) => x.id === s.serverId)
	const [form, setForm] = useState({ name: s.name, level: s.level, workspace: s.workspace, model: s.model ?? '', instructions: s.instructions, shared: s.shared, grants: s.grants })
	const [people, setPeople] = useState<Member[]>([])
	const [saved, setSaved] = useState(false)
	const { busy, error, run } = useAction()
	const set = (change: Partial<typeof form>) => { setForm({ ...form, ...change }); setSaved(false) }
	useEffect(() => { api.members().then((m) => setPeople(m.filter((x) => x.kind === 'person' && x.id !== me.id)), () => {}) }, [me.id])
	const submit = (e: FormEvent) => {
		e.preventDefault()
		void run(async () => {
			await api.updateSession(s.id, { ...form, model: form.model || null })
			setSaved(true)
		})
	}
	return (
		<form className="stack" onSubmit={submit}>
			<label>Name<input value={form.name} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })} /></label>
			{server && <FolderAndAccess server={server} level={form.level} workspace={form.workspace} onChange={(level, workspace) => set({ level, workspace })} />}
			<label>Model (optional)<input value={form.model} onChange={(e) => set({ model: e.target.value })} placeholder="the CLI’s default" /></label>
			<label>Standing instructions<textarea rows={2} value={form.instructions} onChange={(e) => set({ instructions: e.target.value })} /></label>
			<fieldset>
				<legend>Who may use it</legend>
				<label className="check"><input type="checkbox" checked={form.shared} onChange={(e) => set({ shared: e.target.checked })} /> Everyone may discuss with it</label>
				{people.map((p) => (
					<label key={p.id} className="grant">{p.name}
						<select value={form.grants.find((g) => g.memberId === p.id)?.level ?? ''} onChange={(e) => set({ grants: [...form.grants.filter((g) => g.memberId !== p.id), ...(e.target.value ? [{ memberId: p.id, level: e.target.value as Level }] : [])] })}>
							<option value="">{form.shared ? 'like everyone' : 'no access'}</option>
							<option value="discuss">discuss</option><option value="read">read</option><option value="work">work, if you approve each request</option>
						</select>
					</label>
				))}
				<p className="muted">Subscription plans of these CLIs are meant for your own use. Check your provider’s terms, or use an API key, before others use it.</p>
			</fieldset>
			{error && <p className="error" role="alert">{error}</p>}
			<div className="row"><button className="primary" disabled={busy || (form.level !== 'discuss' && !form.workspace)}>{saved ? 'Saved' : 'Save'}</button>
				<Act onAct={() => api.updateSession(s.id, { paused: !s.paused })}>{s.paused ? 'Resume' : 'Pause'}</Act>
				{s.hasMemory && <Act onAct={() => api.updateSession(s.id, { forget: true })}>Start over without memory</Act>}
				<Act onAct={async () => { await api.removeSession(s.id); onGone() }}>Remove from board</Act></div>
			<p className="muted">Removing or starting over never deletes the session on your machine.</p>
		</form>
	)
}
