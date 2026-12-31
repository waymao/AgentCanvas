// Runs next to the CLI and connects its MCP input and output to the agent server's socket.
import net from 'node:net'

const socket = net.connect(process.argv[2])
process.stdin.pipe(socket)
socket.pipe(process.stdout)
socket.on('error', (e) => {
	console.error(e.message)
	process.exit(1)
})
socket.on('close', () => process.exit(0))
