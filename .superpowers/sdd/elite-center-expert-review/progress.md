# SDD ledger — plan: /home/karam/Desktop/elite-center (new)/docs/superpowers/plans/2026-12-07-elite-center-expert-review.md
Pre-flight: no shared interfaces; Task 1 is independently testable.
Ruling: work in place — the repository contains substantial existing dirty changes and no linked worktree was detected; a worktree would exclude those changes and risk splitting the review.
Task 1: complete (working-tree diff only, tests: `npx oxlint --deny-warnings` -> 0 warnings; `npm test` -> 28/28)
Task 4: complete (working-tree diff only, test: `flutter test test/api_cache_test.dart` RED→GREEN; `flutter analyze` -> 0 issues; `flutter test` -> 4/4)
Final review: code-review subagent recheck; no Critical findings.
Final: fixed authenticated Flutter request dedupe -> session-token-isolated keys, RED→GREEN test in `flutter_app/test/api_cache_test.dart`.
Final: fixed logout notification fan-out -> only matching Firebase installation ID is removed, RED→GREEN test in `tests/auth-api.test.js:166`.
Final: minor (deferred): cached Firebase installation ID should also be read for logout when notification permission is revoked; current behavior retains the registration, while FCM delivery is typically blocked by the revoked OS permission.
Final: Ruling: staff `/api/admin/data` remains allowed; `roleCanAccessPath()` explicitly permits it and `tests/admin-marks.test.js` passes staff dashboard access — the reviewer finding was disproved.
