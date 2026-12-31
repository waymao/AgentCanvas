import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from 'vitest'
import { isPublic, pageTool, readable } from '../src/web-page.ts'

test('only public addresses count as public', () => {
	for (const a of ['1.1.1.1', '93.184.215.14', '2606:4700::1111']) expect(isPublic(a), a).toBe(true)
	for (const a of ['127.0.0.1', '0.0.0.0', '10.1.2.3', '100.100.1.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', 'fe80::1', 'fd7a:115c:a1e0::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:0:1::', 'nonsense', '']) expect(isPublic(a), a).toBe(false)
})

test('this computer cannot be opened, however its address is written', async () => {
	let hits = 0
	const server = createServer((_, r) => { hits++; r.end('secret') }).listen(0, '0.0.0.0')
	await new Promise((r) => server.once('listening', r))
	const { port } = server.address() as AddressInfo
	const tool = pageTool(new AbortController().signal)
	for (const host of ['localhost', '127.0.0.1', '127.1', '2130706433', '0x7f.1', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', 'sub.localhost']) {
		const r = await tool.call({ url: `http://${host}:${port}/` })
		expect(r.error, host).toBe(true)
		expect(r.text, host).not.toContain('secret')
	}
	expect(hits).toBe(0)
	for (const url of ['file:///etc/passwd', 'data:text/plain,hi', 'nonsense', undefined]) expect((await tool.call({ url })).error).toBe(true)
	server.close()
})

test('a page becomes readable text', () => {
	const html = '<title>T &amp; U</title><style>x{}</style><script>evil()</script><h2>Head</h2><p>One <b>two</b> <a class="k" href="/x?a=1&amp;b=2">link</a></p><ul><li>a</li><li>b &#8364;</li></ul><a href="javascript:x()">no</a>'
	expect(readable(html, 'https://example.com/d/')).toBe('T & U\n\n## Head\n\nOne two link (https://example.com/x?a=1&b=2)\n\n- a\n- b €\nno')
})
