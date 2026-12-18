import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { review } from '../../dist/domain/knowledge.js'
import { metadata, validator } from '../../dist/domain/records.js'
import { current, home, inside } from '../../dist/store/bindings.js'
import { withReadOnlyProject } from '../../dist/store/project.js'
import { extension, fingerprint, folders } from '../../dist/store/recall-catalog.js'
import { loadRejectedIds } from '../../dist/store/rejected.js'
import { inspectCurrentScope } from '../../dist/retrieval/query.js'
import { scopedSearch } from '../../dist/retrieval/scoped-search.js'
import { expansion, supplement } from '../korean/terms.mjs'
import { checkQuery, limits, rank } from './rank.mjs'
import { refine, shortlist } from './shortlist.mjs'

const validate = validator('memory_recall')
class Hold extends Error {}
function ensure(ok, reason = 'incomplete_source') {
  if (!ok) throw new Hold(reason)
}

function binding() {
  const configured = process.env.MOONSHOT_MEMORY_HOME
  const standard = join(homedir(), '.moonshot-memory')
  ensure(configured && isAbsolute(configured) && relative(standard, home()) && !inside(standard, home()),
    'isolated_home_required')
  ensure(!relative(home(), realpathSync.native(home())), 'isolated_home_required')
  ensure(lstatSync(join(home(), 'bindings.json'), { throwIfNoEntry: false })?.isFile(), 'unbound')
  const bound = current()
  ensure(!process.env.MOONSHOT_MEMORY_BINDING || process.env.MOONSHOT_MEMORY_BINDING === bound.binding_id, 'unbound')
  return bound
}

// The read-only project verifies indexed file bytes and rebuilds the superseded
// set in memory. Also detect omitted files, forged index columns and broken joins.
// SQL only checks parity. No SQL predicate grants eligibility.
function audit(p) {
  const verify = ok => ensure(ok, 'index_mismatch')
  let files = 0
  for (const folder of Object.values(folders)) {
    for (const file of readdirSync(join(p.root, folder), { withFileTypes: true })) {
      if (!file.name.endsWith(extension(folder))) continue
      const record = p.lookup(file.name.slice(0, -extension(folder).length))?.record
      verify(file.isFile() && record && folders[record.kind] === folder)
      files++
    }
  }
  verify(files === p.entries.size)
  const rows = p.db.prepare('SELECT d.id,d.kind,d.task_id,d.review,d.recorded_at,s.title,s.body ' +
    'FROM docs d JOIN search s ON s.rowid=d.rid').all()
  verify(rows.length === files)
  const links = new Map()
  for (const row of rows) {
    const r = p.lookup(row.id)?.record
    verify(r && r.kind === row.kind && r.task_id === row.task_id && p.review(r) === row.review
      && r.recorded_at === row.recorded_at)
    if (r.kind === 'wiki') verify(row.title === r.title.normalize()
      && row.body === [r.summary, ...(r.topics ?? [])].join(' ').normalize())
    for (const ref of r.refs) links.set([r.id, ref.relation, ref.dst].join('/'), ref.expected_digest ?? null)
  }
  for (const row of p.db.prepare('SELECT src,relation,dst,expected_digest FROM refs').all()) {
    const key = [row.src, row.relation, row.dst].join('/')
    verify(links.get(key) === row.expected_digest && links.delete(key))
  }
  verify(!links.size)
}

// Replay review material for exactly one publication. Including unrelated
// proposals in review groups could cause the session adapter to open segments.
function publication(p, wiki, rejected, used) {
  const proposal = wiki.refs.find(r => r.relation === 'proposal')
  const note = p.lookup(proposal.dst)?.record
  ensure(note?.kind === 'note' && note.task_id === wiki.task_id && note.category === wiki.type
    && note.producer === wiki.producer && !rejected.has(note.id) && !used.has(note.id)
    && isDeepStrictEqual(metadata(note), metadata(wiki))
    && wiki.basis === (note.topics || note.event ? note.basis : undefined)
    && isDeepStrictEqual(wiki.verified, [{ by: 'user', at: wiki.recorded_at }]))
  used.add(note.id)
  const entries = new Map()
  const superseded = new Set(p.superseded)
  for (const ref of wiki.refs) {
    const entry = p.lookup(ref.dst)
    ensure(entry && entry.digest === ref.expected_digest && entry.record.task_id === wiki.task_id)
    const kind = { proposal: 'note', evidence: 'evidence', supersedes: 'wiki' }[ref.relation]
    ensure(entry.record.kind === kind)
    if (ref.relation === 'supersedes') ensure(superseded.delete(ref.dst))
    entries.set(ref.dst, entry)
  }
  // review() checks that a correction's target was live before publication.
  // The replay contains just its inputs, without the correction's own effect.
  const view = Object.assign(Object.create(p), { entries, superseded })
  const material = review(view, note.id)
  ensure(!material.rejected && !material.missing.length && material.digest === wiki.review_digest
    && material.diff.after === wiki.body && isDeepStrictEqual(material.refs, wiki.refs))
}

function watched(p, comparisons) {
  const marks = new Map()
  for (const id of comparisons.keys()) {
    for (const { path } of p.lookup(id).record.watched ?? []) {
      const file = resolve(p.binding.root, path)
      ensure(inside(p.binding.root, file))
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (info) ensure(info.isFile() && inside(p.binding.root, realpathSync.native(file)))
      marks.set(file, info ? fingerprint(info) : 'missing')
    }
  }
  return marks
}

function snapshot(request, mode) {
  const korean = mode === 'korean'
  const bound = binding()
  const read = withReadOnlyProject(bound, p => {
    audit(p)
    const rejected = loadRejectedIds(p.root, bound.project_id)
    const used = new Set()
    const scope = []
    const digests = new Map()
    let excluded = 0
    for (const { record, digest } of p.entries.values()) {
      digests.set(record.id, digest)
      if (record.kind !== 'wiki' || p.review(record) !== 'approved'
        || (request.task_id && record.task_id !== request.task_id)) continue
      if (record.producer !== 'moonmem') {
        excluded++
        continue
      }
      ensure(scope.length < (korean ? 1024 : limits.summaries), 'scope_too_large')
      publication(p, record, rejected, used)
      scope.push(record)
    }
    scope.sort((a, b) => a.id.localeCompare(b.id))
    const { lexical, current, comparisons } = inspectCurrentScope(p, { ...request, limit: limits.fusionDepth }, scope)
    for (const page of [lexical, current]) ensure(page.selection === 'applied', page.selection)
    const documents = current.wiki.map(({ id, summary }) => ({ id, summary }))
    const states = new Map(current.wiki.map(({ id, comparison }) => [id, comparison]))
    const extra = korean ? expansion(request.query) : mode === 'rerank' && refine(request.query)
    const expanded = extra ? scopedSearch(p.db, 'wiki', request, extra.title, extra.terms)
      .slice(0, limits.fusionDepth).map(row => row.id).filter(id => states.has(id)) : undefined
    return { expanded, bound, digests, rejected, documents, states, comparisons, marks: watched(p, comparisons),
      lexical: lexical.wiki.map(row => row.id).filter(id => states.has(id)),
      withheld: scope.length - documents.length, excluded }
  })
  ensure(read.index_state === 'ready', 'index_' + read.index_state)
  return read.result
}

const modelErrors = new Set(['invalid_resources', 'resource_unavailable', 'resource_digest_mismatch',
  'runtime_mismatch', 'runtime_unavailable', 'embedding_failed', 'embedding_timeout', 'input_too_large',
  'invalid_embedding_output', 'embedding_output_too_large', 'invalid_summary'])

export function semanticRecall(data, resources) {
  return recall(data, resources, 'semantic')
}

export function rerankRecall(data, resources) {
  return recall(data, resources, 'rerank')
}

export function koreanRecall(data) {
  return recall(data, undefined, 'korean')
}

function recall(data, resources, mode) {
  const korean = mode === 'korean'
  try {
    validate(data)
    if (korean) ensure(!Object.hasOwn(data, 'limit'), 'invalid_input')
    checkQuery(data.query)
    ensure(Object.keys(data).every(key => ['query', 'task_id', 'limit'].includes(key))
      && (data.limit ?? 3) <= limits.results && !data.query.includes('\0')
      && (data.task_id === undefined || (data.task_id.trim() && data.task_id.isWellFormed())), 'invalid_input')
  } catch {
    return { status: 'withheld', reason: 'invalid_input' }
  }
  let before
  try {
    before = snapshot(data, mode)
  } catch (error) {
    const reason = error instanceof Hold ? error.message : error.code === 'UNBOUND' ? 'unbound' : 'store_unverified'
    return { status: 'withheld', reason }
  }
  const { lexical, bound, states, withheld, excluded } = before
  const documents = mode === 'rerank' ? shortlist(before.documents, lexical, before.expanded) : before.documents
  let result
  try {
    if (korean) result = { rankings: supplement(lexical, before.expanded ?? lexical) }
    else result = rank({ query: data.query, documents, lexical, limit: data.limit }, resources, bound.root)
  } catch (error) {
    return { status: 'withheld', reason: modelErrors.has(error.message) ? error.message : 'embedding_failed' }
  }
  try {
    ensure(isDeepStrictEqual(before, snapshot(data, mode)))
  } catch {
    return { status: 'withheld', reason: 'scope_changed' }
  }
  const rankings = {}
  for (const [mode, ids] of Object.entries(result.rankings))
    rankings[mode] = ids.map((id, i) => ({ rank: i + 1, id, comparison: states.get(id) }))
  if (korean) return {
    status: rankings.supplemented.length ? 'candidates' : 'no_candidates',
    answer: 'not_assessed', evidence: 'requires_separate_read', ...rankings
  }
  return { status: documents.length ? 'candidates' : 'no_candidates', answer: 'not_assessed',
    evidence: 'requires_separate_read',
    scope: { kind: 'approved_local_wiki', taskRestricted: !!data.task_id, candidates: documents.length,
      ...(mode === 'rerank' ? { eligible: before.documents.length } : {}),
      withheld, excluded, lexicalDepthBeforeFiltering: limits.fusionDepth },
    limits, queryTruncated: result.queryTruncated, prefixes: result.prefixes,
    summariesTruncated: result.summariesTruncated, rankings }
}
