import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'

// Shared by the main thread and the read-ahead threads. Keep the imports to built-ins: a thread loads this file first.
const openExtra = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
export const openReadFlags = constants.O_RDONLY | openExtra

type StatIdentity = {size:bigint,mtimeNs:bigint,ctimeNs:bigint,dev:bigint,ino:bigint}
export const fingerprint = (s: StatIdentity) => `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.dev}:${s.ino}`
export class RecallDrift extends Error {}

export function readFdExact(fd: number, expectedSize: bigint): Buffer {
  const size = Number(expectedSize)
  if (size === 0) return Buffer.alloc(0)
  if (size <= 16_777_216) {
    const buf = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset)
      if (n === 0) throw new RecallDrift()
      offset += n
    }
    return buf
  }
  return readFileSync(fd)
}

// Holds one small record at a time. Callers decode it before the next read.
let sharedBytes: Buffer | undefined

// Read a file whose identity is the same before and after the read. The mark recorded when
// the path was last verified can stand for the first look: it is older than the read, and a
// write, rename or replacement since then changes ctime or the file ID. Without a match,
// look at the open file, read it again and look once more. Undefined: not a file, or not stable.
export function readStableFile(path: string, known?: string): { bytes: Buffer, mark: string } | undefined {
  const fd = openSync(path, openReadFlags)
  try {
    if (known !== undefined) {
      const shared = sharedBytes ??= Buffer.allocUnsafeSlow(65_536)
      const n = readSync(fd, shared, 0, shared.length, 0)
      const st = fstatSync(fd, {bigint: true})
      if (n < shared.length && st.isFile() && Number(st.size) === n && fingerprint(st) === known)
        return {bytes: shared.subarray(0, n), mark: known}
    }
    const before = fstatSync(fd, {bigint: true})
    if (!before.isFile()) return
    const bytes = readFdExact(fd, before.size)
    const after = fstatSync(fd, {bigint: true})
    const mark = fingerprint(after)
    if (!after.isFile() || mark !== fingerprint(before)) return
    return {bytes, mark}
  } finally { closeSync(fd) }
}
