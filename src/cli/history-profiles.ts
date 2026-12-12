export type Candidate = {task:string, topic:string, sources:string[], files:string[], decision:string}
const candidate = (task:string,topic:string,sha:string,paths:string,decision:string):Candidate=>
  ({task,topic,sources:sha.split(' ').filter(Boolean),files:paths.split(' '),decision})

// Only reviewed development paths and fixed summaries are eligible. No commit messages or working data.
export const profiles:Record<string,{boundary:string,candidates:Candidate[]}> = {
  'moonshot-memory':{
    boundary:'과거 성능 수치와 현재 회귀 검사를 구분한다.',
    candidates:[
      candidate('memory-query','조회 경로','2a43b7d 72f4c1a','research/P4.md src/store/recall-index.ts test/recall-index.test.mjs',
        '조회 경로에서 원본 열거를 생략한다. 선택한 원본 해시를 확인하고 복원 후 doctor로 미선택 파일도 대조한다.'),
      candidate('memory-landing','단일 부모','0f1c70c','CONTRIBUTING.md scripts/check-main-landing.mjs',
        '단일 부모와 검증한 트리를 확인해 시도 커밋의 직접 반영을 막는다.'),
      candidate('memory-sharing','위키 신뢰','','docs/SOT.md test/share.test.mjs',
        '공유 패킷 수신과 위키 신뢰 승인을 분리한다. 전송만으로는 내용을 검증할 수 없다.')
    ]},
  'moonshot-relay':{
    boundary:'Relay 자체 개발 이력만 취급한다. 실행 원장과 복구 판단은 Relay가 소유한다.',
    candidates:[
      candidate('relay-settlement','미정착','9bb1e351','docs/SOT.md tests/preparation-stage3.test.ts',
        '조사 예외 후 미정착 상태에서는 정착 확인 전 쓰기를 차단한다.'),
      candidate('relay-timeline','타임라인','aa5e4026 322d8e23','tests/integrity-and-observability.test.ts tests/preparation-stage3.test.ts',
        '타임라인의 보존된 시도와 현재 실행 시간을 구분해 중복 집계를 방지한다.')
    ]},
  'moon-blog':{
    boundary:'편집 판단과 검증 방법만 다룬다. 원고·영수증·계정 자료를 수집하거나 발행·배포하지 않는다.',
    candidates:[
      candidate('blog-editorial','편집 승인','286682d','AGENTS.md tests/editorial-receipt.test.ts',
        '편집 승인은 출처 검토와 원고 해시에 연결한다. 원고가 바뀌면 다시 확인한다.'),
      candidate('blog-visuals','시각 자료','9ccd469','tests/changed-post-visuals.test.ts',
        '시각 자료의 iframe 레이아웃을 분리하고 데스크톱과 모바일 잘림을 각각 확인한다.')
    ]},
  'ontology-knowledge-platform':{
    boundary:'플랫폼 설계만 다룬다. Wiki 본문·그래프·DB·대화는 제외한다. 서비스 통합은 별도 확인한다.',
    candidates:[
      candidate('wiki-sync','동기화','1c6349a','docs/21_first_run_wiki_knowledge_acceptance.md tests/test_ai_autonomous_wiki_contract.py tests/test_reconciliation.py',
        '동기화 중단 시 자정 실행과 수동 실행의 변경 이력을 구분해 대조한다.'),
      candidate('wiki-review-ui','변경 이력','b8816dc','docs/36_ui_benchmark_verification_and_acceptance.md tests/test_wiki_pages.py',
        'Wiki 본문과 AI 변경 이력 검토 화면을 구분한다. 화면 확인과 자동 계약 검사를 별도로 평가한다.')
    ]},
  '공인중개사 시험준비':{
    boundary:'문항·학습 기록과 법령 결론은 등록하지 않는다. 구조 검사와 원문·법률·의미 검수를 분리한다.',
    candidates:[
      candidate('exam-resume','시험 복원','6f86f906 043a843e','scripts/tests/test_session_resume_boundaries.mjs scripts/tests/test_learning_user_flows_e2e.py',
        '시험 복원 시 진행 중 시험을 보호하고 학습 세션 재진입과 구분한다.'),
      candidate('exam2-data','기출 데이터','3882ee9e f6c60fab','scripts/test_learning_exam2_course.py scripts/tests/test_learning_unified_strategy_p0_p3.py',
        '2차 기출 데이터의 구조 검사와 모의시험 편입을 위한 별도 검수를 분리한다.')
    ]},
  'ai-reunion-saju':{
    boundary:'정본은 docs/sot 아래 PRD·SPEC·DESIGN·ADR이다. 개인정보·상담·결제·리포트 원문과 모델 호출을 제외한다.',
    candidates:[
      candidate('saju-report','리포트 편집','2662665 fd83c49','docs/sot/SPEC.md src/modules/reports/validator.test.ts',
        '리포트 편집 시 자유집필 결과를 신판 v2 계약에 맞춰 정규화하고 형식을 확인한다.'),
      candidate('saju-model-qa','모델 평가','5e6d4b8 fd83c49','src/application/localLlm.qa.test.ts',
        '합성 사례의 결과로 실제 모델 평가를 대체하지 않는다.')
    ]}
}
