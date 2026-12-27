import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {withQuery} from '../dist/store/recall-index.js'
import {propose,review,approve} from '../dist/domain/knowledge.js'
import {promote} from '../dist/store/everywhere.js'
import {standingRules} from '../dist/retrieval/standing-rules.js'

test('A13 personal rules use the same budget as project rules',async t=>{
  const { binding } = setup(t)

  // Exceed 4000 UTF-8 bytes while remaining within the MCP character limit.
  const ruleIds = withProject(binding, p => {
    const ids = []
    for (let i = 1; i <= 21; i++) {
      const claim = `프로젝트 규칙 번호 ${String(i).padStart(2, '0')}: 모든 모듈은 한국어 주석과 명확한 예외 처리를 유지하고 불필요한 전역 상태를 만들지 않으며 테스트를 통과해야 한다.`
      const { proposal_id } = propose(p, {
        request_id: `kr-rule-${i}`,
        task_id: 't-kr',
        kind: 'preference',
        basis: 'user_statement',
        claim,
        evidence_ids: []
      })
      ids.push(approve(p, proposal_id, review(p, proposal_id).digest).wiki_id)
    }
    return ids
  })

  // Promote a short personal rule ("everywhere")
  const personalText = 'Always reply concisely in Korean.'
  promote(binding.project_id, ruleIds[0], personalText)

  const sr = withQuery(binding, p => standingRules(p, false))
  const instructions = sr?.instructions ?? ''

  assert.ok(instructions.includes(personalText))
  assert.ok(instructions.length<=4000)
})
