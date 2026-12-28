import { createRequire } from 'node:module'
import type { Ajv2020 } from 'ajv/dist/2020.js'

export const ajvOptions = {strict:false,ownProperties:true}
type Validator = (value: unknown) => boolean

// Load standalone validators only at the first check. A changed schema still goes through Ajv.
const fromPackage = createRequire(import.meta.url)
let ajv: Ajv2020|undefined
export function compile(schema: Record<string,unknown>): Validator {
  const {default:validators} = fromPackage('../domain/validators.js') as {default:Record<string,Validator>}
  const prepared = validators[JSON.stringify(schema)]
  if (prepared) return value => prepared(value)
  if (!ajv) {
    const library = fromPackage('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js')
    ajv = new library.Ajv2020(ajvOptions)
  }
  const valid = ajv.compile(schema)
  return value => valid(value) as boolean
}
