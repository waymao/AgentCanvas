import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react'

const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 4]
const JUMP = 5

const clock = (seconds: number) => {
	const s = Math.max(0, Math.floor(seconds))
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
const icon = (children: ReactNode) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
const ICONS = {
	play: icon(<path d="M7 4.500v15l12-7.500z" fill="currentColor" />),
	pause: icon(<path d="M8 5v14M16 5v14" strokeWidth="3.500" />),
	loop: icon(<><path d="M4 11V9a3 3 0 0 1 3-3h13M17 3l3 3-3 3" /><path d="M20 13v2a3 3 0 0 1-3 3H4M7 21l-3-3 3-3" /></>),
	sound: icon(<><path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500z" fill="currentColor" /><path d="M15.500 9a4 4 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11" /></>),
	muted: icon(<><path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500z" fill="currentColor" /><path d="M16 9.500l5 5M21 9.500l-5 5" /></>),
	full: icon(<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />),
	small: icon(<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />),
	download: icon(<path d="M12 4v11M7 11l5 5 5-5M5 20h14" />),
}
export const DownloadIcon = () => ICONS.download

/** A video with its own controls, which also work in full screen. */
export function Player({ src, name, onError }: { src: string; name: string; onError(): void }) {
	const box = useRef<HTMLDivElement>(null)
	const video = useRef<HTMLVideoElement>(null)
	const [playing, setPlaying] = useState(false)
	const [time, setTime] = useState(0)
	const [length, setLength] = useState(0)
	const [speed, setSpeed] = useState(1)
	const [loop, setLoop] = useState(false)
	const [muted, setMuted] = useState(false)
	const [full, setFull] = useState(false)

	const toggle = () => {
		const v = video.current!
		if (v.paused) void v.play().catch(() => {}) // Refused by the browser: the play button stays.
		else v.pause()
	}
	const seek = (to: number) => {
		const v = video.current!
		if (!Number.isFinite(v.duration)) return
		v.currentTime = Math.min(Math.max(to, 0), v.duration)
		setTime(v.currentTime)
	}
	const fullScreen = () => {
		if (document.fullscreenElement) return void document.exitFullscreen()
		// iPhones can only show the video itself in full screen, with their own controls.
		if ('requestFullscreen' in box.current!) void box.current.requestFullscreen().catch(() => {})
		else (video.current as unknown as { webkitEnterFullscreen?(): void }).webkitEnterFullscreen?.()
	}

	useEffect(() => {
		const changed = () => setFull(document.fullscreenElement === box.current)
		document.addEventListener('fullscreenchange', changed)
		return () => document.removeEventListener('fullscreenchange', changed)
	}, [])
	// Smoother than the video's own events, which come only a few times a second.
	useEffect(() => {
		if (!playing) return
		let frame = 0
		const tick = () => {
			if (video.current) setTime(video.current.currentTime)
			frame = requestAnimationFrame(tick)
		}
		tick()
		return () => cancelAnimationFrame(frame)
	}, [playing])
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const at = e.target as HTMLElement
			if (e.ctrlKey || e.metaKey || e.altKey || at.closest('select')) return
			const keys: Record<string, () => void> = {
				ArrowLeft: () => seek(video.current!.currentTime - JUMP), ArrowRight: () => seek(video.current!.currentTime + JUMP),
				f: fullScreen, m: () => setMuted((m) => !m),
				// On a button, Space presses that button.
				...(!at.closest('button, a') && { ' ': toggle }),
			}
			if (!keys[e.key]) return
			e.preventDefault()
			keys[e.key]!()
		}
		const dialog = box.current!.closest('dialog')!
		dialog.addEventListener('keydown', onKey)
		box.current!.focus()
		return () => dialog.removeEventListener('keydown', onKey)
	}, [])

	return (
		<div ref={box} className="player" tabIndex={-1}>
			<video
				ref={video} src={src} aria-label={name} autoPlay playsInline loop={loop} muted={muted}
				onClick={toggle}
				onPlay={() => setPlaying(true)}
				onPause={() => setPlaying(false)}
				onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
				onDurationChange={(e) => setLength(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
				onError={onError}
			/>
			<div className="controls" role="toolbar" aria-label="Video controls">
				<button type="button" aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause (Space)' : 'Play (Space)'} onClick={toggle}>{playing ? ICONS.pause : ICONS.play}</button>
				<span className="time">{clock(time)} / {length ? clock(length) : '–:––'}</span>
				<input
					type="range" aria-label="Position" min={0} max={length || 1} step={0.01} value={Math.min(time, length || 1)} disabled={!length}
					aria-valuetext={clock(time)} style={{ '--done': `${length ? (time / length) * 100 : 0}%` } as CSSProperties}
					onChange={(e) => seek(Number(e.target.value))}
				/>
				<select aria-label="Speed" title="Speed" value={speed} onChange={(e) => {
					const next = Number(e.target.value)
					setSpeed(next)
					video.current!.playbackRate = next
				}}>
					{SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
				</select>
				<button type="button" aria-label="Repeat" title="Repeat" aria-pressed={loop} onClick={() => setLoop(!loop)}>{ICONS.loop}</button>
				<button type="button" aria-label={muted ? 'Sound on' : 'Mute'} title={muted ? 'Sound on (M)' : 'Mute (M)'} onClick={() => setMuted(!muted)}>{muted ? ICONS.muted : ICONS.sound}</button>
				<a href={src} download={name} aria-label="Download video" title="Download">{ICONS.download}</a>
				<button type="button" aria-label={full ? 'Leave full screen' : 'Full screen'} title="Full screen (F)" onClick={fullScreen}>{full ? ICONS.small : ICONS.full}</button>
			</div>
		</div>
	)
}
