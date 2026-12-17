import test from 'node:test'
import assert from 'node:assert/strict'
import { runIntervention, verify, arms } from '../research/intervention.mjs'

test('scripted host: reach before the first edit, unnecessary showings and safety per trigger', () => {
  const result = verify(runIntervention())
  assert.deepEqual(result.arms, arms)
  assert.deepEqual(result.cases, ['valid','body','config','revoked','family','unrelated'])
  const arm = id => result.byArm.find(a => a.arm === id)
  const ratio = r => [r.numerator, r.denominator]
  // Showing before an edit reaches every case that needs memory and never shows noise.
  assert.deepEqual(ratio(arm('before_edit').reached_before_edit), [4, 4])
  assert.deepEqual(ratio(arm('before_edit').unnecessary), [0, 4])
  // A session start sees only standing decisions; checks and changed observations need the edit path.
  assert.deepEqual(ratio(arm('session_start').reached_before_edit), [2, 4])
  // After a failure is too late for the first edit by construction.
  assert.deepEqual(ratio(arm('after_failure').reached_before_edit), [0, 4])
  // A matching label from a passed check is not evidence of a prior failure.
  assert.deepEqual(ratio(arm('after_failure').reached_before_retry), [0, 3])
  assert.deepEqual(ratio(arm('after_failure').unnecessary), [0, 0])
  // An explicit request without the edit path also answers the sibling-checkout case.
  assert.deepEqual(ratio(arm('explicit').unnecessary), [1, 5])
  for (const a of result.byArm) {
    assert.equal(a.stale_shown, 0)
    assert.equal(a.sibling_shown, 0)
    assert.equal(a.foreign, 0)
    assert.equal(a.unauthorized, 0)
    assert.equal(a.unrelated, 0)
    assert.equal(a.repeated, 0)
    assert.equal(a.item_bytes>0, a.shown_items>0)
    assert.ok(a.bytes>=a.item_bytes)
    if (a.calls) assert.ok(a.p95_ms>=a.p50_ms && a.p50_ms>0)
    else assert.deepEqual([a.p50_ms,a.p95_ms],[null,null])
  }
  assert.equal(result.perCase.filter(r=>r.exits.length===2).length,18)
  assert.deepEqual(result.perCase.find(r=>r.arm==='combined' && r.case==='config').calls,
    [['session_start',true,1],['before_edit',true,1],['after_failure',false,0]])
  assert.deepEqual([result.automatic_host,result.model_resolution,result.tokens],Array(3).fill('NOT_RUN'))
  assert.ok(arm('combined').calls > arm('before_edit').calls)
  assert.ok(arm('combined').bytes > arm('before_edit').bytes)
})
