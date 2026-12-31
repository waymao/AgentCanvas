import { Crepe, CrepeFeature } from '@milkdown/crepe'
import '@milkdown/crepe/theme/common/style.css'
import '@milkdown/crepe/theme/frame.css'
import { commandsCtx, editorViewCtx } from '@milkdown/kit/core'
import {
	clearTextInCurrentBlockCommand, liftListItemCommand, turnIntoTextCommand, wrapInBlockquoteCommand, wrapInBulletListCommand, wrapInHeadingCommand,
} from '@milkdown/kit/preset/commonmark'
import { lift } from '@milkdown/kit/prose/commands'
import type { Ctx } from '@milkdown/kit/ctx'
import { uploadConfig } from '@milkdown/kit/plugin/upload'
import type { Node } from '@milkdown/kit/prose/model'
import { redo, redoDepth, undo, undoDepth } from '@milkdown/kit/prose/history'
import { NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state'
import type { EditorView, NodeView, NodeViewConstructor } from '@milkdown/kit/prose/view'
import { $prose, getMarkdown, setMarkdown } from '@milkdown/kit/utils'
import { type Ref, useEffect, useImperativeHandle, useRef } from 'react'
import { api, messageOf, pictureUrl } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { isOutside, isVideo, resolve } from './Markdown.tsx'

export interface Selected {
	quote: string
	/** The whole blocks the quote was taken from. */
	context: string
}
export type Insert = 'photo' | 'video' | 'formula' | 'inline-formula'
export interface EditorHandle {
	selected(): Selected | null
	insert(what: Insert): void
	/** Only what was changed in this editor, never what others wrote meanwhile. */
	undo(): void
	redo(): void
}

interface Props {
	path: string
	text: string
	/** `from` is the text it was typed into, which can be older than the current one. */
	onChange(text: string, from: string): void
	/** Whether something is selected. */
	onSelect(selected: boolean): void
	/** The Comment and Ask agent buttons of the bar at a selection. */
	onAsk(selected: Selected, agent: boolean): void
	onProblem(message: string): void
	/** Whether there is something to undo or redo. */
	onHistory(can: { undo: boolean; redo: boolean }): void
	ref: Ref<EditorHandle>
}

/** A picture on another site would tell that site that you opened this page, and its address could carry text out. */
const blocked = (url: string) => {
	let host = 'another site'
	try {
		host = new URL(url, location.href).host || host
	} catch {
		// Not an address.
	}
	const text = `Picture on ${host} is not loaded`.replace(/[<>&"]/g, '')
	return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="420" height="44"><rect width="100%" height="100%" rx="6" fill="#f4f5f7"/><text x="14" y="27" font-family="sans-serif" font-size="13" fill="#6b6f76">${text}</text></svg>`)}`
}

const icon = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`
const ICONS = {
	photo: icon('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 3 3 4-5 5 6"/>'),
	video: icon('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/>'),
	formula: icon('<path d="M18 6V4H6l6 8-6 8h12v-2"/>'),
	list: icon('<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01" stroke-width="3"/>'),
	quote: icon('<path d="M5 5v14M10 8h10M10 12h10M10 16h6"/>'),
	comment: icon('<path d="M4 5h16v11H9l-5 4z"/>'),
	ask: icon('<path d="M12 3.5 13.9 9l5.6 2-5.6 2L12 18.500l-1.900-5.500-5.600-2 5.600-2zM19 16v4M17 18h4"/>'),
	heading: (level: number) => icon(`<path d="M4 6v12M12 6v12M4 12h8"/>${{ 1: '<path d="m16 10 3-2v10"/>', 2: '<path d="M16 10.500a2.200 2.200 0 1 1 4 1.500c-.8 1.500-4 3.500-4 6h4.500"/>', 3: '<path d="M16 8.500h4l-2.500 3.500a3 3 0 1 1-1.800 5.200"/>' }[level]}`),
}

/** Markdown has no videos, so a picture whose file is a video becomes a player, as in Obsidian. */
function videoView(src: (url: string) => string, node: Node, view: EditorView, getPos: () => number | undefined): NodeView {
	const dom = document.createElement('div')
	dom.className = 'page-video'
	dom.contentEditable = 'false'
	const url = node.attrs.src as string
	if (isOutside(url)) {
		const link = document.createElement('a')
		link.href = url
		link.textContent = `Video: ${url}`
		dom.append(link)
	} else {
		const video = document.createElement('video')
		Object.assign(video, { controls: true, preload: 'metadata', src: src(url) })
		video.setAttribute('aria-label', node.attrs.alt || 'Video')
		dom.append(video)
	}
	dom.addEventListener('pointerdown', () => {
		const at = getPos()
		if (at !== undefined) view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)))
	})
	return {
		dom,
		update: (next) => next.type === node.type && next.attrs.src === url,
		// The player keeps its own clicks and keys, except for deleting it.
		stopEvent: (e) => !(e instanceof KeyboardEvent && (e.key === 'Backspace' || e.key === 'Delete')) && !/^(drag|drop)/.test(e.type),
		ignoreMutation: () => true,
		selectNode: () => dom.classList.add('selected'),
		deselectNode: () => dom.classList.remove('selected'),
	}
}

/**
 * Markdown has no way to write a space at the end of a line or a new empty line, so taking over a text would
 * remove them right where somebody is typing. Returns a function that puts them back.
 */
function unwritten(view: EditorView) {
	const { selection, doc } = view.state
	const { $from } = selection
	const atEnd = selection.empty && $from.parent.isTextblock && $from.parentOffset === $from.parent.content.size
	const spaces = atEnd ? (/\s+$/.exec($from.parent.textContent)?.[0] ?? '') : ''
	const emptyLine = atEnd && $from.depth === 1 && $from.parent.content.size === 0 && doc.childCount > 1
	return () => {
		const { state } = view
		const at = state.selection.$from
		if (!at.parent.isTextblock) return
		if (spaces && !/\s$/.test(at.parent.textContent) && at.parentOffset === at.parent.content.size) {
			view.dispatch(state.tr.insertText(spaces).setMeta('addToHistory', false))
		} else if (emptyLine && at.parent.content.size > 0) {
			const place = at.parentOffset === 0 ? at.before(1) : at.after(1)
			const tr = state.tr.insert(place, state.schema.nodes.paragraph!.create())
			view.dispatch(tr.setSelection(TextSelection.create(tr.doc, place + 1)).setMeta('addToHistory', false))
		}
	}
}

/** Edits Markdown as formatted text. Passages that are not touched keep the exact text they have in the file. */
export default function PageEditor({ path, text, onChange, onSelect, onAsk, onProblem, onHistory, ref }: Props) {
	const { board, openPage } = useBoard()
	const root = useRef<HTMLDivElement>(null)
	const crepe = useRef<Crepe | null>(null)
	/** Part of the page, so that it lives as long as the file dialog is open. */
	const filePicker = useRef<HTMLInputElement>(null)
	/** The text this editor and the page agree on, and how the editor writes that same text. */
	const known = useRef({ text, written: text })
	const now = useRef({ text, onChange, onSelect, onAsk, onProblem, onHistory })
	now.current = { text, onChange, onSelect, onAsk, onProblem, onHistory }

	const selected = (): Selected | null => {
		const c = crepe.current
		if (!c) return null
		return c.editor.action((ctx) => {
			const { selection, doc } = ctx.get(editorViewCtx).state
			if (selection.empty) return null
			const { $from, $to } = selection
			const from = $from.depth ? $from.before(1) : $from.pos
			const to = $to.depth ? $to.after(1) : Math.min($to.pos, doc.content.size)
			return { quote: getMarkdown(selection)(ctx).trim().slice(0, 20_000), context: getMarkdown({ from, to })(ctx).trim().slice(0, 40_000) }
		})
	}

	const view = () => crepe.current!.editor.action((ctx) => ctx.get(editorViewCtx))
	const src = (url: string) => (url.startsWith('data:image/') ? url : isOutside(url) ? blocked(url) : pictureUrl(board.id, resolve(url, path)))
	const upload = async (file: File) => `${'../'.repeat(path.split('/').length - 1)}${await api.uploadPicture(board.id, file)}`
	/** Puts a block where the cursor is: in place of an empty line, or below the current block. */
	const insertBlock = (block: Node) => {
		const v = view()
		const { $from } = v.state.selection
		const empty = $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0
		const at = $from.depth ? (empty ? $from.before(1) : $from.after(1)) : v.state.selection.to
		const tr = empty ? v.state.tr.replaceWith(at, $from.after(1), block) : v.state.tr.insert(at, block)
		const after = at + block.nodeSize
		// There must be a line to go on writing in. Otherwise the block itself is selected, and typing replaces it.
		if (!tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, v.state.schema.nodes.paragraph!.create())
		const inside = TextSelection.create(tr.doc, (block.isTextblock ? at : after) + 1)
		v.dispatch(tr.setSelection(inside).scrollIntoView())
		v.focus()
	}
	const insert = (what: Insert) => {
		if (!crepe.current) return
		const { nodes } = view().state.schema
		if (what === 'formula') return insertBlock(nodes.code_block!.create({ language: 'LaTeX' }))
		if (what === 'inline-formula') {
			const v = view()
			const { from, to } = v.state.selection
			const tr = v.state.tr.replaceWith(from, to, nodes.math_inline!.create({ value: v.state.doc.textBetween(from, to) || 'x' }))
			v.dispatch(tr.setSelection(NodeSelection.create(tr.doc, from)).scrollIntoView())
			return v.focus() // Its small editor opens under it.
		}
		const picker = filePicker.current!
		picker.value = ''
		picker.accept = what === 'video' ? 'video/mp4,video/webm,video/quicktime' : 'image/png,image/jpeg,image/gif,image/webp'
		picker.onchange = () => void (async () => {
			for (const file of [...(picker.files ?? [])]) {
				const url = await upload(file)
				if (crepe.current) insertBlock(nodes['image-block']!.create({ src: url }))
			}
		})().catch((e) => now.current.onProblem(messageOf(e)))
		picker.click()
	}
	const step = (command: typeof undo) => {
		if (!crepe.current) return
		const v = view()
		command(v.state, v.dispatch)
	}
	useImperativeHandle(ref, () => ({ selected, insert, undo: () => step(undo), redo: () => step(redo) }), [])

	/** Reports what was typed since the last report. */
	const report = () => {
		const written = crepe.current!.getMarkdown()
		if (written === known.current.written) return
		const from = known.current.text
		known.current = { text: written, written }
		now.current.onChange(written, from)
	}
	/** Takes over a text that was changed somewhere else, without moving the cursor. */
	const take = () => {
		const c = crepe.current
		if (!c || now.current.text === known.current.text) return
		// Something can have been typed in the last moment. The page then combines it and hands the result back.
		if (c.getMarkdown() !== known.current.written) return report()
		const view = c.editor.action((ctx) => ctx.get(editorViewCtx))
		if (view.composing) return void setTimeout(take, 200)
		const restore = unwritten(view)
		const { text } = now.current
		c.editor.action(setMarkdown(text, { addToHistory: false, origin: 'remote' }))
		restore()
		known.current = { text, written: c.getMarkdown() }
	}

	useEffect(() => {
		let gone = false
		const c = new Crepe({
			root: root.current,
			defaultValue: now.current.text,
			preserveSource: true,
			ariaLabel: 'Page text',
			featureConfigs: {
				[CrepeFeature.Placeholder]: { text: 'Write, or type / for headings, lists, tables…', mode: 'doc' },
				[CrepeFeature.CodeMirror]: { theme: [] },
				// It hides the real cursor to draw its own, and an iPhone then hides the handles of a selection too.
				[CrepeFeature.Cursor]: { virtual: !matchMedia('(pointer: coarse)').matches },
				[CrepeFeature.ImageBlock]: {
					onUpload: upload,
					proxyDomURL: src,
				},
				[CrepeFeature.BlockEdit]: {
					textGroup: { h4: null, h5: null, h6: null },
					advancedGroup: { image: null, math: null },
					buildMenu: (builder) => {
						const group = builder.addGroup('insert', 'Insert')
						const items: [Insert, string, string][] = [['photo', 'Photo', ICONS.photo], ['video', 'Video', ICONS.video], ['formula', 'Math formula', ICONS.formula], ['inline-formula', 'Inline math formula', ICONS.formula]]
						for (const [what, label, icon] of items) {
							group.addItem(what, {
								label, icon,
								onRun: (ctx) => {
									ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
									insert(what)
								},
							})
						}
					},
				},
				[CrepeFeature.Toolbar]: {
					buildToolbar: (builder) => {
						const inside = (ctx: Ctx, name: string, level?: number) => {
							const { $from } = ctx.get(editorViewCtx).state.selection
							for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === name && (level === undefined || $from.node(d).attrs.level === level)) return true
							return false
						}
						const style = builder.addGroup('style', 'Style')
						for (const level of [1, 2, 3]) {
							const active = (ctx: Ctx) => inside(ctx, 'heading', level)
							style.addItem(`h${level}`, {
								icon: ICONS.heading(level), label: `Heading ${level}`, active,
								onRun: (ctx) => {
									const commands = ctx.get(commandsCtx)
									if (active(ctx)) commands.call(turnIntoTextCommand.key)
									else commands.call(wrapInHeadingCommand.key, level)
								},
							})
						}
						style.addItem('list', {
							icon: ICONS.list, label: 'List', active: (ctx) => inside(ctx, 'list_item'),
							onRun: (ctx) => ctx.get(commandsCtx).call(inside(ctx, 'list_item') ? liftListItemCommand.key : wrapInBulletListCommand.key),
						})
						style.addItem('quote', {
							icon: ICONS.quote, label: 'Quote', active: (ctx) => inside(ctx, 'blockquote'),
							onRun: (ctx) => {
								const v = ctx.get(editorViewCtx)
								if (inside(ctx, 'blockquote')) lift(v.state, v.dispatch)
								else ctx.get(commandsCtx).call(wrapInBlockquoteCommand.key)
							},
						})
						const send = (agent: boolean) => (ctx: Ctx) => {
							const s = selected()
							if (!s?.quote) return
							now.current.onAsk(s, agent)
							// Ends the selection, so this bar does not stay in front of the text.
							const view = ctx.get(editorViewCtx)
							view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.selection.$to, -1)))
						}
						builder.addGroup('talk', 'Talk about it')
							.addItem('comment', { icon: ICONS.comment, label: 'Comment on this', active: () => false, onRun: send(false) })
							.addItem('ask', { icon: ICONS.ask, label: 'Ask an agent about this', active: () => false, onRun: send(true) })
						// Styles of the whole line come first.
						const groups = builder.build()
						groups.unshift(...groups.splice(groups.findIndex((g) => g.key === 'style'), 1))
					},
				},
			},
		})
		// Dropped and pasted files. The editor itself only knows pictures.
		c.editor.config((ctx) => ctx.update(uploadConfig.key, (config) => ({
			...config,
			uploader: async (files, schema) => {
				const media = [...files].filter((f) => /^(image|video)\//.test(f.type))
				try {
					return await Promise.all(media.map(async (f) => schema.nodes['image-block']!.create({ src: await upload(f) })))
				} catch (e) {
					now.current.onProblem(messageOf(e))
					return []
				}
			},
		})))
		const tell = (v: EditorView) => { if (!gone) now.current.onHistory({ undo: undoDepth(v.state) > 0, redo: redoDepth(v.state) > 0 }) }
		c.editor.use($prose(() => new Plugin({
			view: (v) => {
				tell(v)
				return { update: tell }
			},
		})))
		c.on((listen) => {
			listen.markdownUpdated(() => { if (crepe.current) report() })
			listen.selectionUpdated((_ctx, selection) => now.current.onSelect(!selection.empty))
		})
		const ready = c.create().then(() => {
			if (gone) return
			crepe.current = c
			const v = view()
			const pictures = v.props.nodeViews!['image-block'] as NodeViewConstructor
			// A formula shows its LaTeX only while it is edited.
			v.dom.addEventListener('click', (e) => {
				const target = e.target as HTMLElement
				if (target.closest('.preview-panel')) target.closest('.milkdown-code-block')?.querySelector<HTMLElement>('.cm-content')?.focus()
			})
			// Room below the cursor, also for the small editor of an inline formula.
			v.setProps({ scrollMargin: 70, scrollThreshold: 70, nodeViews: { ...v.props.nodeViews, 'image-block': (...args: Parameters<NodeViewConstructor>) => {
				const [node, inView, getPos] = args
				return isVideo(node.attrs.src) ? videoView(src, node, inView, getPos) : pictures(...args)
			} } })
			known.current = { ...known.current, written: c.getMarkdown() }
			take()
		})
		return () => {
			gone = true
			if (crepe.current) report()
			crepe.current = null
			void ready.catch(() => {}).then(() => c.destroy())
		}
	}, [board.id, path])

	useEffect(take, [text])

	return (
		<>
		<input type="file" multiple hidden ref={filePicker} aria-label="Choose files" />
		<div
			className="rich"
			ref={root}
			onClick={(e) => {
				const link = (e.target as HTMLElement).closest('.ProseMirror a')
				const href = link?.getAttribute('href')
				if (!href) return
				e.preventDefault()
				if (!isOutside(href)) {
					if (/\.md([?#]|$)/.test(href)) openPage(resolve(href, path))
				} else if (/^(https?:|mailto:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer')
			}}
		/>
		</>
	)
}
