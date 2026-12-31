// Prints an invite link without signing in, for when the owner is locked out.
// Usage: pnpm --filter ./server invite [owner|member]
import { Accounts } from './accounts.ts'
import { loadConfig } from './config.ts'
import { openDb } from './db.ts'

const role = process.argv[2] ?? 'member'
if (role !== 'owner' && role !== 'member') throw new Error('Role must be "owner" or "member".')
const config = loadConfig()
const db = openDb(config.dataDir)
console.log(`${config.publicUrl}/#invite=${new Accounts(db).createInvite(role, null)}`)
db.close()
