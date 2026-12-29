import { close, fstat, lstat, open, read, readFile, type BigIntStats } from 'node:fs'
import { fingerprint, RecallDrift } from './recall-catalog.js'

const SHARED_BYTES = 65_536
// Starting the thread pool of a process costs about as much as reading this many files one after the other.
export const WARM_FILES = 6

type FileBatch = {
  count: number
  flags: number
  path(index: number): string
  readContent(index: number, stat: BigIntStats, mark: string): boolean
  // The bytes are only valid during the call: small files share one buffer per worker.
  consume(index: number, bytes: Buffer, mark: string): void
  // The identity recorded when this path was last verified as a regular file.
  known?(index: number): string | undefined
  // Row hydration buffers both successes and failures for ordered consumption.
  // For a mark-only scan, stop scheduling at the first error and drain earlier rows.
  recordError?(index: number, error: unknown): void
}

function pathError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EISDIR'
    ? new RecallDrift() : error
}

// One callback chain per in-flight file, reused for the entire batch. A stable
// mark needs just lstat. A content check owns the descriptor through read,
// post-read fstat, digest/decoding and close, including on partial reads.
//
// A known mark is the "before" half of the change check, taken earlier than any lstat
// could be. If the open handle still has it after the read, the bytes belong to the
// recorded file and nothing touched it: a write, rename, link or replacement (and a
// link that now points at it) changes ctime or the file ID. Any other result closes
// the descriptor and starts again with the lstat path.
export function verifyFiles(batch: FileBatch): Promise<void> {
  if (!batch.count) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const concurrency = Math.min(batch.count, 16)
    let remaining = concurrency
    let next = 0
    let limit = batch.count
    let firstError: unknown

    function worker() {
      let index: number, file: string, mark: string, size: number
      let fd: number, offset: number, bytes: Buffer
      let failure: { reason: unknown } | undefined
      let known: string | undefined
      let shared: Buffer | undefined

      function advance() {
        if (next >= limit) {
          if (--remaining === 0) {
            if (limit < batch.count) reject(firstError)
            else resolve()
          }
          return
        }
        index = next++
        try {
          file = batch.path(index)
          known = batch.known?.(index)
          if (known !== undefined) return open(file, batch.flags, openedKnown)
          lstat(file, { bigint: true }, inspected)
        } catch (error) { failed(pathError(error)) }
      }

      function openedKnown(error: NodeJS.ErrnoException | null, descriptor: number) {
        if (error) return inspect()
        fd = descriptor
        try { read(fd, shared ??= Buffer.allocUnsafeSlow(SHARED_BYTES), 0, SHARED_BYTES, 0, receivedKnown) }
        catch { close(fd, inspect) }
      }

      function receivedKnown(error: NodeJS.ErrnoException | null, count: number) {
        // A full buffer may be only the first part of the file.
        if (error || count === SHARED_BYTES) return close(fd, inspect)
        size = count
        try { fstat(fd, { bigint: true }, checkedKnown) }
        catch { close(fd, inspect) }
      }

      function checkedKnown(error: NodeJS.ErrnoException | null, stat: BigIntStats) {
        if (error || !stat.isFile() || Number(stat.size) !== size || fingerprint(stat) !== known) return close(fd, inspect)
        failure = undefined
        try { batch.consume(index, shared!.subarray(0, size), known) }
        catch (reason) { return abort(reason) }
        close(fd, closed)
      }

      function inspect() {
        try { lstat(file, { bigint: true }, inspected) }
        catch (error) { failed(pathError(error)) }
      }

      function failed(reason: unknown) {
        if (batch.recordError) batch.recordError(index, reason)
        else if (index < limit) {
          firstError = reason
          limit = index
        }
        advance()
      }

      function inspected(error: NodeJS.ErrnoException | null, stat: BigIntStats) {
        if (error) return failed(pathError(error))
        try {
          if (!stat.isFile()) throw new RecallDrift()
          mark = fingerprint(stat)
          if (!batch.readContent(index, stat, mark)) return advance()
          size = Number(stat.size)
          open(file, batch.flags, opened)
        } catch (reason) { failed(pathError(reason)) }
      }

      function opened(error: NodeJS.ErrnoException | null, descriptor: number) {
        if (error) return failed(pathError(error))
        fd = descriptor
        failure = undefined
        try {
          if (size > 16_777_216) return readFile(fd, readLarge)
          bytes = Buffer.allocUnsafe(size)
          offset = 0
          readNext()
        } catch (reason) { abort(reason) }
      }

      function readLarge(error: NodeJS.ErrnoException | null, data: Buffer) {
        if (error) return abort(error)
        bytes = data
        finishRead()
      }

      function readNext() {
        if (offset === size) return finishRead()
        try { read(fd, bytes, offset, size - offset, offset, received) }
        catch (reason) { abort(reason) }
      }

      function received(error: NodeJS.ErrnoException | null, count: number) {
        if (error) return abort(error)
        if (!count) return abort(new RecallDrift())
        offset += count
        readNext()
      }

      function finishRead() {
        try { fstat(fd, { bigint: true }, checked) }
        catch (reason) { abort(reason) }
      }

      function checked(error: NodeJS.ErrnoException | null, stat: BigIntStats) {
        if (error) return abort(error)
        try {
          if (!stat.isFile() || fingerprint(stat) !== mark) throw new RecallDrift()
          batch.consume(index, bytes, mark)
        } catch (reason) { return abort(reason) }
        close(fd, closed)
      }

      function abort(reason: unknown) {
        failure = { reason }
        close(fd, closed)
      }

      function closed(error: NodeJS.ErrnoException | null) {
        if (error) return failed(error)
        if (failure) return failed(failure.reason)
        advance()
      }

      advance()
    }
    for (let i = 0; i < concurrency; i++) worker()
  })
}
