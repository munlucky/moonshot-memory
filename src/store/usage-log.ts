import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { home } from './bindings.js'

export type HostRun = {host:string, ok:boolean, limit?:boolean, sessions?:number, proposed?:number, applied?:number, provisional?:number, past?:boolean, asked?:number, left?:number, cost_usd?:number}
export type Usage = {at:string} & (
  {type:'start', host:string} |
  {type:'run', stored?:number, quick?:true, hosts:HostRun[], error?:string} |
  {type:'card', host:string, ok:boolean, limit?:boolean, cost_usd?:number} |
  {type:'undo'|'yes'|'no', proposal_id:string})
export type FieldNote = {at:string, project_id?:string, text:string}
type Entry<T> = T extends unknown ? Omit<T,'at'> : never

const log = (project:string) => join(home(),'projects',project,'auto-log.jsonl')
const notes = () => join(home(),'field-notes.jsonl')
function lines<T>(path:string): T[] {
  let text = ''
  try { text = readFileSync(path,'utf8') } catch { return [] }
  return text.split('\n').flatMap(line=>{ try { return line ? [JSON.parse(line) as T] : [] } catch { return [] } })
}

// Counts and IDs only, never what was said. A lost line must not fail the session it describes.
export function logUsage(project:string, entry:Entry<Usage>) {
  try {
    mkdirSync(join(home(),'projects',project),{recursive:true,mode:0o700})
    appendFileSync(log(project),JSON.stringify({at:new Date().toISOString(),...entry})+'\n',{mode:0o600})
  } catch { /* the memory itself still works */ }
}
export const readUsage = (project:string) => lines<Usage>(log(project))

// What the user said about the memory itself, kept apart from what it remembers.
export function addNote(text:string, project_id?:string) {
  const note:FieldNote = {at:new Date().toISOString(),...(project_id && {project_id}),text}
  mkdirSync(home(),{recursive:true,mode:0o700})
  appendFileSync(notes(),JSON.stringify(note)+'\n',{mode:0o600})
  return note
}
export const readNotes = () => lines<FieldNote>(notes())
