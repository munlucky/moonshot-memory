import { approvedDecisionRange } from '../domain/knowledge.js'
import { Fault, requireThat, uuid } from '../domain/records.js'
import { forServer, type Binding } from './bindings.js'
import { evidence } from './episode-discovery.js'
import { withReadOnlyProject, type Project } from './project.js'
import { episodeId } from './session-links.js'
import { valid } from './session-index.js'

function resolveSource(p:Project,id:string) {
  const {wiki,note,part,s,segment,rows}=approvedDecisionRange(p,id)
  const {segment_id,session_key,first_seq,expected_digest}=part
  const {event}=rows[0]!
  const db=p.db
  valid(db.prepare("SELECT 1 FROM docs WHERE id=? AND kind='wiki' AND task_id=? AND review='approved'")
    .get(id,wiki.task_id))
  valid(db.prepare("SELECT 1 FROM docs WHERE id=? AND kind='note' AND task_id=? AND review='unreviewed'")
    .get(note.id,note.task_id))
  const proposals=db.prepare("SELECT src,dst,expected_digest FROM refs WHERE relation='proposal' AND (dst=? OR src=?)")
    .all(note.id,id)
  valid(proposals.length===1 && proposals[0]!.src===id && proposals[0]!.dst===note.id &&
    proposals[0]!.expected_digest===wiki.refs[0]!.expected_digest)
  valid(!db.prepare("SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?").get(id))
  for (const ref of note.refs) valid(evidence(p,note.task_id,ref.dst).digest===ref.expected_digest)

  const links=db.prepare("SELECT * FROM session_refs WHERE owner_kind='note' AND owner_id=?").all(note.id)
  const link=links[0]
  valid(links.length===1 && link && link.segment_id===segment_id && link.expected_digest===expected_digest &&
    link.first_seq===first_seq && link.last_seq===first_seq)
  const owners=db.prepare(`SELECT * FROM session_refs WHERE owner_kind='episode' AND segment_id=?
    AND first_seq<=? AND last_seq>=?`).all(segment_id,first_seq,first_seq)
  valid(owners.every(r=>r.owner_id===episodeId(p,note.task_id) && r.expected_digest===expected_digest) &&
    owners.some(r=>r.first_seq===first_seq && r.last_seq===first_seq))

  // Check the committed sequence without opening any other segment.
  const sequence=db.prepare(`SELECT count(*) n,min(seq) first,max(seq) last,min(host) lo,max(host) hi
    FROM session_events WHERE session_key=?`).get(session_key)!
  valid(!s.removed && sequence.n===s.count && sequence.first===0 && sequence.last===s.count-1 &&
    sequence.lo===s.host && sequence.hi===s.host)
  const tail=db.prepare(`SELECT digest FROM session_events JOIN session_segments USING(segment_id,host,session_key)
    WHERE session_key=? AND host=? AND seq=?`).get(session_key,s.host,s.count-1)
  valid(tail && tail.digest===s.last_digest)
  const indexed=db.prepare(`SELECT e.*,s.digest FROM session_events e JOIN session_segments s
    USING(segment_id,host,session_key) WHERE segment_id=? ORDER BY seq`).all(segment_id)
  valid(indexed.length===segment.rows.length && segment.rows.every(({event:e,offset,length},i)=>{
    const r=indexed[i]!
    return e.host===s.host && e.seq===segment.rows[0]!.event.seq+i && r.digest===expected_digest &&
      r.session_key===session_key && r.host===s.host && r.seq===e.seq && r.event_key===e.event_key &&
      r.byte_start===offset && r.byte_length===length && r.task_id===(e.task_id??null)
  }))
  const {body,host,seq,role}=event
  requireThat(body && body.trim() && !event.masks.length && !event.tool_name && !event.status &&
    Buffer.byteLength(body)<=64*1024,'INVALID_REFERENCE')
  return {wiki_id:id,decision:wiki.body,matches_decision:body===wiki.body,events:[{host,seq,role,body}]}
}

export function decisionSource(binding:Binding,wikiId:string) {
  requireThat(uuid.safeParse(wikiId).success)
  try {
    const bound=forServer(binding.binding_id,binding.root)
    requireThat(bound.project_id===binding.project_id,'UNBOUND',3)
    const read=withReadOnlyProject(bound,p=>resolveSource(p,wikiId))
    requireThat(read.index_state!=='empty','INVALID_REFERENCE')
    valid(read.index_state==='ready')
    return read.result
  } catch (error) {
    if (error instanceof Fault) throw new Fault(error.code,error.exit)
    throw new Fault('RECOVERY_REQUIRED',4)
  }
}
