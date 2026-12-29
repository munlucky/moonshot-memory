// Finds secret and personal values, not words about them. "Never log the token" stays as it is.
// Numbers restart in each message, so reading a session in parts gives the same text.
type Kind = 'credential'|'personal'
export type Mask = {type:Kind, start:number, end:number}
type Hit = Mask & {label:string}

const NAMES:Record<string,[string,string]> = {
  email:['이메일','email'], phone:['전화번호','phone'], id:['식별번호','id number'],
  key:['API 키','API key'], password:['비밀번호','password'], pem:['개인 키','private key'], home:['사용자 폴더','user folder']
}
const KEY = /\b(?:sk-[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[\w-]{10,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/g
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g
const EMAIL = /(?<![\w.+-])(?!git@)[\w.+-]{1,64}@(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\w-])/gi
const PHONE = /(?<![\w.-])(?:\+82[- .]?1|01)[016789][- .]?\d{3,4}[- .]?\d{4}(?![\w-]|\.\d)/g
const RESIDENT = /(?<![\w-])\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-[1-8]\d{6}(?![\w-])/g
const CARD = /(?<![\w.-])(?:\d{4}[- ]\d{4}[- ]\d{4}[- ]\d{4}|[3-6]\d{14,15})(?![\w-]|\.\d)/g
const HOME = /(?<=(?:\b[A-Z]:[\\/]{1,2}|(?<![\w.])\/(?:[a-z]\/)?)(?:users|home)[\\/]{1,2})(?!public\b|default\b|runner\b|name\b|you\b|user\b)[^\\/\s"'`<>|:*?()[\]]+/gi
const BEARER = /(?<=\bBearer\s+)[\w.~+/=-]{12,}/gi
const URL_LOGIN = /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(?=@)/gi
const PASSWORD_WORD = /(?:password|passwd|passphrase|\bpwd|비밀번호|패스워드|비번|암호)["'`]?/.source
const PASSWORD_NAME = PASSWORD_WORD+/(?:\s*[:=]\s*|\s*(?:는|은|가|이|is)\s+)/.source
// Quotes say where a value ends, so all of it goes, spaces and Korean included. An open quote ends with its line.
const QUOTED_PASSWORD = new RegExp(PASSWORD_NAME+/(["'`])((?:\\[^\n]|(?!\1)[^\\\n])+)/.source,'gi')
const PASSWORD = new RegExp(PASSWORD_NAME+/([^\s"'`,;]{4,})/.source,'gi')
const TOKEN = /(?:secret|token|api[ _-]?key|access[ _-]?key|credential|토큰|인증키|시크릿)[\w-]*["'`]?\s*(?:[:=]|는|은|is)\s*["'`]?([\w.~+/=-]{12,})/gi
const RUN = /(?<![\w+/=-])[A-Za-z0-9+/_=-]{32,}(?![\w+/=-])/g

// A reference, type or placeholder in code is not the value itself.
const CODE = /^(?:process\.|import\.|os\.|env[.[]|\$|<|\{|\[|\*+$|x{4,}$|\.{3}|(?:string|number|boolean|null|undefined|none|true|false|required|optional|text|varchar)\b)|[(){}]|=>/i
// A password may hold and even begin with brackets, so the whole of it must have the shape of code: something in brackets
// with nothing, a method or an arrow behind it, a variable, a type or a call. A space may have cut its end off.
const BRACKETS = /^\$?[<{[(][^>})\]]*(?:[>})\]]+(?:;|=>.*|\.[a-z]\w*\(.*)?)?$/
const REFERENCE = /^(?:(?:process|import|os)\.[\w.[\]]*|env[.[][\w.[\]]*|\$\w[\w.:]*|[>=].*|\*+|x{4,}|\.{3}[\w.]*|(?:string|number|boolean|null|undefined|none|true|false|required|optional|text|varchar)(?:[|?<([{].*|\.)?)[)};\]]*$/i
const CALL = /^[A-Za-z_$][\w$.]*\((?:[^)]*|.*[)\]};]+)$/
const code = (v:string) => BRACKETS.test(v) || !/[가-힣]/.test(v) && (REFERENCE.test(v) || CALL.test(v))
// Inside quotes only the whole text can be a reference or a placeholder. A password may hold any sign.
const PLACEHOLDER = /^\s*(?:(?:process\.env|import\.meta\.env|os\.environ|env)[.[][\w.'"\]]+|\$\w+|\$?\{[^}]*\}|\$?\{\{[^}]*\}\}|\$\([^)]*\)|<[^>]*>|\[[^\]]*\]|[*•]+|\.{3}|x{4,}|string|number|boolean|null|undefined|none|true|false|required|optional|text|varchar)?\s*$/i
const LENGTH_RULE = /^(?:[가-힣]+|\d{1,3}[~-])?\d{1,3}(?:자|글자|자리|개|번|회|일|분|시간)(?:이상|이하|이내|넘게|까지|마다|씩|으로|로|는|은|가|이|의|만|야|여야|해야|입니다|이에요|예요)*$/
// What follows "비밀번호는" is mostly a sentence about passwords. The next word is the value when the sentence says that it is,
// or when nothing follows it. Take the whole word first, whatever signs it mixes, and then take the ending off.
const NAMED = new RegExp(PASSWORD_WORD+/(\s*[:=]\s*|\s*(?:는|은|가|이|is)\s+)([^\s"'`,;]+)/.source,'gi')
const IS = '(?:입니다|이에요|예요|에요|이야|야|이다|임|이고)', SET = '(?:해|하자|설정|바꿔|변경|지정|써|쓰)'
const ENDING = new RegExp(`(?:${IS}|으?로${SET}\\S*)$`), LEADS_ON = new RegExp(`^[^\\S\\n]?${IS}(?=[\\s.,!?~]|$)`), SETS = new RegExp(`^[^\\S\\n]+${SET}`)
// "비밀번호가 틀렸어." tells what happened.
const PREDICATE = /(?:[다어아요해줘네지래까음됨함돼마자고면서게죠]|\))$/
function named(text:string, m:RegExpExecArray|RegExpMatchArray) {
  const word = m[2]!.replace(/[.)\]}!?~]+$/,''), rest = text.slice(m.index!+m[0].length), given = /[:=]/.exec(m[1]!)?.[0]
  const korean = /[가-힣]/, last = /^[^\S\n]*(?:[^\s가-힣]|\n|$)/.test(rest)
  if (given) return korean.test(word) && (given==='=' || last) ? m[2]! : ''
  if (ENDING.test(word)) return word.replace(ENDING,'')
  if (LEADS_ON.test(rest)) return m[2]!
  if (/로$/.test(word) && SETS.test(rest)) return word.replace(/으?로$/,'')
  return korean.test(word) && last && !PREDICATE.test(word) ? word : ''
}
const POLICY_NAME = /^(?:bcrypt|scrypt|argon2\w*|sha-?\d*|md5|hash\w*|env|\.env|required|optional|null)/i
const POLICY_WORDS = `절대 항상 반드시 꼭 아직 매번 모두 따로 다시 바로 그냥 지금 나중에 필수 선택 암호 해시 평문 공개 보안 기밀 민감 중요 동일 다르 다른 최소 최대 영문 한글 숫자 문자 길이 글자 자리 이상 이하 없 있 변경 입력 저장 금지 표시 가림 가려 마스킹 환경 변수 설정
  기본 임시 랜덤 무작위 난수 자동 생성 관리 별도 직접 필요 문제 오류 에러 버그 틀 맞 실패 만료 노출 확인 사용 제외 삭제 로그 서버 파일 토큰 시크릿 규칙 정책 항목 필드 칸 대상 그대로 예시 빈값 비워 이유 원인 핵심 전부 값 용 된 한 할 하 되 적 형 화 만
  이 그 의 은 는 을 를 시 후 전 때 중 해 서 지 음 다 고`.split(/\s+/)
// The words overlap ("다시" is also "다" and "시"), and a pattern tries every way to cut a text into them. Mark instead how
// far they reach, so each place is looked at once.
function policy(value:string) {
  const text = value.replace(POLICY_NAME,''), reached = new Set([0])
  for (const at of reached) for (const word of POLICY_WORDS) if (text.startsWith(word,at)) reached.add(at+word.length)
  return reached.has(text.length)
}
const mixed = (v:string) => /[A-Za-z]/.test(v) && /\d/.test(v)
const luhn = (v:string) => [...v.replace(/\D/g,'')].reverse()
  .reduce((n,d,i)=>{ const x = Number(d)*(i%2 ? 2 : 1); return n+(x>9 ? x-9 : x) },0)%10===0
// Hashes, IDs and names keep one alphabet or real words. Random keys jump between cases and digits.
function random(v:string) {
  if (/^[0-9a-f-]+$/i.test(v) || !/[a-z]/.test(v) || !/[A-Z]/.test(v) || !/\d/.test(v)) return false
  if (v.split(/[/_=+-]/).filter(Boolean).some(p=>p.length>=32) === false) return false
  const kind = (c:string) => /\d/.test(c) ? 0 : /[a-z]/.test(c) ? 1 : 2
  let jumps = 0
  for (let i=1;i<v.length;i++) if (kind(v[i]!)!==kind(v[i-1]!)) jumps++
  return jumps/v.length>0.35
}

function find(text:string) {
  const hits:Hit[] = []
  const add = (label:string, type:Kind, start:number, value:string) => hits.push({label,type,start,end:start+value.length})
  const all = (re:RegExp, label:string, type:Kind, ok:(v:string)=>boolean = ()=>true) => {
    for (const m of text.matchAll(re)) if (ok(m[0])) add(label,type,m.index,m[0])
  }
  const labelled = (re:RegExp, label:string, ok:(v:string, whole:string)=>boolean) => {
    for (const m of text.matchAll(re)) {
      // A Korean particle or closing mark right after the value is not part of it.
      const value = m[1]!.replace(/(?:[가-힣]+|[.)\]}!?])+$/,tail=>/[가-힣]/.test(tail) ? '' : tail.replace(/[.)\]}?]+$/,''))
      if (value.length>=4 && !CODE.test(value) && ok(value,m[0])) add(label,'credential',m.index+m[0].lastIndexOf(m[1]!),value)
    }
  }
  if (text.includes('-----BEGIN')) all(PEM,'pem','credential')
  if (text.length>=14 && (text.includes('-') || text.includes('_') || text.includes('AKIA') || text.includes('AIza') || text.includes('eyJ'))) {
    all(KEY,'key','credential')
  }
  if (text.length>=19 && /bearer/i.test(text)) all(BEARER,'key','credential',v=>!CODE.test(v))
  if (text.includes('://') && text.includes('@')) all(URL_LOGIN,'password','credential',v=>!CODE.test(v))
  if (/(?:password|passwd|passphrase|pwd|비밀번호|패스워드|비번|암호)/i.test(text)) {
    for (const m of text.matchAll(QUOTED_PASSWORD)) if (!PLACEHOLDER.test(m[2]!)) add('password','credential',m.index+m[0].length-m[2]!.length,m[2]!)
    // Without quotes a Korean ending cannot be told from the value, so it goes too.
    for (const m of text.matchAll(PASSWORD)) {
      const value = m[1]!.replace(/[.)\]}?]+$/,''), given = /[:=]/.test(m[0].slice(0,-m[1]!.length))
      if (value.length>=4 && !code(m[1]!) && (given || /\d/.test(value)) && !LENGTH_RULE.test(value))
        add('password','credential',m.index+m[0].length-m[1]!.length,value)
    }
    for (const m of text.matchAll(NAMED)) {
      const value = named(text,m)
      if (value.length>=2 && !code(value) && !policy(value) && !LENGTH_RULE.test(value)) add('password','credential',m.index+m[0].length-m[2]!.length,value)
    }
  }
  if (text.length>=15 && /(?:secret|token|key|credential|토큰|인증키|시크릿)/i.test(text)) {
    labelled(TOKEN,'key',v=>mixed(v) && !/^[\w-]+(?:[./][\w-]+)+$/.test(v))
  }
  if (text.length>=32) all(RUN,'key','credential',random)
  if (text.includes('@')) all(EMAIL,'email','personal')
  if (text.length>=14 && text.includes('-')) all(RESIDENT,'id','personal')
  if (text.length>=15 && /\d/.test(text)) all(CARD,'id','personal',v=>luhn(v))
  if (text.length>=10 && (text.includes('01') || text.includes('+82'))) all(PHONE,'phone','personal')
  if (text.includes('/') || text.includes('\\')) all(HOME,'home','personal')
  if (hits.length<=1) return hits
  const kept:Hit[] = []
  for (const hit of hits.sort((a,b)=>a.start-b.start || b.end-a.end)) if (!kept.length || hit.start>=kept.at(-1)!.end) kept.push(hit)
  return kept
}

export const visible = (text:string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,'')
export const hasValue = (text:string) => find(visible(text)).length>0

// The same replacement for text on its way out: into a rule, to another agent, or to a shared folder.
export const safeText = (text:string) => screen(text).body
export function safeAll<T>(value:T):T {
  if (typeof value==='string') return safeText(value) as T
  if (Array.isArray(value)) return value.map(safeAll) as T
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,safeAll(v)])) as T
  return value
}

export function screen(input:string):{body:string, masks:Mask[]} {
  // Characters that hide or reorder text carry nothing the user meant to say.
  const text = visible(input)
  return replaceHits(text,find(text))
}

// Find ranges on the entire utterance, including the name on the other side of a cut.
// Keep offsets local to each original event so references and cursor positions stay stable.
export function screenParts(parts:string[]) {
  const clean = parts.map(visible), hits=find(clean.join(''))
  let from=0, first=0
  return clean.map(text=>{
    const end=from+text.length, ranges:Hit[]=[]
    while (first<hits.length && hits[first]!.end<=from) first++
    for(let i=first; i<hits.length && hits[i]!.start<end; i++) {
      const hit=hits[i]!
      ranges.push({...hit,start:Math.max(0,hit.start-from),end:Math.min(end,hit.end)-from})
    }
    from=end
    return replaceHits(text,ranges)
  })
}
function replaceHits(text:string,hits:Hit[]) {
  if (!hits.length) return {body:text,masks:[]}
  const korean = /[가-힣]/.test(text), seen = new Map<string,string>(), counts:Record<string,number> = {}
  let body = '', end = 0
  for (const {label,start,end:stop} of hits) {
    const key = label+'\0'+text.slice(start,stop)
    let name = seen.get(key)
    if (!name) {
      name = `[${NAMES[label]![korean ? 0 : 1]} ${counts[label] = (counts[label] ?? 0)+1}]`
      seen.set(key,name)
    }
    body += text.slice(end,start)+name
    end = stop
  }
  return {body:body+text.slice(end),masks:hits.map(({type,start,end})=>({type,start,end}))}
}

// A text screened by an earlier release and the same text screened now differ only in how much of a password is gone.
const PASSWORD_MARK = /\[(?:비밀번호|password) \d+\][^\s"'`,;]*/g
export const sameButPasswords = (stored:string, now:string) =>
  safeText(stored).replace(PASSWORD_MARK,'[*]')===now.replace(PASSWORD_MARK,'[*]')
