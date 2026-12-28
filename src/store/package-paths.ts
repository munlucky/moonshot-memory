import { fileURLToPath } from 'node:url'

// Both this module and the bundled CLI live one level below dist.
export const implementation = fileURLToPath(new URL('../../',import.meta.url))
export const cliEntry = fileURLToPath(new URL('../cli/main.js',import.meta.url))
