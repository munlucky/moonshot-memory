import { openSync, closeSync, fsyncSync, writeFileSync } from 'node:fs'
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
