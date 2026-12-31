import { diff3Merge } from 'node-diff3'

/**
 * Combines two edits of the same text, line by line. Null when both changed the same lines differently.
 */
export function merge(mine: string, base: string, theirs: string): string | null {
	if (mine === base || mine === theirs) return theirs
	if (theirs === base) return mine
	const lines: string[] = []
	for (const part of diff3Merge(mine.split('\n'), base.split('\n'), theirs.split('\n'), { excludeFalseConflicts: true })) {
		if (!part.ok) return null
		lines.push(...part.ok)
	}
	return lines.join('\n')
}
