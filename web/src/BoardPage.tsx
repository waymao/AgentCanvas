import { ASSET_MAX_BYTES, type BoardMessage, type BoardView, type Member } from '@ai-board/shared'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import { useSync } from '@tldraw/sync'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
	DefaultFontStyle,
	DefaultImageToolbar,
	atom,
	computed,
	createCachedUserResolve,
	createUserId,
	DefaultPeopleMenuFacePile,
	DefaultQuickActions,
	DefaultSharePanel,
	type Editor,
	type TLAssetStore,
	type TLComponents,
	Tldraw,
	TldrawUiMenuActionItem,
	type TLUiOverrides,
	type TLUserStore,
	UserRecordType,
	getDefaultUserPresence,
	useEditor,
	useValue,
	type TLInstancePageState,
} from 'tldraw'
import { ApiError, api } from './api.ts'
import { AccountMenu } from './AccountMenu.tsx'
import { AgentsDialog } from './AgentsDialog.tsx'
import { usePageInAddress } from './address.ts'
import { AgentView } from './AgentView.tsx'
import { addPdfs, BoardImageUtil, chooseMedia, handlePdfs, type Pdf, pdfOf } from './pdf.ts'
import { PdfView } from './PdfView.tsx'
import { BoardsMenu } from './BoardsMenu.tsx'
import { CanvasThreads } from './CanvasThreads.tsx'
import { itemsOf, showItems } from './items.ts'
import { PagePane } from './PagePane.tsx'
import { ThreadPanel } from './ThreadPanel.tsx'
import { type AgentStore, useAgents } from './useAgents.ts'
import { type ThreadStore, useThreads } from './useThreads.ts'
import { UndoRedo } from './UndoRedo.tsx'

// Fonts, icons and translations come from this server instead of tldraw's CDN.
const assetUrls = getAssetUrlsByImport()

/** What the side panel shows. */
export type Panel =
	| { at: 'closed' | 'list' | 'pages' }
	| { at: 'thread'; id: string }
	| { at: 'new'; shapeIds: string[]; pagePath?: string; quote?: string | null; quoteContext?: string; ask?: boolean }
	| { at: 'debate'; shapeIds: string[] }
	| { at: 'new-page'; itemId?: string; suggested?: string }

interface BoardContext {
	me: Member
	board: BoardView
	refreshBoards(): Promise<void>
	threads: ThreadStore
	panel: Panel
	setPanel(panel: Panel): void
	agents: AgentStore
	openAgents(): void
	openPdf(pdf: Pdf): void
	/** Shows what an agent is doing: in one turn, or in its newest. */
	inspect(sessionId: string, runId?: string): void
	/** The Markdown page in the window over the board. */
	openPage(path: string | null): void
	/** Changes whenever somebody saves the open page. */
	pageVersion: number
	/** Selects items on the board and brings them into view. */
	show(shapeIds: string[]): void
	onSignedOut(): void
}
const Context = createContext<BoardContext | null>(null)
export const useBoard = () => useContext(Context)!

const assetStore: TLAssetStore = {
	// `asset:` keeps the board's address out of the document, so it can move to another host.
	upload: async (_asset, file) => ({ src: `asset:${await api.uploadAsset(file)}` }),
	resolve: (asset) => {
		const src = asset.props.src
		return src?.startsWith('asset:') ? `/api/assets/${src.slice('asset:'.length)}` : src
	},
}

/** The same font that agents write in. People can still pick another. */
DefaultFontStyle.setDefaultValue('sans')
const shapeUtils = [BoardImageUtil]
const components: TLComponents = {
	InFrontOfTheCanvas: CanvasThreads,
	TopPanel: () => {
		const editor = useEditor()
		const canUndo = useValue('can undo', () => editor.getCanUndo(), [editor])
		const canRedo = useValue('can redo', () => editor.getCanRedo(), [editor])
		return (
			<div className="top-panel">
				<UndoRedo of="board" canUndo={canUndo} canRedo={canRedo} onUndo={() => editor.undo()} onRedo={() => editor.redo()} />
				<BoardsMenu />
			</div>
		)
	},
	// tldraw's own, without Undo and Redo, which are beside the board's name.
	QuickActions: () => (
		<DefaultQuickActions>
			<TldrawUiMenuActionItem actionId="delete" />
			<TldrawUiMenuActionItem actionId="duplicate" />
		</DefaultQuickActions>
	),
	// Replacing, cropping and downloading would only be about the picture of the first page.
	ImageToolbar: (props) => {
		const editor = useEditor()
		const onPdf = useValue('on a PDF', () => pdfOf(editor.getOnlySelectedShape()) !== null, [editor])
		return onPdf ? null : <DefaultImageToolbar {...props} />
	},
	// Names and colors belong to accounts, so the people menu shows them but cannot edit them.
	UserPresenceEditor: null,
	PeopleMenuFacePile: ({ userIds }) => {
		const { me } = useBoard()
		return <DefaultPeopleMenuFacePile userIds={userIds} userName={me.name} userColor={me.color} />
	},
	SharePanel: () => {
		const { me, onSignedOut, threads, panel, setPanel, openAgents } = useBoard()
		const open = [...threads.byId.values()].filter((t) => !t.resolved).length
		return (
			<div className="share-panel">
				<DefaultSharePanel />
				<button
					className="chip"
					aria-pressed={panel.at !== 'closed'}
					onClick={() => setPanel(panel.at === 'closed' ? { at: 'list' } : { at: 'closed' })}
				>
					Comments{open > 0 && ` · ${open}`}
				</button>
				<button className="chip" onClick={openAgents}>Agents</button>
				<AccountMenu me={me} onSignedOut={onSignedOut} />
			</div>
		)
	},
}

interface Props {
	me: Member
	board: BoardView
	refreshBoards(): Promise<void>
	onSignedOut(): void
}

export function BoardPage({ me, board, refreshBoards, onSignedOut }: Props) {
	const threads = useThreads(board.id)
	const agents = useAgents(board.id)
	const [agentsOpen, setAgentsOpen] = useState(false)
	const [pdf, setPdf] = useState<Pdf | null>(null)
	/** PDFs on their way to the board, and what went wrong with others. */
	const [adding, setAdding] = useState(0)
	const [notAdded, setNotAdded] = useState<string[]>([])
	useEffect(() => {
		const open = (e: Event) => setPdf((e as CustomEvent<Pdf>).detail)
		addEventListener('board-open-pdf', open)
		return () => removeEventListener('board-open-pdf', open)
	}, [])
	const [inspected, setInspected] = useState<{ sessionId: string; runId: string | null } | null>(null)
	const [page, setPage] = usePageInAddress(board.id)
	const [pageVersion, setPageVersion] = useState(0)
	const [panel, setPanel] = useState<Panel>({ at: 'closed' })
	const [editor, setEditor] = useState<Editor | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [newBuild, checkBuild] = useNewBuild()
	const users = useUsers(me)
	const store = useSync({
		uri: `${location.origin.replace(/^http/, 'ws')}/api/boards/${board.id}/sync`,
		assets: assetStore,
		users,
		// Tells the board server what this person is typing in, so agents leave it alone meanwhile.
		getUserPresence: (store, user) => {
			const presence = getDefaultUserPresence(store, user)
			if (!presence) return null
			const state = store.get(`instance_page_state:${presence.currentPageId}` as TLInstancePageState['id'])
			return { ...presence, meta: { editing: state?.editingShapeId ?? null } }
		},
		onCustomMessageReceived: (message: BoardMessage) => {
			threads.receive(message)
			if (message.type === 'build') return void checkBuild()
			if (message.type === 'boards') return void refreshBoards().catch(() => {})
			if (message.type !== 'thread') agents.refreshSoon()
			if (message.type === 'page') setPageVersion((v) => v + 1)
		},
	})

	const overrides = useMemo<TLUiOverrides>(
		() => ({
			actions: (editor, actions) => ({
				...actions,
				'comment-on-selection': {
					id: 'comment-on-selection',
					label: 'Comment',
					kbd: 'c',
					onSelect: () => {
						const shapeIds = editor.getSelectedShapeIds()
						if (shapeIds.length) setPanel({ at: 'new', shapeIds })
					},
				},
				'insert-media': { ...actions['insert-media']!, onSelect: () => chooseMedia(editor) },
			}),
			tools: (editor, tools) => ({ ...tools, asset: { ...tools.asset!, label: 'Photo, video or PDF', onSelect: () => chooseMedia(editor) } }),
		}),
		[]
	)

	// Live updates are missed while disconnected, so load everything again on each connection.
	const connection = store.status === 'synced-remote' ? store.connectionStatus : store.status
	const refreshAll = async () => {
		await Promise.all([threads.refresh(), agents.refresh(), refreshBoards(), checkBuild()])
		setPageVersion((v) => v + 1)
	}
	const refresh = useRef(refreshAll)
	refresh.current = refreshAll
	const load = useCallback(async () => {
		try {
			await refresh.current()
			setProblem(null)
		} catch (e) {
			if (e instanceof ApiError && e.status === 401) onSignedOut()
			else if (e instanceof ApiError && e.status !== 0) setProblem(e.message)
		}
	}, [onSignedOut])
	useEffect(() => {
		if (connection !== 'loading') void load()
	}, [connection, load])

	useEffect(() => {
		// Otherwise keys such as Delete still go to the items behind the page.
		if (page) editor?.blur()
		else editor?.focus()
	}, [page, editor])

	const context = useMemo(
		() => ({
			me, board, refreshBoards, threads, panel, setPanel, onSignedOut, agents, pageVersion,
			openAgents: () => setAgentsOpen(true),
			openPdf: setPdf,
			inspect: (sessionId: string, runId?: string) => setInspected({ sessionId, runId: runId ?? null }),
			openPage: (path: string | null) => {
				setPage(path)
				// On a phone the panel covers the page.
				if (path && matchMedia('(max-width: 700px)').matches) setPanel({ at: 'closed' })
			},
			show: (shapeIds: string[]) => { if (editor) showItems(editor, itemsOf(editor, shapeIds)) },
		}),
		[me, board, refreshBoards, threads, panel, onSignedOut, agents, pageVersion, editor, setPage]
	)

	if (store.status === 'error') {
		return (
			<div className="center">
				<p>The board could not be opened: {store.error.message}</p>
				<button className="primary" onClick={() => location.reload()}>Reload</button>
			</div>
		)
	}

	return (
		<Context.Provider value={context}>
			<div className={panel.at === 'closed' ? 'board' : 'board with-panel'}>
				<main className="canvas">
					<Tldraw
						store={store}
						assetUrls={assetUrls}
						components={components}
						shapeUtils={shapeUtils}
						overrides={overrides}
						maxAssetSize={ASSET_MAX_BYTES}
						licenseKey={import.meta.env.VITE_TLDRAW_LICENSE_KEY as string | undefined}
						onMount={(e) => {
							setEditor(e)
							handlePdfs(e, (files, point) => {
								setAdding((n) => n + files.length)
								void addPdfs(e, files, point).then((problems) => {
									setAdding((n) => n - files.length)
									if (problems.length) setNotAdded(problems)
								})
							})
							return () => setEditor(null)
						}}
					/>
				</main>
				{page && <PagePane key={page} path={page} />}
				{panel.at !== 'closed' && editor && <ThreadPanel editor={editor} problem={problem} onRetry={load} />}
				{newBuild && <p className="new-build" role="status">The board was updated. <button className="primary" onClick={() => location.reload()}>Reload</button></p>}
				{agentsOpen && <AgentsDialog onClose={() => setAgentsOpen(false)} />}
				{adding > 0 && <p className="new-build problem" role="status">Adding {adding === 1 ? 'the PDF' : `${adding} PDFs`}…</p>}
				{notAdded.length > 0 && <div className="new-build problem" role="alert">{notAdded.map((p) => <span key={p}>{p}</span>)}<button className="quiet" onClick={() => setNotAdded([])}>OK</button></div>}
				{pdf && <PdfView pdf={pdf} onClose={() => setPdf(null)} />}
				{inspected && <AgentView {...inspected} onClose={() => setInspected(null)} />}
			</div>
		</Context.Provider>
	)
}

/** Whether the server has a newer web app than the one running here. The person decides when to reload. */
function useNewBuild() {
	const [isNew, setNew] = useState(false)
	const check = useCallback(async () => {
		const mine = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src
		if (import.meta.env.DEV || !mine) return
		const script = await api.build().catch(() => null)
		if (script) setNew(new URL(script, location.href).href !== mine)
	}, [])
	return [isNew, check] as const
}

/** Tells tldraw who is drawing, and looks up other members for cursors and note labels. */
function useUsers(me: Member): TLUserStore {
	const users = useMemo(() => {
		const members = atom('members', new Map([[me.id, me]]))
		const load = async () => members.set(new Map((await api.members()).map((m) => [m.id, m])))
		const toUser = (m: Member) => UserRecordType.create({ id: createUserId(m.id), name: m.name, color: m.color })
		const asked = new Set<string>()
		return {
			currentUser: computed('current user', () => toUser(me)),
			resolve: createCachedUserResolve((userId) => {
				const id = userId.replace(/^user:/, '')
				const member = members.get().get(id)
				if (member) return toUser(member)
				// Someone who joined after the page loaded. Ask once for each unknown person.
				if (!asked.has(id)) {
					asked.add(id)
					load().catch(() => asked.delete(id))
				}
				return null
			}),
		}
	}, [me])
	return users
}
