---
phase: REVIEW
---

## Orchestrator instruction

Launch the configured reviewer agent(s) for independent read-only current-diff review and aggregate all child results before reporting REVIEW. Do not blindly trust a reviewer's must-fix label: report FAIL with `recommendedDecision=repair` only when evidence establishes a supported must-fix finding citing the exact accepted requirement or invariant, a realistic reproducer inside the supported operating model, and why existing safeguards and tests are insufficient. Preserve unsupported/adversarial scenarios and optional hardening as non-blocking notes, and request parent/user judgment when a contract question is necessary to judge or continue.

## Child prompt

Review the current diff for this task independently. Be read-only: do not edit source files.

Instructions:
- Inspect the diff, tests, `git status`/`git diff` candidate completeness (untracked/missing required files are blocking unless justified), and verification evidence. Adjudicate in precedence order: accepted user task and explicit decisions > documented product or repository invariants > accepted implementation plan > documented supported operating and threat model > explicit exclusions. A lower-level plan or exclusion cannot excuse violating a higher-level requirement or invariant.
- Classification:
  - **Must-fix (`FAIL`):** an accepted requirement/invariant violation (including a missing plan item required by one), realistic supported-workflow regression or data loss, or missing required tests/verification evidence for changed in-scope behavior—with the violated requirement/invariant, a realistic reproducer inside the supported operating model, and why safeguards/tests are insufficient. Never downgrade a genuine in-scope defect because repair is inconvenient, and do not phrase a must-fix as a suggestion.
  - **Non-blocking (`PASS_WITH_NON_BLOCKING_NOTES`):** unsupported concurrency, hostile filesystem mutation, broader threat models, optional defense in depth, or safe-to-defer improvements. Return `PASS` only when no meaningful findings remain.
  - **Decisions needed:** potential product, safety, concurrency, or threat-model contract changes requiring parent/user judgment (include a `Decisions needed` label in `## Summary`; pause only when needed to judge or continue).
- Actively try to disprove the implementation before returning `PASS`: check the top 2–3 highest-risk areas for this diff (correctness, regression, security, operability, maintainability), challenge weak verification/test evidence, and if clean explain why the strongest potential objections are not blockers. For cleanup/revert/existing-MR work, check both changed and protected surfaces against the intended base.

Use the exact level-2 contract headings (keep `## Project harness discovery and compliance` as a top-level heading, never nested). Include failure reason, file references, and suggested repair in `## Must-fix findings` when failing; write `none` for empty `Must-fix findings`, `Non-blocking notes`, or `Recommendation`.

Task:
{{task}}

{{artifactGuidance}}
