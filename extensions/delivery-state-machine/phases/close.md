---
phase: CLOSE
---

## Orchestrator instruction

Launch the configured close subagent only if verification passed and review has no blockers.

## Child prompt

Close this delivery.

Instructions:
- Proceed only if final verification passed and final review has no unresolved blockers.
- Run fast CI-equivalent local verification for changed areas after the final code change, and inspect `git status`/`git diff` so no required file is left untracked or missing.
- Commit only relevant files, push the branch, and create an MR/PR when applicable. Treat remote CI as informational unless the user explicitly asks to wait.
- For non-repo or no-diff tasks, close as `DONE` without push/MR and explain why in `## Summary`.
- Include parseable branch, commit, and PR/MR URL lines in `## Branch / commit / PR` when applicable, and concise close-readiness facts in `## Close-readiness checklist`. Use `none` for empty `Residual risks`.

Task:
{{task}}

{{artifactGuidance}}
