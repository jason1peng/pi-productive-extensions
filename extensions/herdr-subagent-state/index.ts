// Companion extension to herdr-agent-state.ts (do not edit that file; herdr
// manages and overwrites it). Reports the full Pi + pi-subagents lifecycle
// under source "herdr:pi" with a wall-clock monotonic seq so herdr stays
// "working" while background async subagents are running, and flips to
// "idle" only when both the root Pi turn and all background subagents are
// done.
//
// It also owns session reporting (pane.report_agent_session). The official
// herdr-agent-state.ts keeps its seq counter frozen near extension-load time,
// so once this extension's wall-clock seq is ahead herdr drops all of its
// reports, including the session report emitted on /new, /resume, /fork, and
// /reload. Without our own session report herdr keeps the previous session
// ref and then ignores later state reports that carry the new session,
// leaving the pane stuck at "idle". Session reports share the same serialized
// queue as state reports and are sent before any state queued after them; a
// failed session send is retried ahead of the next state report with a higher
// seq so herdr accepts both.

import net from "node:net";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const HERDR_SOURCE = "herdr:pi";
export const HERDR_BLOCKED_EVENT = "herdr:blocked";
export const ASYNC_STARTED_EVENT = "subagent:async-started";
export const ASYNC_COMPLETE_EVENT = "subagent:async-complete";
export const CHILD_STATUS_EVENT = "subagent:child-status";

export const DEFAULT_IDLE_DEBOUNCE_MS = 250;
const SEQ_OFFSET = 500_000;

export type AgentState = "working" | "blocked" | "idle";

export type HerdrRequest = {
	id: string;
	method: string;
	params: Record<string, unknown>;
};

export interface ReporterContext {
	mode?: string;
	isIdle?: () => boolean;
	sessionManager?: {
		getSessionFile?: () => string | undefined;
		getSessionId?: () => string | undefined;
	};
}

export interface HerdrReporterOptions {
	paneId?: string;
	source?: string;
	/** Resolves true when herdr received the request; false lets session reports retry. */
	sendRequest: (request: HerdrRequest) => Promise<boolean>;
	now?: () => number;
	idleDebounceMs?: number;
}

interface QueuedState {
	state: AgentState;
	message?: string;
	seq: number;
}

interface QueuedSession {
	key: string;
	sessionStartSource?: string;
	seq: number;
}

function envString(name: string): string | undefined {
	const value = process.env[name];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildSocketEndpoint(socketPath: string): string {
	return process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
}

function sendRequestAttempt(endpoint: string, request: HerdrRequest, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		let done = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const finish = (delivered: boolean) => {
			if (done) return;
			done = true;
			if (timeout) {
				clearTimeout(timeout);
			}
			socket.destroy();
			resolve(delivered);
		};

		const socket = net.createConnection(endpoint);
		socket.on("error", () => finish(false));
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", () => finish(true));
		socket.on("end", () => finish(false));
		timeout = setTimeout(() => finish(false), timeoutMs);
		timeout.unref?.();
	});
}

async function sendHerdrRequest(endpoint: string, request: HerdrRequest): Promise<boolean> {
	if (await sendRequestAttempt(endpoint, request, 500)) {
		return true;
	}
	return sendRequestAttempt(endpoint, request, 1500);
}

export function createHerdrReporter(options: HerdrReporterOptions) {
	const { paneId } = options;
	const source = options.source ?? HERDR_SOURCE;
	const sendRequest = options.sendRequest;
	const now = options.now ?? (() => Date.now());
	const idleDebounceMs = options.idleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS;

	// Strictly monotonic wall-clock seq so our reports cleanly supersede
	// herdr-agent-state.ts's load-time counter (which would otherwise flip
	// the pane to "idle" whenever the root turn settles mid-subagent).
	let reportSeq = now() * 1000 + SEQ_OFFSET;
	let currentAgentSessionId: string | undefined;
	let currentAgentSessionPath: string | undefined;
	let lastReportedSessionKey: string | undefined;
	let pendingSessionStartKey: string | undefined;
	let pendingSessionStartSource: string | undefined;

	let rootSession = false;
	let rootActive = false;
	let blockedCount = 0;
	let blockedMessage: string | undefined;
	let lastState: AgentState | undefined;
	let lastMessage: string | undefined;

	// Track active async runs by runId, plus any individual active children
	// (fallback if extension was loaded/reloaded mid-run after async-started).
	const activeRuns = new Set<string>();
	const activeChildren = new Map<string, Set<string>>();
	let idleDebounceTimer: ReturnType<typeof setTimeout> | undefined;

	let queuedState: QueuedState | undefined;
	let queuedSession: QueuedSession | undefined;
	let drainPromise: Promise<void> | undefined;

	function nextReportSeq(): number {
		const wall = now() * 1000 + SEQ_OFFSET;
		reportSeq = wall > reportSeq ? wall : reportSeq + 1;
		return reportSeq;
	}

	function updateSessionRef(ctx: ReporterContext | undefined): void {
		try {
			const file = ctx?.sessionManager?.getSessionFile?.();
			currentAgentSessionPath =
				typeof file === "string" && (path.posix.isAbsolute(file) || path.win32.isAbsolute(file))
					? file
					: undefined;
		} catch {
			currentAgentSessionPath = undefined;
		}

		try {
			const id = ctx?.sessionManager?.getSessionId?.();
			currentAgentSessionId = typeof id === "string" && id.length > 0 ? id : undefined;
		} catch {
			currentAgentSessionId = undefined;
		}
	}

	function withSessionRef(params: Record<string, unknown>): Record<string, unknown> {
		if (currentAgentSessionPath) {
			return { ...params, agent_session_path: currentAgentSessionPath };
		}
		if (currentAgentSessionId) {
			return { ...params, agent_session_id: currentAgentSessionId };
		}
		return params;
	}

	function sessionRefKey(): string | undefined {
		if (currentAgentSessionPath) {
			return `path:${currentAgentSessionPath}`;
		}
		if (currentAgentSessionId) {
			return `id:${currentAgentSessionId}`;
		}
		return undefined;
	}

	function sendState(state: AgentState, message: string | undefined, seq: number): Promise<boolean> {
		return sendRequest({
			id: `${source}:subagent:${now()}:${Math.random().toString(36).slice(2)}`,
			method: "pane.report_agent",
			params: withSessionRef({
				pane_id: paneId,
				source,
				agent: "pi",
				state,
				message,
				seq,
			}),
		});
	}

	function sendSessionReport(sessionStartSource: string | undefined, seq: number): Promise<boolean> {
		return sendRequest({
			id: `${source}:subagent:session:${now()}:${Math.random().toString(36).slice(2)}`,
			method: "pane.report_agent_session",
			params: withSessionRef({
				pane_id: paneId,
				source,
				agent: "pi",
				seq,
				session_start_source: sessionStartSource,
			}),
		});
	}

	function ensureDrain(): void {
		if (drainPromise) {
			return;
		}
		drainPromise = drainReportQueue().finally(() => {
			drainPromise = undefined;
			if (queuedSession || queuedState) {
				ensureDrain();
			}
		});
	}

	function pendingSourceForKey(key: string): string | undefined {
		return pendingSessionStartKey === key ? pendingSessionStartSource : undefined;
	}

	async function drainReportQueue(): Promise<void> {
		while (queuedSession || queuedState) {
			// Retry a failed session report ahead of the next state report. The
			// state's seq is bumped when the session report is dequeued below, so
			// herdr does not ignore it as stale.
			if (!queuedSession && queuedState) {
				const key = sessionRefKey();
				if (key && key !== lastReportedSessionKey) {
					queuedSession = { key, sessionStartSource: pendingSourceForKey(key), seq: nextReportSeq() };
				}
			}
			if (queuedSession) {
				const nextSession = queuedSession;
				queuedSession = undefined;
				// Mark in-flight optimistically so concurrent events do not queue a
				// duplicate session report; restore on failure so the next event retries.
				const previousKey = lastReportedSessionKey;
				lastReportedSessionKey = nextSession.key;
				// Keep any waiting state report above the session report we send now.
				if (queuedState) {
					queuedState.seq = nextReportSeq();
				}
				const delivered = await sendSessionReport(nextSession.sessionStartSource, nextSession.seq);
				if (delivered === false) {
					lastReportedSessionKey = previousKey;
				} else if (nextSession.key === pendingSessionStartKey) {
					pendingSessionStartKey = undefined;
					pendingSessionStartSource = undefined;
				}
				// A newer session report queued during the send goes next, and after a
				// successful send re-evaluate so a queued session always precedes its
				// state. After a failure with no newer session, fall through and send a
				// waiting state once instead of retrying in a tight loop.
				if (queuedSession || delivered !== false) {
					continue;
				}
			}
			if (queuedState) {
				const nextState = queuedState;
				queuedState = undefined;
				await sendState(nextState.state, nextState.message, nextState.seq);
			}
		}
	}

	function queueState(state: AgentState, message?: string): void {
		queuedState = { state, message, seq: nextReportSeq() };
		ensureDrain();
	}

	// Returns true when a session report was queued. The key is marked in-flight
	// during the send and rolled back on failure so the next event retries; the
	// session start source is retained for retries of the same session key.
	function queueSessionReport(sessionStartSource?: string, force = false): boolean {
		const key = sessionRefKey();
		if (!key) {
			return false;
		}
		if (!force && key === lastReportedSessionKey) {
			return false;
		}
		if (!force && queuedSession?.key === key) {
			return true;
		}
		if (sessionStartSource !== undefined || key !== pendingSessionStartKey) {
			pendingSessionStartKey = key;
			pendingSessionStartSource = sessionStartSource;
		}
		queuedSession = { key, sessionStartSource: sessionStartSource ?? pendingSourceForKey(key), seq: nextReportSeq() };
		ensureDrain();
		return true;
	}

	function hasActiveSubagents(): boolean {
		if (activeRuns.size > 0) return true;
		for (const children of activeChildren.values()) {
			if (children.size > 0) return true;
		}
		return false;
	}

	function cancelIdleDebounce(): void {
		if (idleDebounceTimer) {
			clearTimeout(idleDebounceTimer);
			idleDebounceTimer = undefined;
		}
	}

	function desiredState(): { state: AgentState; message?: string } {
		if (blockedCount > 0) {
			return { state: "blocked", message: blockedMessage };
		}
		if (rootActive || hasActiveSubagents()) {
			return { state: "working", message: undefined };
		}
		return { state: "idle", message: undefined };
	}

	function publishState(force = false): void {
		if (!rootSession) return;
		const next = desiredState();
		if (next.state !== "idle") {
			cancelIdleDebounce();
		}
		if (!force && next.state === lastState && next.message === lastMessage) {
			return;
		}
		lastState = next.state;
		lastMessage = next.message;
		queueState(next.state, next.message);
	}

	function scheduleIdleIfDone(): void {
		if (!rootSession || rootActive || blockedCount > 0 || hasActiveSubagents()) {
			return;
		}
		cancelIdleDebounce();
		idleDebounceTimer = setTimeout(() => {
			idleDebounceTimer = undefined;
			if (rootSession && !rootActive && blockedCount === 0 && !hasActiveSubagents()) {
				publishState();
			}
		}, idleDebounceMs);
		idleDebounceTimer.unref?.();
	}

	function removeRun(runId: string): void {
		activeRuns.delete(runId);
		activeChildren.delete(runId);
	}

	function blocked(data: { active?: boolean; label?: string } | undefined): void {
		if (!rootSession) return;
		if (!data?.active) {
			blockedCount = Math.max(0, blockedCount - 1);
			if (blockedCount === 0) {
				blockedMessage = undefined;
			}
			publishState();
			return;
		}

		blockedCount += 1;
		blockedMessage = data.label;
		publishState();
	}

	function asyncStarted(data: { id?: unknown; runId?: unknown } | undefined): void {
		if (!rootSession) return;
		const runId = typeof data?.id === "string" ? data.id : typeof data?.runId === "string" ? data.runId : undefined;
		if (!runId) return;
		activeRuns.add(runId);
		publishState();
	}

	function asyncComplete(data: { runId?: unknown; id?: unknown } | undefined): void {
		if (!rootSession) return;
		const runId = typeof data?.runId === "string" ? data.runId : typeof data?.id === "string" ? data.id : undefined;
		if (runId) {
			removeRun(runId);
		}
		if (!hasActiveSubagents()) {
			scheduleIdleIfDone();
		}
	}

	function childStatus(data: { runId?: unknown; childId?: unknown; status?: unknown } | undefined): void {
		if (!rootSession) return;
		const runId = typeof data?.runId === "string" ? data.runId : undefined;
		const childId = typeof data?.childId === "string" ? data.childId : undefined;
		const status = data?.status;
		if (!runId || !childId) return;

		if (status === "started") {
			let set = activeChildren.get(runId);
			if (!set) {
				set = new Set<string>();
				activeChildren.set(runId, set);
			}
			set.add(childId);
			publishState();
		} else if (status === "stopped") {
			const set = activeChildren.get(runId);
			if (set) {
				set.delete(childId);
				if (set.size === 0) {
					activeChildren.delete(runId);
				}
			}
			if (!hasActiveSubagents()) {
				scheduleIdleIfDone();
			}
		}
	}

	function sessionStart(event: { reason?: string } | undefined, ctx: ReporterContext | undefined): void {
		if (ctx?.mode !== "tui") {
			return;
		}
		rootSession = true;
		updateSessionRef(ctx);
		cancelIdleDebounce();
		activeRuns.clear();
		activeChildren.clear();
		blockedCount = 0;
		blockedMessage = undefined;
		rootActive = ctx?.isIdle?.() === false;
		queueSessionReport(event?.reason, true);
		publishState(true);
	}

	function agentStart(ctx: ReporterContext | undefined): void {
		if (!rootSession) return;
		updateSessionRef(ctx);
		const sessionChanged = queueSessionReport();
		rootActive = true;
		publishState(sessionChanged);
	}

	function agentSettled(ctx: ReporterContext | undefined): void {
		if (!rootSession || ctx?.isIdle?.() !== true) {
			return;
		}
		rootActive = false;
		if (hasActiveSubagents()) {
			// Force a fresh working report so herdr stays working even if another
			// handler emitted idle right before us.
			publishState(true);
		} else {
			publishState();
		}
	}

	function sessionShutdown(): void {
		cancelIdleDebounce();
		activeRuns.clear();
		activeChildren.clear();
	}

	async function flush(): Promise<void> {
		while (drainPromise) {
			await drainPromise;
		}
	}

	return {
		sessionStart,
		agentStart,
		agentSettled,
		sessionShutdown,
		blocked,
		asyncStarted,
		asyncComplete,
		childStatus,
		flush,
	};
}

export default function herdrSubagentStateExtension(pi: ExtensionAPI) {
	const socketPath = envString("HERDR_SOCKET_PATH");
	const paneId = envString("HERDR_PANE_ID");
	const enabled = envString("HERDR_ENV") === "1" && !!socketPath && !!paneId;
	if (!enabled) {
		return;
	}

	const endpoint = buildSocketEndpoint(socketPath!);
	const reporter = createHerdrReporter({
		paneId,
		source: HERDR_SOURCE,
		sendRequest: (request) => sendHerdrRequest(endpoint, request),
	});

	// The extension event bus survives /reload, so drop our listeners when the
	// replaced extension instance shuts down.
	const disposers = [
		pi.events.on(HERDR_BLOCKED_EVENT, (data) => reporter.blocked(data as { active?: boolean; label?: string })),
		pi.events.on(ASYNC_STARTED_EVENT, (data) => reporter.asyncStarted(data as { id?: unknown; runId?: unknown })),
		pi.events.on(ASYNC_COMPLETE_EVENT, (data) => reporter.asyncComplete(data as { runId?: unknown; id?: unknown })),
		pi.events.on(CHILD_STATUS_EVENT, (data) =>
			reporter.childStatus(data as { runId?: unknown; childId?: unknown; status?: unknown }),
		),
	];
	pi.on("session_start", (event, ctx) => reporter.sessionStart(event, ctx));
	pi.on("agent_start", (_event, ctx) => reporter.agentStart(ctx));
	pi.on("agent_settled", (_event, ctx) => reporter.agentSettled(ctx));
	pi.on("session_shutdown", () => {
		for (const dispose of disposers) {
			dispose();
		}
		reporter.sessionShutdown();
	});
}
