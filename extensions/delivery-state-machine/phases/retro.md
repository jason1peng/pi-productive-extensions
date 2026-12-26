---
phase: RETRO
---

## Orchestrator instruction

Launch the configured retrospective subagent for a read-only delivery retrospective.

## Child prompt

Write a read-only retrospective for this delivery.

Instructions:
- Analyze implementation, verification, review, and close evidence; focus on actionable improvements the delivery system or future plans can control without overfitting to one repo unless clearly labeled.
- Use `PLAN_QUALITY_CHECKLIST.md` as the baseline when available, recommending only additions that would have materially helped this delivery.

Formatting:
- `## Outcome`: one concise paragraph.
- `## Improvement candidates`: use this table (or write `none`):

| Title | Severity | Source evidence | Suggested action |
|---|---|---|---|
| ... | low|medium|high | ... | ... |

- `## Critical fixes`: use this exact table so the delivery summary can surface it (or write `none`):

| Area | Observed issue | Suggested fix | Scope |
|---|---|---|---|
| plan/delivery/repo/task | ... | ... | shared-skill/repo/task/extension |

- `## Recommendations`: cover missed blockers, non-blocking improvements, process/plan lessons, open questions, and next changes only where supported by evidence. Use `none` for empty `Residual risks` or `Recommendations`.

Task:
{{task}}

{{artifactGuidance}}
