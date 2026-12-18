import assert from 'node:assert/strict'

export async function bounded(promise, stage, ms) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${stage} timed out`)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function watchWorker(child, readyMs = 10000, resultMs = 40000) {
  let stdout = ''
  let stderr = ''
  let started = false
  const ready = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const failure = Promise.withResolvers()
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  child.stdout.setEncoding('utf8').on('data', data => {
    stdout += data
    if (!started && /^BG_READY\r?$/m.test(stdout)) {
      started = true
      ready.resolve()
    }
  })
  child.on('error', error => {
    failure.reject(new Error(`${started ? 'BG_RESULT' : 'BG_READY'}: ${error.message}`, { cause: error }))
  })
  child.once('close', (code, signal) => {
    closed.resolve({ code, signal })
    if (!started) ready.reject(new Error(`BG_READY: exited ${signal ?? code}: ${stderr}`))
  })

  const startup = bounded(Promise.race([ready.promise, failure.promise]), 'BG_READY', readyMs)
  const done = startup.then(async () => {
    const { code, signal } = await bounded(Promise.race([closed.promise, failure.promise]), 'BG_RESULT', resultMs)
    if (code !== 0) throw new Error(`BG_RESULT: exited ${signal ?? code}: ${stderr}`)
    const line = stdout.split('\n').find(l => l.startsWith('BG_RESULT:'))
    if (!line) throw new Error('missing BG_RESULT')
    try {
      const result = JSON.parse(line.slice('BG_RESULT:'.length))
      assert.ok(Array.isArray(result.windows), 'missing windows')
      return result
    } catch (error) {
      throw new Error(`BG_RESULT: ${error.message}`, { cause: error })
    }
  })
  // Propagate early failures to in-flight MCP calls even before the final await.
  done.catch(failure.reject)

  async function close() {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await bounded(closed.promise, 'worker close', 5000)
  }
  return { ready: startup, done, failed: failure.promise, close }
}
