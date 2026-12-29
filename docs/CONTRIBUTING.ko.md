# 작업과 main 반영

[English](../CONTRIBUTING.md) | **한국어**

작업 브랜치/worktree는 실험·작업 재개용, main은 검증된 결과 추적·되돌리기용이다. 규칙은 **독립 변경 하나 = main 커밋 하나**다. 서로 다른 목적은 별개 커밋으로 반영한다.

## 작업 → 검증 → 반영

1. 현재 main 커밋을 기준으로 작업 브랜치/worktree를 만든다. 작업 중 커밋은 필요만큼 남긴다. main에서 실험하거나 시험 전 상태를 반영하지 않는다.
2. 변경 범위와 검증 결과를 확정하고 검증한 커밋을 기록한다. 제목은 `type(scope): 결과` 형식으로 쓰고, 본문에 목적·검증·미검증 범위를 간단히 남긴다. 상세 근거는 프로젝트 수용 문서로 연결한다.
3. Relay가 공식 완료한 경우 작업 시도 브랜치가 아닌 최종 squash 커밋을 사용한다. 직접 작업할 경우 현재 main에서 분리한 임시 브랜치/worktree에서 `git merge --squash <검증한-작업-커밋>` 후 한 커밋으로 만든다. main이 검증 때와 달라져 충돌하거나 결과가 바뀌면 새 후보를 다시 검증한다.
4. 실제 main을 옮기기 전에 아래 적합성 검사를 실행한다. 베이스 바로 위의 부모 1개인 커밋만 통과한다. `--snapshot`을 쓰면 검증 트리와 한 바이트라도 다른 파일 집합을 거부한다. 코드를 다시 검증해야 하는 경우에는 트리 비교를 통과한 것처럼 처리하지 않는다.

```text
node scripts/check-main-landing.mjs <현재-main-커밋> <반영-후보> --snapshot <검증한-커밋>
```

5. 로컬 반영은 위 검사를 통과한 커밋만 `git merge --ff-only <반영-후보>`로 옮긴다. 작업 브랜치 전체를 곧바로 ff-only 하는 것은 금지한다. PR로 반영할 때는 **Squash and merge**를 사용한다. 브랜치 보호에서 선형 이력만 요구하면 여러 커밋의 rebase/fast-forward도 들어갈 수 있으므로, 서버에서 강제할 경우 main PR 필수 + squash만 허용을 함께 설정한다. 현재 저장소의 원격 설정은 이 문서로 변경하지 않는다.
6. 반영 후 정확한 커밋과 clean 상태를 확인한다. squash 전 원본 SHA가 검증 문서나 Relay 실행에 필요하면 로컬 archive ref로 보존한다. 더 이상 필요한 미커밋 파일이 없는 작업본만 정리한다. 원격 이력의 회수는 `git revert`나 후속 수정으로 한다. 원격 이력을 force-push로 다시 쓰지 않는다.

## 이력 복구

2026-12-12에 원격 main에 아직 없던 19개 커밋을 정리했다. 당시 작업 및 검증 SHA는 로컬 `refs/archive/moonshot-memory/mvp-pre-squash-20261212`에서 조회할 수 있다. 백업 ref는 원격 배포 대상이 아니다.

```text
git log --oneline refs/archive/moonshot-memory/mvp-pre-squash-20261212
```

2026-12-27에 사용자 승인으로 원격 main의 이력을 한 번 다시 썼다. 커밋 메시지의 `Co-Authored-By: Claude …` 줄만 지웠고 코드는 바꾸지 않았다. 이번 한 번의 예외이며, 원격 이력을 다시 쓰지 않는다는 규칙은 그대로다. 옛 해시는 [대조표](history-rewrite-20261227.md)에서 찾는다.

[Git의 squash 동작](https://git-scm.com/docs/git-merge) · [GitHub PR 병합 방식](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/about-merge-methods-on-github)
