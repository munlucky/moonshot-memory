# Moonshot Memory 저장소 작업 규칙

- main은 검증한 변경의 이력이다. Relay 시도 커밋과 WIP, fixup, 검증만을 위한 커밋을 main에 그대로 fast-forward하지 않는다.
- 작업은 작업 브랜치나 worktree에서 한다. 완료된 독립 작업이나 PR 하나를 검증이 끝난 squash 커밋 하나로 반영한다.
- Relay는 공식 완료 절차에서 생성한 최종 커밋만 반영 후보로 쓴다. 직접 검증하는 경우에도 같은 규칙을 적용한다.
- 후보를 main으로 옮기기 전에 현재 main과 후보를 고정하고, node scripts/check-main-landing.mjs <main-commit> <candidate-commit> 으로 단일 부모 관계를 확인한다. 검증한 트리를 다시 묶은 경우 --snapshot <verified-commit> 을 붙여 결과 트리를 비교한다.
- 원격 공개 이력은 다시 쓰지 않는다. 상세 절차 및 롤백은 [CONTRIBUTING.md](CONTRIBUTING.md)를 따른다.
