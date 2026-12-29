import type * as zod from 'zod'
import { characters } from './characters.js'

// The part of zod that this program uses, with the same results. Loading the library costs every
// command far more time than the parsing does. Types still come from zod, so a schema reads the same.
const BAD = Symbol('invalid')
type Check = (value:any)=>boolean
type Extra = {shape?:Record<string,Schema>, strict?:boolean, options?:readonly string[], element?:Schema, inner?:Schema, absent?:boolean}
type Issues = {addIssue(issue:unknown):void}

class ZodError extends Error {
  override name = 'ZodError'
}

class Schema {
  constructor(private readonly base:(value:any)=>any, private readonly extra:Extra = {}, private readonly checks:readonly Check[] = []) {}
  // A check runs only on a value whose parts are valid, and only after the earlier checks passed.
  read(value:unknown):any {
    const out = this.base(value)
    if (out===BAD) return BAD
    for (const check of this.checks) if (!check(out)) return BAD
    return out
  }
  parse(value:unknown) {
    const data = this.read(value)
    if (data===BAD) throw new ZodError()
    return data
  }
  safeParse(value:unknown) {
    const data = this.read(value)
    // Most callers only ask whether the value fits. A stack trace nobody reads costs more than the check.
    return data===BAD ? {success:false,get error() { return new ZodError() }} : {success:true,data}
  }
  get shape() { return this.extra.shape }
  get options() { return this.extra.options }
  // Only such a part may be missing from an object. An unknown value must be there, even when it is undefined.
  get absent():boolean { return !!this.extra.absent }
  get element() { return this.extra.element }
  unwrap() { return this.extra.inner }
  private and(check:Check) { return new Schema(this.base,this.extra,[...this.checks,check]) }
  min(n:number) { return this.and(v=>size(v)>=n) }
  max(n:number) { return this.and(v=>size(v)<=n) }
  regex(pattern:RegExp) { return this.and(v=>{ pattern.lastIndex=0; return pattern.test(v) }) }
  int() { return this.and(Number.isSafeInteger) }
  nonnegative() { return this.min(0) }
  positive() { return this.and(v=>v>0) }
  refine(check:Check) { return this.and(v=>!!check(v)) }
  superRefine(check:(value:any,issues:Issues)=>void) {
    return this.and(v=>{ let ok=true; check(v,{addIssue() { ok=false }}); return ok })
  }
  optional() { return new Schema(v=>v===undefined ? v : this.read(v),{inner:this,absent:true}) }
  nullable() { return new Schema(v=>v===null ? v : this.read(v),{inner:this,absent:this.absent}) }
  nullish() { return this.nullable().optional() }
  default(value:unknown) { return new Schema(v=>v===undefined ? structuredClone(value) : this.read(v),{inner:this,absent:true}) }
  transform(change:(value:any)=>unknown) { return new Schema(v=>{ const out=this.read(v); return out===BAD ? BAD : change(out) },{absent:this.absent}) }
  pipe(next:Schema) { return new Schema(v=>{ const out=this.read(v); return out===BAD ? BAD : next.read(out) },{absent:this.absent}) }
  extend(more:Record<string,Schema>) {
    if (this.checks.length) throw new Error('extend would drop a check')
    return object({...this.extra.shape,...more},this.extra.strict)
  }
}

// Text is measured in characters, not in UTF-16 units.
function size(value:any):number {
  if (typeof value==='number') return value
  return typeof value==='string' ? characters(value) : value.length
}

const own = Object.prototype.hasOwnProperty
// The result has the keys in the order of the shape. Stored bytes and digests depend on it.
function object(shape:Record<string,Schema>, strict=false) {
  const keys = Object.keys(shape)
  return new Schema(value=>{
    if (typeof value!=='object' || value===null || Array.isArray(value)) return BAD
    const out:Record<string,unknown> = {}
    for (const key of keys) {
      const schema = shape[key]!, part = schema.read(value[key]), here = key in value
      if (part===BAD || !here && !schema.absent) return BAD
      if (part!==undefined || here) out[key]=part
    }
    if (strict) for (const key in value) if (!own.call(shape,key)) return BAD
    return out
  },{shape,strict})
}
function record(name:Schema, item:Schema) {
  return new Schema(value=>{
    if (typeof value!=='object' || value===null) return BAD
    const proto = Object.getPrototypeOf(value)
    if (proto!==null && proto!==Object.prototype) return BAD
    const out:Record<string,unknown> = {}
    for (const key of Object.keys(value)) {
      if (key==='__proto__') continue
      const id = name.read(key), part = item.read(value[key])
      if (id===BAD || part===BAD) return BAD
      out[id]=part
    }
    return out
  })
}
const only = (check:Check, extra?:Extra) => new Schema(value=>check(value) ? value : BAD,extra)

const DATE = '(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))'
const TIME = '(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d'
function datetime({precision,offset}:{precision?:number, offset?:boolean} = {}) {
  const time = TIME+(precision===undefined ? '(?:\\.\\d+)?' : '\\.\\d{'+precision+'}')+(offset ? '(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)' : 'Z')
  const pattern = new RegExp('^'+DATE+'T'+time+'$')
  return only(v=>typeof v==='string' && pattern.test(v))
}

const impl = {
  string:()=>only(v=>typeof v==='string'),
  number:()=>only(Number.isFinite),
  boolean:()=>only(v=>typeof v==='boolean'),
  unknown:()=>only(()=>true),
  literal:(value:unknown)=>only(v=>v===value),
  enum:(options:readonly string[])=>only(v=>options.includes(v),{options}),
  array:(element:Schema)=>new Schema(value=>{
    if (!Array.isArray(value)) return BAD
    const out = new Array(value.length)
    for (let i=0; i<value.length; i++) if ((out[i]=element.read(value[i]))===BAD) return BAD
    return out
  },{element}),
  object:(shape:Record<string,Schema>)=>object(shape),
  strictObject:(shape:Record<string,Schema>)=>object(shape,true),
  record, partialRecord:record,
  union:(choices:readonly Schema[])=>new Schema(value=>{
    for (const choice of choices) {
      const out = choice.read(value)
      if (out!==BAD) return out
    }
    return BAD
  },{absent:choices.some(choice=>choice.absent)}),
  iso:{datetime}
}
// Only the forms above exist, so a new one fails in the type check and not at run time.
export const z = impl as unknown as Pick<typeof zod,Exclude<keyof typeof impl,'iso'>> & {iso:Pick<typeof zod.iso,'datetime'>}
export declare namespace z {
  type infer<T> = zod.infer<T>
  type input<T> = zod.input<T>
}
