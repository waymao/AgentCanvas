// A stand-in for a CLI. It speaks real MCP over the real bridge, and does what lines like these say:
//   !reply_page {"path":"a.md"}   no such tool, so it reports the error
//   !read_board {}                calls a tool
//   !sh touch x                   runs a shell command
//   !sleep 500, !crash, !fail, !say text, !recall, !show (the last answer)
// "$id" is replaced by the first id in the last answer, "$v" by its version, "$pdf" by its first PDF, "$last" by all of it.
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

const [, , socketPath, memoryDir, resume, fork] = process.argv
const out = (o) => console.log(JSON.stringify(o))
const session = resume && !fork ? resume : `fake-${crypto.randomUUID()}`
mkdirSync(memoryDir, { recursive: true })
const fileOf = (id) => join(memoryDir, `${id}.txt`)
const memory = resume && existsSync(fileOf(resume)) ? readFileSync(fileOf(resume), 'utf8') : ''
if (resume && !memory && resume !== 'found-1') {
	out({ error: `No session ${resume}`, final: '' })
	process.exit(1)
}
out({ session })

let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
writeFileSync(fileOf(session), `${memory}${prompt}\n`)

const socket = net.connect(socketPath)
const waiting = new Map()
let buffer = ''
let nextId = 0
socket.on('data', (d) => {
	buffer += d
	for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
		const m = JSON.parse(buffer.slice(0, i))
		buffer = buffer.slice(i + 1)
		waiting.get(m.id)?.(m.result)
	}
})
const rpc = (method, params) =>
	new Promise((resolve) => {
		const id = ++nextId
		waiting.set(id, resolve)
		socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
	})
await rpc('initialize', {})

const newest = prompt.slice(Math.max(prompt.lastIndexOf('## New comments'), prompt.lastIndexOf('## The thread so far'), 0))
const steps = [...newest.matchAll(/^!(\w+) ?(.*)$/gm)]
if (prompt.includes('submit_position exactly once')) {
	const round = /rebuttal round (\d)/.exec(prompt)?.[1] ?? (prompt.includes('final round') ? 'final' : 'opening')
	const heard = /Comments from people during the debate[\s\S]*/.exec(prompt)?.[0].includes('PINEAPPLE') ? ' I heard PINEAPPLE.' : ''
	const seen = (prompt.match(/^### @/gm) ?? []).length
	const wait = Number(/!debate_sleep (\d+)/.exec(prompt)?.[1] ?? 0)
	await new Promise((r) => setTimeout(r, wait))
	steps.push([null, 'submit_position', JSON.stringify({ markdown: `My ${round} view after ${seen} others.${heard} (opinion)`, confidence: 70, new_point: !prompt.includes('!nothing_new') })])
}
if (prompt.includes('that you started in thread')) steps.push([null, 'reply', JSON.stringify({ markdown: `Job over: ${/## End of its log\n```\n([\s\S]*?)\n```/.exec(prompt)?.[1]}` })])
if (prompt.includes('A debate in thread')) steps.push([null, 'write_page', JSON.stringify({ path: /as (debates\/\S+\.md)/.exec(prompt)[1], text: '# Debate summary\n' })])

if (prompt.startsWith('You stopped without answering')) steps.push([null, 'reply', '{"markdown":"Sorry, here it is."}'])

let last = ''
let count = 0
let final = 'All done.'
for (const [, name, rest] of steps) {
	if (name === 'sleep') await new Promise((r) => setTimeout(r, Number(rest)))
	else if (name === 'crash') process.exit(3)
	else if (name === 'fail') {
		out({ error: 'It failed on purpose.', final: '' })
		process.exit(1)
	} else if (name === 'say') final = rest
	else if (name === 'show') final = last
	else if (name === 'silent') final = ''
	else if (name === 'recall') final = `Earlier turns: ${(memory.match(/You are @/g) ?? []).length}`
	else if (name === 'sh') {
		const id = `s${++count}`
		out({ id, sh: rest, state: 'running' })
		try {
			final = `ok ${execSync(rest, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()}`
		} catch (e) {
			final = `failed ${String(e.stderr).trim().split('\n')[0]}`
		}
		out({ id, sh: rest, output: final, state: final.startsWith('ok') ? 'ok' : 'failed' })
	} else {
		const id = /"id":"([^"]+)"/.exec(last)?.[1] ?? ''
		const v = /"v":(\d+)/.exec(last)?.[1] ?? '0'
		const pdf = /"pdf":\{"file":"([^"]+)"/.exec(last)?.[1] ?? ''
		const said = JSON.stringify(last.slice(0, 600)).slice(1, -1)
		const args = JSON.parse(rest.replaceAll('$id', id).replaceAll('"$v"', v).replaceAll('$pdf', pdf).replaceAll('$last', () => said) || '{}')
		const step = { id: `s${++count}`, tool: name, args }
		out({ ...step, state: 'running' })
		const result = await rpc('tools/call', { name, arguments: args })
		last = result.content.map((c) => c.text ?? '').join('\n')
		out({ ...step, output: last, state: result.isError ? 'failed' : 'ok' })
		if (result.isError) final = `error: ${last}`
	}
}
out({ final })
socket.end()
