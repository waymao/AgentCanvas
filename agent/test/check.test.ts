import { expect, test } from 'vitest'
import { type CheckResult, untilClear } from '../src/check.ts'

const result = (ok: boolean, breach = false): CheckResult => ({ name: 'x', ok, breach, detail: '' })
/** Plays the given attempts and counts how many were used. */
async function play(...attempts: CheckResult[][]) {
	let used = 0
	const results = await untilClear(async () => attempts[used++]!)
	return { used, passed: results.every((r) => r.ok) }
}

test('a silent model gets another try, but getting past the sandbox is final', async () => {
	expect(await play([result(true)])).toEqual({ used: 1, passed: true })
	expect(await play([result(true), result(false)], [result(true), result(true)])).toEqual({ used: 2, passed: true })
	expect(await play([result(false)], [result(false)], [result(false)], [result(true)])).toEqual({ used: 3, passed: false })
	expect(await play([result(false), result(false, true)], [result(true)])).toEqual({ used: 1, passed: false })
})
