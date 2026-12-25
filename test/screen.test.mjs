import test from 'node:test'
import assert from 'node:assert/strict'
import { screen, hasValue } from '../dist/domain/screen.js'

const R='aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY' // invented
const secrets=[['sk-'+R,'use sk-'+R+' for now'],['ghp_'+R,'ghp_'+R],['github_pat_'+R,'토큰은 github_pat_'+R+'야'],['AKIA'+'ABCDEFGH12345678','key AKIAABCDEFGH12345678'],
 ['AIza'+R,'AIza'+R+' 이거 써'],['xoxb-1234567890-'+R,'xoxb-1234567890-'+R],['npm_'+R,'npm_'+R],['hf_'+R,'export HF=hf_'+R],['glpat-'+R,'glpat-'+R],
 ['eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK','jwt eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK'],[R,'Authorization: Bearer '+R],['s3cretpw','postgres://admin:s3cretpw@db.local/x'],
 ['hunter2!','password: hunter2!'],['hunter2!','password=hunter2!'],['hunter2!','"password": "hunter2!"'],['hunter','DB_PASSWORD=hunter'],['hunter2','비밀번호: hunter2'],
 ['abcd1234!','비밀번호는 abcd1234!야'],['qwer1234','암호는 qwer1234 입니다'],['qwer1234','비번은 qwer1234로 해'],['zxcv9876','the password is zxcv9876.'],['hunter22','password:\nhunter22'],
 ['a1b2c3d4e5f6g7h8','API_KEY=a1b2c3d4e5f6g7h8'],['a1b2c3d4e5f6g7h8','secret: "a1b2c3d4e5f6g7h8"'],['a1b2c3d4e5f6g7h8','토큰: a1b2c3d4e5f6g7h8'],['a1b2c3d4e5f6g7h8','client_secret = a1b2c3d4e5f6g7h8'],
 [R+R.slice(0,8),'그 값은 '+R+R.slice(0,8)+' 이야'],['MIIEabcdef','-----BEGIN RSA PRIVATE KEY-----\nMIIEabcdef\nxyz=\n-----END RSA PRIVATE KEY-----'],['MIIEopen','-----BEGIN PRIVATE KEY-----\nMIIEopen'],
 ['jane.roe@corp-mail.co.kr','메일은 jane.roe@corp-mail.co.kr로'],['jane+x@corp.io','mail jane+x@corp.io'],['010-1234-5678','010-1234-5678로 연락'],['01012345678','전화 01012345678'],['+82 10-1234-5678','+82 10-1234-5678'],
 ['900101-1234567','주민번호 900101-1234567'],['4111-1111-1111-1111','카드 4111-1111-1111-1111'],['4111111111111111','card 4111111111111111'],['janeroe','C:\\Users\\janeroe\\app\\x.ts'],['janeroe','C:/Users/janeroe/app'],['janeroe','/home/janeroe/app'],['janeroe','/Users/janeroe/app'],['janeroe','/c/Users/janeroe/app']]

test('no planted value survives, whatever surrounds it',()=>{
  const wraps=[t=>t,t=>'앞 문장이야.\n'+t+'\n그리고 버튼도 고쳐줘.',t=>'First fix the header. '+t+' Then run the tests.']
  let n=0
  for (const [value,text] of secrets) for (const wrap of wraps) {
    const {body,masks}=screen(wrap(text))
    assert.ok(!body.includes(value),text)
    assert.ok(masks.length && /\[[^\]]+ \d\]/.test(body),text)
    assert.ok(!hasValue(body),'stable: '+text)
    n++
  }
  assert.ok(n>=120)
})

test('words, code, paths, hashes and numbers of ordinary work are not changed',()=>{
  const plain=['토큰은 쿠키에 넣지 말고 헤더로 보내','비밀 값은 절대 코드에 넣지 마','개인정보 화면 문구 고쳐줘','Never log the token or the password.','rename api_key to apiKey',
   'password: string','password: process.env.DB_PASSWORD','const token = await getToken(user)','token: ${{ secrets.GITHUB_TOKEN }}','secret: <your secret here>','password = "********"','비밀번호는 여덟 자 이상으로 해줘','비밀번호가 틀리면 다시 묻게 해','the token is stored in memory',
   'src/adapters/sessions/completed-prefix.ts를 열어서 docs/sot/mcp-tools.v1.json과 비교해','C:/dev/moonshot-memory/src/adapters/sessions/transcript.ts','commit 5f4bf8d7b3462bfde5ab075bb7a2506020094d01','sha256-0937e536b01e00437f06947ed80000001fc5cbf3f2d13f8f79c0a7ccb1d6c6f0','c9dc4a31-1f6a-4f8b-9d57-0e6f8f1b2a3c',
   'feature/very-long-branch-name-that-describes-everything-in-detail','THIS_IS_A_VERY_LONG_CONSTANT_NAME_FOR_THE_SETTINGS','getUserAuthenticationTokenFromRequestHeadersOrCookies','1798123866000에 끝나','포트 4300, 버전 24.13.3, 0.1.0','npm i @types/node@24.13.3','uses: actions/checkout@v7.0.1','git@github.com:owner/repo.git',
   'https://example.com/a/very/long/path/that/has/many/segments?x=1&y=2','order 1234567890123','C:\\Users\\Public\\x','시스템 프롬프트에 system prompt라고 적혀 있어','쿠키 authorization 헤더 학습 기록 시험 문항','a'.repeat(60),'='.repeat(80),'| --- | --- | --- | --- | --- | --- | --- |']
  const wraps=[t=>t,t=>t+'\n그다음 테스트 돌려줘',t=>'Please check this: '+t,t=>'1. '+t+'\n2. 끝나면 알려줘',t=>'"'+t+'"',t=>'- '+t+' (중요)']
  let n=0
  for (const text of plain) for (const wrap of wraps) { const s=wrap(text); assert.equal(screen(s).body,s); n++ }
  assert.ok(n>=200)
})

test('the same value keeps its number inside a message, and the language follows the message',()=>{
  assert.equal(screen('a@b.io, c@d.io, a@b.io').body,'[email 1], [email 2], [email 1]')
  assert.equal(screen('a@b.io로 보내').body,'[이메일 1]로 보내')
  assert.equal(screen('C:\\Users\\janeroe\\app 열어').body,'C:\\Users\\[사용자 폴더 1]\\app 열어')
})
