import { koreanRecall } from '../semantic/scope.mjs'

async function main() {
  if (process.argv.length !== 2)
    return { status: 'withheld', reason: 'invalid_arguments' }
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 16384) return { status: 'withheld', reason: 'input_too_large' }
    chunks.push(chunk)
  }
  const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  return koreanRecall(JSON.parse(json))
}

const result = await main().catch(() => ({ status: 'withheld', reason: 'invalid_input' }))
if (result.status === 'withheld') process.exitCode = 1
process.stdout.write(JSON.stringify(result) + '\n')
