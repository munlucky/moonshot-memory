import { openSync, closeSync, fsyncSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export function stage(file: string, data: string) {
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return temp
}

// Windows refuses to replace a file while another process has it open, even only to read it. Such a read is over in
// milliseconds, so wait for it. Any other error, and one that lasts, is for the caller.
export function replaceFile(temp: string, file: string, waitMs = 1000) {
  const deadline = performance.now() + waitMs
  for (;;) {
    try { return renameSync(temp, file) } catch (error) {
      if (!['EPERM','EACCES','EBUSY'].includes(String((error as NodeJS.ErrnoException).code)) || performance.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}
