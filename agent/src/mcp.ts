import { createServer, type Server, type Socket } from 'node:net'
import { mcpTools, type ToolResult } from '@ai-board/shared'

export type CallTool = (name: string, args: unknown) => Promise<ToolResult>

/** A tool this program provides itself, without the board. */
export interface LocalTool {
	name: string
	description: string
	inputSchema: object
	call(args: unknown): Promise<ToolResult>
}

interface Request {
	id?: string | number
	method: string
	params?: { protocolVersion?: string; name?: string; arguments?: unknown }
}

/** A small MCP server on a private socket, made for one turn and closed when it ends. */
export function serveTools(socketPath: string, tools: string[], call: CallTool, local: LocalTool[] = []): Promise<Server> {
	const list = [...mcpTools(tools), ...local.map(({ call: _, ...tool }) => tool)]
	const answer = async (m: Request) => {
		switch (m.method) {
			case 'initialize':
				return { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'board', version: '1' } }
			case 'tools/list':
				return { tools: list }
			case 'tools/call': {
				const own = local.find((t) => t.name === m.params?.name)
				const r = own ? await own.call(m.params?.arguments) : await call(m.params?.name ?? '', m.params?.arguments ?? {})
				const picture = r.image ? [{ type: 'image', mimeType: r.imageType ?? 'image/png', data: r.image }] : []
				return { content: [...picture, { type: 'text', text: r.text }], isError: r.error ?? false }
			}
			case 'ping':
				return {}
		}
		return null
	}
	const connection = (socket: Socket) => {
		let buffer = ''
		socket.setEncoding('utf8')
		socket.on('error', () => {})
		socket.on('data', (chunk: string) => {
			buffer += chunk
			for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
				const line = buffer.slice(0, end).trim()
				buffer = buffer.slice(end + 1)
				if (!line) continue
				let m: Request
				try {
					m = JSON.parse(line)
				} catch {
					continue
				}
				if (m.id === undefined) continue // A notification.
				const send = (body: object) => socket.writable && socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body })}\n`)
				answer(m).then(
					(result) => send(result ? { result } : { error: { code: -32601, message: `Unknown method ${m.method}` } }),
					(e: Error) => send({ result: { content: [{ type: 'text', text: e.message }], isError: true } })
				)
			}
		})
	}
	return new Promise((resolve, reject) => {
		const server = createServer(connection)
		server.once('error', reject)
		server.listen(socketPath, () => resolve(server))
	})
}
