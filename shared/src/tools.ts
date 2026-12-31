import { z } from 'zod'
import type { Level } from './index.ts'

// The MCP tools agents use. The descriptions are read by the models.

export const ITEM_COLORS = [
	'black', 'grey', 'light-violet', 'violet', 'blue', 'light-blue', 'yellow', 'orange', 'green', 'light-green', 'light-red', 'red',
] as const
const color = z.enum(ITEM_COLORS)
const id = z.string().max(200)
const coord = z.number().min(-1e6).max(1e6)
const size = z.number().min(20).max(4000)

const newItem = z.object({
	type: z.enum(['note', 'text', 'box', 'ellipse', 'frame', 'arrow', 'image']),
	text: z.string().max(4000).optional().describe('Text of the item, label of an arrow, or name of a frame'),
	ref: z.string().max(40).optional().describe('A name you choose, so arrows and frames in this same call can point to this item'),
	near: id.optional().describe('Place it close to this item id or ref. The board finds free space'),
	in: id.optional().describe('Put it inside this frame id or ref'),
	x: coord.optional().describe('Only if the exact position matters. Moved aside if something is already there'),
	y: coord.optional(),
	w: size.optional().describe('For text, box, ellipse, frame and image'),
	h: size.optional().describe('For box, ellipse, frame and image'),
	color: color.optional(),
	from: id.optional().describe('Arrows: id or ref where it starts'),
	to: id.optional().describe('Arrows: id or ref where it ends'),
	file: z.string().max(100).optional().describe('Images: the file id returned by attach_file'),
})

const itemEdit = z.object({
	id,
	v: z.number().int().describe('The v shown by read_board. The edit is refused if the item changed since'),
	text: z.string().max(4000).optional().describe('The complete new text'),
	x: coord.optional(),
	y: coord.optional(),
	w: size.optional(),
	h: size.optional(),
	color: color.optional(),
	delete: z.literal(true).optional(),
})

const pagePath = z.string().min(1).max(200).describe('Path of a page, such as notes.md or paper/outline.md')
const markdown = z.string().min(1).max(20_000)

interface ToolDef {
	description: string
	args: z.ZodType
	/** The lowest level that may use it. */
	level: Level
	/** Whether it changes anything. */
	writes: boolean
	/** Only offered in this kind of turn. */
	only?: 'debate' | 'check'
}

export const TOOLS = {
	read_board: {
		description:
			'Read items on the board as text: id, v (version), type, position, size, text, who made it, arrows and attached page. Without arguments it returns the selected items and what is around them.',
		args: z.object({
			area: z.enum(['selection', 'all']).optional(),
			search: z.string().max(200).optional().describe('Only items whose text contains this'),
			ids: z.array(id).max(200).optional(),
		}),
		level: 'discuss',
		writes: false,
	},
	view_board: {
		description:
			'Get a picture of the board. Use it for sketches, images and layout, and to check your own changes. Without arguments it shows the selected items.',
		args: z.object({ ids: z.array(id).max(200).optional(), all: z.boolean().optional() }),
		level: 'discuss',
		writes: false,
	},
	read_thread: {
		description: 'Read all comments in this thread, including older ones.',
		args: z.object({}),
		level: 'discuss',
		writes: false,
	},
	read_page: {
		description: 'Read a Markdown page. Without a path it lists all pages.',
		args: z.object({ path: pagePath.optional() }),
		level: 'discuss',
		writes: false,
	},
	add_items: {
		description:
			'Add notes, text, boxes, ellipses, frames, arrows or images to the board. Keep a note under about 30 words. Leave out x and y so the board finds free space near your selection.',
		args: z.object({ items: z.array(newItem).min(1).max(50) }),
		level: 'discuss',
		writes: true,
	},
	edit_items: {
		description:
			'Change, move, recolor or delete items. Items you may not change directly become suggestions that people accept or reject.',
		args: z.object({ edits: z.array(itemEdit).min(1).max(50), reason: z.string().max(500).optional() }),
		level: 'discuss',
		writes: true,
	},
	write_page: {
		description:
			'Create a Markdown page, for results or explanations too long for a comment. To replace a whole existing page, pass the v from read_page. Prefer edit_page for changes.',
		args: z.object({
			path: pagePath,
			text: z.string().max(500_000),
			v: z.string().max(100).optional(),
			attach_to: id.optional().describe('Item that should link to the page. Defaults to the first selected item'),
		}),
		level: 'discuss',
		writes: true,
	},
	edit_page: {
		description:
			'Replace exact passages in a page. Each old_text must appear exactly once. Pages you may not change directly get suggestions instead.',
		args: z.object({
			path: pagePath,
			edits: z.array(z.object({ old_text: z.string().min(1).max(50_000), new_text: z.string().max(50_000) })).min(1).max(50),
			reason: z.string().max(500).optional(),
		}),
		level: 'discuss',
		writes: true,
	},
	suggest_edit: {
		description: 'Propose a text change that waits for a person to accept it. Give either id (a board item) or path (a page).',
		args: z.object({
			id: id.optional(),
			path: pagePath.optional(),
			old_text: z.string().max(50_000).optional().describe('Pages: the exact passage to replace. Items: leave out'),
			new_text: z.string().max(50_000),
			reason: z.string().max(500),
		}),
		level: 'discuss',
		writes: true,
	},
	reply: {
		description: 'Post your answer in the thread, in Markdown. Call it once, when you are finished.',
		args: z.object({ markdown }),
		level: 'discuss',
		writes: true,
	},
	ask: {
		description: 'Ask the person a question you need answered before you can go on. Then stop; their answer starts your next turn.',
		args: z.object({ markdown }),
		level: 'discuss',
		writes: true,
	},
	attach_file: {
		description:
			'Attach a file from your folder, such as a plot, a log or a document, to your next comment. This is also how you send a file to another agent. Returns a file id that add_items can show as an image.',
		args: z.object({ path: z.string().min(1).max(1000) }),
		level: 'read',
		writes: true,
	},
	open_file: {
		description: 'Open a file that a person or another agent attached in this thread, or a PDF on the board. The id is shown next to its name in the comments, or as pdf.file by read_board. Of a PDF you get the text; pass page to see one page as a picture, for figures, tables and scans.',
		args: z.object({
			id: z.string().min(1).max(100),
			from: z.number().int().min(0).optional().describe('For long text: the character to start at'),
			page: z.number().int().min(1).optional().describe('For a PDF: the page to show as a picture'),
		}),
		level: 'discuss',
		writes: false,
	},
	share_folder: {
		description:
			"Let your owner's other agents read your folder in this thread, starting with their next turn. They cannot change it. Use it when another agent needs to look around in your files or run its own commands on them. For one or a few files, use attach_file.",
		args: z.object({}),
		level: 'read',
		writes: true,
	},
	start_job: {
		description:
			'Start a long experiment in your folder as a separate job. Use it for anything longer than about two minutes. It keeps running after your turn ends, and you are woken with its result. After starting it, reply briefly and stop.',
		args: z.object({
			title: z.string().min(1).max(100),
			command: z.string().min(1).max(8000).describe('A shell command, run from the root of your folder'),
			gpu: z.boolean().optional().describe('Set when it needs the GPU. GPU jobs run one at a time'),
			hours: z.number().positive().max(240).optional().describe('Stop it after this long'),
		}),
		level: 'work',
		writes: true,
	},
	monitor: {
		description:
			'Keep an eye on something, such as an experiment here or a job on a cluster. You are woken in this thread at this interval to look at it, until you call stop_monitoring. Use it when you are asked to monitor, watch or follow something. Never wait or sleep in a turn instead. Calling it again changes it. Each look costs a turn, so choose the interval by how fast things change; 30 to 60 minutes is usual for training.',
		args: z.object({
			every_minutes: z.number().int().min(10).max(1440),
			note: z.string().min(1).max(2000).describe('For your later self: what to look at and how (job ids, hosts, log files, commands), what is worth reporting, and when you are done'),
			days: z.number().positive().max(14).default(7).describe('Stop by itself after this long'),
		}),
		level: 'discuss',
		writes: true,
	},
	stop_monitoring: {
		description: 'Stop being woken for what you monitor in this thread. Call it once it has ended or no longer matters.',
		args: z.object({}),
		level: 'discuss',
		writes: true,
	},
	nothing_new: {
		description: 'End a scheduled check without a comment, because there is nothing people need to know yet. Then stop.',
		args: z.object({ status: z.string().min(1).max(200).describe('Where it stands, in one short line, such as "Step 4,000 of 10,000, loss 0.31"') }),
		level: 'discuss',
		writes: true,
		only: 'check',
	},
	submit_position: {
		description: 'Give your position for this round of the debate. Call it exactly once, then stop.',
		args: z.object({
			markdown: markdown.describe('Your position. Mark each claim as (checked), (cited) or (opinion)'),
			confidence: z.number().min(0).max(100).describe('How sure you are, in percent'),
			new_point: z.boolean().describe('False if you only repeat points already made'),
		}),
		level: 'discuss',
		writes: true,
		only: 'debate',
	},
} as const satisfies Record<string, ToolDef>

export type ToolName = keyof typeof TOOLS
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOLS)[N]['args']>
export type NewItem = z.infer<typeof newItem>
export type ItemEdit = z.infer<typeof itemEdit>

export const isTool = (name: string): name is ToolName => Object.hasOwn(TOOLS, name)

/** Tool list in the shape MCP expects. */
export function mcpTools(names: string[]) {
	return names.filter(isTool).map((name) => {
		const { $schema: _, ...inputSchema } = z.toJSONSchema(TOOLS[name].args, { io: 'input' })
		return { name, description: TOOLS[name].description, inputSchema, annotations: { readOnlyHint: !TOOLS[name].writes } }
	})
}
