import { isDeepStrictEqual } from 'node:util'
import { requireThat } from '../../domain/records.js'
import type { Binding } from '../../store/bindings.js'
import { decideCollection } from './decision.js'
import { readTurnWindow, type ValidatedSource } from './read.js'

// Read only. The caller owns scope approval and must recheck the source mark
// before committing. Never use parser.finished at the cut as a session hint.
export async function readCompletedPrefix(binding:Binding,host:'codex'|'claude',source:string,
  onRead?:(bytes:number)=>void,validated?:ValidatedSource,accepted?:ReadonlySet<string>,rooted?:()=>boolean) {
  const {full,prefix}=await readTurnWindow(binding,host,source,onRead,validated,accepted,rooted)
  const {batch,parser,report}=prefix
  const decision=decideCollection({host,child:prefix.child,unknownParent:prefix.unknownParent,
    pendingBytes:report.pending_bytes,terminalTurn:report.terminal_turn,validEventCount:report.events})
  requireThat(decision.canStore && decision.canAdvanceCursor && decision.terminal,
    decision.reason??'INCOMPLETE_TURN')
  requireThat(parser && parser.finished && !parser.child && parser.session_key===full.session_key,
    'RECONCILE_REQUIRED')
  requireThat(batch.events.some(e=>(e.role==='user'||e.role==='assistant') && e.body?.trim()),'NO_PUBLIC_EVENTS')
  // Codex may choose a different public stream if later rows raise a rank
  // without opening a new turn. A prefix must agree with full-file selection.
  if (prefix!==full) requireThat(isDeepStrictEqual(batch.events,full.batch.events.slice(0,batch.events.length)),
    'RECONCILE_REQUIRED')
  const partial=prefix!==full
  return {...prefix,parser,partial,sourceDigest:full.sourceDigest,recheckRoot:full.recheckRoot,
    report:{...report,terminal_turn:!partial && full.report.terminal_turn,pending_bytes:full.report.pending_bytes},
    metrics:{...prefix.metrics,read_bytes:full.metrics.read_bytes+(partial?prefix.metrics.read_bytes:0),
      elapsed_ms:full.metrics.elapsed_ms+(partial?prefix.metrics.elapsed_ms:0)}}
}
