import { errorKind, Fault } from '../domain/records.js'
import { current } from '../store/bindings.js'
import { withSummarySnapshot } from '../store/project.js'
import { pendingIds } from '../domain/knowledge.js'
import { print } from './print.js'
import { timing } from '../diagnostics/timing.js'
import { buildSyncSummary, syncStatusSnapshot, type SyncSummary } from '../adapters/sessions/sync-state.js'
import { buildHeldFingerprint, decideAlert, deliverAlert, loadAlertWatermark } from '../adapters/sessions/alert-watermark.js'

const cmd = process.argv[2] as 'status' | 'alert'
const args = process.argv.slice(3)
const json = args.includes('--json')
const quiet = args.includes('--quiet')
const trace = timing('cli', cmd)

async function writeAlert(line: string) {
  try {
    await new Promise<void>((resolve, reject) => {
      process.stdout.once('error', reject)
      process.stdout.write(line + '\n', error => {
        if (error) return reject(error)
        process.stdout.off('error', reject)
        resolve()
      })
    })
  } catch {
    throw new Fault('OUTPUT_ERROR', 4)
  }
}

function formatSummary(summary: SyncSummary, isQuiet: boolean, isJson: boolean) {
  if (isQuiet) {
    if (summary.alert_line === null) return undefined
    return isJson ? summary : summary.alert_line
  }
  return isJson ? summary : summary.status_line
}

async function main() {
  try {
    const binding = trace.measure('binding', current)
    const { report, state } = syncStatusSnapshot(binding)
    const ro = await withSummarySnapshot(binding, p => pendingIds(p), trace)
    const pending = ro.index_state === 'ready' ? ro.result.length : ro.index_state === 'empty' ? 0 : null
    const candidates = ro.index_state === 'ready' ? ro.result : []
    const summary = buildSyncSummary(report, ro.index_state, pending)
    const heldFp = buildHeldFingerprint(binding, state, candidates, report)
    if (cmd === 'alert') {
      await deliverAlert(binding, summary, heldFp, line =>
        writeAlert(json ? JSON.stringify({ ...summary, alert_line: line }) : line))
    } else {
      const decision = decideAlert(summary, heldFp, loadAlertWatermark(binding.project_id))
      const out = formatSummary({ ...summary, alert_line: decision.line }, quiet, json)
      if (out !== undefined) print(typeof out === 'string' ? out : JSON.stringify(out))
    }
    trace.finish(process.exitCode ? 'error' : 'ok')
  } catch (error) {
    const fault = error instanceof Fault ? error : new Fault('STORE_ERROR', 4, undefined, errorKind(error))
    process.exitCode = fault.exit
    trace.finish('error')
    if (fault.code === 'OUTPUT_ERROR') console.error(JSON.stringify({ code: fault.code, retryable: true }))
    else print(JSON.stringify({
      code: fault.code, record_id: fault.record_id, detail: fault.detail,
      retryable: ['BUSY', 'INDEX_PENDING'].includes(fault.code)
    }))
  }
}
export const done = main()
