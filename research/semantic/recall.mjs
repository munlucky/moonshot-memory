import { semanticRecall } from './scope.mjs'

async function main() {
  const [flag, resources, ...extra] = process.argv.slice(2)
  if (flag !== '--resources' || !resources || extra.length)
    return { status: 'withheld', reason: 'invalid_arguments' }
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 16384) return { status: 'withheld', reason: 'input_too_large' }
    chunks.push(chunk)
  }
  const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  return semanticRecall(JSON.parse(json), resources)
}

const result = await main().catch(() => ({ status: 'withheld', reason: 'invalid_input' }))
if (result.status === 'withheld') process.exitCode = 1
process.stdout.write(JSON.stringify(result) + '\n')
