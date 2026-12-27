import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'

import {setup} from './auto-setup.mjs'
import {Transcript} from '../dist/adapters/sessions/transcript.js'
import {storeSession,sessionStatus,showSession} from '../dist/store/sessions.js'

test('A10 many masks in one message',async t=>{
  const { binding } = setup(t)
  // 7 * 6000 = 42,000 chars (< PART = 60,000), so Transcript emits 1 event.
  // After screen(), 6000 mask entries (~43 bytes each) + masked body (~60 KB) > 256 KiB (262,144 bytes).
  const body = 'a@b.co '.repeat(6000)
  const tr = new Transcript(binding, 'claude')
  tr.identify('sess-many-masks')
  tr.message(new Date().toISOString(), 'user', body, { event_id: 'ev-1' })
  const res = tr.result()

  let storeError = null
  try {
    storeSession(binding, {
      project_id: binding.project_id,
      host: 'claude',
      session_id: 'sess-many-masks',
      start: 0,
      cursor: { format: 'jsonl', position: body.length, fingerprint: createHash('sha256').update(body).digest('hex') },
      events: res.events
    })
  } catch (err) {
    storeError = err?.code ?? String(err)
  }

  assert.equal(storeError,null)
  const [event]=showSession(binding,sessionStatus(binding).sessions[0].session_key).events
  assert.equal(event.masking,'masked')
  assert.equal(event.body.trim(),'[email 1] '.repeat(6000).trim())
})
