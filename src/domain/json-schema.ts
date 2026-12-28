import { createRequire } from 'node:module'
import type { Ajv2020 } from 'ajv/dist/2020.js'

// The validator library is large. Load it at the first check, not at the start of every command.
let ajv: Ajv2020|undefined
export function compile(schema: Record<string,unknown>): (value: unknown) => boolean {
  if (!ajv) {
    const library = createRequire(import.meta.url)('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js')
    ajv = new library.Ajv2020({strict:false,ownProperties:true})
  }
  const valid = ajv.compile(schema)
  return value => valid(value) as boolean
}
