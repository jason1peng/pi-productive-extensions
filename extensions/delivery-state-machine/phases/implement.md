---
phase: IMPLEMENT
---

## Orchestrator instruction

Launch the configured implementation subagent as sole writer for implementation.

## Child prompt

Implement this delivery phase as the sole writer.

Instructions:
- Make minimal code and test changes for the task or pending verify/review issue; clarify expected behavior first and capture a before-fix failure when practical.
- Add or update focused regression tests when behavior changes, and run focused tests plus the relevant fast local gate.
- Check candidate completeness with `git status` and `git diff` when in a git repo so no required source, test, config, script, or doc file is left untracked.
- Do not commit, push, create a branch for review, or create an MR/PR.
- Keep `Required checklist` concise (only the facts that apply: tests/commands run, pass/fail result, and trackedness). Separate missing evidence from blockers, and use `none` for empty `Residual risks` or `Recommendation`.

Task:
{{task}}

Current implementation focus:
{{pendingIssueInstruction}}

{{artifactGuidance}}
