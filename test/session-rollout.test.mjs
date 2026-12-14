import test from 'node:test'
import assert from 'node:assert/strict'
import { runIsolatedReconciliation } from '../research/session-rollout.mjs'

test('isolated 6-project x 10-source reconciliation rehearsal verifies accounting, privacy, offline L4 restore and cross-project isolation',async ()=>{
  const report=await runIsolatedReconciliation()
  assert.equal(report.mode,'reconcile-isolated')
  assert.equal(report.status,'PASS')
  assert.equal(report.live_home_touched,false)
  assert.equal(report.auto_approved_wikis,0)
  assert.deepEqual(report.projects_order,[
    'moonshot-memory','moonshot-relay','moon-blog',
    'ontology-knowledge-platform','공인중개사 시험준비','ai-reunion-saju'
  ])
  assert.deepEqual(report.sources_order,[
    'codex_jsonl','codex_zst','codex_archive_jsonl','codex_archive_zst',
    'claude','claude_subagents','qwen','qwen_subagents','agy_cli','agy_app'
  ])
  assert.equal(report.projects.length,6)
  for (const p of report.projects) {
    assert.equal(p.totals.unique_sessions,
      p.totals.existing+p.totals.new+p.totals.partial+p.totals.held+p.totals.excluded)
    assert.equal(p.totals.rerun_new,0)
    assert.equal(p.sources.agy_cli.remaining_reason,'AGY_CLI_NO_READ_ONLY_EXPORT')
    assert.equal(p.sources.agy_app.remaining_reason,'AGY_APP_NO_READ_ONLY_EXPORT')
    assert.equal(p.knowledge.episodes,1)
    assert.equal(p.knowledge.pending,1)
    assert.equal(p.knowledge.corrections,0)
    for (const [k,v] of Object.entries(p.checks)) {
      if (typeof v==='boolean') assert.equal(v,true,`${p.project}.${k}`)
    }
  }
  assert.equal(report.summary.totals.unique_sessions,
    report.summary.totals.existing+report.summary.totals.new+report.summary.totals.partial+
    report.summary.totals.held+report.summary.totals.excluded)
  assert.equal(report.summary.totals.rerun_new,0)
  assert.equal(report.summary.distinct_stored_sessions,54)
  assert.equal(report.summary.knowledge.approved,13)
  assert.equal(report.summary.knowledge.pending,6)
  assert.equal(report.summary.foreign_wikis_blocked,'65/65')
  assert.equal(report.summary.foreign_evidence_blocked,'65/65')
  // Sanitized report must contain zero local paths, secrets, or review digests.
  const serialized=JSON.stringify(report)
  assert.ok(!/[A-Z]:\\|\/Users\/|\/home\/|SYNTHETIC_|example\.invalid|010-/.test(serialized))
})
