import { randomUUID } from 'node:crypto'
import { isTool, type ItemEdit, type Member, TOOLS, type ToolArgs, type ToolName, type ToolResult } from '@ai-board/shared'
import type { TLShape } from '@tldraw/tlschema'
import { z } from 'zod'
import { Canvas, type ItemChange, type Picture, ToolError } from './canvas.ts'
import { all, exec, one } from './db.ts'
import { HttpError } from './errors.ts'
import { textOf } from './geometry.ts'
import { filesIn } from './prompt.ts'
import type { Renderer } from './render.ts'
import type { RunRow, Runs } from './runs.ts'

const MAX_CHANGES = 100

/** Carries out the tool calls of agents, within the rights of the person who asked. */
export class ToolCalls {
	private readonly runs: Runs
	private readonly renderer: Renderer
	private readonly now = new Map<string, Promise<ToolResult>>()

	constructor(runs: Runs, renderer: Renderer) {
		this.runs = runs
		this.renderer = renderer
	}

	/** Answers a call. The same call id always gets the same answer and never acts twice. */
	async call(serverId: string, runId: string, name: string, callId: string, args: unknown): Promise<ToolResult> {
		const { db } = this.runs
		const run = this.runs.active(serverId, runId)
		const before = one<{ result: string }>(db, 'SELECT result FROM run_calls WHERE run_id = ? AND call_id = ?', runId, callId)
		if (before) return JSON.parse(before.result)
		const key = `${runId}/${callId}`
		const going = this.now.get(key)
		if (going) return going
		const work = this.run(run, name, args)
			.then((result) => {
				// Pictures and lists can simply be read again.
				if (isTool(name) && TOOLS[name].writes) exec(db, 'INSERT INTO run_calls (run_id, call_id, result) VALUES (?, ?, ?)', runId, callId, JSON.stringify(result))
				return result
			})
			.finally(() => this.now.delete(key))
		this.now.set(key, work)
		return work
	}

	private async run(run: RunRow, name: string, raw: unknown): Promise<ToolResult> {
		if (!isTool(name) || !this.runs.toolsFor(run).includes(name)) return { text: `The tool ${name} is not available in this turn.`, error: true }
		const parsed = TOOLS[name].args.safeParse(raw ?? {})
		if (!parsed.success) {
			const { $schema: _, ...schema } = z.toJSONSchema(TOOLS[name].args, { io: 'input' })
			return { text: `Wrong arguments. ${z.prettifyError(parsed.error)}\nExpected: ${JSON.stringify(schema)}`, error: true }
		}
		if (TOOLS[name].writes) exec(this.runs.db, 'UPDATE runs SET wrote = 1 WHERE id = ?', run.id)
		try {
			const result = await (this[name] as (run: RunRow, args: unknown) => ToolResult | Promise<ToolResult>)(run, parsed.data)
			if (TOOLS[name].writes) this.runs.changed(run.thread_id, run.session_id, `tool.${name}`)
			return result
		} catch (e) {
			if (e instanceof ToolError || (e instanceof HttpError && e.statusCode < 500)) return { text: e.message, error: true }
			console.error(`Tool ${name} failed`, e)
			return { text: 'The board could not do this because of an internal error.', error: true }
		}
	}

	private board = (run: { thread_id: string }) => this.runs.boardOf(run.thread_id)

	// --- reading

	private read_board = (run: RunRow, a: ToolArgs<'read_board'>): ToolResult => {
		const canvas = new Canvas(this.board(run))
		const selected = canvas.closure(this.selection(run))
		let shapes: TLShape[]
		if (a.ids) shapes = a.ids.flatMap((id) => canvas.shape(id) ?? [])
		else if (a.area === 'all' || a.search || !selected.size) shapes = canvas.shapes()
		else {
			const [first] = selected
			const nearby = canvas.around(canvas.boundsOf([...selected])!, canvas.pageOf(first!)!)
			shapes = [...[...selected].map((id) => canvas.shape(id)!), ...nearby.filter((s) => !selected.has(s.id))]
		}
		if (a.search) shapes = shapes.filter((s) => textOf(s).toLowerCase().includes(a.search!.toLowerCase()))
		const names = this.runs.names()
		const lines = shapes.slice(0, 250).map((s) => canvas.describe(s, names))
		const more = shapes.length > 250 ? `\n(${shapes.length - 250} more. Narrow it down with search or ids.)` : ''
		return { text: lines.length ? lines.join('\n') + more : 'Nothing found.' }
	}

	private view_board = async (run: RunRow, a: ToolArgs<'view_board'>): Promise<ToolResult> => {
		const canvas = new Canvas(this.board(run))
		let ids = a.all ? [] : (a.ids ?? this.selection(run)).filter((id) => canvas.shape(id))
		if (!ids.length) ids = canvas.shapes().filter((s) => !canvas.shape(s.parentId)).map((s) => s.id)
		// A picture shows one canvas page.
		const page = ids[0] && canvas.pageOf(ids[0])
		ids = ids.filter((id) => canvas.pageOf(id) === page)
		if (!ids.length) return { text: 'The board is empty.' }
		const b = canvas.boundsOf(ids)!
		try {
			const image = await this.renderer.picture(canvas.all(), ids)
			return { image, text: `Shows x ${Math.round(b.x)} to ${Math.round(b.x + b.w)}, y ${Math.round(b.y)} to ${Math.round(b.y + b.h)} on the board.` }
		} catch (e) {
			console.error('Could not make a picture of the board:', e)
			return { text: 'Pictures are not available right now. Use read_board.', error: true }
		}
	}

	private read_thread = (run: RunRow): ToolResult => ({
		text: this.runs.comments(run.thread_id, 0, Number.MAX_SAFE_INTEGER).map((c) => `### ${c.author}${c.isAgent ? ' (AI agent)' : ''}\n${c.body}${filesIn(c)}`).join('\n\n'),
	})

	private read_page = async (run: RunRow, a: ToolArgs<'read_page'>): Promise<ToolResult> => {
		if (!a.path) {
			const pages = await this.board(run).pages.list()
			return { text: pages.map((p) => `${p.path} - ${p.title}`).join('\n') || 'There are no pages yet.' }
		}
		const page = await this.board(run).pages.read(a.path)
		if (!page) throw new ToolError(`There is no page ${a.path}.`)
		return { text: `v: ${page.version}\n---\n${page.text}` }
	}

	// --- changing the board

	private add_items = (run: RunRow, a: ToolArgs<'add_items'>): ToolResult => {
		this.checkBudget(run, a.items.length)
		const canvas = new Canvas(this.board(run))
		const { changes, created } = canvas.add(a.items, run.session_id, this.selection(run), (file) => this.picture(run, file))
		this.recordItems(run, changes)
		return { text: `Added:\n${created.map((c) => JSON.stringify(c)).join('\n')}` }
	}

	private edit_items = (run: RunRow, a: ToolArgs<'edit_items'>): ToolResult => {
		this.checkBudget(run, a.edits.length)
		const lines: string[] = []
		let failed = false
		for (const edit of a.edits) {
			try {
				lines.push(this.editItem(run, edit, a.reason ?? ''))
			} catch (e) {
				if (!(e instanceof ToolError)) throw e
				failed = true
				lines.push(`Not changed: ${e.message}`)
			}
		}
		return { text: lines.join('\n'), error: failed || undefined }
	}

	private editItem(run: RunRow, edit: ItemEdit, reason: string) {
		const canvas = new Canvas(this.board(run))
		const shape = canvas.shape(edit.id)
		if (!shape) throw new ToolError(`There is no item ${edit.id}. It may have been deleted.`)
		if (run.suggest_only || !this.mayEdit(run, canvas, shape)) {
			if (canvas.versionOf(edit.id) !== edit.v) throw new ToolError(`${edit.id} changed since you read it. Read it again.`)
			const { id: _, v: __, ...rest } = edit
			this.suggest(run, 'item', edit.id, textOf(shape), edit.text ?? textOf(shape), reason, Object.keys(rest).some((k) => k !== 'text') ? rest : null)
			return `${edit.id}: suggested. A person will accept or reject it.`
		}
		const typing = this.board(run).beingEdited(edit.delete ? canvas.geometry.within(edit.id) : [edit.id])
		if (typing) throw new ToolError(`${typing} is typing in ${edit.id} right now. Leave it for now, or suggest the change with suggest_edit.`)
		this.recordItems(run, canvas.edit(edit, run.session_id))
		return edit.delete ? `${edit.id}: deleted.` : `${edit.id}: changed. Its v is now ${new Canvas(this.board(run)).versionOf(edit.id)}.`
	}

	private mayEdit(run: RunRow, canvas: Canvas, shape: TLShape) {
		return shape.meta.createdBy === run.session_id || canvas.closure(this.selection(run)).has(shape.id)
	}
	private selection(run: RunRow): string[] {
		return JSON.parse(this.runs.threads.row(run.thread_id).shape_ids)
	}

	private picture(run: RunRow, file: string): Picture {
		const f = one<Picture>(this.runs.db, 'SELECT id, name, type, size, coalesce(w, 400) AS w, coalesce(h, 300) AS h FROM files WHERE id = ? AND run_id = ?', file, run.id)
		if (!f) throw new ToolError(`There is no file ${file}. Attach it first with attach_file.`)
		if (!f.type.startsWith('image/')) throw new ToolError(`${f.name} is not an image.`)
		return f
	}

	private checkBudget(run: RunRow, more: number) {
		const { n } = one<{ n: number }>(this.runs.db, "SELECT count(*) AS n FROM changes WHERE run_id = ? AND target LIKE 'shape:%'", run.id)!
		if (n + more > MAX_CHANGES) throw new ToolError(`One turn can change at most ${MAX_CHANGES} items, and you have changed ${n}.`)
	}

	private recordItems(run: { id: string }, changes: ItemChange[]) {
		for (const c of changes) this.record(run, 'item', c.id, c.before && JSON.stringify(c.before), c.after && JSON.stringify(c.after))
	}
	/** Remembers the first and the latest state, so Undo goes back to before the turn. */
	private record(run: { id: string }, kind: 'item' | 'page', target: string, before: string | null, after: string | null) {
		exec(this.runs.db, `INSERT INTO changes (run_id, kind, target, before, after) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (run_id, kind, target) DO UPDATE SET after = excluded.after`, run.id, kind, target, before, after)
	}

	// --- pages

	private write_page = async (run: RunRow, a: ToolArgs<'write_page'>): Promise<ToolResult> => {
		let created = false
		const { before, after } = await this.board(run).pages.change(a.path, this.author(run), `Write ${a.path}`, (current) => {
			created = !current
			if (current) {
				if (run.suggest_only || !this.mayEditPage(run, a.path)) throw new ToolError(`${a.path} exists and you may not replace it. Use suggest_edit, or choose another path.`)
				if (a.v !== current.version) throw new ToolError(`${a.path} already exists${a.v ? ' and changed since you read it' : ''}. Read it, then pass its v, or choose another path.`)
			}
			return a.text
		})
		this.record(run, 'page', a.path, before, after)
		if (created) exec(this.runs.db, 'INSERT INTO board_pages (board_id, path, created_by) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET created_by = excluded.created_by', this.board(run).id, a.path, run.session_id)
		let linked = ''
		if (created || a.attach_to) {
			const canvas = new Canvas(this.board(run))
			const item = canvas.shape(a.attach_to ?? this.selection(run)[0] ?? '')
			if (item && this.mayEdit(run, canvas, item) && (a.attach_to || !item.meta.page)) {
				this.recordItems(run, canvas.link(item.id, a.path))
				linked = ` and linked from ${item.id}`
			}
		}
		return { text: `Saved ${a.path}${linked}.` }
	}

	private edit_page = async (run: RunRow, a: ToolArgs<'edit_page'>): Promise<ToolResult> => {
		if (run.suggest_only || !this.mayEditPage(run, a.path)) {
			const page = await this.board(run).pages.read(a.path)
			if (!page) throw new ToolError(`There is no page ${a.path}.`)
			for (const e of a.edits) replaceOnce(page.text, e.old_text, e.new_text)
			for (const e of a.edits) this.suggest(run, 'page', a.path, e.old_text, e.new_text, a.reason ?? '')
			return { text: `Suggested ${a.edits.length} change(s). A person will accept or reject them.` }
		}
		const { before, after } = await this.board(run).pages.change(a.path, this.author(run), a.reason || `Edit ${a.path}`, (current) => {
			if (!current) throw new ToolError(`There is no page ${a.path}.`)
			return a.edits.reduce((text, e) => replaceOnce(text, e.old_text, e.new_text), current.text)
		})
		this.record(run, 'page', a.path, before, after)
		return { text: `Changed ${a.path}.` }
	}

	private suggest_edit = async (run: RunRow, a: ToolArgs<'suggest_edit'>): Promise<ToolResult> => {
		if (a.path) {
			const page = await this.board(run).pages.read(a.path)
			if (!page) throw new ToolError(`There is no page ${a.path}.`)
			if (!a.old_text) throw new ToolError('For a page, old_text is needed.')
			replaceOnce(page.text, a.old_text, a.new_text)
			this.suggest(run, 'page', a.path, a.old_text, a.new_text, a.reason)
		} else {
			const shape = a.id && new Canvas(this.board(run)).shape(a.id)
			if (!shape) throw new ToolError('Give the id of an item, or the path of a page.')
			this.suggest(run, 'item', shape.id, textOf(shape), a.new_text, a.reason)
		}
		return { text: 'Suggested. A person will accept or reject it.' }
	}

	private mayEditPage(run: RunRow, path: string) {
		if (this.runs.threads.row(run.thread_id).page_path === path) return true
		if (one<{ created_by: string }>(this.runs.db, 'SELECT created_by FROM board_pages WHERE board_id = ? AND path = ?', this.board(run).id, path)?.created_by === run.session_id) return true
		const canvas = new Canvas(this.board(run))
		return [...canvas.closure(this.selection(run))].some((id) => canvas.shape(id)!.meta.page === path)
	}
	private author = (run: RunRow) => ({ id: run.session_id, name: this.runs.names()(run.session_id) })

	private suggest(run: RunRow, kind: 'item' | 'page', target: string, oldText: string, newText: string, reason: string, edit: object | null = null) {
		exec(this.runs.db, 'INSERT INTO suggestions (id, thread_id, run_id, kind, target, old_text, new_text, edit, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
			randomUUID(), run.thread_id, run.id, kind, target, oldText, newText, edit && JSON.stringify(edit), reason, Date.now())
	}

	/** A person accepts or rejects a suggestion. It never overwrites text that changed in the meantime. */
	async decide(member: Member, id: string, accept: boolean) {
		const { db } = this.runs
		type Row = { thread_id: string; run_id: string; kind: 'item' | 'page'; target: string; old_text: string; new_text: string; edit: string | null }
		// Taking it first means two people pressing Accept apply it once.
		const s = one<Row>(db, "UPDATE suggestions SET state = ? WHERE id = ? AND state = 'open' RETURNING *", accept ? 'accepted' : 'rejected', id)
		if (!s) throw new HttpError(409, 'This suggestion was already decided.')
		if (accept && !(await this.apply(member, s))) exec(db, "UPDATE suggestions SET state = 'outdated' WHERE id = ?", id)
		this.runs.changed(s.thread_id, member.id, `suggestion.${accept ? 'accepted' : 'rejected'}`)
	}

	private async apply(member: Member, s: { run_id: string; thread_id: string; kind: string; target: string; old_text: string; new_text: string; edit: string | null }) {
		const run = { id: s.run_id, thread_id: s.thread_id }
		if (s.kind === 'item') {
			const canvas = new Canvas(this.board(run))
			const shape = canvas.shape(s.target)
			if (!shape || textOf(shape) !== s.old_text) return false
			const edit = s.edit ? JSON.parse(s.edit) : { text: s.new_text }
			this.recordItems(run, canvas.edit({ ...edit, id: s.target, v: canvas.versionOf(s.target)! }, null))
			return true
		}
		try {
			const { before, after } = await this.board(run).pages.change(s.target, member, 'Accept a suggestion', (current) => {
				if (!current) throw new ToolError('gone')
				return replaceOnce(current.text, s.old_text, s.new_text)
			})
			this.record(run, 'page', s.target, before, after)
			return true
		} catch (e) {
			if (e instanceof ToolError) return false
			throw e
		}
	}

	// --- talking

	private reply = (run: RunRow, a: ToolArgs<'reply'>): ToolResult => {
		this.runs.threads.addComment(run.thread_id, { authorId: run.session_id, runId: run.id, body: a.markdown })
		this.runs.handOff(run, a.markdown)
		return { text: 'Posted. You are finished unless you have more to do.' }
	}
	private ask = (run: RunRow, a: ToolArgs<'ask'>): ToolResult => {
		this.runs.threads.addComment(run.thread_id, { authorId: run.session_id, runId: run.id, body: a.markdown, kind: 'question' })
		return { text: 'Asked. Stop now. The answer starts your next turn.' }
	}
	private submit_position = (run: RunRow, a: ToolArgs<'submit_position'>): ToolResult => {
		exec(this.runs.db, 'UPDATE debate_turns SET answer = ?, confidence = ?, new_point = ? WHERE run_id = ?', a.markdown, Math.round(a.confidence), Number(a.new_point), run.id)
		return { text: 'Recorded. Stop now.' }
	}

	/** Files are uploaded by the agent server, which then answers this call itself. */
	private attach_file = (): ToolResult => ({ text: 'The agent server could not read that file.', error: true })

	/** Likewise: only the agent server can put a file or a folder where the agent can use it. */
	private open_file = (): ToolResult => ({ text: 'The agent server could not open that file. It may need a restart.', error: true })
	private share_folder = (): ToolResult => ({ text: 'The agent server could not share your folder. It may need a restart.', error: true })

	private monitor = (run: RunRow, a: ToolArgs<'monitor'>): ToolResult => {
		const until = this.runs.monitors.start(run, a)
		return { text: `You will be woken every ${a.every_minutes} minutes, until ${until.toISOString().slice(0, 16)}Z at the latest. Do not wait for it. Say in your reply what you watch and how often.` }
	}
	private stop_monitoring = (run: RunRow): ToolResult => {
		if (!this.runs.monitors.end(run)) throw new ToolError('You are not monitoring anything in this thread.')
		return { text: 'Stopped. Say in your reply how it ended.' }
	}
	private nothing_new = (run: RunRow, a: ToolArgs<'nothing_new'>): ToolResult => {
		if (!this.runs.monitors.nothingNew(run, a.status)) throw new ToolError('This is no longer monitored. Call reply instead.')
		return { text: 'Noted. Stop now.' }
	}

	private start_job = (run: RunRow, a: ToolArgs<'start_job'>): ToolResult => {
		const session = this.runs.agents.row(run.session_id)
		const workspace = this.runs.agents.servers().find((s) => s.id === session.server_id)?.workspaces.find((w) => w.name === session.workspace)
		if (!workspace) throw new ToolError('Your folder is not available for jobs right now.')
		if (a.gpu && !workspace.gpu) throw new ToolError('Jobs in this folder may not use the GPU.')
		const active = all(this.runs.db, "SELECT 1 FROM jobs WHERE run_id = ?", run.id).length
		this.runs.checkDailyLimit(run.thread_id) // A result can lead to the next job, but not forever.
		if (active >= 10) throw new ToolError('One turn can start at most 10 jobs.')
		const id = randomUUID()
		const hours = Math.min(a.hours ?? workspace.maxHours, workspace.maxHours)
		exec(this.runs.db, "INSERT INTO jobs (id, thread_id, run_id, workspace, title, command, gpu, hours, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)",
			id, run.thread_id, run.id, workspace.name, a.title, a.command, Number(a.gpu ?? false), hours, Date.now())
		return {
			text: `Started job "${a.title}". It may run for up to ${hours} h. You will be woken when it ends, so do not wait for it.`,
			job: { id, agentName: session.name, threadId: run.thread_id, threadNumber: this.runs.threads.row(run.thread_id).number, workspace: workspace.name, command: a.command, gpu: a.gpu ?? false, hours },
		}
	}
}

export function replaceOnce(text: string, oldText: string, newText: string) {
	const at = text.indexOf(oldText)
	if (at < 0) throw new ToolError(`This passage is not in the page any more, so nothing was changed. Read the page again: ${JSON.stringify(oldText.slice(0, 120))}`)
	if (text.indexOf(oldText, at + 1) >= 0) throw new ToolError(`This passage appears more than once, so nothing was changed. Include more text around it: ${JSON.stringify(oldText.slice(0, 120))}`)
	return text.slice(0, at) + newText + text.slice(at + oldText.length)
}
export type { ToolName }
