import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { Fault } from '../domain/records.js'
import { mkdirSync, openSync, closeSync, fsyncSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

// One run asks the same few small settings files many times. Read one again only when its size, times or identity changed.
const texts = new Map<string,{mark:string,text:string}>()
export function readSettled(path: string) {
  const mark = () => {
    const s = lstatSync(path, {bigint:true})
    return s.isFile() ? [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':') : undefined
  }
  const before = mark(), known = texts.get(path)
  if (before && known?.mark === before) return known.text
  const text = readFileSync(path, 'utf8')
  if (texts.size > 256) texts.clear()
  if (before && mark() === before) texts.set(path, {mark:before,text})
  return text
}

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
