import { hash } from 'node:crypto'
import { workerData } from 'node:worker_threads'
import { readStableFile } from './read-stable.js'

export type ReadJob = {
  input: SharedArrayBuffer   // JSON: [path, last known mark][]
  control: SharedArrayBuffer // Int32: files not taken yet, files the caller has passed, arena bytes used
  slots: SharedArrayBuffer   // Int32 per file: arena offset, length of the mark, content length + 1 once complete
  arena: SharedArrayBuffer   // digest, mark and content of each file
}

const job = workerData as ReadJob
const files = JSON.parse(Buffer.from(new Uint8Array(job.input)).toString()) as Array<[string, string | null]>
const control = new Int32Array(job.control), slots = new Int32Array(job.slots), arena = Buffer.from(job.arena)
for (;;) {
  const index = Atomics.sub(control, 0, 1) - 1
  if (index < Atomics.load(control, 1)) break
  try {
    const [path, known] = files[index]!
    const read = readStableFile(path, known ?? undefined)
    if (!read) continue
    const { bytes, mark } = read
    const length = 64 + mark.length + bytes.length
    // Checked first, so that the counter cannot grow past the arena by more than one file for each thread.
    if (Atomics.load(control, 2) + length > arena.length) break
    const at = Atomics.add(control, 2, length)
    if (at + length > arena.length) break
    arena.write(hash('sha256', bytes, 'hex'), at, 'latin1')
    arena.write(mark, at + 64, 'latin1')
    arena.set(bytes, at + 64 + mark.length)
    slots[index * 3] = at
    slots[index * 3 + 1] = mark.length
    Atomics.store(slots, index * 3 + 2, bytes.length + 1)
  } catch { /* The caller reads this file and reports what is wrong with it. */ }
}
