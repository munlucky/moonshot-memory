import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { normalizeClaim } from '../domain/claim-text.js'
import type { Wiki } from '../domain/records.js'
import { safeText } from '../domain/screen.js'
import { appendPersonal, everywhere } from '../store/everywhere.js'
import { home, type Binding } from '../store/bindings.js'
import { cachedStmt, claimHashOf, isIndexSealed } from '../store/index-seal.js'
import { withQuery, type BatchView, type MarkRow, type RecallView } from '../store/recall-index.js'
import { loadRejectedIds } from '../store/rejected.js'
import { createHash } from 'node:crypto'
import { refreshRules, RULES_FILE, RULES_FILE_LIMIT, ruleFile } from './rule-file.js'

// Measured 2026-12-22. Claude Code cuts server instructions and tool descriptions near
// 4,096 characters. Codex cuts instructions near 250 and shows a loaded tool's description whole.
const HOST_LIMIT = 4000
const characters=(text:string)=>text.length
const CODEX_LIMIT = 12000
const LEAD = "Approved rules from this project's user are listed here. Follow every rule that applies. " +
  'If the list is cut off, load the memory_recall tool before your first edit. Its description lists the rules.'

type Rule = {id:string, text:string, lesson?:true}
// Only the count leaves the store. Unapproved text stays behind the user's review.
const waiting = (n:number) => n+(n===1 ? ' proposed memory waits' : ' proposed memories wait')+" for the user's review and "+
  'has no effect yet. End your first reply with one line that says so and gives this command: moonmem review --interactive'

// The auto loop asks about its own finds, so they are not counted here.
export const AUTO_TASK = 'auto'

function sealedOf(p: RecallView): boolean {
  if (!(p.db instanceof DatabaseSync)) return false
  if (p.sealed !== undefined) return p.sealed && p.sealedDb === p.db
  return isIndexSealed(p.db)
}

// Review groups exact repeats by verified source. Here equal text in one task counts once,
// decided from the index and the notes alone, so connecting never scans the store.
export function pendingCount(p: RecallView) {
  const {project_id} = p.binding
  const rejected = loadRejectedIds(join(home(),'projects',project_id),project_id)
  const open = new Map<string,boolean>()
  if (p.sealedVerified) {
    const rows = cachedStmt(p.db, `
      WITH unapproved AS (
        SELECT DISTINCT task_id, claim_hash FROM note_meta n
        WHERE task_id<>? AND NOT EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal')
      )
      SELECT n.id, n.task_id, n.category, n.basis, n.claim_hash, n.target_id,
             EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal') AS published
      FROM note_meta n
      JOIN unapproved u ON u.task_id=n.task_id AND u.claim_hash=n.claim_hash
      WHERE n.task_id<>?`).all(AUTO_TASK, AUTO_TASK) as
      Array<{ id: string, task_id: string, category: string, basis: string, claim_hash: string, target_id: string | null, published: number }>
    for (const row of rows) {
      if (rejected.has(row.id)) continue
      const key = `${row.task_id}\0${row.category}\0${row.basis}\0${row.claim_hash}\0${row.target_id ?? ''}`
      open.set(key, (open.get(key) ?? true) && !row.published)
    }
    let count = 0
    for (const v of open.values()) if (v) count++
    return count
  }
  if (sealedOf(p)) {
    const unapproved = cachedStmt(p.db, `SELECT id, task_id, claim_hash FROM note_meta n
      WHERE task_id<>? AND NOT EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal')`).all(AUTO_TASK) as
      Array<{ id: string, task_id: string, claim_hash: string }>
    const active = unapproved.filter(r => !rejected.has(r.id))
    if (!active.length) return 0
    const pairs = new Map<string, Set<string>>()
    for (const r of active) {
      let set = pairs.get(r.task_id)
      if (!set) { set = new Set(); pairs.set(r.task_id, set) }
      set.add(r.claim_hash)
    }
    const stmt = cachedStmt(p.db, `SELECT n.id, EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal') AS published
      FROM note_meta n WHERE n.task_id=? AND n.claim_hash=?`)
    for (const [tid, hashes] of pairs) {
      for (const h of hashes) {
        for (const row of stmt.all(tid, h) as Array<{ id: string, published: number }>) {
          if (rejected.has(row.id)) continue
          const note = p.lookup(row.id)?.record
          if (note?.kind!=='note' || note.task_id===AUTO_TASK) continue
          const key = JSON.stringify([note.task_id,note.category,note.basis,normalizeClaim(note.claim),note.target_id])
          open.set(key,(open.get(key) ?? true) && !row.published)
        }
      }
    }
    return [...open.values()].filter(Boolean).length
  }
  const rows = p.db.prepare(`SELECT id, EXISTS(SELECT 1 FROM refs WHERE dst=docs.id AND relation='proposal') AS published
    FROM docs WHERE kind='note'`).all()
  for (const row of rows) {
    if (rejected.has(String(row.id))) continue
    const note = p.lookup(String(row.id))?.record
    if (note?.kind!=='note' || note.task_id===AUTO_TASK) continue
    const key = JSON.stringify([note.task_id,note.category,note.basis,normalizeClaim(note.claim),note.target_id])
    open.set(key,(open.get(key) ?? true) && !row.published)
  }
  return [...open.values()].filter(Boolean).length
}

export type StandingRules = {instructions:string, description:(tool:string, client:string)=>string, target:(id:string)=>string}

function ruleRows(p:RecallView) {
  if (sealedOf(p)) {
    return cachedStmt(p.db, `SELECT w.id FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.is_stated IN (1,2) AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      ORDER BY w.recorded_at DESC, w.id`).all()
  }
  return p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND
    (review='approved' OR EXISTS(SELECT 1 FROM refs WHERE src=docs.id AND relation='supersedes'))
    ORDER BY recorded_at DESC, id`).all()
}

function lessonRows(p:RecallView) {
  if (sealedOf(p)) {
    return cachedStmt(p.db, `SELECT w.id FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.type='lesson' AND d.review='approved'
      ORDER BY w.recorded_at DESC, w.id`).all()
  }
  return p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' ORDER BY recorded_at DESC, id`).all()
}

function collectSealedRuleMarkRows(p: RecallView, includePendingNotes: boolean): MarkRow[] | undefined {
  const baseRows = cachedStmt(p.db, `
    WITH raw_targets AS (
      SELECT w.id AS id, 1 AS req FROM wiki_claims w JOIN docs d ON d.id=w.id
        WHERE w.is_stated IN (1,2) AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      UNION ALL
      SELECT w.supersedes_id AS id, 0 AS req FROM wiki_claims w JOIN docs d ON d.id=w.id
        WHERE w.is_stated IN (1,2) AND w.supersedes_id IS NOT NULL AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      UNION ALL
      SELECT w.proposal_id AS id, CASE WHEN w.is_stated=1 THEN 1 ELSE 0 END AS req FROM wiki_claims w JOIN docs d ON d.id=w.id
        WHERE w.is_stated IN (1,2) AND w.proposal_id IS NOT NULL AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      UNION ALL
      SELECT pw.proposal_id AS id, CASE WHEN pw.is_stated=1 THEN 1 ELSE 0 END AS req FROM wiki_claims w JOIN docs d ON d.id=w.id JOIN wiki_claims pw ON pw.id=w.supersedes_id
        WHERE w.is_stated IN (1,2) AND pw.proposal_id IS NOT NULL AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      UNION ALL
      SELECT w.id AS id, 1 AS req FROM wiki_claims w JOIN docs d ON d.id=w.id
        WHERE w.type='lesson' AND d.review='approved'
      UNION ALL
      SELECT r.dst AS id, 0 AS req FROM wiki_claims w JOIN docs d ON d.id=w.id JOIN refs r ON r.src=w.id AND r.relation='evidence'
        WHERE w.type='lesson' AND d.review='approved'
    ),
    target_ids AS (SELECT id, MAX(req) AS req FROM raw_targets GROUP BY id)
    SELECT t.req, d.id, d.relative_path, m.mark, d.digest
    FROM target_ids t
    LEFT JOIN docs d ON d.id=t.id
    LEFT JOIN file_marks m ON m.id=d.id`).all() as Array<{ req: number, id: string | null, relative_path: string | null, mark: string | null, digest: string | null }>
  const byId = new Map<string, MarkRow>()
  for (const r of baseRows) {
    if (r.id === null) {
      if (r.req) return undefined
      continue
    }
    if (r.mark === null) return undefined
    byId.set(r.id, { id: r.id, relative_path: r.relative_path!, mark: r.mark, digest: r.digest! })
  }
  if (includePendingNotes) {
    const { project_id } = p.binding
    const rejected = loadRejectedIds(join(home(), 'projects', project_id), project_id)
    const noteRows = cachedStmt(p.db, `
      WITH unapproved AS (
        SELECT DISTINCT task_id, claim_hash FROM note_meta n
        WHERE task_id<>? AND NOT EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal')
      )
      SELECT d.id, d.relative_path, m.mark, d.digest
      FROM note_meta n
      JOIN unapproved u ON u.task_id=n.task_id AND u.claim_hash=n.claim_hash
      JOIN docs d ON d.id=n.id
      LEFT JOIN file_marks m ON m.id=d.id
      WHERE n.task_id<>?`).all(AUTO_TASK, AUTO_TASK) as Array<{ id: string, relative_path: string, mark: string | null, digest: string }>
    for (const r of noteRows) {
      if (rejected.has(r.id)) continue
      if (r.mark === null) return undefined
      if (!byId.has(r.id)) byId.set(r.id, { id: r.id, relative_path: r.relative_path, mark: r.mark, digest: r.digest })
    }
  }
  return [...byId.values()]
}

// Only verified lessons can select their evidence for the second batch.
export async function prepareRules(p: BatchView) {
  if (p.sealed && p.verifyMarkRows) {
    const rows = collectSealedRuleMarkRows(p, false)
    if (rows && await p.verifyMarkRows(rows)) {
      p.sealedVerified = true
      return
    }
  }
  const rIds = ruleRows(p).map(row=>String(row.id))
  const lIds = lessonRows(p).map(row=>String(row.id))
  const ids = [...new Set([...rIds, ...lIds])]
  await p.prefetch(ids)
  const extra: string[] = []
  for (const id of ids) {
    const r = p.lookup(id)?.record
    if (r?.kind !== 'wiki') continue
    if (r.type === 'lesson' && p.review(r) === 'approved') {
      for (const ref of r.refs) if (ref.relation === 'evidence') extra.push(ref.dst)
    } else if (r.type !== 'lesson') {
      if (r.basis === undefined) {
        const prop = r.refs.find(ref => ref.relation === 'proposal')
        if (prop) extra.push(prop.dst)
      }
      const sup = r.refs.find(ref => ref.relation === 'supersedes')
      if (sup) extra.push(sup.dst)
    }
  }
  if (extra.length) await p.prefetch(extra)
}

export async function prepareStandingRules(p: BatchView, askReview = true) {
  if (p.sealed && p.verifyMarkRows) {
    const rows = collectSealedRuleMarkRows(p, askReview)
    if (rows && await p.verifyMarkRows(rows)) {
      p.sealedVerified = true
      return
    }
  }
  const rIds = ruleRows(p).map(row=>String(row.id))
  const lIds = lessonRows(p).map(row=>String(row.id))
  const noteIds: string[] = []
  if (askReview) {
    const {project_id} = p.binding
    const rejected = loadRejectedIds(join(home(),'projects',project_id),project_id)
    if (sealedOf(p)) {
      const unapproved = cachedStmt(p.db, `SELECT id, task_id, claim_hash FROM note_meta n
        WHERE task_id<>? AND NOT EXISTS(SELECT 1 FROM refs WHERE dst=n.id AND relation='proposal')`).all(AUTO_TASK) as
        Array<{ id: string, task_id: string, claim_hash: string }>
      const active = unapproved.filter(r => !rejected.has(r.id))
      if (active.length) {
        const pairs = new Map<string, Set<string>>()
        for (const r of active) {
          let set = pairs.get(r.task_id)
          if (!set) { set = new Set(); pairs.set(r.task_id, set) }
          set.add(r.claim_hash)
        }
        const stmt = cachedStmt(p.db, 'SELECT id FROM note_meta WHERE task_id=? AND claim_hash=?')
        for (const [tid, hashes] of pairs) {
          for (const h of hashes) {
            for (const row of stmt.all(tid, h) as Array<{ id: string }>) {
              if (!rejected.has(row.id)) noteIds.push(row.id)
            }
          }
        }
      }
    } else {
      for (const row of p.db.prepare("SELECT id FROM docs WHERE kind='note'").all()) {
        if (!rejected.has(String(row.id))) noteIds.push(String(row.id))
      }
    }
  }
  const firstIds = [...new Set([...rIds, ...lIds, ...noteIds])]
  await p.prefetch(firstIds)
  const extra: string[] = []
  for (const id of firstIds) {
    const r = p.lookup(id)?.record
    if (r?.kind !== 'wiki') continue
    if (r.type === 'lesson' && p.review(r) === 'approved') {
      for (const ref of r.refs) if (ref.relation === 'evidence') extra.push(ref.dst)
    } else if (r.type !== 'lesson') {
      if (r.basis === undefined) {
        const prop = r.refs.find(ref => ref.relation === 'proposal')
        if (prop) extra.push(prop.dst)
      }
      const sup = r.refs.find(ref => ref.relation === 'supersedes')
      if (sup) extra.push(sup.dst)
    }
  }
  if (extra.length) await p.prefetch(extra)
}

// Hosts rarely search memory on their own. Current user decisions are few and short,
// so state them once when the host connects. Everything else stays behind recall.
export function currentRules(p: RecallView) {
  const rules: Rule[] = []
  const seen = new Set<string>()
  if (p.sealedVerified) {
    const rows = cachedStmt(p.db, `SELECT w.id, w.claim_hash, w.safe_text, d.review, w.is_stated, w.supersedes_id,
        pw.claim_hash AS prior_hash, pw.is_stated AS prior_stated,
        pd.digest AS prior_digest, sr.expected_digest AS sup_expected
      FROM wiki_claims w
      JOIN docs d ON d.id=w.id
      LEFT JOIN refs sr ON sr.src=w.id AND sr.relation='supersedes' AND sr.dst=w.supersedes_id
      LEFT JOIN wiki_claims pw ON pw.id=w.supersedes_id
      LEFT JOIN docs pd ON pd.id=w.supersedes_id
      WHERE w.is_stated IN (1,2) AND (d.review='approved' OR w.supersedes_id IS NOT NULL)
      ORDER BY w.recorded_at DESC, w.id`).all() as Array<{
        id: string, claim_hash: string, safe_text: string, review: string, is_stated: number, supersedes_id: string | null,
        prior_hash: string | null, prior_stated: number | null,
        prior_digest: string | null, sup_expected: string | null
      }>
    const seenHash = new Set<string>()
    for (const row of rows) {
      if (row.is_stated === 2 || row.prior_stated === 2) {
        const record = p.lookup(row.id)?.record
        if (record?.kind !== 'wiki' || !stated(p, record)) continue
        const text = normalizeClaim(record.body)
        const h = claimHashOf(text)
        if (p.review(record) === 'approved' && !seenHash.has(h)) {
          seenHash.add(h)
          rules.push({ id: record.id, text: safeText(text) })
        }
        const prior = previousRule(p, record)
        if (prior) seenHash.add(claimHashOf(prior.body))
        continue
      }
      if (row.review === 'approved' && !seenHash.has(row.claim_hash)) {
        seenHash.add(row.claim_hash)
        rules.push({ id: row.id, text: row.safe_text })
      }
      if (row.supersedes_id && row.prior_hash !== null && row.prior_stated === 1 && row.prior_digest === row.sup_expected) {
        seenHash.add(row.prior_hash)
      }
    }
  } else {
    // Read corrections in approval order too. A later correction of B must not
    // resurrect another copy of A after A -> B -> C.
    const rows = ruleRows(p)
    for (const row of rows) {
      const record = p.lookup(String(row.id))?.record
      if (record?.kind!=='wiki' || !stated(p,record)) continue
      const text = normalizeClaim(record.body)
      if (p.review(record)==='approved' && !seen.has(text)) {
        seen.add(text)
        rules.push({id:record.id,text:safeText(text)})
      }
      const prior = previousRule(p,record)
      if (prior) seen.add(normalizeClaim(prior.body))
    }
  }
  // Short IDs leave room for more rules. They only mean something in this project.
  const short = new Map<string,string[]>()
  for (const {id} of rules) short.set(id.slice(0,8),[...(short.get(id.slice(0,8)) ?? []),id])
  const label = (id:string) => short.get(id.slice(0,8))!.length===1 ? id.slice(0,8) : id
  return {rules,short,line:(rule:Rule) => '- ['+label(rule.id)+'] '+rule.text}
}

const CORRECT = 'The ID in brackets is for memory tools only. When the user replaces a listed rule so that it no longer holds, ' +
  'call memory_propose with kind correction, basis user_statement, that ID as target_id and their new statement as claim. ' +
  'When both can be followed together, propose the new one as a separate rule.'

// Hosts never searched for approved lessons on their own (H88: 2/8, the same as no memory).
// A lesson is a past observation, so it carries the date and files of the check that backed it.
function approvedLessons(p: RecallView) {
  const lessons: string[] = []
  if (p.sealedVerified) {
    const lRows = cachedStmt(p.db, `SELECT w.id, w.safe_text FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.type='lesson' AND d.review='approved'
      ORDER BY w.recorded_at DESC, w.id`).all() as Array<{ id: string, safe_text: string }>
    if (!lRows.length) return lessons
    const evRows = cachedStmt(p.db, `SELECT r.src AS lesson_id, em.observed_at, em.watched_json
      FROM wiki_claims w
      JOIN docs d ON d.id=w.id
      JOIN refs r ON r.src=w.id AND r.relation='evidence'
      JOIN docs ed ON ed.id=r.dst AND ed.digest=r.expected_digest
      JOIN evidence_meta em ON em.id=ed.id
      WHERE w.type='lesson' AND d.review='approved'
        AND em.source='check' AND em.observed='passed'`).all() as
      Array<{ lesson_id: string, observed_at: string, watched_json: string }>
    const best = new Map<string, { at: string, watchedJson: string, tied: boolean }>()
    for (const ev of evRows) {
      const cur = best.get(ev.lesson_id)
      if (!cur || cur.at < ev.observed_at) {
        best.set(ev.lesson_id, { at: ev.observed_at, watchedJson: ev.watched_json, tied: false })
      } else if (cur.at === ev.observed_at && cur.watchedJson !== ev.watched_json) {
        cur.tied = true
      }
    }
    for (const row of lRows) {
      const pick = best.get(row.id)
      if (pick?.tied) {
        // Rare exact timestamp tie with differing watched lists: resolve in original refs order.
        const record = p.lookup(row.id)?.record
        if (record?.kind !== 'wiki' || record.type !== 'lesson') continue
        let latest: { at: string, paths: string[] } | undefined
        for (const ref of record.refs) {
          if (ref.relation !== 'evidence') continue
          const found = p.lookup(ref.dst)
          const check = found && found.digest === ref.expected_digest ? found.record : undefined
          if (check?.kind === 'evidence' && check.source === 'check' && check.observed === 'passed' && (!latest || latest.at < check.observed_at))
            latest = { at: check.observed_at, paths: check.watched.map(w => w.path) }
        }
        const basis = latest ? ' (check passed ' + latest.at.slice(0, 10) + (latest.paths.length ? ', against ' + latest.paths.join(', ') : '') + ')' : ''
        lessons.push('- ' + safeText(normalizeClaim(record.body)) + basis)
        continue
      }
      let basis = ''
      if (pick) {
        const paths = pick.watchedJson === '[]' ? [] : (JSON.parse(pick.watchedJson) as Array<{ path: string }>).map(w => w.path)
        basis = ' (check passed ' + pick.at.slice(0, 10) + (paths.length ? ', against ' + paths.join(', ') : '') + ')'
      }
      lessons.push('- ' + row.safe_text + basis)
    }
    return lessons
  }
  const rows = lessonRows(p)
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || record.type!=='lesson') continue
    let latest: {at:string, paths:string[]}|undefined
    for (const ref of record.refs) {
      if (ref.relation!=='evidence') continue
      const found = p.lookup(ref.dst)
      const check = found && found.digest===ref.expected_digest ? found.record : undefined
      if (check?.kind==='evidence' && check.source==='check' && check.observed==='passed' && (!latest || latest.at<check.observed_at))
        latest = {at:check.observed_at,paths:check.watched.map(w=>w.path)}
    }
    const basis = latest ? ' (check passed '+latest.at.slice(0,10)+(latest.paths.length ? ', against '+latest.paths.join(', ') : '')+')' : ''
    lessons.push('- '+safeText(normalizeClaim(record.body))+basis)
  }
  return lessons
}

const LESSONS = 'Approved lessons from earlier work in this project are listed below. ' +
  'They record what a past check showed. Compare each one with the current code before you rely on it; the current code wins.'

function formatRuleBlock(rules: Rule[], line: (rule: Rule) => string, lessons: string[]): {count:number, lessons:number, body:string, side?:string} {
  const parts = rules.length ? ["Approved rules from this project's user are listed here. Follow every rule that applies.",CORRECT,...rules.map(line)] : []
  if (lessons.length) parts.push(LESSONS,...lessons)
  const full = parts.length ? parts.join('\n') : 'This project has no approved rules at the moment.'
  const base = {count:rules.length,lessons:lessons.length}
  if (Buffer.byteLength(full)<=RULES_FILE_LIMIT) return {...base,body:full}
  // Past what Codex reads, the block points to a file searched like any rule file (H91 G, H93).
  const version = createHash('sha256').update(full).digest('hex').slice(0,12)
  const body = ["Approved rules from this project's user are in "+RULES_FILE+', '+parts.length+' lines (version '+version+
    '), too many to read whole. Before your first edit, search '+RULES_FILE+' with Grep for the key terms of your task '+
    '(file type, tool, language, naming) and follow every matching rule.',CORRECT].join('\n')
  return {...base,body,side:full}
}

// The same rules as a block for a file the host always reads. No path: the file may move with the repository.
export function ruleBlock(p: RecallView): {count:number, lessons:number, body:string, side?:string} {
  const {rules,line} = currentRules(p)
  const lessons = approvedLessons(p)
  return formatRuleBlock(rules,line,lessons)
}

// With automatic learning on, a review is no chore of every session. The report still counts what waits.
export function standingRules(p: RecallView, askReview = true): StandingRules|undefined {
  const {rules,short,line:ruleLine} = currentRules(p)
  // A host that cannot see the block gets the lessons after the rules (H88 2/8, H94).
  const rawLessons = approvedLessons(p)
  const lessons = rawLessons.map(text=>({id:'',text,lesson:true as const}))
  const items: Rule[] = lessons.length ? [...rules,{id:'',text:LESSONS,lesson:true},...lessons] : rules
  const line = (item:Rule) => item.lesson ? item.text : ruleLine(item)
  const {body,side} = formatRuleBlock(rules,ruleLine,rawLessons)
  const files = [ruleFile(p.binding.root,'claude',body,side),ruleFile(p.binding.root,'codex',body,side)]
  const shown = files.filter(f=>f.state==='current' && f.whole)
  const old = files.filter(f=>f.state==='stale' || f.state==='conflict').map(f=>f.name)
  const pending = askReview ? pendingCount(p) : 0
  const notice = [old.length ? 'The moonmem rule block in '+old.join(' and ')+' is out of date. '+
    (rules.length ? 'Follow this list instead.' : 'Ignore it.') : '',pending ? waiting(pending) : ''].filter(Boolean).join('\n')
  const personal=everywhere()
  if (!items.length) {
    const instructions=appendPersonal(notice,HOST_LIMIT,personal,characters)
    return instructions ? {instructions,target:id=>id,description:(tool,client)=>/codex/i.test(client)
      ? appendPersonal(notice ? tool+'\n\n'+notice : tool,CODEX_LIMIT,personal,characters) : tool} : undefined
  }
  const head = (rules.length ? LEAD+'\nThey apply to work in '+p.binding.root+'. Ignore them for any other folder. '+CORRECT
    : 'The lessons below apply to work in '+p.binding.root+'. Ignore them for any other folder.')+(notice && '\n'+notice)
  // Claude Code reads the instructions before its name is known, so a host that cannot see
  // the file is sent to the tool description, which then holds the whole list.
  const inFile = shown.some(f=>f.host==='claude')
  const first = inFile
    ? {text:"Approved rules from this project's user are in the moonmem block of "+shown.map(f=>f.name).join(' and ')+
        '. If you cannot see that block, load the memory_recall tool before your first edit. Its description lists the rules.'+(notice && '\n'+notice),rest:items}
    : fit(head,items,line,HOST_LIMIT,n=>n+' more in the description of the memory_recall tool.')
  const more = (n:number) => n+' more not shown. Search them with memory_recall.'
  return {
    instructions:first.rest.length && !inFile ? first.text : appendPersonal(first.text,HOST_LIMIT,personal,characters),
    description:(tool,client) => {
      const codex = /codex/i.test(client)
      const host = codex ? 'codex' : client==='claude-code' ? 'claude' : undefined
      if (shown.some(f=>f.host===host)) return codex ? appendPersonal(notice ? tool+'\n\n'+notice : tool,CODEX_LIMIT,personal,characters) : tool
      const rest = codex ? [...items] : [...first.rest]
      if (!rest.length) return tool
      if (rest[0]!.lesson && rest[0]!.text!==LESSONS) rest.unshift({id:'',text:LESSONS,lesson:true})
      const result = fit(tool+"\n\nApproved rules from this project's user"+(codex || inFile ? '' : ', continued')+
        '. Follow every rule that applies.'+(codex && notice ? '\n'+notice : ''),rest,line,codex ? CODEX_LIMIT : HOST_LIMIT,more).text
      return appendPersonal(result,codex ? CODEX_LIMIT : HOST_LIMIT,personal,characters)
    },
    target:id => {
      const ids = short.get(id)
      return ids?.length===1 ? ids[0]! : id
    }
  }
}

// Never shorten a rule: a clipped condition can reverse its meaning.
function fit(head:string, rules:Rule[], line:(rule:Rule)=>string, limit:number, more:(n:number)=>string) {
  const lines = [head]
  const rest: Rule[] = []
  let size = head.length+1+more(rules.length).length
  for (const rule of rules) {
    const text = line(rule)
    if (size+1+text.length>limit) {
      rest.push(rule)
      continue
    }
    lines.push(text)
    size += 1+text.length
  }
  if (rest.length) lines.push(more(rest.length))
  return {text:lines.join('\n'),rest}
}

function previousRule(p:RecallView, record:Wiki) {
  const link = record.refs.find(ref=>ref.relation==='supersedes')
  if (!link) return
  const target = p.lookup(link.dst)
  if (target?.record.kind==='wiki' && target.digest===link.expected_digest && stated(p,target.record))
    return target.record
}

// An independent approval is still valid history. Describe only the relationship
// between visible hits, without exposing IDs or text from intermediate records.
export function ruleConflicts(p:RecallView, hits: {id:string}[]) {
  if (hits.length<2) return []
  const page = hits.map(hit=>p.lookup(hit.id)?.record).filter((r):r is Wiki=>r?.kind==='wiki')
  if (!page.some(r=>r.type==='correction')) return []
  if (sealedOf(p)) {
    // Only trace files if some correction on this page has an ancestor whose claim_hash also appears on this page.
    const pageHashes = new Set(page.map(r => claimHashOf(r.body)))
    const byIdStmt = cachedStmt(p.db, 'SELECT claim_hash, supersedes_id FROM wiki_claims WHERE id=?')
    let possible = false
    for (const rule of page) {
      if (rule.type !== 'correction') continue
      const visited = new Set<string>([rule.id])
      let nextId = rule.refs.find(r => r.relation === 'supersedes')?.dst
      while (nextId && !visited.has(nextId)) {
        visited.add(nextId)
        const prior = byIdStmt.get(nextId) as { claim_hash: string, supersedes_id: string | null } | undefined
        if (!prior) break
        if (pageHashes.has(prior.claim_hash)) { possible = true; break }
        nextId = prior.supersedes_id ?? undefined
      }
      if (possible) break
    }
    if (!possible) return []
  }
  const latest = new Map<string,Wiki>()
  for (const rule of page) {
    if (!stated(p,rule)) continue
    const text = normalizeClaim(rule.body)
    const other = latest.get(text)
    if (!other || other.recorded_at<rule.recorded_at) latest.set(text,rule)
  }
  const warnings = new Set<string>()
  for (const rule of latest.values()) {
    let cursor = rule
    const visited = new Set<string>()
    while (cursor.type==='correction' && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      const prior = previousRule(p,cursor)
      if (!prior) break
      const copy = latest.get(normalizeClaim(prior.body))
      if (copy && copy.id!==rule.id && copy.recorded_at<cursor.recorded_at)
        warnings.add(copy.id+' 문안은 '+rule.id+' 정정 이력의 이전 지시와 같습니다.')
      cursor = prior
    }
  }
  return [...warnings]
}

// Approval of an observation does not make it a user instruction.
function stated(p: RecallView, record: Wiki) {
  if (record.type==='lesson') return false
  if (record.basis!==undefined) return record.basis==='user_statement'
  const proposal = record.refs.find(ref=>ref.relation==='proposal')
  const source = proposal && p.lookup(proposal.dst)
  return source?.record.kind==='note' && source.digest===proposal!.expected_digest && source.record.basis==='user_statement'
}

// Connecting already hides an approved copy of text a later correction replaced (currentRules).
// Recall showed that copy alone and hosts applied the old value every time (R16: 8/8).
// Map each such copy on the page to the rule that holds now. Text approved again after
// the correction is a current decision and stays.
export function supersededCopies(p:RecallView, hits:{id:string}[]) {
  const found = new Map<string,Wiki>()
  const rules = hits.map(hit=>p.lookup(hit.id)?.record).filter((r):r is Wiki=>r?.kind==='wiki' && r.type!=='lesson' && p.review(r)==='approved')
  if (!rules.length) return found
  const isSealed = sealedOf(p)
  if (isSealed) {
    // Fast indexed check BEFORE calling stated(p, r) (which reads proposal notes from disk):
    // a copy can only be superseded if a superseded wiki shares its normalized claim_hash.
    const ruleHashes = [...new Set(rules.map(r => claimHashOf(r.body)))]
    const ph = ruleHashes.map(() => '?').join(',')
    const anyMatch = p.db.prepare(`SELECT 1 FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.claim_hash IN (${ph}) AND d.review='superseded' LIMIT 1`).get(...ruleHashes)
    if (!anyMatch) return found
    const page = rules.filter(r=>stated(p,r))
    if (!page.length) return found
    const texts = new Set(page.map(r=>normalizeClaim(r.body)))
    const targetHashes = new Set([...texts].map(t => claimHashOf(t)))
    // Check in SQLite whether any superseded rule in any correction chain matches a hit on this page.
    const chainRows = cachedStmt(p.db, `SELECT w.id, w.claim_hash, w.is_stated, w.supersedes_id, w.recorded_at, d.review
      FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.supersedes_id IS NOT NULL OR d.review='superseded'`).all() as
      Array<{ id: string, claim_hash: string, is_stated: number, supersedes_id: string | null, recorded_at: string, review: string }>
    const byId = new Map(chainRows.map(r => [r.id, r]))
    const candidateHeads: string[] = []
    for (const row of chainRows) {
      if (row.review !== 'approved' || !row.supersedes_id || row.is_stated === 0) continue
      let cur: typeof row | undefined = row
      const visited = new Set<string>()
      let matched = false
      while (cur?.supersedes_id && !visited.has(cur.id)) {
        visited.add(cur.id)
        const prev = byId.get(cur.supersedes_id)
        if (!prev) break
        if (targetHashes.has(prev.claim_hash) && prev.claim_hash !== row.claim_hash) {
          matched = true
          break
        }
        cur = prev
      }
      if (matched) candidateHeads.push(row.id)
    }
    if (!candidateHeads.length) return found
    candidateHeads.sort((a, b) => {
      const ra = byId.get(a)!, rb = byId.get(b)!
      return (rb.recorded_at < ra.recorded_at ? -1 : rb.recorded_at > ra.recorded_at ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0)
    })
    const replaced = new Map<string,{at:string, now:Wiki}>()
    for (const headId of candidateHeads) {
      const head = p.lookup(headId)?.record
      if (head?.kind!=='wiki' || !stated(p,head)) continue
      const own = normalizeClaim(head.body)
      let cursor = head
      const visited = new Set<string>()
      while (cursor.type==='correction' && !visited.has(cursor.id)) {
        visited.add(cursor.id)
        const prior = previousRule(p,cursor)
        if (!prior) break
        const text = normalizeClaim(prior.body)
        if (texts.has(text) && text!==own && !replaced.has(text)) replaced.set(text,{at:cursor.recorded_at,now:head})
        cursor = prior
      }
    }
    const againStmt = cachedStmt(p.db, `SELECT w.id FROM wiki_claims w JOIN docs d ON d.id=w.id
      WHERE w.claim_hash=? AND d.review='approved' AND w.recorded_at>?`)
    for (const copy of page) {
      const text = normalizeClaim(copy.body)
      const link = replaced.get(text)
      if (!link || copy.recorded_at >= link.at) continue
      const reapproved = (againStmt.all(claimHashOf(text), link.at) as Array<{ id: string }>).some(row => {
        const r = p.lookup(row.id)?.record
        return r?.kind==='wiki' && stated(p,r) && normalizeClaim(r.body)===text
      })
      if (!reapproved) found.set(copy.id, link.now)
    }
    return found
  }
  // Only a correction makes a copy, and it leaves the replaced rule superseded. Without one, nothing more is read.
  if (!p.db.prepare(`SELECT 1 FROM docs WHERE kind='wiki' AND review='superseded' LIMIT 1`).all().length) return found
  const page = rules.filter(r=>stated(p,r))
  if (!page.length) return found
  const texts = new Set(page.map(r=>normalizeClaim(r.body)))
  const heads = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' AND
    EXISTS(SELECT 1 FROM refs WHERE src=docs.id AND relation='supersedes') ORDER BY recorded_at DESC, id`).all()
  if (!heads.length) return found
  const replaced = new Map<string,{at:string, now:Wiki}>()
  for (const row of heads) {
    const head = p.lookup(String(row.id))?.record
    if (head?.kind!=='wiki' || !stated(p,head)) continue
    const own = normalizeClaim(head.body)
    let cursor = head
    const visited = new Set<string>()
    while (cursor.type==='correction' && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      const prior = previousRule(p,cursor)
      if (!prior) break
      const text = normalizeClaim(prior.body)
      if (texts.has(text) && text!==own && !replaced.has(text)) replaced.set(text,{at:cursor.recorded_at,now:head})
      cursor = prior
    }
  }
  const again = (text:string, after:string) => p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' AND recorded_at>?`)
    .all(after).some(row=>{
      const r = p.lookup(String(row.id))?.record
      return r?.kind==='wiki' && stated(p,r) && normalizeClaim(r.body)===text
    })
  for (const copy of page) {
    const text = normalizeClaim(copy.body)
    const link = replaced.get(text)
    if (link && copy.recorded_at<link.at && !again(text,link.at)) found.set(copy.id,link.now)
  }
  return found
}

// The current rules changed, so a block the user applied earlier follows. One the user edited stays and is reported.
export function refreshed(binding: Binding) {
  const rule_files = refreshRules(binding.root,()=>withQuery(binding,ruleBlock))
  return rule_files.length ? {rule_files} : undefined
}
