import type { Attachment } from '@ai-board/shared'
import { useEffect, useRef, useState } from 'react'
import { useBoard } from './BoardPage.tsx'
import { isVideo } from './Markdown.tsx'
import { isPdfName } from './pdf.ts'
import { DownloadIcon, Player } from './Player.tsx'

export interface Media { name: string; url: string; video: boolean }

/** The files of a comment. Pictures and videos open over the board, other files are downloaded. */
export function Files({ files }: { files: Attachment[] }) {
	const [open, setOpen] = useState<number | null>(null)
	const media = files.flatMap((f): Media[] => {
		// Older videos were saved as plain files, so the name counts. The query avoids a copy cached under that type.
		const video = isVideo(f.name)
		return video || f.type.startsWith('image/') ? [{ name: f.name, url: `/api/assets/${f.id}${video ? '?play' : ''}`, video }] : []
	})
	const others = files.filter((f) => !isVideo(f.name) && !f.type.startsWith('image/'))
	const { openPdf } = useBoard()
	return (
		<div className="files">
			{media.map((m, i) => (
				<button key={m.url} type="button" className="thumb" aria-label={`Open ${m.name}`} title={m.name} onClick={() => setOpen(i)}>
					{m.video ? <><video src={`${m.url}#t=0.1`} preload="metadata" muted playsInline tabIndex={-1} /><span className="play" aria-hidden /></> : <img src={m.url} alt={m.name} loading="lazy" />}
				</button>
			))}
			{others.map((f) => isPdfName(f.name) ? <button key={f.id} type="button" className="file" onClick={() => openPdf({ name: f.name, url: `/api/assets/${f.id}` })}>📕 {f.name}</button> : <a key={f.id} href={`/api/assets/${f.id}`} download={f.name}>📎 {f.name}</a>)}
			{open !== null && <Preview media={media} start={open} onClose={() => setOpen(null)} />}
		</div>
	)
}

/** One picture or video, as large as the window allows. */
export function Preview({ media, start = 0, onClose }: { media: Media[]; start?: number; onClose(): void }) {
	const dialog = useRef<HTMLDialogElement>(null)
	const [index, setIndex] = useState(start)
	const [failed, setFailed] = useState(false)
	useEffect(() => { dialog.current?.showModal() }, [])
	const m = media[index]!
	const go = (step: number) => {
		setFailed(false)
		setIndex((i) => (i + step + media.length) % media.length)
	}
	const close = () => dialog.current?.close()
	return (
		<dialog
			ref={dialog}
			className="preview-dialog"
			aria-label={m.name}
			onClose={(e) => { e.stopPropagation(); onClose() }}
			onClick={(e) => { if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('stage')) close() }}
			onKeyDown={(e) => {
				e.stopPropagation()
				// In a video these keys jump in time.
				if (media.length < 2 || m.video) return
				if (e.key === 'ArrowLeft') go(-1)
				if (e.key === 'ArrowRight') go(1)
			}}
		>
			<header>
				<span className="name">{m.name}{media.length > 1 && <span className="muted"> · {index + 1} of {media.length}</span>}</span>
				{media.length > 1 && <><button type="button" className="quiet" aria-label="Previous" onClick={() => go(-1)}>‹</button><button type="button" className="quiet" aria-label="Next" onClick={() => go(1)}>›</button></>}
				<a className="download" href={m.url} download={m.name}><DownloadIcon /> Download</a>
				<button type="button" className="quiet" aria-label="Close preview" autoFocus onClick={close}>✕</button>
			</header>
			<div className="stage">
				{failed ? <p>This browser cannot show this file. You can still download it.</p>
					: m.video ? <Player key={m.url} src={m.url} name={m.name} onError={() => setFailed(true)} />
						: <img key={m.url} src={m.url} alt={m.name} onError={() => setFailed(true)} />}
			</div>
		</dialog>
	)
}
