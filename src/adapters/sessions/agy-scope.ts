import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { z } from '../../domain/z.js'
import { requireThat, uuid } from '../../domain/records.js'
import { agySource, key } from '../../domain/session.js'
import { forServer, home, inside, type Binding } from '../../store/bindings.js'

// Scoped, external review evidence. A path alone never opts an old scope in.
export const conversations=z.array(z.strictObject({
  conversation_id:uuid, project_id:uuid, binding_id:uuid,
  verified_finals:z.array(key).optional(), root_conversation_id:uuid.optional()
})).refine(rows=>new Set(rows.map(r=>r.conversation_id)).size===rows.length)

export type AgyScope={
  source:string, root:string, conversations?:z.infer<typeof conversations>
}
export type AgyAccess={entry:AgyScope}

// Keep the original key order for v1 manifest and state digest comparisons.
// Even an empty verified_finals array identifies the old approval contract.
function legacyAgy(entry:AgyScope) {
  return entry.conversations?.some(c=>c.verified_finals!==undefined)??false
}

export const agyReasons={cli:'AGY_CLI_NO_READ_ONLY_EXPORT',app:'AGY_APP_NO_READ_ONLY_EXPORT'}

export function agyScopeBlocks(entries:AgyScope[]) {
  const blocked:Record<string,string>={}
  for (const name of agySource.options) {
    const scoped=entries.filter(e=>e.source===name)
    if (scoped.some(legacyAgy)) blocked[name]='AGY_REAPPROVAL_REQUIRED'
    else if (!scoped.some(e=>e.conversations!==undefined))
      blocked[name]=name==='agy_cli'?agyReasons.cli:agyReasons.app
  }
  return blocked
}

const products={agy_cli:'antigravity-cli',agy_app:'antigravity'}
// Return the remaining exact components below an approved product/brain,
// conversation, logs directory or file. Never walk unrelated subtrees.
export function agyPath(source:string,path:string) {
  const kind=agySource.safeParse(source)
  if (!kind.success) return
  const parts=path.split(sep)
  const product=products[kind.data]
  const index=parts.lastIndexOf(product)
  if (index<0) return
  const tail=parts.slice(index+1)
  const expected=['brain',null,'.system_generated','logs','transcript.jsonl']
  if (tail.length>expected.length || !tail.every((part,i)=>
    expected[i]===null ? uuid.safeParse(part).success : part===expected[i])) return
  return {id:tail[1],productRoot:parts.slice(0,index+1).join(sep),remaining:expected.slice(tail.length)}
}

export function agyTarget(entry:AgyScope,path:string) {
  const target=agyPath(entry.source,path)
  const root=agyPath(entry.source,entry.root)
  if (!target?.id || target.remaining.length || !root || relative(root.productRoot,target.productRoot) ||
      (relative(entry.root,path) && !inside(entry.root,path))) return
  return target.id
}

export function verifyAgyAccess(binding:Binding,path:string,access:AgyAccess) {
  const {entry}=access
  const id=agyTarget(entry,path)
  requireThat(id && entry.conversations,'UNSUPPORTED_SOURCE')
  const live=forServer(binding.binding_id,binding.root)
  requireThat(live.project_id===binding.project_id,'UNBOUND',3)
  const mapping=entry.conversations.find(c=>c.conversation_id===id)
  requireThat(!legacyAgy(entry),'AGY_REAPPROVAL_REQUIRED')
  requireThat(mapping,'PROJECT_UNKNOWN')
  requireThat(mapping.project_id===binding.project_id && mapping.binding_id===binding.binding_id,'PROJECT_MISMATCH')
  const root=mapping.root_conversation_id
  requireThat(root===undefined || root===id,'PARENT_UNKNOWN')
  const store=realpathSync.native(home())
  requireThat(!inside(store,path) && relative(store,path) && !relative(path,realpathSync.native(path)),
    'UNSAFE_SOURCE')
  for (let p=resolve(path);;p=dirname(p)) {
    const stat=lstatSync(p)
    requireThat(!stat.isSymbolicLink() && (p===path ? stat.isFile() && stat.nlink===1 : stat.isDirectory()),
      'UNSAFE_SOURCE')
    if (basename(p)===products[entry.source as keyof typeof products]) break
    requireThat(dirname(p)!==p,'UNSAFE_SOURCE')
  }
  return id
}

// Batch and full sync must decide the entire observed set before any write.
// A shorter or unverifiable copy is not evidence of an earlier AGY revision.
export function agyCopyReason(copies:ReadonlyArray<{digest?:string,reason?:string}>) {
  const reasons=copies.flatMap(c=>c.reason?[c.reason]:[]).sort()
  if (reasons.length) return reasons[0]
  if (!copies[0]?.digest || copies.some(c=>c.digest!==copies[0]?.digest)) return 'EVENT_CONFLICT'
}
