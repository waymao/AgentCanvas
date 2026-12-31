import { useState } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { visit } from 'unist-util-visit'
import { pictureUrl } from './api.ts'
import { useBoard } from './BoardPage.tsx'
import { Preview } from './Media.tsx'

/** "$5 and $10" is about money and "$HOME/$USER" is code. A formula has no space just inside its dollar signs, and no letter right after it. */
const money = () => (tree: any) => {
	visit(tree, 'inlineMath', (node: any, index, parent: any) => {
		const next = parent.children[index! + 1]
		if (/^\s|\s$/.test(node.value) || (next?.type === 'text' && /^\w/.test(next.value))) parent.children[index!] = { type: 'text', value: `$${node.value}$` }
	})
}
const plugins = [remarkGfm, remarkMath, money]
/** In comments, a new line is a new line. */
const commentPlugins = [...plugins, remarkBreaks]
export const isOutside = (url: string) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url)

export const isVideo = (url: string) => /\.(mp4|webm|mov)([?#]|$)/i.test(url)

/** Finds the page or picture a relative link points to. */
export function resolve(link: string, page: string | null) {
	const path = decodeURIComponent(link.split(/[?#]/)[0]!)
	if (path.startsWith('/')) return path.slice(1)
	const parts = page?.split('/').slice(0, -1) ?? []
	for (const part of path.split('/')) {
		if (part === '..') parts.pop()
		else if (part && part !== '.') parts.push(part)
	}
	return parts.join('/')
}

/** Markdown written by people or agents. Raw HTML in it is shown as text. */
export function Markdown({ text, page = null }: { text: string; page?: string | null }) {
	const { board, openPage } = useBoard()
	const [shown, setShown] = useState<{ name: string; url: string } | null>(null)
	return (
		<div className="markdown">
			<ReactMarkdown
				remarkPlugins={page === null ? commentPlugins : plugins}
				components={{
					code: ({ className = '', children, node: _, ...rest }) => {
						if (!className.includes('language-math')) return <code className={className} {...rest}>{children}</code>
						const html = katex.renderToString(String(children).trim(), { displayMode: className.includes('math-display'), throwOnError: false })
						return <span dangerouslySetInnerHTML={{ __html: html }} />
					},
					pre: ({ children, node }) => ((node?.children[0] as any)?.properties?.className?.includes('math-display') ? <div className="formula">{children}</div> : <pre>{children}</pre>),
					a: ({ href = '', children }) => {
						if (isOutside(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
						if (/\.md([?#]|$)/.test(href)) {
							return <a href="#page" onClick={(e) => { e.preventDefault(); openPage(resolve(href, page)) }}>{children}</a>
						}
						return <>{children}</>
					},
					// A picture from another site would tell that site that you opened this, and could carry
					// board content in its address. So those become links that you can choose to follow.
					img: ({ src, alt }) => {
						const url = typeof src === 'string' ? src : ''
						if (!url || isOutside(url)) return url ? <a href={url} target="_blank" rel="noopener noreferrer">🖼 {alt || url}</a> : null
						if (isVideo(url)) return <video src={pictureUrl(board.id, resolve(url, page))} aria-label={alt || 'Video'} controls preload="metadata" />
						const at = pictureUrl(board.id, resolve(url, page))
						return <img className="zoom" src={at} alt={alt} loading="lazy" onClick={() => setShown({ name: alt || url.split('/').at(-1)!, url: at })} />
					},
				}}
			>
				{text}
			</ReactMarkdown>
			{shown && <Preview media={[{ ...shown, video: false }]} onClose={() => setShown(null)} />}
		</div>
	)
}
