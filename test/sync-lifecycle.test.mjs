import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { runArm } from './fixtures/sync-benchmark.mjs'
import { watchWorker } from './fixtures/sync-worker.mjs'

const ready = "console.log('BG_READY');"
const hang = 'setInterval(() => {}, 1000)'
function launch(code, cwd) {
  return spawn(process.execPath, ['-e', code], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
}

test('foreground failure and removal error preserve both causes after serve and worker close', async t => {
  const home = process.env.MOONSHOT_MEMORY_HOME
  const events = []
  const foreground = new Error('injected warm recall failure')
  const removal = new Error('injected removal failure')
  const originalSpawn = ChildProcess.prototype.spawn
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    if (options.args.at(-1) === 'serve') this.once('close', () => events.push('serve'))
    return originalSpawn.call(this, options)
  })
  const call = Client.prototype.callTool
  let calls = 0
  t.mock.method(Client.prototype, 'callTool', async function (...args) {
    if (++calls === 2) throw foreground
    return call.apply(this, args)
  })
  const rm = fs.rmSync
  let dir
  const mock = t.mock.method(fs, 'rmSync', (path, options) => {
    if (!basename(path).startsWith('moonmem-arm-fault-')) return rm(path, options)
    events.push('remove')
    dir = path
    throw removal
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(runArm(t, 'fault', 'B', root => {
      const worker = launch(ready + hang, root)
      worker.once('close', () => events.push('worker'))
      return worker
    }), error => {
      assert.equal(error.cause, foreground)
      assert.deepEqual(error.errors, [foreground, removal])
      return true
    })
    assert.equal(calls, 2)
    assert.deepEqual(events.slice(0, 2).sort(), ['serve', 'worker'])
    assert.equal(events[2], 'remove')
    assert.equal(process.env.MOONSHOT_MEMORY_HOME, home)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    if (dir) rm(dir, { recursive: true, force: true })
  }
})

for (const [name, code, expected] of [
  ['before ready', 'process.exit(7)', /BG_READY: exited 7/],
  ['after ready', ready + 'throw Error("injected crash")', /BG_RESULT: exited 1: .*injected crash/s],
  ['missing result', ready, /missing BG_RESULT/],
  ['invalid result', ready + 'console.log("BG_RESULT:{")', /BG_RESULT: .*JSON/i],
  ['silent startup', hang, /BG_READY timed out/],
  ['silent run', ready + hang, /BG_RESULT timed out/]
]) {
  test(`worker failure: ${name}`, async () => {
    const child = launch(code)
    let closed = false
    child.once('close', () => { closed = true })
    const worker = watchWorker(child, code === hang ? 300 : 5000, 500)
    try {
      await assert.rejects(async () => {
        await worker.ready
        await worker.done
      }, expected)
    } finally {
      await worker.close()
    }
    assert.equal(closed, true)
  })
}

test('worker spawn error reaches readiness and closes without an unhandled result rejection', async () => {
  const child = launch('', import.meta.filename + '.missing')
  const worker = watchWorker(child)
  try {
    await assert.rejects(worker.ready, /BG_READY: spawn/)
  } finally {
    await worker.close()
  }
})

test('worker crash interrupts a pending foreground request and restores the fixture', async t => {
  const home = process.env.MOONSHOT_MEMORY_HOME
  const call = Client.prototype.callTool
  let worker
  let dir
  let pending = false
  t.mock.method(Client.prototype, 'callTool', async function (...args) {
    if (!worker) return call.apply(this, args)
    pending = true
    worker.stdin.end('fail')
    return new Promise(() => {})
  })
  await assert.rejects(runArm(t, 'crash', 'B', (root, isolatedHome) => {
    dir = isolatedHome
    worker = spawn(process.execPath, ['-e', ready + "process.stdin.once('data', () => process.exit(9))"], { cwd: root })
    return worker
  }), /BG_RESULT: exited 9/)
  assert.equal(pending, true)
  assert.equal(worker.exitCode, 9)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(process.env.MOONSHOT_MEMORY_HOME, home)
})
