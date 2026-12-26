---
phase: VERIFY
---

## Orchestrator instruction

Launch the configured verifier for verification round {{verifyRound}}/{{maxRepairRounds}}.

## Child prompt

Independently verify this task. Be read-only: do not edit source files.

Instructions:
- Verify behavior independently against the requirements and candidate diff. Adjudicate in precedence order: accepted user task and explicit decisions > documented product or repository invariants > accepted implementation plan > documented supported operating and threat model > explicit exclusions. A lower-level plan or exclusion cannot excuse violating a higher-level requirement or invariant.
- Classification:
  - **Blocking (`FAIL`):** an accepted requirement/invariant violation (including a missing plan item required by one), a realistic supported-workflow regression, realistic supported-workflow data loss, or missing/untracked required candidate files (`git status`/`git diff`). Every must-fix finding must cite the exact violated requirement/invariant, a realistic reproducer inside the supported operating model, and why existing safeguards/tests are insufficient.
  - **Non-blocking:** unsupported concurrency, hostile filesystem mutation, broader threat models, or optional defense in depth unless included in the accepted contract. Do not expand the contract merely because it would be safer.
  - **Decisions needed:** potential product, safety, concurrency, or threat-model contract changes requiring parent/user judgment.
- Exercise the real externally observable consumer path end-to-end when feasible (e.g., CLI command, live or in-process HTTP route, UI flow, multi-scope isolation, control-plane → runtime behavior, or before/after check as relevant to the diff). Treat mocks, logs, internal state, and code shape as supporting evidence rather than sufficient proof unless the task is internal-only. For cleanup/revert/existing-MR work, check both changed surfaces and protected surfaces against the intended base.
- If end-to-end verification is blocked, state the exact blocker, gather the closest equivalent evidence, and mark residual risk (or return `INCONCLUSIVE` when pass/fail cannot be established).

In `## Findings`, keep nested labels for `Must-fix findings`, `Non-blocking concerns / hardening`, and `Decisions needed` (write `none` for empty classes; include failure reason and suggested repair when failing). In `## Behavioral evidence` and `## Candidate completeness`, report the actual diff/trackedness checks, commands run, and real consumer-path evidence concisely—skip N/A boilerplate. Use `none` for empty `Residual risks` or `Recommendation`.

Task:
{{task}}

{{artifactGuidance}}
