# herdr-subagent-state

Companion Pi extension for herdr's official `herdr-agent-state.ts` integration. It keeps herdr's pane status accurate while Pi runs background async subagents, and it owns session reporting so herdr still tracks the active Pi session after `/new`, `/resume`, `/fork`, and `/reload`.

## Why this extension exists

Pi reports its lifecycle to herdr through two files:

- `herdr-agent-state.ts` — installed and overwritten by herdr (`herdr integration install pi`). It tracks root `agent_start` / `agent_settled` and reports `pane.report_agent_session` plus `pane.report_agent` under source `herdr:pi`. Its `seq` counter is initialized once at extension-load time and only increments by 1 per report.
- `herdr-subagent-state.ts` (this extension) — tracks `pi-subagents` async runs and child status so a pane stays `working` after the root turn settles while subagents are still running.

Both reporters use source `herdr:pi` on the same pane. This extension sends wall-clock `seq` values (`Date.now() * 1000 + 500_000`), which are far ahead of `herdr-agent-state.ts`'s frozen counter. herdr drops reports whose `seq` is not higher than the last accepted value for that pane/source, so every later `herdr-agent-state.ts` report is dropped — including its `pane.report_agent_session` report on session switches.

When herdr keeps the previous session ref, it ignores later `pane.report_agent` reports that carry the new session, leaving the pane stuck at `agent_status: idle` until Pi restarts. That in turn makes downstream consumers (such as herdr-mobile's live status overlay and notifications) show idle for a working agent.

This extension therefore sends `pane.report_agent_session` itself:

- on `session_start` (`/new`, `/resume`, `/fork`, `/reload`, startup), before the matching state report;
- on `agent_start` when the session ref changed unexpectedly.

Session and state reports share one serialized queue, and the latest state report is coalesced, so a state queued after a session report is never sent before it. If a session send fails, the next state report is still sent and the session report is retried ahead of the following state with fresh, strictly increasing `seq` values for both.

## Migration from the loose extension file

If a machine still has the old loose file `~/.pi/agent/extensions/herdr-subagent-state.ts`, delete it after enabling this package extension. Otherwise Pi loads both copies and runs two competing state machines for the same pane.

## Configuration

No configuration or commands. The extension activates only when herdr injects:

- `HERDR_ENV=1`
- `HERDR_SOCKET_PATH` — herdr API socket path
- `HERDR_PANE_ID` — target pane

## Events consumed

- Pi: `session_start`, `agent_start`, `agent_settled`, `session_shutdown`
- Pi events: `herdr:blocked`, `subagent:async-started`, `subagent:async-complete`, `subagent:child-status`

## State precedence

1. `blocked` when any `herdr:blocked` signal is active (latest label wins).
2. `working` while the root Pi turn is active or any async subagent run/child is active.
3. `idle` otherwise, debounced by 250 ms after the last subagent completion.

## Tests

```bash
bun extensions/herdr-subagent-state/tests/herdr-subagent-state.test.ts
```

The tests cover session-before-state ordering (including a second session switch arriving during an in-flight session send), session-change detection, monotonic wall-clock `seq`, blocked precedence, async subagent and child tracking with idle debounce, session-id fallback, queue coalescing under a slow session send, failed-session-report retry ordering (including preserved `session_start_source` and state-seq bump), and listener disposal on `session_shutdown`.
