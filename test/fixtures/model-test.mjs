import test from 'node:test'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// These research tests run a pinned local model that is not part of the package or the repository.
const folder = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(), '.moonshot-relay'), 'research/moonmem-stage1a2-20261216')
export default existsSync(folder) ? test : name => test(name, { skip: 'needs the local research model' }, () => {})
