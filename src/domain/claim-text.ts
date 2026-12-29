export const normalizeClaim = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ')

const KOREAN_PARTICLES = /(?:으로부터|에서부터|으로서|으로써|으로는|에서는|에게는|까지는|부터는|으로|에서|에게|까지|부터|처럼|보다|하고|은|는|이|가|을|를|의|에|로|과|와|도|만)$/u
const CLAIM_STOPWORDS = new Set([
  '앞으로', '항상', '절대', '계속', '모든', '반드시', '기본적으로', '원칙적으로', '정책상', '기존', '현재',
  '결정', '결정한다', '결정합니다', '결정했다', '확정', '확정한다', '확정했다', '정책', '규칙', '원칙', '기준', '선호',
  '유지', '유지한다', '유지합니다', '유지했다', '고정', '고정한다', '사용', '사용한다', '사용합니다', '적용', '적용한다', '적용합니다',
  '허용', '허용한다', '금지', '금지한다', '차단', '차단한다', '제외', '제외한다', '폐기', '폐기한다', '중단', '중단한다',
  '변경', '변경한다', '변경합니다', '수정', '수정한다', '정정', '정정한다', '교체', '대체', '전환', '대신', '달리',
  '한다', '합니다', '했다', '했습니다', '해요', '하자', '않는다', '않습니다', '않고', '않음', '말고', '없이', '불가', '더', '이상',
  '있는', '없는', '하는', '되는', '대한', '위한', '통해', '따라', '경우', '때문', '이후', '이전', '작업', '진행',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were', 'been', 'will', 'would', 'should', 'could',
  'must', 'always', 'never', 'not', 'only', 'just', 'now', 'going', 'forward', 'use', 'using', 'keep', 'allow', 'forbid',
  'disallow', 'disable', 'enable', 'avoid', 'stop', 'instead', 'rather', 'than', 'replace', 'switch', 'switched', 'change',
  'changed', 'update', 'updated', 'decision', 'policy', 'rule', 'standard', 'preference', 'default', 'apply', 'applied',
  // Function words carry no subject. Contractions split at the apostrophe ("I've" -> "ve").
  'an', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'or', 'if', 'so', 'but', 'into', 'onto', 'about', 'when', 'while', 'since',
  'because', 'then', 'there', 'here', 'which', 'who', 'what', 'where', 'how', 'these', 'those', 'is', 'am', 'be', 'being',
  'do', 'does', 'did', 'has', 'have', 'had', 'can', 'may', 'might', 'it', 'its', 'we', 'us', 'our', 'you', 'your', 'me', 'my',
  'he', 'she', 'his', 'her', 'they', 'them', 'their', 've', 're', 'll', 'don', 'doesn', 'didn', 'isn', 'aren', 'wasn', 'won'
])

export function claimTokens(text: string): Set<string> {
  const normalized = normalizeClaim(text).toLowerCase()
  const raw = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? []
  const tokens = new Set<string>()
  for (const word of raw) {
    let token = word
    if (/^[\p{Script=Hangul}]{3,}$/u.test(token)) {
      const stripped = token.replace(KOREAN_PARTICLES, '')
      if (stripped.length >= 2) token = stripped
    }
    if (token.length < 2 || CLAIM_STOPWORDS.has(token) || CLAIM_STOPWORDS.has(word)) continue
    tokens.add(token)
  }
  return tokens
}

export function reviewTerms(summary: string, topics?: readonly string[]): Set<string> {
  const joined = topics?.length ? [summary, ...topics].join(' ') : summary
  const parts = joined.normalize().split(/\s+/)
  const out = new Set<string>()
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i]!
    if (t) out.add(t)
  }
  return out
}
