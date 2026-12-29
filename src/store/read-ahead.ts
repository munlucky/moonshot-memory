import type { ReadJob } from './read-ahead-worker.js'

export type AheadFile = { path: string, known?: string }
export type AheadRead = { bytes: Buffer, mark: string, digest: string }

// A thread needs about 25 ms to start, the time in which one thread reads some hundred small files.
const MIN_FILES = 1000
const THREADS = 4
const none = { take: () => undefined, stop() {} }

// A synchronous caller cannot wait for the libuv pool, so threads read for it. The caller walks the list from the front
// and reads by itself whatever is not there yet; the threads take files from the back. The caller never waits: a file
// that a thread could not read, or is still reading, is read by the caller, and so are all of them when no thread starts.
export function readAhead(files: AheadFile[]): { take(index: number): AheadRead | undefined, stop(): void } {
  if (files.length < MIN_FILES) return none
  try {
    if (process.getBuiltinModule('node:os').availableParallelism() < 4) return none
    const threads = process.getBuiltinModule('node:worker_threads')
    const list = Buffer.from(JSON.stringify(files.map(f => [f.path, f.known])))
    const input = new SharedArrayBuffer(list.length)
    list.copy(new Uint8Array(input))
    const job: ReadJob = {
      input,
      control: new SharedArrayBuffer(12),
      slots: new SharedArrayBuffer(files.length * 12),
      arena: new SharedArrayBuffer(Math.min(files.length * 2048, 67_108_864))
    }
    const control = new Int32Array(job.control), slots = new Int32Array(job.slots), arena = Buffer.from(job.arena)
    control[0] = files.length
    // This file is dist/store/read-ahead.js, or a part of dist/cli/*.js.
    const script = new URL('../store/read-ahead-worker.js', import.meta.url)
    for (let i = 0; i < THREADS; i++) {
      const worker = new threads.Worker(script, { workerData: job, env: threads.SHARE_ENV, execArgv: [] })
      worker.on('error', () => {}) // The caller reads what is missing.
      worker.unref()
    }
    return {
      take(index) {
        const size = Atomics.load(slots, index * 3 + 2)
        if (!size) {
          Atomics.store(control, 1, index + 1)
          return
        }
        const at = slots[index * 3]!, markEnd = at + 64 + slots[index * 3 + 1]!
        return {
          digest: arena.toString('latin1', at, at + 64),
          mark: arena.toString('latin1', at + 64, markEnd),
          bytes: Buffer.from(arena.subarray(markEnd, markEnd + size - 1))
        }
      },
      stop() { Atomics.store(control, 1, files.length) }
    }
  } catch { return none }
}
