import { z } from 'zod'
import {
  compareClaims, findClaimConflicts, normalizeClaim, propose,
  type ClaimConflict
} from '../domain/knowledge.js'
import { hash, inputDigest, requestId, requireThat, uuid } from '../domain/records.js'
import { clearText, task, type SessionEvent } from '../domain/session.js'
import type { Binding } from './bindings.js'
import { verifySource, withProject, type Project } from './project.js'
import { load, state, transaction, valid } from './session-index.js'
import {
  episodeId, indexEpisode, indexLinks, localFile, noteRequest, readLinks, selection,
  type Links, type Part
} from './session-links.js'

const version = '2'
const candidate = z.strictObject({
  kind: z.enum(['decision', 'lesson', 'correction']),
  claim: z.string().min(1).max(1600).refine(clearText),
  target_id: uuid.optional()
})
const request = z.strictObject({
  ranges: z.array(selection).max(128).default([]),
  evidence_ids: z.array(uuid).max(12).default([]),
  candidate: candidate.optional(),
  discover: z.boolean().optional()
})
type Input = z.infer<typeof request>
type GroundedItem = {
  text: string
  segment_id: string
  seq: number
  role: 'user' | 'assistant'
}
export type DiscoveredCandidate = {
  kind: 'decision' | 'lesson' | 'correction'
  basis: 'user_statement' | 'observed'
  claim: string
  target_id?: string
  evidence_ids: string[]
  sources: Part[]
  proposal_id?: string
  duplicate?: string
  conflicts: ClaimConflict[]
}

const partKey = (r: Part) => [r.segment_id, r.first_seq, r.last_seq].join(':')
const json = (data: unknown) => JSON.stringify(data) + '\n'

const FILLER_USER_RE = /^(?:네|응|예|좋아(?:요)?|확인(?:했어|했습니다|요)?|알겠(?:어|습니다|어요)|진행(?:해|해줘|해주세요|하자|합시다|하세요)|계속(?:해|해줘|해주세요|진행해줘|진행해|하자)|그대로\s*진행(?:해|해줘|해주세요)|다음(?:으로)?\s*진행(?:해|해줘|해주세요)|go\s+ahead|proceed|continue|yes|yeah|yep|ok|okay|sure|lgtm|sounds\s+good|do\s+it)[.!\s]*$/i
const GOAL_TAG_RE = /^(?:[-*•]\s*)?(?:목표|작업\s*목표|Goal|Objective)\s*[:：]\s*(.+)$/i
const CHANGE_TAG_RE = /^(?:[-*•]\s*)?(?:변경(?:\s*사항|\s*내용)?|수정(?:\s*사항|\s*내용)?|적용(?:\s*내용)?|Changes?|Changed|Modified|Updated|Fixed|Added|Removed)\s*[:：]\s*\S/i
const REMAINING_TAG_RE = /^(?:[-*•]\s*)?(?:남은\s*일|남은\s*작업|다음\s*단계|후속\s*작업|할\s*일|미완료|Next(?:\s+steps?)?|Remaining|TODO|Follow[- ]?up|Pending)\s*[:：]\s*\S/i

const QUESTION_END_RE = /[?？]\s*$/
const QUESTION_KO_RE = /(?:할까(?:요)?|될까(?:요)?|어떨까(?:요)?|맞나(?:요)?|인가(?:요)?|인지(?:\s|[.,!?]|$)|해볼까(?:요)?|어때(?:요)?|있을까(?:요)?|좋을까(?:요)?)[.!\s]*$/
const QUESTION_EN_RE = /^(?:should\s+we|can\s+we|could\s+we|would\s+it|what\s+if|do\s+you\s+think|how\s+about|why\s+not|is\s+it|are\s+we)\b/i
const FUTURE_OR_SUGGESTION_RE = /(?:할\s*예정|할\s*계획|해볼|제안합니다|제안드립|고려해\s*보|할\s*수\s*있|\b(?:will|would|should|could|might|may|plan\s+to|planning\s+to|going\s+to|need\s+to|trying\s+to|let's|propose\s+to|suggest\s+(?:we|that))\b)/i
const NO_CHANGE_RE = /(?:^(?:[-*•]\s*)?(?:변경(?:\s*사항|\s*내용)?|수정(?:\s*사항|\s*내용)?|Changes?)\s*[:：]\s*(?:없음|없습니다|none|n\/a)(?:\s|[.,!]|$)|변경\s*없|수정\s*없|바뀐\s*(?:것|부분)\s*없|아직\s*(?:수정|변경|구현|적용|반영).*않|\b(?:no\s+changes?|nothing\s+(?:changed|modified|updated)|not\s+(?:yet\s+)?(?:changed|modified|updated|fixed)|haven't\s+(?:changed|modified|updated))\b)/i
const NO_REMAINING_RE = /(?:^(?:[-*•]\s*)?(?:남은\s*일|남은\s*작업|다음\s*단계|Next(?:\s+steps?)?|Remaining|TODO)\s*[:：]\s*(?:없음|없습니다|none|n\/a)(?:\s|[.,!]|$)|남은\s*(?:일|작업|항목|단계).*(?:없|완료)|미완료.*없|더\s*이상.*(?:남지\s*않|없)|\b(?:no\s+remaining|nothing\s+(?:left|remaining)|none\s+left|no\s+pending|no\s+follow[- ]?up|all\s+done)\b)/i

const KO_CHANGE_VERB_RE = /(?:(?:수정|변경|추가|제거|삭제|반영|적용|교체|분리|구현|개선|정규화|보강|정리|리팩터링|해결|작성|업데이트|차단|보호|복구|고정|통일)(?:했(?:습니다|어요|다|고(?:\s|$))|(?:\s*(?:완료|함)(?:\s|[.,!]|$)))|(?:고쳤|바꿨|넣었|뺐|막았|줄였|늘렸)(?:습니다|어요|다|고(?:\s|$)))/
const EN_CHANGE_VERB_RE = /(?:^|[\s,(])(?:updated|modified|changed|fixed|added|removed|deleted|replaced|refactored|implemented|patched|extracted|migrated|normalized|guarded|resolved|switched|wired|introduced|hardened|extended)\b/i
const EN_NON_COMPLETED_CHANGE_RE = /\b(?:will|would|should|could|might|may|to|not|never|haven't|hasn't|didn't|won't|plan\s+to|need\s+to|going\s+to|trying\s+to|about\s+to)\s+(?:be\s+)?(?:updated|modified|changed|fixed|added|removed|deleted|replaced|refactored|implemented|patched|extracted|migrated|normalized|guarded|resolved|switched|wired|introduced|hardened|extended)\b/i

const KO_REMAINING_RE = /(?:남아\s*있|남아있|남았습니다|남았어요|남은\s*(?:작업|일|항목|과제|검증|단계|이슈)|추후\s*(?:확인|검토|진행|작업|구현|반영|적용|검증|처리)|나중에\s*(?:확인|처리|검토|진행|검증)|아직\s*(?:남|미완료|안\s*했|안\s*됐|하지\s*않|완료되지\s*않|검증하지\s*않|미확인|적용하지\s*않)|다음(?:에|으로는|\s*단계로)?\s*(?:확인|검토|진행|구현|작업|배포|적용|검증)(?:해야|할\s*예정|이\s*필요)|(?:검토|확인|검증|작업|수정|배포|테스트|동기화)(?:가|이|은|는)?\s*(?:필요합니다|필요해요|필요하다|남아|예정입니다))/
const EN_REMAINING_RE = /\b(?:still\s+(?:need|needs|pending|remaining|todo|to\s+be|not\s+(?:verified|tested|done|completed|implemented))|remaining\s+(?:work|task|tasks|item|items|step|steps|issue|issues)|left\s+to\s+(?:do|verify|check|implement|fix|test|review)|next\s+step(?:s)?\s+(?:is|are|will\s+be|:)|follow[- ]?up\s+(?:needed|required|task|work)|pending\s+(?:review|verification|approval|migration|work|validation)|not\s+yet\s+(?:verified|tested|implemented|approved|done|completed|merged))\b/i

// Decision extraction patterns (strictly main-session real user durable decisions; zero false positives on one-off instructions).
const DECISION_PREFIX_RE = /^(?:[-*•]\s*)?(?:결정|정책|규칙|원칙|기준|선호|Decision|Policy|Rule|Standard|Preference)\s*[:：]\s*\S/i
const EPHEMERAL_RE = /(?:이번만|이번에만|지금만|일단\s*이번|임시로|잠깐만|테스트용으로만|한\s*번만|\b(?:just\s+this\s+once|only\s+this\s+once|for\s+now\s+only|temporarily|temporary\s+only|only\s+for\s+this\s+run|one[- ]?off)\b)/i
const HYPOTHETICAL_RE = /(?:^(?:만약|가정하면|예를\s*들어|예시로)|\b(?:hypothetically|suppose\s+we|for\s+example|e\.g\.|what\s+if|maybe\s+we\s+could)\b)/i
const REPORTED_SPEECH_RE = /(?:라고\s*(?:했|말했|적혀|써\s*있|제안했)|에이전트가\s.*제안|문서에\s.*적혀|\b(?:quoted|he\s+said|she\s+said|they\s+said|assistant\s+suggested|doc\s+says)\b)/i
const ONEOFF_KO_RE = /(?:진행|실행|돌려|확인|수정|고쳐|보여|찾아|읽어|분석|정리|요약|번역|커밋|푸시|빌드|테스트|검사|검토|시작|재시도|복구|설명|출력|작성|만들어|바꿔)(?:해\s*줘|해줘|해\s*주세요|해주세요|해\s*봐|해봐|하(?:자|세요|십시오)|해)[.!\s]*$/
const ONEOFF_EN_RE = /^(?:please\s+)?(?:proceed|go\s+ahead|continue|run|execute|check|fix|show|find|read|analyze|summarize|translate|commit|push|build|test|verify|review|start|retry|explain|write|create|update|edit|do\s+it|try\s+again)\b/i

const KO_DURABLE_DECISION_RE = /(?:하기로\s*(?:결정|확정|정했|정한다|정합니다|합의|한다|하자|합니다|해요)|(?:으)?로\s*(?:결정|확정|고정|유지|통일|제한|채택)(?:한다|합니다|했다|했습니다|해요|하자|할게|할게요|해\s*줘|해줘|해\s*주세요|해주세요)|(?:기존|이전).*(?:대신|달리).*(?:변경|전환|교체|대체|적용|사용|유지|고정)(?:한다|합니다|했다|했습니다|해요|하자|하도록)|(?:앞으로|항상|기본으로|기본값으로|기본적으로|절대|모든|반드시|영구적으로|원칙적으로|정책상|더\s*이상).*(?:유지|고정|통일|채택|적용|사용|보존|금지|차단|제외|허용|작성|강제|제한|분리|않는다|않습니다|않고|마|말아|말고)|(?:자동\s*승인|자동\s*병합|원격\s*전송|덮어쓰기|외부\s*노출|직접\s*수정).*(?:하지\s*(?:않는다|않습니다|마|말아)|금지|차단|제외)|만\s*(?:허용|사용|유지|노출|포함|반환|지원|적용)(?:한다|합니다|했다|했습니다|해요|하자|하도록|해\s*줘|해줘|해\s*주세요|해주세요)|(?:기준|원칙|정책|규칙|기본값)(?:은|는|을|를|으로)\s*.*(?:유지|고정|적용|사용|금지|차단|제외|보존|허용|한다|합니다|했다|했습니다))/
const EN_DURABLE_DECISION_RE = /\b(?:we\s+(?:decided|will\s+always|will\s+never|must\s+always|must\s+never|choose\s+to|stick\s+with|standardize\s+on)|i\s+(?:decided|prefer\s+to\s+always|want\s+to\s+always|want\s+to\s+keep)|decided\s+to|decision\s+is\s+to|going\s+forward|from\s+now\s+on|as\s+a\s+(?:rule|policy|standard|default)|always\s+(?:use|keep|enforce|require|preserve|write|format|validate|restrict)|never\s+(?:auto[- ]?approve|auto[- ]?merge|mutate|modify|commit|push|use|allow|expose|delete|share)|must\s+(?:always|never)|keep\s+\S.*\s+as\s+(?:the\s+)?default|stick\s+with\s+\S|standardize\s+on\s+\S|only\s+(?:allow|use|keep|expose|return|accept)\s+\S)/i
const CORRECTION_CUE_RE = /(?:정정|대신|기존.*(?:대신|달리|변경|교체|대체|폐기|철회)|더\s*이상.*(?:않|금지|제외)|\b(?:instead\s+of|rather\s+than|replace|replaced|replacing|switch\s+(?:from|to)|switched\s+(?:from|to)|override|supersede|corrected|correction|no\s+longer|revoke)\b)/i

function stripCodeAndQuotes(body: string): string[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let fence: string | undefined
  for (const raw of lines) {
    const trimmed = raw.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!
      if (!fence) fence = marker
      else if (fence === marker) fence = undefined
      continue
    }
    if (fence) continue
    if (!trimmed || trimmed.startsWith('>')) continue
    out.push(trimmed)
  }
  return out
}

function splitCandidateClauses(line: string): string[] {
  if (DECISION_PREFIX_RE.test(line) || CHANGE_TAG_RE.test(line) || REMAINING_TAG_RE.test(line)) {
    return [line]
  }
  const parts = line
    .split(/(?<=[.!?。])\s+/)
    .map(s => s.trim())
    .filter(Boolean)
  return parts.length ? parts : [line]
}

function cleanClaim(text: string): string {
  return text
    .replace(/^[-*•]\s*/, '')
    .replace(/^(?:그리고|참고로|추가로|단,)\s+/u, '')
    .replace(/^(?:Also,\s+|Note:\s+)/i, '')
    .trim()
    .slice(0, 320)
}

export function extractDecisionClaims(body: string): string[] {
  if (!clearText(body)) return []
  const lines = stripCodeAndQuotes(body)
  const seen = new Set<string>()
  const claims: string[] = []
  for (const line of lines) {
    for (const clause of splitCandidateClauses(line)) {
      const text = cleanClaim(clause)
      const compactLen = text.replace(/\s+/g, '').length
      if (compactLen < 6) continue
      if (!clearText(text)) continue
      if (FILLER_USER_RE.test(text)) continue
      if (QUESTION_END_RE.test(text) || QUESTION_KO_RE.test(text) || QUESTION_EN_RE.test(text)) continue
      if (EPHEMERAL_RE.test(text) || HYPOTHETICAL_RE.test(text) || REPORTED_SPEECH_RE.test(text)) continue

      const hasPrefix = DECISION_PREFIX_RE.test(text)
      const hasDurableKo = KO_DURABLE_DECISION_RE.test(text)
      const hasDurableEn = EN_DURABLE_DECISION_RE.test(text)
      if (!hasPrefix && !hasDurableKo && !hasDurableEn) continue

      // Even if a durable word appears, reject pure one-off execution requests unless prefixed or explicitly durable.
      if (!hasPrefix && ONEOFF_KO_RE.test(text) && !/(?:앞으로|항상|절대|기본으로|기본값|원칙|정책|규칙|결정|확정|고정|통일|유지|금지|차단|제외)/.test(text)) {
        continue
      }
      if (!hasPrefix && ONEOFF_EN_RE.test(text) && !hasDurableEn) continue

      const norm = normalizeClaim(text)
      if (seen.has(norm)) continue
      seen.add(norm)
      claims.push(text)
      if (claims.length >= 8) return claims
    }
  }
  return claims
}

function record(p: Project, id: string) {
  const entry = p.entries.get(id)
  if (entry) return entry
  const row = p.db.prepare('SELECT relative_path,digest FROM docs WHERE id=?').get(id)
  requireThat(row, 'INVALID_REFERENCE')
  const verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
  valid(verified.record.id === id)
  return verified
}

export function evidence(p: Project, name: string, id: string) {
  const { record: r, digest } = record(p, id)
  requireThat(r.kind === 'evidence' && r.task_id === name && r.producer === 'moonmem' &&
    (r.source === 'check' || r.source === 'relay'), 'INVALID_REFERENCE')
  return { id, digest, observed: r.observed, at: r.observed_at, label: r.summary }
}

function events(p: Project, r: Part, name: string) {
  const s = state(p, r.session_key)
  valid(s && !s.excluded && !s.dirty && r.last_seq < s.count)
  const rows = load(p, r.session_key, r.segment_id, r.expected_digest).rows.map(row => row.event)
    .filter(e => e.seq >= r.first_seq && e.seq <= r.last_seq)
  valid(rows.length === r.last_seq - r.first_seq + 1 && rows.every((e, i) => e.seq === r.first_seq + i))
  requireThat(rows.every(e => !e.task_id || e.task_id === name), 'TASK_MISMATCH', 3)
  return rows
}

function parts(p: Project, r: z.infer<typeof selection>) {
  requireThat(r.first_seq <= r.last_seq)
  const rows = p.db.prepare(`SELECT e.segment_id,min(seq) first,max(seq) last,s.digest
    FROM session_events e JOIN session_segments s USING(segment_id,session_key,host)
    WHERE e.session_key=? AND seq BETWEEN ? AND ? GROUP BY e.segment_id ORDER BY first`)
    .all(r.session_key, r.first_seq, r.last_seq)
  let next = r.first_seq
  const result = rows.map(row => {
    valid(next === row.first)
    next = Number(row.last) + 1
    // Match the persisted link schema so a rebuild reproduces the original bytes.
    return {
      session_key: r.session_key, first_seq: Number(row.first), last_seq: Number(row.last),
      segment_id: String(row.segment_id), expected_digest: String(row.digest)
    }
  })
  valid(next === r.last_seq + 1)
  return result
}

function summarize(rows: SessionEvent[]) {
  const clear = rows.filter(
    e => e.masking === 'clear' && !!e.body && !e.parent_session_key && (e.role === 'user' || e.role === 'assistant')
  )

  // 1. Grounded goal: explicit Goal/목표 line from main-session user, else first substantive user prompt.
  let goalItem: GroundedItem | null = null
  for (const e of clear) {
    if (e.role !== 'user') continue
    const lines = stripCodeAndQuotes(e.body!)
    for (const line of lines) {
      const m = GOAL_TAG_RE.exec(line)
      if (m && m[1]!.trim()) {
        goalItem = { text: line.slice(0, 320), segment_id: e.segment_id, seq: e.seq, role: 'user' }
        break
      }
    }
    if (goalItem) break
  }
  if (!goalItem) {
    for (const e of clear) {
      if (e.role !== 'user') continue
      const trimmed = e.body!.trim()
      if (!trimmed || FILLER_USER_RE.test(trimmed)) continue
      goalItem = { text: trimmed.slice(0, 320), segment_id: e.segment_id, seq: e.seq, role: 'user' }
      break
    }
  }

  // 2. Grounded changes & remaining with segment/seq provenance.
  const changeItems: GroundedItem[] = []
  const remainingItems: GroundedItem[] = []
  const seenChanges = new Set<string>()
  const seenRemaining = new Set<string>()

  const pushUnique = (list: GroundedItem[], seen: Set<string>, item: GroundedItem) => {
    const norm = normalizeClaim(item.text)
    if (!norm || seen.has(norm) || list.length >= 12) return
    seen.add(norm)
    list.push(item)
  }

  for (const e of clear) {
    const role = e.role as 'user' | 'assistant'
    const lines = stripCodeAndQuotes(e.body!)
    for (const line of lines) {
      const clipped = line.slice(0, 320)
      // Explicit tagged lines first (backward compatible with v1 `변경:` / `Change:` / `남은 일:` / `Next:`).
      if (CHANGE_TAG_RE.test(line)) {
        if (!NO_CHANGE_RE.test(line)) {
          pushUnique(changeItems, seenChanges, { text: clipped, segment_id: e.segment_id, seq: e.seq, role })
        }
        continue
      }
      if (REMAINING_TAG_RE.test(line)) {
        if (!NO_REMAINING_RE.test(line)) {
          pushUnique(remainingItems, seenRemaining, { text: clipped, segment_id: e.segment_id, seq: e.seq, role })
        }
        continue
      }

      const isQuestion = QUESTION_END_RE.test(line) || QUESTION_KO_RE.test(line) || QUESTION_EN_RE.test(line)
      if (isQuestion) continue

      for (const clause of splitCandidateClauses(line)) {
        const text = clause.replace(/^[-*•]\s*/, '').trim().slice(0, 320)
        if (!text || QUESTION_END_RE.test(text) || QUESTION_KO_RE.test(text) || QUESTION_EN_RE.test(text)) continue

        if (!NO_REMAINING_RE.test(text) && (KO_REMAINING_RE.test(text) || EN_REMAINING_RE.test(text))) {
          pushUnique(remainingItems, seenRemaining, { text, segment_id: e.segment_id, seq: e.seq, role })
          continue
        }

        if (role === 'assistant' && !NO_CHANGE_RE.test(text) && !FUTURE_OR_SUGGESTION_RE.test(text)) {
          const isKoChange = KO_CHANGE_VERB_RE.test(text)
          const isEnChange = EN_CHANGE_VERB_RE.test(text) && !EN_NON_COMPLETED_CHANGE_RE.test(text)
          if (isKoChange || isEnChange) {
            pushUnique(changeItems, seenChanges, { text, segment_id: e.segment_id, seq: e.seq, role })
          }
        }
      }
    }
  }

  return {
    goal: goalItem?.text ?? null,
    changes: changeItems.map(c => c.text),
    remaining: remainingItems.map(r => r.text),
    provenance: {
      goal: goalItem,
      changes: changeItems,
      remaining: remainingItems
    }
  }
}

function cached(p: Project, item: Links) {
  const id = item.episode_id
  const raw = localFile(p, 'episodes', id)
  if (!raw || hash(raw) !== item.episode_digest) return
  const row = p.db.prepare('SELECT digest FROM episodes WHERE episode_id=?').get(id)
  if (!row || row.digest !== hash(raw)) return
  return JSON.parse(raw)
}

function build(p: Project, item: Links, selected: Map<string, SessionEvent[]>) {
  const { episode_id, project_id, task_id, links } = item
  const old = cached(p, item)
  const checks = new Map<string, { id: string, digest: string, observed: string, at: string, source_refs: Array<{ segment_id: string, first_seq: number, last_seq: number }> }>()
  let processed = 0
  const episodeLinks = links.filter(r => r.evidence.length > 0)
  const sources = episodeLinks.map(({ notes, evidence: refs, ...part }) => {
    for (const ref of refs) {
      const existing = checks.get(ref.id)
      const check = existing ?? (() => {
        const loaded = evidence(p, task_id, ref.id)
        requireThat(loaded.digest === ref.digest, 'CONFLICT', 3)
        return { id: loaded.id, digest: loaded.digest, observed: loaded.observed, at: loaded.at, source_refs: [] }
      })()
      if (!check.source_refs.some(s => s.segment_id === part.segment_id && s.first_seq === part.first_seq && s.last_seq === part.last_seq)) {
        check.source_refs.push({ segment_id: part.segment_id, first_seq: part.first_seq, last_seq: part.last_seq })
      }
      checks.set(ref.id, check)
    }
    const source = { ...part, evidence: refs }
    const input_digest = inputDigest('episode range', [version, source])
    const previous = old?.sources?.find((r: { input_digest: string }) => r.input_digest === input_digest)
    if (previous) {
      valid(p.db.prepare('SELECT digest FROM session_segments WHERE segment_id=? AND session_key=?')
        .get(part.segment_id, part.session_key)?.digest === part.expected_digest)
      return previous
    }
    processed++
    const rows = selected.get(partKey(part)) ?? events(p, part, task_id)
    return { ...source, input_digest, ...summarize(rows) }
  })

  const attempts = [...checks.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))

  // Aggregate top-level grounded fields with segment/seq provenance (leave unconfirmed fields empty/null).
  let goal: GroundedItem | null = null
  const changes: GroundedItem[] = []
  const remaining: GroundedItem[] = []
  const seenChanges = new Set<string>()
  const seenRemaining = new Set<string>()
  for (const s of sources) {
    const prov = s.provenance as { goal: GroundedItem | null, changes: GroundedItem[], remaining: GroundedItem[] } | undefined
    if (!goal && prov?.goal) goal = prov.goal
    for (const c of prov?.changes ?? []) {
      const norm = normalizeClaim(c.text)
      if (!seenChanges.has(norm) && changes.length < 24) {
        seenChanges.add(norm)
        changes.push(c)
      }
    }
    for (const r of prov?.remaining ?? []) {
      const norm = normalizeClaim(r.text)
      if (!seenRemaining.has(norm) && remaining.length < 24) {
        seenRemaining.add(norm)
        remaining.push(r)
      }
    }
  }

  const input_digest = inputDigest('episode inputs', [version, sources.map(r => r.input_digest)])
  const data = {
    schema_version: 1,
    project_id,
    episode_id,
    task_id,
    extractor_version: version,
    input_digest,
    goal,
    changes,
    remaining,
    sources,
    evidence_ids: attempts.map(e => e.id),
    attempts,
    failures: attempts.filter(e => e.observed === 'failed' || e.observed === 'timed_out'),
    result: attempts.at(-1)?.observed ?? null
  }
  return { data, processed, changed: old?.input_digest !== input_digest }
}

function loadKnowledgeEntries(p: Project) {
  const rows = p.db.prepare(`SELECT id, kind FROM docs WHERE kind IN ('note','wiki') ORDER BY kind DESC, id`).all()
  const superseded = new Set(
    p.db.prepare("SELECT dst FROM refs WHERE relation='supersedes'").all().map(r => String(r.dst))
  )
  const approvedProposals = new Set(
    p.db.prepare("SELECT dst FROM refs WHERE relation='proposal'").all().map(r => String(r.dst))
  )
  const out: Array<{ id: string, kind: 'wiki' | 'note', task_id: string, summary: string, review: string }> = []
  for (const row of rows) {
    const r = record(p, String(row.id)).record
    if (r.kind !== 'wiki' && r.kind !== 'note') continue
    const rev = r.kind === 'wiki'
      ? (superseded.has(r.id) ? 'superseded' : 'approved')
      : (approvedProposals.has(r.id) ? 'approved' : 'unreviewed')
    out.push({ id: r.id, kind: r.kind, task_id: r.task_id, summary: r.summary, review: rev })
  }
  return out
}

// Replay is keyed by the original request. Distinct requests keep their own
// links and are grouped only when reviewed.
function replay(p: Project, id: string, entries: ReturnType<typeof loadKnowledgeEntries>) {
  if (!entries.some(e => e.kind === 'note' && e.id === id)) return
  const note = record(p, id)
  requireThat(note.record.producer === 'moonmem-session', 'CONFLICT', 3)
  const wiki = p.db.prepare("SELECT src FROM refs WHERE relation='proposal' AND dst=? AND expected_digest=?").get(id, note.digest)
  return wiki ? String(wiki.src) : id
}

function proposal(
  p: Project,
  item: Links,
  input: Input,
  selected: Map<string, SessionEvent[]>,
  existingEntries: ReturnType<typeof loadKnowledgeEntries>
) {
  const c = input.candidate
  if (!c) return
  const { task_id, project_id } = item
  const refs = input.evidence_ids.map(id => evidence(p, task_id, id))
  requireThat((c.kind === 'correction') === (c.target_id !== undefined))
  if (c.kind === 'decision') {
    const rows = [...selected.values()].flat()
    requireThat(rows.length === 1 && rows[0]!.role === 'user' && rows[0]!.masking === 'clear' &&
      rows[0]!.body && !rows[0]!.parent_session_key, 'INVALID_REFERENCE')
  } else if (c.kind === 'lesson') {
    requireThat(refs.some(f => (f.observed === 'failed' || f.observed === 'timed_out') && refs.some(s => s.observed === 'passed' && s.at > f.at)),
      'INVALID_REFERENCE')
  } else {
    const target = record(p, c.target_id!)
    requireThat(refs.length && target.record.kind === 'wiki' && target.record.task_id === task_id, 'INVALID_REFERENCE')
  }
  const conflicts = findClaimConflicts(existingEntries, c.claim, task_id, c.target_id ? new Set([c.target_id]) : new Set())
  const links = item.links.filter(r => selected.has(partKey(r)))
  const request_id = noteRequest(item.episode_id, links, c.claim, c.kind, c.target_id, input.evidence_ids)
  const data = {
    ...c, task_id, request_id, evidence_ids: input.evidence_ids,
    basis: c.kind === 'decision' ? 'user_statement' : 'observed'
  }
  const id = requestId(project_id, 'memory_propose', request_id)
  const duplicate = replay(p, id, existingEntries)
  if (c.target_id) {
    const replacement = p.db.prepare("SELECT src FROM refs WHERE relation='supersedes' AND dst=?").get(c.target_id)
    requireThat(!replacement || replacement.src === duplicate, 'INVALID_REFERENCE')
  }
  if (duplicate) return { duplicate, conflicts: [] as ClaimConflict[] }
  for (const link of links) if (!link.notes.includes(id)) link.notes.push(id)
  return { id, data, conflicts }
}

function buildLessonClaim(
  failure: { observed: string, label: string },
  changes: GroundedItem[],
  goal: GroundedItem | null
): string | undefined {
  const stripPrefix = (s: string) => s
    .replace(/^(?:[-*•]\s*)?(?:변경(?:\s*사항|\s*내용)?|수정(?:\s*사항|\s*내용)?|적용(?:\s*내용)?|Changes?|Changed|Modified|Updated|Fixed|Added|Removed)\s*[:：]\s*/i, '')
    .trim()
  const primary = changes.length ? stripPrefix(changes[0]!.text) : goal ? stripPrefix(goal.text) : failure.label
  if (!primary || !clearText(primary)) return undefined
  const hasHangul = /[\p{Script=Hangul}]/u.test(primary)
  const claim = hasHangul
    ? `${failure.observed === 'timed_out' ? '시간 초과' : '검사 실패'} 후 ${primary} 적용으로 재검사 통과`
    : `After ${failure.observed}, ${primary} passed re-verification`
  const clipped = claim.slice(0, 320)
  return clearText(clipped) ? clipped : undefined
}

function findCorrectionTarget(
  claim: string,
  currentTaskWikis: Array<{ id: string, summary: string }>
): { id: string, summary: string } | undefined {
  if (!currentTaskWikis.length) return undefined
  const matches: Array<{ wiki: { id: string, summary: string }, score: number }> = []
  const hasCorrectionCue = CORRECTION_CUE_RE.test(claim)
  for (const wiki of currentTaskWikis) {
    const cmp = compareClaims(claim, wiki.summary, true)
    if (!cmp || cmp.relation === 'exact_duplicate') continue
    if (cmp.relation === 'conflicting' || (hasCorrectionCue && cmp.relation === 'similar')) {
      matches.push({ wiki, score: cmp.score })
    }
  }
  if (!matches.length) return undefined
  matches.sort((a, b) => b.score - a.score || a.wiki.id.localeCompare(b.wiki.id))
  if (matches.length > 1 && Math.abs(matches[0]!.score - matches[1]!.score) < 0.05) return undefined
  return matches[0]!.wiki
}

type PlannedProposal = {
  id: string
  data: {
    kind: 'decision' | 'lesson' | 'correction'
    claim: string
    target_id?: string
    task_id: string
    request_id: string
    evidence_ids: string[]
    basis: 'user_statement' | 'observed'
  }
  conflicts: ClaimConflict[]
  candidate: DiscoveredCandidate
}

function discoverForTask(
  p: Project,
  item: Links,
  selected: Map<string, SessionEvent[]>,
  selectedParts: Map<string, Part>,
  verifiedChecks: Map<string, ReturnType<typeof evidence>>,
  existingEntries: ReturnType<typeof loadKnowledgeEntries>
) {
  const { task_id, project_id } = item
  const currentTaskWikis = existingEntries.filter(
    e => e.kind === 'wiki' && e.task_id === task_id && e.review === 'approved'
  )
  const checkList = [...verifiedChecks.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  const allCheckIds = checkList.map(c => c.id).slice(0, 12)
  const evidenceParts = [...selectedParts.values()].filter(part => {
    const link = item.links.find(r => partKey(r) === partKey(part))
    return !!link && link.evidence.length > 0
  })

  const discovered: DiscoveredCandidate[] = []
  const planned: PlannedProposal[] = []
  const skippedDuplicates: Array<{ kind: 'decision' | 'lesson' | 'correction', claim: string, duplicate: string }> = []
  const batchSeen = new Set<string>()
  const existingIds = new Set(existingEntries.map(x => x.id))

  const registerProposal = (
    kind: 'decision' | 'lesson' | 'correction',
    claim: string,
    targetId: string | undefined,
    evidenceIds: string[],
    sourceParts: Part[]
  ) => {
    const sortedEv = [...new Set(evidenceIds)].sort().slice(0, 12)
    const request_id = noteRequest(item.episode_id, sourceParts, claim, kind, targetId, sortedEv)
    const id = requestId(project_id, 'memory_propose', request_id)
    const dup = batchSeen.has(id) ? id : replay(p, id, existingEntries)
    if (dup) {
      skippedDuplicates.push({ kind, claim, duplicate: dup })
      discovered.push({
        kind,
        basis: kind === 'decision' ? 'user_statement' : 'observed',
        claim,
        ...(targetId ? { target_id: targetId } : {}),
        evidence_ids: sortedEv,
        sources: sourceParts,
        duplicate: dup,
        conflicts: []
      })
      return
    }

    batchSeen.add(id)

    for (const part of sourceParts) {
      const key = partKey(part)
      let link = item.links.find(r => partKey(r) === key)
      if (!link) {
        link = { ...part, evidence: [], notes: [] }
        item.links.push(link)
      }
      if (!link.notes.includes(id)) link.notes.push(id)
    }

    const exclude = targetId ? new Set([targetId]) : new Set<string>()
    const conflicts = findClaimConflicts(existingEntries, claim, task_id, exclude)
    const basis = kind === 'decision' ? 'user_statement' as const : 'observed' as const
    const data = {
      kind,
      claim,
      ...(targetId ? { target_id: targetId } : {}),
      task_id,
      request_id,
      evidence_ids: sortedEv,
      basis
    }
    const cand: DiscoveredCandidate = {
      kind,
      basis,
      claim,
      ...(targetId ? { target_id: targetId } : {}),
      evidence_ids: sortedEv,
      sources: sourceParts,
      proposal_id: id,
      conflicts
    }
    discovered.push(cand)
    planned.push({ id, data, conflicts, candidate: cand })
  }

  // 1. Discover user_statement decisions (and user-stated corrections when verified L1 checks exist).
  const orderedParts = [...selectedParts.entries()].sort(([a], [b]) => a.localeCompare(b))
  const allRows: SessionEvent[] = []
  for (const [key, part] of orderedParts) {
    const rows = selected.get(key) ?? []
    allRows.push(...rows)
    for (const e of rows) {
      if (e.role !== 'user' || e.masking !== 'clear' || e.parent_session_key || !e.body) continue
      const claims = extractDecisionClaims(e.body)
      for (const claim of claims) {
        const singlePart = { ...part, first_seq: e.seq, last_seq: e.seq }
        // Do not reclassify an already processed statement when its wiki changes.
        const link = item.links.find(r => partKey(r) === partKey(singlePart))
        const previous = link?.notes.flatMap(id => {
          if (!existingIds.has(id)) return []
          const n = record(p, id).record
          return n.kind === 'note' && n.producer === 'moonmem-session' && n.claim === claim &&
            (n.category === 'decision' || (n.category === 'correction' && json(n.refs.map(r => r.dst)) === json([...allCheckIds].sort()))) &&
            n.request_id === noteRequest(item.episode_id, [singlePart], claim, n.category, n.target_id, n.refs.map(r => r.dst))
            ? [n] : []
        })[0]
        if (previous && (previous.category === 'decision' || previous.category === 'correction')) {
          registerProposal(previous.category, claim, previous.target_id, previous.refs.map(r => r.dst), [singlePart])
          continue
        }
        const target = allCheckIds.length && evidenceParts.length ? findCorrectionTarget(claim, currentTaskWikis) : undefined
        if (target) registerProposal('correction', claim, target.id, allCheckIds, [singlePart])
        else registerProposal('decision', claim, undefined, [], [singlePart])
      }
    }
  }

  // 2. Discover grounded corrections from clear assistant changes when verified L1 evidence exists.
  const summary = summarize(allRows)
  if (allCheckIds.length > 0 && evidenceParts.length > 0 && currentTaskWikis.length > 0) {
    for (const change of summary.provenance.changes) {
      const claim = cleanClaim(
        change.text.replace(/^(?:[-*•]\s*)?(?:변경(?:\s*사항|\s*내용)?|수정(?:\s*사항|\s*내용)?|적용(?:\s*내용)?|Changes?|Changed|Modified|Updated|Fixed|Added|Removed)\s*[:：]\s*/i, '')
      )
      if (!claim || !clearText(claim)) continue
      const target = findCorrectionTarget(claim, currentTaskWikis)
      if (target) {
        registerProposal('correction', claim, target.id, allCheckIds, evidenceParts)
      }
    }
  }

  // 3. Discover observed lessons strictly when verified L1 failure (failed | timed_out) + later passed pair exists.
  if (evidenceParts.length > 0) {
    const firstFailure = checkList.find(f => f.observed === 'failed' || f.observed === 'timed_out')
    const retry = firstFailure && checkList.find(s => s.observed === 'passed' && s.at > firstFailure.at)
    if (firstFailure && retry) {
      const lessonClaim = buildLessonClaim(firstFailure, summary.provenance.changes, summary.provenance.goal)
      if (lessonClaim) {
        registerProposal('lesson', lessonClaim, undefined, [firstFailure.id, retry.id], evidenceParts)
      }
    }
  }

  return { discovered, planned, skippedDuplicates }
}

function plan(p: Project, name: string, input: Input, apply?: string) {
  requireThat(!(input.candidate && input.discover))
  const episode_id = episodeId(p, name)
  const prior = readLinks(p, episode_id)
  const before = json(prior ?? null)
  const item: Links = prior ?? { schema_version: 1, episode_id, project_id: p.binding.project_id, task_id: name, links: [] }
  const selected = new Map<string, SessionEvent[]>()
  const selectedParts = new Map<string, Part>()
  const verifiedChecks = new Map<string, ReturnType<typeof evidence>>()

  requireThat(input.ranges.length || (prior && !input.candidate && !input.evidence_ids.length))

  for (const id of input.evidence_ids) {
    verifiedChecks.set(id, evidence(p, name, id))
  }

  for (const part of input.ranges.flatMap(range => parts(p, range))) {
    const rows = events(p, part, name)
    const other = p.db.prepare(`SELECT 1 FROM session_refs WHERE owner_kind='episode' AND owner_id<>?
      AND segment_id=? AND last_seq>=? AND first_seq<=?`).get(episode_id, part.segment_id, part.first_seq, part.last_seq)
    requireThat(!other, 'TASK_MISMATCH', 3)
    const key = partKey(part)
    selected.set(key, rows)
    selectedParts.set(key, part)

    const rangeEvidenceIds = new Set([...input.evidence_ids, ...rows.flatMap(e => e.evidence_id ? [e.evidence_id] : [])])
    for (const id of rangeEvidenceIds) {
      if (!verifiedChecks.has(id)) verifiedChecks.set(id, evidence(p, name, id))
    }

    // For discover mode without evidence on this range, defer adding range links until decision turns are anchored.
    if (input.discover && !rangeEvidenceIds.size) continue

    let link = item.links.find(r => partKey(r) === key)
    if (!link) {
      link = { ...part, evidence: [], notes: [] }
      item.links.push(link)
    }
    valid(link.expected_digest === part.expected_digest)
    for (const id of rangeEvidenceIds) {
      const { digest } = verifiedChecks.get(id)!
      if (!link.evidence.some(e => e.id === id)) link.evidence.push({ id, digest })
    }
  }

  // When discover: true is run with ranges: [] on an existing linked task, scan its linked ranges & checks.
  if (input.discover && !input.ranges.length && prior) {
    for (const link of item.links) {
      const part: Part = {
        session_key: link.session_key,
        first_seq: link.first_seq,
        last_seq: link.last_seq,
        segment_id: link.segment_id,
        expected_digest: link.expected_digest
      }
      const key = partKey(part)
      selectedParts.set(key, part)
      selected.set(key, events(p, part, name))
      for (const ref of link.evidence) {
        if (!verifiedChecks.has(ref.id)) verifiedChecks.set(ref.id, evidence(p, name, ref.id))
      }
    }
  }

  const existingEntries = (input.candidate || input.discover) ? loadKnowledgeEntries(p) : []
  const manualCandidate = proposal(p, item, input, selected, existingEntries)
  const discovery = input.discover
    ? discoverForTask(p, item, selected, selectedParts, verifiedChecks, existingEntries)
    : undefined

  const hasEvidence = item.links.some(r => r.evidence.length)
  requireThat(hasEvidence || input.candidate?.kind === 'decision' || input.discover || !input.ranges.length, 'INVALID_REFERENCE')
  const result = hasEvidence ? build(p, item, selected) : undefined
  if (result?.changed) item.episode_digest = hash(json(result.data))

  const target = input.candidate?.target_id
  const discoveredTargets = discovery
    ? [...new Set(discovery.planned.map(x => x.data.target_id).filter((x): x is string => !!x))].sort()
        .map(id => [id, record(p, id).digest])
    : undefined

  const digest = inputDigest('derive', [
    p.root, p.binding.binding_id, input, before, item,
    manualCandidate, discovery?.planned, result?.data,
    target && record(p, target).digest, discoveredTargets
  ])

  const allProposals = manualCandidate?.data
    ? [manualCandidate.id!]
    : discovery ? discovery.planned.map(x => x.id) : []
  const allConflicts = manualCandidate
    ? manualCandidate.conflicts
    : discovery ? discovery.discovered.flatMap(d => d.conflicts) : []

  const report = {
    digest,
    project_id: item.project_id,
    task_id: name,
    episode_id: result?.data.episode_id,
    processed: result?.processed ?? 0,
    evidence_ids: result?.data.evidence_ids,
    proposal_id: manualCandidate?.id ?? allProposals[0],
    ...(discovery ? {
      proposal_ids: allProposals,
      discovered: discovery.discovered,
      skipped_duplicates: discovery.skippedDuplicates
    } : {}),
    ...(allConflicts.length ? { conflicts: allConflicts } : {}),
    duplicate: manualCandidate?.duplicate
  }

  if (apply === undefined) return { status: 'preview', ...report }
  requireThat(apply === digest, 'CONFLICT', 3)
  if (before !== json(item)) localFile(p, 'session-links', episode_id, json(item))
  if (item.links.length) indexLinks(p, item)
  if (result?.changed) {
    const raw = json(result.data)
    localFile(p, 'episodes', episode_id, raw)
    indexEpisode(p, item, raw)
  }
  if (manualCandidate?.data) propose(p, manualCandidate.data, 'moonmem-session')
  if (discovery) {
    for (const itemProposal of discovery.planned) {
      propose(p, itemProposal.data, 'moonmem-session')
    }
  }
  const status = (manualCandidate?.data || (discovery && discovery.planned.length > 0))
    ? 'pending_review'
    : result ? 'derived' : 'no_candidates'
  return { status, ...report }
}

export function derive(binding: Binding, name: string, data: unknown, apply?: string) {
  const parsed = request.safeParse(data)
  requireThat(task.safeParse(name).success && clearText(name) && parsed.success)
  const input = parsed.data
  input.evidence_ids = [...new Set(input.evidence_ids)].sort()
  if (apply === undefined) return transaction(binding, false, p => plan(p, name, input))
  if (!input.candidate && !input.discover) return transaction(binding, true, p => plan(p, name, input, apply))
  return withProject(binding, p => plan(p, name, input, apply))
}

export function discoverCandidates(binding: Binding, name: string, data: Omit<Partial<Input>, 'candidate' | 'discover'> = {}) {
  return derive(binding, name, { ...data, discover: true })
}

export function episode(p: Project, name: string) {
  const id = episodeId(p, name)
  const item = readLinks(p, id)
  const data = item && cached(p, item)
  requireThat(data && data.task_id === name && data.project_id === p.binding.project_id, 'INVALID_REFERENCE')
  for (const source of data.sources) {
    events(p, source, name)
    for (const ref of source.evidence) valid(evidence(p, name, ref.id).digest === ref.digest)
  }
  return data
}

export function resolveEpisodeTask(p: Project, recordIds: string[]): string {
  requireThat(recordIds.length >= 1 && recordIds.length <= 5 && new Set(recordIds).size === recordIds.length)
  const tasks = new Set<string>()
  for (const id of recordIds) {
    const row = p.db.prepare('SELECT relative_path,digest,review FROM docs WHERE id=?').get(id)
    requireThat(row, 'INVALID_REFERENCE')
    const verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
    valid(verified.record.id === id)
    const r = verified.record
    if (r.kind === 'evidence') {
      tasks.add(r.task_id)
    } else if (r.kind === 'wiki') {
      const superseded = p.db.prepare("SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?").get(id)
      requireThat(row.review === 'approved' && !superseded, 'INVALID_REFERENCE')
      tasks.add(r.task_id)
    } else if (r.kind === 'handoff') {
      const inactive = p.db.prepare(`SELECT 1 FROM refs r JOIN docs d ON d.id=r.src
        WHERE r.dst=? AND (r.relation='previous' OR (r.relation='closes' AND d.task_id=?))`).get(id, r.task_id)
      requireThat(!inactive, 'INVALID_REFERENCE')
      tasks.add(r.task_id)
    } else {
      requireThat(false, 'INVALID_REFERENCE')
    }
  }
  requireThat(tasks.size === 1, 'CONFLICT', 3)
  return [...tasks][0]!
}

export function episodeSummary(p: Project, name: string) {
  const id = episodeId(p, name)
  const item = readLinks(p, id)
  const data = item && cached(p, item)
  requireThat(item && data && data.task_id === name && data.project_id === p.binding.project_id &&
    data.extractor_version === version, 'INVALID_REFERENCE')
  const latest: { id: string, observed: string, digest: string }[] = data.attempts.slice(-3)
  const checks = latest.map(({ id, digest, observed }) => {
    const check = evidence(p, name, id)
    valid(check.digest === digest && check.observed === observed)
    return { id, observed }
  })
  const evidenceLinks = item.links.filter(r => r.evidence.length > 0)
  const source_ids = new Set<string>()
  for (const check of checks) {
    const link = evidenceLinks.find(r => r.evidence.some(e => e.id === check.id))
    valid(link)
    events(p, link, name)
    source_ids.add(link.segment_id)
  }
  valid(checks.length && checks.at(-1)?.observed === data.result)
  return {
    schema_version: 1, episode_id: id, task_id: name, result: data.result, checks,
    source_ids: [...source_ids], truncated: data.attempts.length > 3 || evidenceLinks.length > source_ids.size
  }
}

export function episodeSummaryByRecords(p: Project, recordIds: string[]) {
  return episodeSummary(p, resolveEpisodeTask(p, recordIds))
}
