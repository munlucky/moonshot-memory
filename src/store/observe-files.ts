import { readFile, realpath, stat } from 'node:fs'
import { resolve } from 'node:path'
import { hash } from '../domain/records.js'
import { inside } from './bindings.js'

// Same verdicts as the synchronous observation in domain/check.ts, in the same order of precedence. Each path is
// observed once, and the files wait for each other's I/O in the thread pool instead of on the main thread.
// A path still missing from the map is read synchronously by the comparison, so a caller may use a partial map.
export function observeFiles(root: string, paths: Iterable<string>, into: Map<string, string>): Promise<void> {
  const queue = [...new Set(paths)].filter(path => !into.has(path))
  if (!queue.length) return Promise.resolve()
  return new Promise(done => {
    let next = 0, left = queue.length
    const settle = (path: string, verdict: string) => {
      into.set(path, verdict)
      if (--left === 0) done()
      else start()
    }
    const start = () => {
      if (next < queue.length) observe(queue[next++]!)
    }
    const observe = (path: string) => {
      const failed = (error: NodeJS.ErrnoException) => settle(path, error.code === 'ENOENT' ? 'missing' : 'unknown')
      let file: string
      try {
        file = resolve(root, path)
        if (!inside(root, file)) return settle(path, 'unknown')
        // Nothing is opened before the real path is known to be a regular file inside the root.
        realpath.native(file, (error, real) => {
          if (error) return failed(error)
          if (!inside(root, real)) return settle(path, 'unknown')
          stat(file, (error, s) => {
            if (error) return failed(error)
            if (!s.isFile()) return settle(path, 'unknown')
            readFile(file, (error, bytes) => error ? failed(error) : settle(path, hash(bytes)))
          })
        })
      } catch { settle(path, 'unknown') }
    }
    for (let i = Math.min(queue.length, 16); i > 0; i--) start()
  })
}
