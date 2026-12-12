import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { home } from '../store/bindings.js'

type Phase = 'arguments'|'input'|'binding'|'roots'|'startup'|'open'|'reconcile'|'service'|'schema'|'commit'|'response'
type Outcome = 'ok'|'error'

export interface Timing {
  measure<T>(phase: Phase, run: () => T): T
  measureAsync<T>(phase: Phase, run: () => Promise<T>): Promise<T>
  finish(outcome: Outcome): void
}

const disabled: Timing = {
  measure: (_phase, run) => run(),
  measureAsync: (_phase, run) => run(),
  finish: () => {}
}

const fileLimit = 4 * 1024 * 1024

function appendTiming(line: string) {
  let fd: number | undefined
  try {
    const root = home()
    mkdirSync(root,{recursive:true,mode:0o700})
    const log = join(root,'moonmem-timing.jsonl')
    const before = lstatSync(log,{throwIfNoEntry:false})
    if (before && (!before.isFile() || before.nlink !== 1 || before.size >= fileLimit)) return
    const safeFlags = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(log,constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | safeFlags,0o600)
    const opened = fstatSync(fd)
    const entry = lstatSync(log)
    if (!entry.isFile() || !opened.isFile() || opened.nlink !== 1 ||
        entry.dev !== opened.dev || entry.ino !== opened.ino ||
        opened.size + Buffer.byteLength(line) > fileLimit) return
    writeSync(fd,line)
  } catch {
    // A blocked, missing, or full sink must not affect the request.
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

export function timing(scope: 'cli'|'mcp', op: string): Timing {
  const mode = process.env.MOONSHOT_MEMORY_TRACE
  if (mode !== '1' && mode !== 'file') return disabled
  const start = performance.now()
  const stages: Partial<Record<Phase,number>> = {}
  const add = (phase: Phase, from: number) => { stages[phase] = (stages[phase] ?? 0) + performance.now() - from }
  let finished = false
  return {
    measure(phase, run) {
      const from = performance.now()
      try { return run() } finally { add(phase, from) }
    },
    async measureAsync(phase, run) {
      const from = performance.now()
      try { return await run() } finally { add(phase, from) }
    },
    finish(outcome) {
      if (finished) return
      finished = true
      const round = (ms: number) => Math.round(ms * 1000) / 1000
      const phases = Object.fromEntries(Object.entries(stages).map(([name, ms]) => [name, round(ms)]))
      const line = JSON.stringify({source:'moonmem.trace',scope,op,outcome,ms:round(performance.now() - start),phases})+'\n'
      if (mode === 'file') appendTiming(line)
      try {
        writeSync(2,line)
      } catch {
        // An unavailable diagnostic sink must not change application results.
      }
    }
  }
}
