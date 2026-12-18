import childProcess from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const limits = Object.freeze({
  queryCharacters: 512, summaryCharacters: 1600, tokensPerText: 128,
  summaries: 511, inputBytes: 1024 * 1024, fusionDepth: 6, results: 3
})

const worker = join(import.meta.dirname, 'embed.py')
const native = realpathSync.native
const local = path => process.platform === 'win32'
  ? /^[a-z]:[\\/][^:]*$/i.test(path) : isAbsolute(path) && !path.startsWith('//')

function inside(parent, path) {
  const part = relative(parent, path)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

// The caller explicitly trusts the external venv (including its site packages).
// Neither request data nor the environment supplies an interpreter override.
function runtime(resources, projectRoot) {
  if (typeof resources !== 'string' || !local(resources)) throw Error('invalid_resources')
  try {
    const root = native(resources)
    const projects = [process.cwd(), resolve(import.meta.dirname, '../..'), projectRoot].map(p => native(p))
    const excluded = path => projects.some(project => inside(project, path))
    if (!local(root) || excluded(root) || excluded(resolve(resources))) throw Error()
    const files = ['venv/Scripts/python.exe', 'tokenizer.json', 'model_quantized.onnx']
    for (const file of files) {
      const path = join(root, file)
      if (relative(path, native(path)) !== '' || excluded(path) || !statSync(path).isFile()) throw Error()
    }
    return { root, python: join(root, files[0]) }
  } catch {
    throw Error('resource_unavailable')
  }
}

const valid = value => typeof value === 'string' && value.isWellFormed() && !!value.trim()
const validScore = score => Number.isFinite(score) && Math.abs(score) <= 1

export function checkQuery(query) {
  if (!valid(query) || [...query].length > limits.queryCharacters) throw Error('invalid_query')
}

function encode(resources, projectRoot, texts) {
  const input = JSON.stringify(texts)
  if (Buffer.byteLength(input) > limits.inputBytes) throw Error('input_too_large')
  const { root, python } = runtime(resources, projectRoot)
  const start = performance.now()
  let child
  try {
    child = childProcess.spawnSync(python, ['-I', '-B', worker, root], {
      cwd: root, input, shell: false, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TOKENIZERS_PARALLELISM: 'false' },
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024
    })
  } catch {
    throw Error('embedding_failed')
  }
  if (child.error?.code === 'ETIMEDOUT') throw Error('embedding_timeout')
  if (child.error?.code === 'ENOBUFS') throw Error('embedding_output_too_large')
  if (child.status === 103 || ['ENOENT', 'EACCES', 'EPERM'].includes(child.error?.code))
    throw Error('runtime_unavailable')
  if (child.error || child.signal || child.status !== 0) {
    const reason = child.stderr?.toString().trim()
    if (['resource_digest_mismatch', 'resource_unavailable', 'runtime_mismatch'].includes(reason))
      throw Error(reason)
    throw Error('embedding_failed')
  }
  try {
    const { scores, truncated, startupMs, preprocessingMs, inferenceMs } =
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(child.stdout))
    if (!Array.isArray(scores) || scores.length !== texts.length - 1 || !scores.every(validScore)
      || !Array.isArray(truncated) || truncated.length !== texts.length
      || !truncated.every(x => typeof x === 'boolean')
      || ![startupMs, preprocessingMs, inferenceMs].every(x => Number.isFinite(x) && x >= 0)) throw Error()
    return { scores, truncated, timing: { startupMs, preprocessingMs, inferenceMs,
      elapsedMs: performance.now() - start } }
  } catch {
    throw Error('invalid_embedding_output')
  }
}

function unique(ids) {
  if (!Array.isArray(ids) || !ids.every(valid)) throw Error('invalid_ids')
  return [...new Set(ids)]
}

// Multiplying by lcm(1..6) makes equal reciprocal sums exact.
// Preserve lexical order first, then semantic order for remaining ties.
function checkScope(lexical, ids, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.results) throw Error('invalid_limit')
  const scope = new Set(ids)
  const words = unique(lexical)
  if (words.some(id => !scope.has(id))) throw Error('outside_scope')
  return words
}

export function compare(lexical, candidates, limit = limits.results) {
  if (!Array.isArray(candidates) || candidates.length > limits.summaries
    || !candidates.every(c => valid(c?.id) && validScore(c.score))) throw Error('invalid_candidates')
  const semantic = unique([...candidates].sort((a, b) => b.score - a.score).map(c => c.id))
  const words = checkScope(lexical, semantic, limit)
  const sums = new Map()
  for (const list of [words, semantic]) {
    list.slice(0, limits.fusionDepth).forEach((id, i) => sums.set(id, (sums.get(id) ?? 0) + 60 / (i + 1)))
  }
  const fused = [...sums.keys()].sort((a, b) => sums.get(b) - sums.get(a))
  return { lexical: words.slice(0, limit), semantic: semantic.slice(0, limit), fused: fused.slice(0, limit) }
}

// Supply the actual lexical order and the complete, already authorized scope.
// An empty ranking only indicates absence of candidates. No answer threshold.
export function rank({ query, documents, lexical, limit = limits.results }, resources, projectRoot = process.cwd()) {
  checkQuery(query)
  if (!Array.isArray(documents) || documents.length > limits.summaries) throw Error('scope_too_large')
  const ids = unique(documents.map(doc => doc?.id))
  if (ids.length !== documents.length) throw Error('duplicate_document')
  const words = checkScope(lexical, ids, limit)
  let prefixes = 0
  const texts = documents.map(({ summary }) => {
    if (!valid(summary)) throw Error('invalid_summary')
    const chars = [...summary]
    if (chars.length > limits.summaryCharacters) prefixes++
    const prefix = chars.slice(0, limits.summaryCharacters).join('')
    if (!prefix.trim()) throw Error('invalid_summary')
    return prefix
  })
  const { scores, truncated, timing } = encode(resources, projectRoot, [query, ...texts])
  const rankings = compare(words, ids.map((id, i) => ({ id, score: scores[i] })), limit)
  return { rankings, timing, limits, candidates: ids.length, prefixes,
    queryTruncated: truncated[0], summariesTruncated: truncated.slice(1).filter(Boolean).length }
}
