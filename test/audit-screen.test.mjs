import test from 'node:test'
import assert from 'node:assert/strict'
import {screen,safeText,safeAll,hasValue} from '../dist/domain/screen.js'
import {clearText,safeMetadata} from '../dist/domain/session.js'

test('A01 hidden controls cannot bypass value checks',()=>{
  const key='sk-'+'aB3dE5fG7hJ9kL2mN4pQ'
  for(const ch of ['\u200b','\u202e','\u2060','\ufeff','\u200c','\u200d']){
    const mixed=key.slice(0,8)+ch+key.slice(8)
    assert.equal(hasValue(mixed),true)
    assert.equal(clearText(mixed),false)
    assert.equal(safeMetadata(mixed),false)
    assert.equal(safeAll({x:mixed}).x,screen(key).body)
    assert.equal(safeText(mixed),screen(key).body)
  }
  assert.equal(safeText('a\u202eb'),'ab')
})
