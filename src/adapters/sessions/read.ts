import { createHash } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import { Fault, hash, requireThat } from '../../domain/records.js'
import { selectEvents, type SessionBatch } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { fingerprint, stamp } from '../../store/recall-catalog.js'
import { Codex } from './codex.js'
import { Messages } from './messages.js'
import { object } from './transcript.js'

const maxLine=8*1024*1024
const maxDecoded=64*1024*1024

// Explicit local file only. No discovery by cwd, directory slug or git remote.
export async function readSource(binding:Binding,host:SessionBatch['host'],source:string,prior?:{bytes:number,digest:string}) {
  if (host==='agy') {
    requireThat(source==='cli'||source==='app','UNSUPPORTED_SOURCE')
    throw new Fault(source==='cli'?'AGY_CLI_NO_READ_ONLY_EXPORT':'AGY_APP_NO_READ_ONLY_EXPORT')
  }
  const path=resolve(source)
  const compressed=/\.jsonl\.zst$/i.test(path)
  requireThat(/\.jsonl$/i.test(path) || compressed && host==='codex','UNSUPPORTED_FORMAT')
  let file:FileHandle|undefined
  try {
    requireThat(!relative(path,realpathSync.native(path)),'UNSAFE_SOURCE')
    const mark=stamp(path)
    file=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW))
    const stat=await file.stat({bigint:true})
    requireThat(stat.isFile() && stat.nlink===1n && fingerprint(stat)===mark,'UNSAFE_SOURCE')
    const parser=host==='codex'?new Codex(binding):new Messages(binding,host,/[\\/]subagents[\\/]/i.test(path))
    const input=file.createReadStream({autoClose:false})
    const digest=createHash('sha256')
    const prefix=prior && createHash('sha256')
    if (prior) requireThat(!compressed && stat.size>=prior.bytes,'SOURCE_CHANGED')
    let pending=Buffer.alloc(0),tail=Buffer.alloc(0),bytes=0,lines=0
    const decoder=new TextDecoder('utf8',{fatal:true})
    const consume=async (stream:AsyncIterable<Buffer>)=>{
      for await (const chunk of stream) {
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
          parser.accept(row)
          lines++
        }
        if (start) tail=Buffer.concat([tail,data.subarray(Math.max(0,start-4096),start)]).subarray(-4096)
        pending=data.subarray(start)
        requireThat(pending.length<=maxLine,'LINE_TOO_LARGE')
      }
    }
    if (compressed) await pipeline(input,createZstdDecompress(),consume)
    else await pipeline(input,consume)
    requireThat(fingerprint(await file.stat({bigint:true}))===mark && stamp(path)===mark,'SOURCE_CHANGED')
    if (prior) requireThat(prefix!.digest('hex')===prior.digest,'SOURCE_CHANGED')
    const parsed=parser.result()
    const sourceDigest=digest.digest('hex')
    const batch:SessionBatch={project_id:binding.project_id,host,session_id:parsed.session_id,start:0,
      cursor:compressed?{format:'zstd',position:lines,fingerprint:sourceDigest}:
        {format:'jsonl',position:bytes-pending.length,fingerprint:hash(tail)},events:parsed.events}
    const selected=selectEvents(binding.project_id,batch)
    const roles:Record<string,number>={}
    let held=0,masked=0
    for (const event of selected.events) {
      roles[event.role]=(roles[event.role]??0)+1
      if (event.masking==='held') held++
      if (event.masking==='masked') masked++
    }
    const report={status:'preview',host,format:batch.cursor.format,origin_device:'unknown',
      terminal_turn:parsed.terminal_turn && !pending.length,source_bytes:Number(stat.size),
      decoded_bytes:bytes,pending_bytes:pending.length,lines,events:selected.events.length,
      ignored:parsed.ignored,duplicates:parsed.duplicates,held,masked,roles}
    return {batch,sourceDigest,report,mark,fileId:[stat.dev,stat.ino].join(':')}
  } catch (e) {
    if (e instanceof Fault) throw e
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code==='ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new Fault('INVALID_JSONL')
    throw new Fault(compressed?'ZSTD_READ_FAILED':'SOURCE_READ_FAILED')
  } finally {await file?.close()}
}

export async function scanSource(binding:Binding,host:SessionBatch['host'],source:string) {
  try {return (await readSource(binding,host,source)).report}
  catch (error) {
    return {status:'held',host,reason:error instanceof Fault?error.code:'SOURCE_READ_FAILED'}
  }
}

export async function migrateSource(binding:Binding,host:SessionBatch['host'],source:string,apply?:string) {
  try {
    const {batch,report,sourceDigest,mark}=await readSource(binding,host,source)
    requireThat(report.terminal_turn,'INCOMPLETE_TURN',3)
    const {importSession}=await import('../../store/sessions.js')
    const scope=hash(JSON.stringify([resolve(source),mark,sourceDigest,report]))
    const result=importSession(binding,batch,scope,apply)
    return {...report,...result,source_duplicates:report.duplicates,source_held:report.held,
      source_masked:report.masked,duplicates:report.events-result.added}
  } catch (error) {
    if (apply!==undefined || !(error instanceof Fault)) throw error
    return {status:'held',project_id:binding.project_id,host,reason:error.code}
  }
}
