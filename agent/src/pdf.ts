import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { sandboxed } from './sandbox.ts'

const run = promisify(execFile)
const AGENT = resolve(import.meta.dirname, '..')

export interface PdfContent { error?: string; pages?: number; text?: string; scanned?: boolean; png?: string }

export const isPdf = (data: Buffer) => data.subarray(0, 1024).includes('%PDF-')

/** The text of a PDF, or a picture of one of its pages. */
export async function readPdf(data: Buffer, page?: number): Promise<PdfContent> {
	const dir = await mkdtemp(join(tmpdir(), 'aib-pdf-'))
	try {
		await writeFile(join(dir, 'file.pdf'), data)
		const [program, ...args] = sandboxed(['node', '--max-old-space-size=1500', join(AGENT, 'src/pdf-read.mjs'), join(dir, 'file.pdf'), ...(page ? [String(page)] : [])], {
			cwd: AGENT, network: false, mounts: [{ path: AGENT }, { path: resolve(AGENT, '../node_modules') }, { path: dir }],
		})
		const { stdout } = await run(program!, args, { timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH } })
		return JSON.parse(stdout) as PdfContent
	} catch {
		return { error: 'It could not be read. It may be too large or damaged.' }
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}
