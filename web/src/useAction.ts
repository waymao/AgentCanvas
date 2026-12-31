import { useCallback, useState } from 'react'
import { messageOf } from './api.ts'

/** Runs something that can fail, one at a time, and keeps its error for display. */
export function useAction() {
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const run = useCallback(async (action: () => Promise<unknown>) => {
		setBusy(true)
		setError(null)
		try {
			await action()
			return true
		} catch (e) {
			setError(messageOf(e))
			return false
		} finally {
			setBusy(false)
		}
	}, [])
	return { busy, error, run }
}
