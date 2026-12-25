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
const PASSWORD = /(?:password|passwd|passphrase|\bpwd|비밀번호|패스워드|비번|암호)["'`]?(?:\s*[:=]\s*|\s*(?:는|은|가|이|is)\s+)["'`]?([^\s"'`,;]{4,})/gi
const TOKEN = /(?:secret|token|api[ _-]?key|access[ _-]?key|credential|토큰|인증키|시크릿)[\w-]*["'`]?\s*(?:[:=]|는|은|is)\s*["'`]?([\w.~+/=-]{12,})/gi
const RUN = /(?<![\w+/=-])[A-Za-z0-9+/_=-]{32,}(?![\w+/=-])/g

// A reference, type or placeholder in code is not the value itself.
const CODE = /^(?:process\.|import\.|os\.|env[.[]|\$|<|\{|\[|\*+$|x{4,}$|\.{3}|(?:string|number|boolean|null|undefined|none|true|false|required|optional|text|varchar)\b)|[(){}]|=>/i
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
  all(PEM,'pem','credential')
  all(KEY,'key','credential')
  all(BEARER,'key','credential',v=>!CODE.test(v))
  all(URL_LOGIN,'password','credential',v=>!CODE.test(v))
  labelled(PASSWORD,'password',(v,whole)=>/^[\x21-\x7e]+$/.test(v) && (/[:=]/.test(whole.slice(0,-v.length)) || /\d/.test(v)))
  labelled(TOKEN,'key',v=>mixed(v) && !/^[\w-]+(?:[./][\w-]+)+$/.test(v))
  all(RUN,'key','credential',random)
  all(EMAIL,'email','personal')
  all(RESIDENT,'id','personal')
  all(CARD,'id','personal',v=>luhn(v))
  all(PHONE,'phone','personal')
  all(HOME,'home','personal')
  const kept:Hit[] = []
  for (const hit of hits.sort((a,b)=>a.start-b.start || b.end-a.end)) if (!kept.length || hit.start>=kept.at(-1)!.end) kept.push(hit)
  return kept
}

export const hasValue = (text:string) => find(text).length>0

// The same replacement for text on its way out: into a rule, to another agent, or to a shared folder.
export const safeText = (text:string) => hasValue(text) ? screen(text).body : text
export function safeAll<T>(value:T):T {
  if (typeof value==='string') return safeText(value) as T
  if (Array.isArray(value)) return value.map(safeAll) as T
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,safeAll(v)])) as T
  return value
}

export function screen(input:string):{body:string, masks:Mask[]} {
  // Characters that hide or reorder text carry nothing the user meant to say.
  const text = input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f]/g,'')
  const hits = find(text), korean = /[가-힣]/.test(text), seen = new Map<string,string>(), counts:Record<string,number> = {}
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
