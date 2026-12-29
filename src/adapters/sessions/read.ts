import { maxDecoded } from './limits.js'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import { Fault, hash, requireThat } from '../../domain/records.js'
import { selectEvents, selectOnce, type ParserContext, type SessionBatch } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import type { EarlyBytes } from '../../store/files.js'
import { fingerprint, RecallDrift, stamp } from '../../store/recall-catalog.js'
import { Codex } from './codex.js'
import { Messages } from './messages.js'
import { object } from './transcript.js'
import { Agy } from './agy.js'
import { agyReasons, verifyAgyAccess, type AgyAccess } from './agy-scope.js'
import { decideCollection } from './decision.js'

const maxLine=8*1024*1024
// Read line by line, so this only stops a runaway file. Long sessions with pictures pass 200 MB.
export { maxDecoded }

export { agyReasons }

export type ReadMetrics={
  mode:'full'|'incremental'
  read_bytes:number
  elapsed_ms:number
  fallback_reason?:string
}
export type IncrementalCheckpoint={
  cursor:{format:'jsonl'|'zstd'|'db',position:number,fingerprint:string}
  parser:ParserContext
  start:number
  fileIdHash?:string
  partialMark?:string
}

// A short transcript is read in one call, so it does not need the thread pool to open and close it.
export const SHORT=64*1024
const sizeOf=(mark:string)=>Number(mark.slice(0,mark.indexOf(':')))
// The bytes of a short transcript that was just validated, for one replay of its completed prefix.
const shortBytes=new WeakMap<object,EarlyBytes>()
// What a sync run knows. "early" are bytes of exactly the discovered file. Discovery resolved its folder, so the
// caller resolves the path after this read, not before it. "rooted" tells that the approval covers the project folder.
// "grouped": the run looks at all its files once more before it uses anything it read.
export type RunReads={early?:EarlyBytes,grouped?:boolean,rooted?:()=>boolean}
export function requirePlaced(path:string) {
  let real:string
  try { real=realpathSync.native(path) } catch { throw new Fault('SOURCE_READ_FAILED') }
  requireThat(!relative(path,real),'UNSAFE_SOURCE')
}

function readExact(file:{fd:number},buf:Buffer,position:number) {
  let offset=0
  while (offset<buf.length) {
    const bytesRead=readSync(file.fd,buf,offset,buf.length-offset,position+offset)
    requireThat(bytesRead>0,'SOURCE_CHANGED')
    offset+=bytesRead
  }
}

// Explicit local file only. No discovery by cwd, directory slug or git remote.
export async function readSource(binding:Binding,host:SessionBatch['host'],source:string,
  prior?:{bytes:number,digest:string},access?:AgyAccess,onRead?:(bytes:number)=>void) {
  return readValidated(binding,host,source,prior,access,onRead)
}

export type ValidatedSource=Awaited<ReturnType<typeof readValidated>>

async function readValidated(binding:Binding,host:SessionBatch['host'],source:string,
  prior?:{bytes:number,digest:string},access?:AgyAccess,onRead?:(bytes:number)=>void,limit?:{position:number,mark:string,bytes?:EarlyBytes},
  accepted?:ReadonlySet<string>,run?:RunReads) {
  const startedAt=performance.now()
  if (host==='agy' && !access) {
    requireThat(source==='cli'||source==='app','UNSUPPORTED_SOURCE')
    throw new Fault(agyReasons[source])
  }
  const path=resolve(source)
  const compressed=/\.jsonl\.zst$/i.test(path)
  requireThat(/\.jsonl$/i.test(path) || compressed && host==='codex','UNSUPPORTED_FORMAT')
  let file:FileHandle|undefined
  let fd:number|undefined
  const again=limit?.bytes
  const early=again??run?.early
  try {
    let agy:Agy|undefined
    if (host==='agy') {
      requireThat(!prior && access && !compressed,'UNSUPPORTED_SOURCE')
      const id=verifyAgyAccess(binding,path,access)
      agy=new Agy(binding,id)
    }
    if (!early) requireThat(!relative(path,realpathSync.native(path)),'UNSAFE_SOURCE')
    const mark=early?fingerprint(early.stat):stamp(path)
    const flags=constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW)
    if (!early) {
      if (!compressed && sizeOf(mark)<=SHORT) fd=openSync(path,flags)
      else file=await open(path,flags)
    }
    const handle=early?undefined:{fd:fd??file!.fd}
    const stat=early?.stat??fstatSync(handle!.fd,{bigint:true})
    if (limit) requireThat(mark===limit.mark,'SOURCE_CHANGED')
    requireThat(stat.isFile() && stat.nlink===1n && fingerprint(stat)===mark,'UNSAFE_SOURCE')
    const parser=host==='agy'?agy!:host==='codex'?new Codex(binding,undefined,accepted,run?.rooted):new Messages(binding,host,/[\\/]subagents[\\/]/i.test(path),undefined,run?.rooted)
    let completedPosition=0
    const digest=createHash('sha256')
    const prefix=prior && createHash('sha256')
    if (prior) requireThat(!compressed && stat.size>=prior.bytes,'SOURCE_CHANGED')
    let pending=Buffer.alloc(0),tail=Buffer.alloc(0),bytes=0,lines=0
    const decoder=new TextDecoder('utf8',{fatal:true})
    const consume=async (stream:AsyncIterable<Buffer>|Buffer[])=>{
      for await (const chunk of stream) {
        onRead?.(chunk.length)
        if (prior && bytes<prior.bytes) prefix!.update(chunk.subarray(0,prior.bytes-bytes))
        bytes+=chunk.length
        requireThat(bytes<=maxDecoded,'SOURCE_TOO_LARGE')
        digest.update(chunk)
        const data=Buffer.concat([pending,chunk])
        let start=0,end
        while ((end=data.indexOf(10,start))>=0) {
          requireThat(end-start<=maxLine,'LINE_TOO_LARGE')
          const line=decoder.decode(data.subarray(start,end))
          start=end+1
          if (!line.trim()) continue
          const row=object(JSON.parse(line))
          requireThat(typeof row.type==='string','INVALID_ROW')
          if (row.project_id!==undefined) requireThat(row.project_id===binding.project_id,'PROJECT_MISMATCH')
          if (parser.accept(row)) completedPosition=bytes-data.length+start
          lines++
        }
        if (start) tail=Buffer.concat([tail,data.subarray(Math.max(0,start-4096),start)]).subarray(-4096)
        pending=data.subarray(start)
        requireThat(pending.length<=maxLine,'LINE_TOO_LARGE')
      }
    }
    // Short transcripts and completed prefixes fit in one stream chunk. Keep the
    // descriptor open across parsing and recheck both it and the path after reading.
    const length=limit?.position??Number(stat.size)
    let whole:Buffer|undefined
    if (again) await consume(length?[again.chunk.subarray(0,length)]:[])
    else if (early) {
      whole=early.chunk
      await consume(length?[whole]:[])
    } else if (!compressed && length<=SHORT) {
      const chunk=Buffer.allocUnsafe(length)
      readExact(handle!,chunk,0)
      if (!limit) whole=chunk
      await consume(length?[chunk]:[])
    } else {
      const input=file!.createReadStream({autoClose:false,...(limit?{end:limit.position-1}:{})})
      if (compressed) await pipeline(input,createZstdDecompress(),consume)
      else await pipeline(input,consume)
    }
    if (limit) requireThat(bytes===limit.position && !pending.length,'SOURCE_CHANGED')
    // The caller of a replay compares the path with this mark once more before it uses the result.
    requireThat(again || early && run?.grouped || (!handle || fingerprint(fstatSync(handle.fd,{bigint:true}))===mark) && stamp(path)===mark,'SOURCE_CHANGED')
    if (prior) requireThat(prefix!.digest('hex')===prior.digest,'SOURCE_CHANGED')
    if (agy) verifyAgyAccess(binding,path,access!)
    const parsed=agy?agy.result(pending.length):parser.result()
    const sourceDigest=digest.digest('hex')
    const batch:SessionBatch={project_id:binding.project_id,host,session_id:parsed.session_id,
      session_key:parsed.session_key,start:0,
      cursor:agy?{format:'jsonl',position:0,fingerprint:sourceDigest}:
        compressed?{format:'zstd',position:lines,fingerprint:sourceDigest}:
        {format:'jsonl',position:bytes-pending.length,fingerprint:hash(tail)},events:parsed.events}
    const selected=(run?selectOnce:selectEvents)(binding.project_id,batch)
    const roles:Record<string,number>={}
    let held=0,masked=0
    for (const event of selected.events) {
      roles[event.role]=(roles[event.role]??0)+1
      if (event.masking==='held') held++
      if (event.masking==='masked') masked++
    }
    const fileId=[stat.dev,stat.ino].join(':')
    const report={status:'preview',host,format:batch.cursor.format,origin_device:'unknown',
      terminal_turn:parsed.terminal_turn && !pending.length,source_bytes:Number(stat.size),
      decoded_bytes:bytes,pending_bytes:pending.length,lines,events:selected.events.length,
      ignored:parsed.ignored,duplicates:parsed.duplicates,held,masked,roles}
    const child=('child' in parsed ? Boolean(parsed.child) : false) ||
      Boolean(parsed.parser?.child) ||
      parsed.events.some(e=>Boolean(e.parent_session_id || e.parent_session_key))
    const metrics:ReadMetrics={mode:'full',read_bytes:compressed?Number(stat.size):bytes,
      elapsed_ms:Number((performance.now()-startedAt).toFixed(3))}
    const result={batch,sourceDigest,report,mark,fileId,completedPosition,fileIdHash:hash(fileId),
      session_key:parsed.session_key,child,unknownParent:parsed.unknownParent,
      parser:compressed?undefined:parsed.parser,recheckRoot:parsed.recheckRoot,metrics}
    if (whole && host!=='agy') shortBytes.set(result,{chunk:whole,stat})
    return result
  } catch (e) {
    // Nothing found in bytes from before counts for a file that has changed since.
    if (early) {
      let same=false
      try { same=stamp(path)===fingerprint(early.stat) } catch { /* gone */ }
      requireThat(same,'SOURCE_CHANGED')
    }
    if (e instanceof Fault) throw e
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code==='ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new Fault('INVALID_JSONL')
    throw new Fault(compressed?'ZSTD_READ_FAILED':'SOURCE_READ_FAILED')
  } finally {
    if (fd!==undefined) closeSync(fd)
    await file?.close()
  }
}

// Validate every complete row first. Replay at most once to recover the exact
// ranking, deduplication and tool state without copying snapshots at every turn.
export async function readTurnWindow(binding:Binding,host:'codex'|'claude',source:string,
  onRead?:(bytes:number)=>void,validated?:ValidatedSource,accepted?:ReadonlySet<string>,rooted?:()=>boolean) {
  requireThat((host==='codex'||host==='claude') && /\.jsonl$/i.test(source),'UNSUPPORTED_FORMAT')
  const full=validated??await readValidated(binding,host,source,undefined,undefined,onRead,undefined,accepted,rooted && {rooted})
  const position=full.completedPosition
  const bytes=shortBytes.get(full)
  shortBytes.delete(full)
  requireThat(!full.child && !full.unknownParent,'PARENT_UNKNOWN')
  requireThat(position>0,'INCOMPLETE_TURN')
  const prefix=position===full.report.decoded_bytes ? full :
    await readValidated(binding,host,source,undefined,undefined,onRead,{position,mark:full.mark,bytes},accepted,rooted && {rooted})
  return {full,prefix}
}

// Verify confirmed byte offset + trailing 4 KiB window hash + parser context before
// reading only newly appended JSONL bytes. Never applies byte offsets to zstd/db/agy.
export async function readIncremental(
  binding:Binding,host:SessionBatch['host'],source:string,checkpoint?:IncrementalCheckpoint,
  onRead?:(bytes:number)=>void,accepted?:ReadonlySet<string>,run?:RunReads
) {
  const startedAt=performance.now()
  if (host==='agy') {
    requireThat(source==='cli'||source==='app','UNSUPPORTED_SOURCE')
    throw new Fault(agyReasons[source])
  }
  const path=resolve(source)
  const compressed=/\.jsonl\.zst$/i.test(path)
  requireThat(/\.jsonl$/i.test(path) || compressed && host==='codex','UNSUPPORTED_FORMAT')
  const fallback=async (reason?:string)=>{
    const full=await readValidated(binding,host,source,undefined,undefined,onRead,undefined,accepted,run)
    const result={
      ...full,
      cursor:full.batch.cursor,
      metrics:{...full.metrics,elapsed_ms:Number((performance.now()-startedAt).toFixed(3)),
        ...(reason?{fallback_reason:reason}:{})} as ReadMetrics
    }
    const bytes=shortBytes.get(full)
    if (bytes) shortBytes.set(result,bytes)
    return result
  }
  if (compressed || !checkpoint || checkpoint.cursor.format!=='jsonl' || checkpoint.parser.host!==host) {
    return fallback(compressed?'NON_JSONL':!checkpoint?'NO_CHECKPOINT':'INCOMPATIBLE_CHECKPOINT')
  }
  // Without the complete ID set a replay can look like a new Claude end_turn.
  if (host==='claude' && !checkpoint.parser.child && !checkpoint.parser.seen_complete)
    return fallback('PARSER_RECONCILE')
  let file:FileHandle|undefined
  let fallbackReason:string|undefined
  try {
    requireThat(!relative(path,realpathSync.native(path)),'UNSAFE_SOURCE')
    const mark=stamp(path)
    file=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW))
    const stat=fstatSync(file.fd,{bigint:true})
    requireThat(stat.isFile() && stat.nlink===1n && fingerprint(stat)===mark,'UNSAFE_SOURCE')
    const fileId=[stat.dev,stat.ino].join(':')
    const fileIdHash=hash(fileId)
    const pos=checkpoint.cursor.position
    if (checkpoint.fileIdHash && checkpoint.fileIdHash!==fileIdHash) {
      fallbackReason='FILE_REPLACED'
    } else if (stat.size<BigInt(pos)) {
      fallbackReason='TRUNCATED'
    } else {
      let readBytes=0
      const windowStart=Math.max(0,pos-4096)
      const windowLen=pos-windowStart
      let tail:Buffer=Buffer.alloc(0)
      if (windowLen>0) {
        const windowBuf=Buffer.alloc(windowLen)
        readExact(file,windowBuf,windowStart)
        onRead?.(windowLen)
        readBytes+=windowLen
        if (windowBuf[windowLen-1]!==10 || hash(windowBuf)!==checkpoint.cursor.fingerprint) {
          fallbackReason='TAIL_HASH_MISMATCH'
        } else {
          tail=windowBuf
        }
      } else if (checkpoint.cursor.fingerprint!==hash(Buffer.alloc(0))) {
        fallbackReason='TAIL_HASH_MISMATCH'
      }
      if (!fallbackReason) {
        const parser=host==='codex'
          ? new Codex(binding,checkpoint.parser,undefined,run?.rooted)
          : new Messages(binding,host,/[\\/]subagents[\\/]/i.test(path),checkpoint.parser,run?.rooted)
        let pending=Buffer.alloc(0),newBytes=0,lines=0
        const decoder=new TextDecoder('utf8',{fatal:true})
        // An unchanged open suffix has already been validated. Only verify the cursor window.
        if (stat.size>BigInt(pos) && checkpoint.partialMark!==mark) {
          const input=file.createReadStream({start:pos,autoClose:false})
          for await (const rawChunk of input) {
            const chunk=Buffer.isBuffer(rawChunk)?rawChunk:Buffer.from(rawChunk)
            onRead?.(chunk.length)
            readBytes+=chunk.length
            newBytes+=chunk.length
            requireThat(pos+newBytes<=maxDecoded,'SOURCE_TOO_LARGE')
            const data=Buffer.concat([pending,chunk])
            let start=0,end
            while ((end=data.indexOf(10,start))>=0) {
              requireThat(end-start<=maxLine,'LINE_TOO_LARGE')
              const line=decoder.decode(data.subarray(start,end))
              start=end+1
              if (!line.trim()) continue
              const row=object(JSON.parse(line))
              requireThat(typeof row.type==='string','INVALID_ROW')
              if (row.project_id!==undefined) requireThat(row.project_id===binding.project_id,'PROJECT_MISMATCH')
              parser.accept(row)
              lines++
            }
            if (start) tail=Buffer.concat([tail,data.subarray(Math.max(0,start-4096),start)]).subarray(-4096)
            pending=data.subarray(start)
            requireThat(pending.length<=maxLine,'LINE_TOO_LARGE')
          }
        }
        requireThat(fingerprint(fstatSync(file.fd,{bigint:true}))===mark && stamp(path)===mark,'SOURCE_CHANGED')
        let parsed:ReturnType<typeof parser.result>
        try {
          parsed=parser.result(true)
        } catch (error) {
          if (error instanceof Fault && error.code==='RECONCILE_REQUIRED') {
            fallbackReason='PARSER_RECONCILE'
            parsed=undefined as never
          } else throw error
        }
        if (!fallbackReason) {
          const nextCursor={format:'jsonl' as const,position:pos+newBytes-pending.length,fingerprint:hash(tail)}
          const batch:SessionBatch|undefined=parsed.events.length?{
            project_id:binding.project_id,host,
            ...(parsed.session_id?{session_id:parsed.session_id}:{}),
            session_key:parsed.session_key,start:checkpoint.start,
            previous:checkpoint.cursor.fingerprint,cursor:nextCursor,events:parsed.events
          }:undefined
          const roles:Record<string,number>={}
          let held=0,masked=0
          if (batch) {
            const selected=selectEvents(binding.project_id,batch)
            for (const event of selected.events) {
              roles[event.role]=(roles[event.role]??0)+1
              if (event.masking==='held') held++
              if (event.masking==='masked') masked++
            }
          }
          const report={status:'preview',host,format:'jsonl' as const,origin_device:'unknown',
            terminal_turn:parsed.terminal_turn && !pending.length,source_bytes:Number(stat.size),
            decoded_bytes:pos+newBytes,pending_bytes:pending.length,lines,events:parsed.events.length,
            ignored:parsed.ignored,duplicates:parsed.duplicates,held,masked,roles}
          const child=('child' in parsed ? Boolean(parsed.child) : false) ||
            Boolean(parsed.parser?.child) ||
            Boolean(checkpoint.parser.child) ||
            parsed.events.some(e=>Boolean(e.parent_session_id || e.parent_session_key))
          const metrics:ReadMetrics={mode:'incremental',read_bytes:readBytes,
            elapsed_ms:Number((performance.now()-startedAt).toFixed(3))}
          return {batch,sourceDigest:undefined,report,mark,fileId,fileIdHash,
            session_key:parsed.session_key,child,unknownParent:parsed.unknownParent,
            parser:parsed.parser,recheckRoot:parsed.recheckRoot,cursor:nextCursor,metrics}
        }
      }
    }
  } catch (e) {
    if (e instanceof Fault) throw e
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code==='ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new Fault('INVALID_JSONL')
    throw new Fault('SOURCE_READ_FAILED')
  } finally {await file?.close()}
  return fallback(fallbackReason)
}

async function reviewedSource(binding:Binding,host:SessionBatch['host'],source:string,manifest?:string) {
  if (manifest===undefined) return {...await readSource(binding,host,source),manifestDigest:undefined}
  requireThat(host==='agy' && manifest,'UNSUPPORTED_SOURCE')
  const {singleAgyAccess}=await import('./discover.js')
  const {access,manifestDigest}=singleAgyAccess(manifest,source)
  const data=await readSource(binding,host,source,undefined,access)
  requireThat(singleAgyAccess(manifest,source).manifestDigest===manifestDigest,'SCOPE_CHANGED',3)
  return {...data,manifestDigest}
}

export async function scanSource(binding:Binding,host:SessionBatch['host'],source:string,manifest?:string) {
  try {return (await reviewedSource(binding,host,source,manifest)).report}
  catch (error) {
    return {status:'held',host,reason:error instanceof Fault?error.code:'SOURCE_READ_FAILED'}
  }
}

export async function migrateSource(binding:Binding,host:SessionBatch['host'],source:string,apply?:string,manifest?:string) {
  try {
    const {importSession}=await import('../../store/sessions.js')
    const {batch,report,sourceDigest,mark,parser,manifestDigest,child,unknownParent}=await reviewedSource(binding,host,source,manifest)
    const decision=decideCollection({
      host,
      child,
      unknownParent,
      pendingBytes:report.pending_bytes,
      terminalTurn:report.terminal_turn,
      validEventCount:report.events
    })
    requireThat(decision.canStore,decision.reason??'INCOMPLETE_TURN',3)
    if (manifestDigest) {
      let currentMark:string
      try {
        currentMark=stamp(resolve(source))
      } catch (error) {
        if (error instanceof RecallDrift) throw new Fault('SOURCE_CHANGED',3)
        throw error
      }
      requireThat(currentMark===mark,'SOURCE_CHANGED',3)
    }
    const scope=hash(JSON.stringify([resolve(source),mark,sourceDigest,report,...(manifestDigest?[manifestDigest]:[])]))
    const result=importSession(binding,batch,scope,apply,parser)
    return {...report,...result,source_duplicates:report.duplicates,source_held:report.held,
      source_masked:report.masked,duplicates:report.events-result.added}
  } catch (error) {
    if (apply!==undefined || !(error instanceof Fault)) throw error
    return {status:'held',project_id:binding.project_id,host,reason:error.code}
  }
}
