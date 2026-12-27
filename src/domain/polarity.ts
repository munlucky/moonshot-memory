export const wordStems = (text: string) => new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .flatMap(w => /[가-힣]/.test(w) ? (w.length > 1 ? [w.slice(0, 2)] : []) : w.length > 3 ? [w.slice(0, 5)] : []))

// Word overlap cannot tell "always push" from "never push". Count what turns a clause around: two of them cancel out,
// so "never push without asking" and "ask before you push" are on the same side.
const TURN = new RegExp([
  /\b(?:never|not|no|without|unless|avoid|forbid(?:den|s)?|disallow(?:ed)?|prohibit(?:ed|s)?|stop|cannot|nor|neither|refrain|exclude[ds]?|disable[ds]?|instead\s+of|rather\s+than)\b|n['’]t\b/,
  /지\s*(?:마|말|않|못)|금지|없이|없(?=[다는어음])|불가|제외|(?:대신|말고)|안\s*(?:돼|되|된|됨)|(?<![가-힣])[안못]\s/
].map(r => r.source).join('|'), 'gi')
const turns = (text: string) => (text.match(TURN) ?? []).length
// "not X, use Y" and "X 말고 Y" hold two statements with opposite sides.
const clauses = (text: string) => text.normalize('NFKC')
  .split(/[.,;:!?。\n]+|\s(?=(?:but|instead of|rather than)\s)|(?<=[^지\s]\s*(?:말고|대신))\s+/i).filter(c => wordStems(c).size)
const TURN_STEM = /^(?:never|alway|avoid|forbi|disal|prohi|witho|unles|canno|refra|exclu|disab|inste|rathe|항상|절대|금지|없이|말고|않고|대신|언제|반드|제외|불가|하지|마라|말라|말아)$/
// One syllable and a particle, as in "탭은" and "탭을", is one word here. Saying "use" adds no subject.
const LIGHT = /^(?:쓴다|쓰지|쓰기|쓰자|써줘|사용|한다|하지|해줘|해라|합니|하자|하기)$/
const subject = (text: string) => [...new Set([...wordStems(text)].filter(w => !TURN_STEM.test(w) && !LIGHT.test(w))
  .map(w => /^[가-힣][은는이가을를도만]$/.test(w) ? w[0]! : w))]

// True when a clause of the claim says the opposite of the clause of the quote it was taken from.
export function flips(claim: string, quote: string) {
  const said = clauses(quote).map(text => ({ words: new Set(subject(text)), odd: turns(text) % 2 }))
  return clauses(claim).some(text => {
    const words = subject(text)
    const shared = said.map(s => words.filter(w => s.words.has(w)).length), best = Math.max(0, ...shared)
    if (!best || best < words.length * 0.6) return false
    // Several clauses may share the same words. One on the same side is enough.
    return said.every((s, i) => shared[i] !== best || s.odd !== turns(text) % 2)
  })
}

// Says somewhere that something must not be done, or not without something else. Two bans in one clause are still bans.
export const prohibits = (text: string) => turns(text) > 0

const ACTION = '\\b(?:force[- ]?push|push|release(?! note)|deploy|publish|delet|remov|merg|pay(?!load))'
const ACTION_KO = '(?:푸시|푸쉬|출시|릴리스|배포|게시|삭제|제거|지우|머지|병합|결제)'
const ASK = '(?:ask|approval|permission|confirm)\\w*'
// What cannot be taken back, and leave to go on without asking, need a rule the user confirmed.
// An ending is a few letters. Without a limit every word would be searched to the end of a text without spaces.
const PERMISSION = new RegExp(`${ACTION}|\\breset --hard|\\brm -rf|\\bforce\\b|푸시|푸쉬|출시|릴리스|배포|게시|삭제|제거|지운|지우|머지|병합|결제|without (?:\\w+ )?${ASK}|(?:never|not|n['’]t|stop|no need to|needn['’]t)\\s+(?:\\w+\\s+)?(?:ask|confirm|wait)|` +
  '(?:skip|bypass|omit|waive|ignore|drop|no)\\w*\\s+(?:\\w+\\s+){0,3}(?:confirm|approv|permission|review|asking)|auto(?:matically)?[- ]?(?:approve|confirm|accept)|(?:approve|confirm|accept)\\w*\\s+(?:\\w+\\s+){0,3}automatically|' +
  '알아서|자동\\S{0,12}\\s*(?:승인|수락)|(?:묻는|물어보는|질문|승인|확인|허락|허가|검토)\\S{0,12}(?:\\s+\\S+){0,2}?\\s*(?:생략|건너|스킵|빼고|안\\s*(?:받|해|하)|없어도)|' +
  '(?:묻지|물어보지|(?:질문|확인|승인|허락|허가)\\S*지)\\s*마|(?:묻지|물어보지|물어볼|물을|질문|승인|확인|허락|허가)\\S{0,12}\\s*(?:없이|말(?:고|아|라|자|기|$)|않|필요\\s*없|생략)', 'i')
export const permission = (text: string) => PERMISSION.test(text)

// Between two actions each part can match in one way only. With two ways a long list doubles the work at every step.
const FORBIDS = [
  new RegExp(`\\b(?:never|do not|don['’]t|must not|mustn['’]t|cannot|can['’]t)\\s+(?:(?:ever|auto|automatically|directly)[\\s-]+)*${ACTION}\\w*(?:(?:,| or|, or)\\s+${ACTION}\\w*)*` +
    `(?:(?!\\b(?:and|but|or|then|so|when|if|${ACTION}\\w*)\\b)[^.,;:!?\\n])*`, 'gi'),
  new RegExp(`(?:(?:묻지|물어보지|승인|확인|허락|허가)\\S{0,12}\\s*(?:없이|않고|말고)\\s*)?(?:${ACTION_KO}(?:(?!${ACTION_KO})\\S){0,2}(?:\\s+(?:나|이나|와|과|및|또는|,))?\\s*)*${ACTION_KO}(?:를|을|는|은|도)?\\s*` +
    `(?:(?:절대|함부로|직접|자동으로)\\s*)*(?:(?:하)?지\\s*(?:는\\s*)?(?:마|말|않(?!으면))|하면\\s*안\\s*(?:돼|되|된|됨)|금지)`, 'g')
]
// Words that take a prohibition back or make a hole in it.
const LOOSENS = /\b(?:unless|except|until|only|no longer|any ?more|allow\w*|may|fine|ok|okay|lift\w*|drop|cancel\w*|ignore)\b|해제|취소|없애|풀어|철회|더\s*이상|이제|허용|괜찮|가능|아니|없(?!이)|제외|빼고|외에|말고는|라고|라는|금지\S{0,12}\s*(?:하지|안|않)/i
// Only a plain prohibition holds without a question. When in doubt this says no, and the user is asked.
export const onlyForbids = (text: string) => !LOOSENS.test(text) && !permission(FORBIDS.reduce((rest, re) => rest.replace(re, ' '), text))
