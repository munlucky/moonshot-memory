import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { Fault } from '../domain/records.js'
import { mkdirSync, openSync, closeSync, fsyncSync, renameSync, writeFileSync } from 'node:fs'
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

// Serialize only local read/modify/replace transactions. SQLite releases its lock on exit,
// even after a crash. The empty sidecar holds no state and is independent of the search index.
export function withFileLock<T>(file:string, change:()=>T, timeout=5000):T {
  mkdirSync(dirname(file),{recursive:true,mode:0o700})
  const db = new DatabaseSync(file+'.lock.sqlite')
  try {
    try { db.exec('PRAGMA busy_timeout='+timeout+'; BEGIN IMMEDIATE') }
    catch (error) {
      if ((error as {errcode?:number}).errcode===5) throw new Fault('BUSY',3)
      throw error
    }
    return change()
  } finally { db.close() }
}
