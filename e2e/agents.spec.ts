import { expect, type Page, test } from '@playwright/test'
import { addNote, invite, note, said, select, TestBoard } from './board.ts'

const board = new TestBoard()
test.beforeAll(() => board.start())
test.afterAll(() => board.cleanUp())

test('people ask agents with @, and stay in control of what they change', async ({ browser }, info) => {
	const shot = (page: Page, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) })
	const ana = await board.join(browser, board.ownerLink, 'Ana')
	const ben = await board.join(browser, await invite(ana, 'Ana'), 'Ben')

	// Connecting a real CLI shows the commands to run.
	await ana.getByRole('button', { name: 'Agents', exact: true }).click()
	await ana.getByRole('button', { name: 'Connect an agent server' }).click()
	await ana.getByRole('button', { name: 'Continue' }).click()
	await expect(ana.getByText(/pnpm agent connect codex codex http:\S+ \S+/)).toBeVisible()
	await shot(ana, 'connect')
	await ana.getByRole('button', { name: 'Close', exact: true }).click()
	await board.startAgent(ana, [{ name: 'sorter' }])

	// Adding sessions in the settings: a new one, and one that already exists on the machine.
	await ana.getByRole('button', { name: 'Agents', exact: true }).click()
	const add = async () => ana.getByRole('dialog').locator('section', { hasText: 'desk' }).getByRole('button', { name: 'Add session' }).click()
	await add()
	await ana.getByLabel('Name on the board').fill('worker')
	await ana.getByRole('combobox', { name: /^Access/ }).selectOption('work')
	await expect(ana.getByRole('combobox', { name: /^Folder/ })).toHaveValue('lab')
	await ana.getByRole('button', { name: 'Add session' }).click()
	await add()
	await ana.getByRole('button', { name: 'Existing' }).click()
	await ana.getByText('A session about nothing').click()
	// It may read the folder it was started in, and can be allowed to work there.
	await expect(ana.getByRole('combobox', { name: /^Access/ })).toHaveValue('read')
	await expect(ana.getByRole('combobox', { name: /^Folder/ })).toHaveValue('lab')
	await ana.getByRole('combobox', { name: /^Access/ }).selectOption('work')
	await shot(ana, 'existing')
	await ana.getByLabel('Name on the board').fill('old-friend')
	await ana.getByRole('button', { name: 'Add session' }).click()
	await expect(ana.getByRole('dialog').getByText('@old-friend')).toBeVisible()
	await shot(ana, 'agents')
	await ana.getByRole('button', { name: 'Close', exact: true }).click()

	// Typing @ offers the sessions.
	await addNote(ana, 400, 250, 'Try dropout')
	await addNote(ana, 400, 520, 'Leave me')
	await select(ana, 'Try dropout')
	await ana.keyboard.press('c')
	const comment = ana.getByLabel('Comment', { exact: true })
	await comment.pressSequentially('@so')
	await expect(ana.getByRole('listbox', { name: 'Agents' }).getByRole('option', { name: '@sorter' })).toBeVisible()
	await shot(ana, 'mention')
	await comment.press('Enter')
	await expect(comment).toHaveValue('@sorter ')
	await comment.pressSequentially('please')
	await comment.fill(`${await comment.inputValue()}
!read_board {"search":"Try dropout"}
!add_items {"items":[{"type":"note","text":"And weight decay","ref":"a"},{"type":"arrow","from":"a","to":"$id"}]}
!read_board {"search":"Try dropout"}
!edit_items {"edits":[{"id":"$id","v":"$v","text":"Try dropout 0.1"}]}
!sleep 1200
!reply {"markdown":"Done. **Two** ideas now. ![x](https://evil.example/leak.png)"}`)
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.getByText(/Adding items|Editing items/)).toBeVisible()
	await expect(note(ben, 'And weight decay')).toBeVisible()
	await shot(ana, 'working')
	await expect(ana.locator('.markdown strong', { hasText: 'Two' })).toBeVisible()
	await expect(ana.getByLabel('Reply')).toHaveValue('@sorter ')
	await expect(note(ana, 'Try dropout 0.1')).toBeVisible()
	await expect(ana.getByText('Changed 3 items')).toBeVisible()
	await shot(ana, 'answered')
	await ana.getByRole('button', { name: 'Undo', exact: true }).click()
	await expect(ana.getByText('Changes undone.')).toBeVisible()
	await expect(note(ben, 'And weight decay')).toHaveCount(0)
	await expect(note(ben, 'Try dropout 0.1')).toHaveCount(0)
	await expect(note(ben, 'Try dropout')).toBeVisible()

	// Text a person is typing is left alone, and the agent hears why.
	const reply = ana.getByLabel('Reply')
	await note(ben, 'Try dropout').dblclick()
	await ben.keyboard.type(' now')
	await reply.fill('@sorter\n!read_board {}\n!edit_items {"edits":[{"id":"$id","v":"$v","text":"Overwritten"}]}')
	await reply.press('Control+Enter')
	await expect(said(ana, 'Ben is typing')).toBeVisible()
	await ben.keyboard.press('Escape')
	await expect(note(ana, 'Overwritten')).toHaveCount(0)

	// Suggest only: nothing changes until somebody accepts.
	await reply.fill('@sorter\n!read_board {}\n!edit_items {"edits":[{"id":"$id","v":"$v","text":"A better title"}],"reason":"shorter"}\n!say Suggested.')
	await ana.getByLabel('Suggest only').check()
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.locator('ins', { hasText: 'A better title' })).toBeVisible()
	await expect(note(ana, 'A better title')).toHaveCount(0)
	await shot(ana, 'suggestion')
	await ana.getByRole('button', { name: 'Accept' }).click()
	await expect(note(ben, 'A better title')).toBeVisible()

	// A mention inside a note goes out only when somebody presses Send.
	await addNote(ana, 700, 520, '@sorter is this right?')
	await select(ana, 'is this right?')
	await ana.getByRole('button', { name: 'Send to @sorter' }).click()
	await expect(said(ana, 'All done.')).toBeVisible()

	// Ben cannot use Ana's private agents, and says so.
	await select(ben, 'Leave me')
	await ben.keyboard.press('c')
	await ben.getByLabel('Comment', { exact: true }).fill('@sorter hello')
	await ben.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ben.getByRole('alert')).toContainText('You do not have access to @sorter')

	// A job shows its log and wakes the agent when it is over.
	await select(ana, 'Leave me')
	await ana.keyboard.press('c')
	await comment.fill('@worker run it\n!start_job {"title":"Count","command":"for i in 1 2 3; do echo step $i; sleep 1; done; echo total 6"}\n!reply {"markdown":"Started."}')
	await ana.getByRole('button', { name: 'Send', exact: true }).click()
	await expect(ana.locator('.log', { hasText: 'step 2' })).toBeVisible()
	await shot(ana, 'job')
	await expect(said(ana, 'total 6')).toBeVisible({ timeout: 20_000 })

	expect(board.pageErrors, 'errors in the page').toEqual([])
	expect(board.outside, 'requests to other servers').toEqual([])
})
