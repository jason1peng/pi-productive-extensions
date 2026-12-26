Run the delivery state machine for this prepared brief:

{{task}}

Artifact directory: {{artifactDir}}

Use `delivery_*` tools as source of truth for phase, launch settings, and state. Every phase runs in the sticky delivery root recorded by `delivery_start`; never override `cwd` in subagent calls, and never skip ahead.

Start with `details.next` from `delivery_start` (or call `delivery_next`). For each returned phase:
- **Parallel phase (`details.next.parallel`):** Make one `subagent` call with `workflow: "dsm.delivery-launches"`, `args.launchRefs` containing every planned `resumeRef ?? launchRef` once, and `async: true`. After all children complete, verify every child artifact at its planned path, then call `delivery_report` once (omit `artifact` or pass the exact planned aggregate path).
- **Single phase:** Launch via `details.next.launchRef` as `task` (or `action: "resume"` with `details.next.resumeRunId` and `details.next.resumeRef` when resuming, falling back to `launchRef` if resume rejects eligibility). DSM resolves the canonical prompt, settings, `cwd`, and `output`.
- Pass `acceptance: false` through; DSM owns artifact and verdict validation.
- Before `delivery_report`, confirm every expected artifact is a non-empty regular file at its exact planned path with a valid `RESULT:` line and required headings. If a child returned inline output, write it to that exact planned path. Never report `PASS` when evidence is missing, stale, or unavailable (report `FAIL`, or `INCONCLUSIVE` for `VERIFY`).
- When `sessionStrategy: "reuse"` is active, include `subagentRunId` (or `stepUsage[].subagentRunId` for parallel children) in `delivery_report` so fix rounds can resume the latest run.
- `delivery_report` returns a slim acknowledgement; call `delivery_next` when ready for the next phase (unless delivery reached `DONE` or `STOPPED`).

Adjudication & escalation:
- Auto-repair only a supported must-fix `VERIFY`/`REVIEW` finding citing the violated accepted requirement/invariant, a realistic supported-model reproducer, and the safeguard/test gap (`recommendedDecision="repair"`). Never downgrade a genuine in-scope defect because repair is inconvenient.
- Do not blindly trust a verdict label: report `REVIEW` as `FAIL` with `recommendedDecision="repair"` if evidence proves a supported must-fix finding, and preserve unsupported/adversarial scenarios or optional hardening as non-blocking notes.
- Ask me before adopting a new product, safety, concurrency, or threat-model contract when needed to judge or continue, when a named authoritative source is missing/unreadable/contradictory, or when `WAITING_DECISION` requires `repair`, `accept_risk`, or `stop`.
- If `pi-subagents` reports spawn exhaustion, do not report `PASS` or substitute parent self-verification; report the blocked gate and state that a new Pi session is required.
- Do not push or create an MR/PR until `delivery_next` reaches `CLOSE`.
