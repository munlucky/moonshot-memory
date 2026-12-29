import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { Fault } from '../domain/records.js'
import { mkdirSync, lstat, open, openSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, readFileSync, readSync, renameSync, writeFileSync, type BigIntStats } from 'node:fs'
import { open as openAsync } from 'node:fs/promises'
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

// Opening a file can wait on the system for longer than everything else done with it. Let the thread pool open many
// at once. The bytes are only an offer: whoever uses them must find the same identity, size and times at the path
// afterwards, and reads the file as usual when it does not or when there is no offer.
export type EarlyBytes = {chunk:Buffer,stat:BigIntStats}
const earlyFlags = constants.O_RDONLY | (process.platform==='win32' ? 0 : constants.O_NOFOLLOW|constants.O_NONBLOCK)
export async function readEarly(paths: string[], limit: number) {
  const out: (EarlyBytes|undefined)[] = paths.map(() => undefined)
  for (let from = 0; from < paths.length; from += 64) {
    const fds = await Promise.all(paths.slice(from, from+64).map(path =>
      new Promise<number|undefined>(done => open(path, earlyFlags, (error, fd) => done(error ? undefined : fd)))))
    fds.forEach((fd, i) => {
      if (fd === undefined) return
      try {
        const stat = fstatSync(fd, {bigint:true})
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) return
        const chunk = Buffer.allocUnsafe(Number(stat.size))
        let at = 0
        for (let n; at < chunk.length && (n = readSync(fd, chunk, at, chunk.length-at, at)); at += n);
        if (at === chunk.length) out[from+i] = {chunk,stat}
      } catch { /* no offer */ } finally { closeSync(fd) }
    })
  }
  return out
}

// One look at each path, all of them at once in the thread pool. The order of the results is the order of the paths.
export type Look = BigIntStats | Error
export function look(path: string): Look {
  try { return lstatSync(path, {bigint:true}) } catch (error) { return error as Error }
}
export function lookAll(paths: string[]): Promise<Look[]> {
  if (paths.length < 4) return Promise.resolve(paths.map(look))
  return new Promise(done => {
    const out = new Array<Look>(paths.length)
    let left = paths.length
    paths.forEach((path, i) => lstat(path, {bigint:true}, (error, stat) => {
      out[i] = error ?? stat
      if (!--left) done(out)
    }))
  })
}

// As stage(), but the disk works while this thread does something else.
export async function stageAsync(file: string, data: string) {
  const temp = file + '.' + randomUUID() + '.tmp'
  const handle = await openAsync(temp, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return temp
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
