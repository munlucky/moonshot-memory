import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {withQuery} from '../dist/store/recall-index.js'
import {handoff,openWork} from '../dist/domain/handoffs.js'
import {saveCards,cardBlock} from '../dist/store/work-card.js'

test('A08 honor budgets for open tasks and short cards',async t=>{
  const { binding } = setup(t)
  // Part 1: 4 open handoffs; first 3 fill ~2470 bytes of the 2500-byte budget, then 4th triggers footer overflow.
  withProject(binding, p => {
    for (let i = 1; i <= 4; i++) {
      handoff(p, {
        request_id: `h-${i}`,
        task_id: `task-${i}`,
        progress: 'in progress',
        goal: `Goal ${i}: ` + 'g'.repeat(350),
        next_action: `Next ${i}: ` + 'n'.repeat(320),
        evidence_ids: []
      })
    }
  })

  const openText = withQuery(binding, p => openWork(p, 2500))
  const openBytes = Buffer.byteLength(openText)

  // Part 2: 2 short recent work cards (~110 bytes each), room = 800 bytes (HEAD ~353 bytes => 447 bytes left)
  const nowIso = new Date().toISOString()
  saveCards(binding, {
    cards: [
      {
        session_key: 'a'.repeat(64), host: 'claude', events: 5, at: nowIso,
        goal: 'Fix login redirect bug', done: ['Found root cause'], next: ['Add test'], dead_ends: [], decided: []
      },
      {
        session_key: 'b'.repeat(64), host: 'claude', events: 4, at: nowIso,
        goal: 'Update README examples', done: [], next: ['Edit docs'], dead_ends: [], decided: []
      }
    ],
    read: [],
    made: []
  })

  const blockAt800 = await cardBlock(binding, binding.root, 800)
  const blockAt1200 = await cardBlock(binding, binding.root, 1200)

  assert.ok(openBytes<=2500)
  const tight=withQuery(binding,p=>openWork(p,openBytes-1))
  assert.ok(Buffer.byteLength(tight)<openBytes)
  assert.ok(blockAt1200 && blockAt800 && Buffer.byteLength(blockAt800)<=800)
})

test('A08 include hidden tasks footer in the default budget',t=>{
  const {binding}=setup(t)
  let n=0
  const save=(task_id,goal)=>withProject(binding,p=>handoff(p,{task_id,request_id:'r'+n++,goal,progress:'p',next_action:'n',evidence_ids:[]}))
  save('hidden','b'.repeat(1500))
  save('one','a'.repeat(1000))
  save('two','c'.repeat(995))
  const text=withQuery(binding,p=>openWork(p))
  assert.ok(Buffer.byteLength(text)<=2500)
  assert.match(text,/More open tasks/)
})
