import assert from "node:assert/strict";
import {
	createHerdrReporter,
	HERDR_SOURCE,
	type HerdrRequest,
	type ReporterContext,
} from "../index.ts";

async function runTest(name: string, fn: () => void | Promise<void>) {
	try {
		await fn();
		console.log(`PASS ${name}`);
	} catch (error) {
		console.error(`FAIL ${name}`);
		throw error;
	}
}

const PANE_ID = "wG:p8";
const SESSION_A = "/tmp/pi-agent/sessions/a.jsonl";
const SESSION_B = "/tmp/pi-agent/sessions/b.jsonl";

function makeContext(file: string | undefined, options: { idle?: boolean; mode?: string; sessionId?: string } = {}): ReporterContext {
	return {
		mode: options.mode ?? "tui",
		isIdle: () => options.idle ?? true,
		sessionManager: {
			getSessionFile: () => file,
			getSessionId: () => options.sessionId,
		},
	};
}

function makeReporter(options: { now?: () => number; idleDebounceMs?: number } = {}) {
	const requests: HerdrRequest[] = [];
	const reporter = createHerdrReporter({
		paneId: PANE_ID,
		source: HERDR_SOURCE,
		sendRequest: async (request) => {
			requests.push(request);
			return true;
		},
		now: options.now,
		idleDebounceMs: options.idleDebounceMs,
	});
	return { reporter, requests };
}

function methods(requests: HerdrRequest[]): string[] {
	return requests.map((request) => request.method);
}

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

await runTest("session_start reports session before state with monotonic wall-clock seq", async () => {
	let clock = 1000;
	const { reporter, requests } = makeReporter({ now: () => clock });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A));
	await reporter.flush();

	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	const session = requests[0]!;
	assert.deepEqual(session.params, {
		pane_id: PANE_ID,
		source: HERDR_SOURCE,
		agent: "pi",
		seq: 1_500_001,
		session_start_source: "startup",
		agent_session_path: SESSION_A,
	});
	const state = requests[1]!;
	assert.equal(state.params.state, "idle");
	assert.equal(state.params.agent_session_path, SESSION_A);
	assert.equal(state.params.seq, 1_500_002);
	assert.ok(Number(session.params.seq) >= clock * 1000 + 500_000);

	// Same clock tick still yields a strictly higher seq; advancing the clock
	// makes the next seq track wall time again.
	clock = 1000;
	reporter.sessionStart({ reason: "reload" }, makeContext(SESSION_A));
	await reporter.flush();
	clock = 2000;
	reporter.agentStart(makeContext(SESSION_A));
	await reporter.flush();
	const seqs = requests.map((request) => Number(request.params.seq));
	for (let i = 1; i < seqs.length; i++) {
		assert.ok(seqs[i]! > seqs[i - 1]!, `seq ${seqs[i]} should exceed ${seqs[i - 1]}`);
	}
	assert.ok(seqs.at(-1)! >= 2000 * 1000 + 500_000);
});

await runTest("session switch reports the new session before the state report", async () => {
	let clock = 1000;
	const { reporter, requests } = makeReporter({ now: () => clock });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A));
	await reporter.flush();
	requests.length = 0;

	clock = 3000;
	reporter.sessionStart({ reason: "new" }, makeContext(SESSION_B));
	await reporter.flush();

	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	assert.equal(requests[0]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[0]!.params.session_start_source, "new");
	assert.equal(requests[1]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[1]!.params.state, "idle");
	assert.ok(Number(requests[0]!.params.seq) > 1_500_002);
	assert.ok(Number(requests[1]!.params.seq) > Number(requests[0]!.params.seq));
});

await runTest("agent_start only reports a session change when the session ref changed", async () => {
	let clock = 1000;
	const { reporter, requests } = makeReporter({ now: () => clock });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A));
	await reporter.flush();
	requests.length = 0;

	clock = 2000;
	reporter.agentStart(makeContext(SESSION_A));
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent"]);
	assert.equal(requests[0]!.params.state, "working");
	assert.equal(requests[0]!.params.agent_session_path, SESSION_A);

	// Simulate a session ref change picked up mid-turn without session_start.
	requests.length = 0;
	reportSettled(reporter);
	await reporter.flush();
	requests.length = 0;

	clock = 4000;
	reporter.agentStart(makeContext(SESSION_B));
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	assert.equal(requests[0]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[0]!.params.session_start_source, undefined);
	assert.equal(requests[1]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[1]!.params.state, "working");
});

function reportSettled(reporter: ReturnType<typeof createHerdrReporter>) {
	reporter.agentSettled(makeContext(SESSION_A, { idle: true }));
}

await runTest("session_start outside tui mode registers no state", async () => {
	const { reporter, requests } = makeReporter();
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { mode: "rpc" }));
	await reporter.flush();
	assert.equal(requests.length, 0);

	reporter.agentStart(makeContext(SESSION_A));
	await reporter.flush();
	assert.equal(requests.length, 0);
});

await runTest("blocked overrides working and restores it when cleared", async () => {
	let clock = 1000;
	const { reporter, requests } = makeReporter({ now: () => clock });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	requests.length = 0;

	clock = 2000;
	reporter.agentStart(makeContext(SESSION_A));
	reporter.blocked({ active: true, label: "approval" });
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent", "pane.report_agent"]);
	assert.equal(requests[0]!.params.state, "working");
	assert.equal(requests[1]!.params.state, "blocked");
	assert.equal(requests[1]!.params.message, "approval");

	requests.length = 0;
	reporter.blocked({ active: true, label: "second" });
	reporter.blocked({ active: false });
	await reporter.flush();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.params.state, "blocked");
	assert.equal(requests[0]!.params.message, "second");

	requests.length = 0;
	reporter.blocked({ active: false });
	await reporter.flush();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.params.state, "working");
});

await runTest("async subagent keeps working after root settles and idle debounces", async () => {
	let clock = 1000;
	const { reporter, requests } = makeReporter({ now: () => clock, idleDebounceMs: 10 });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	requests.length = 0;

	clock = 2000;
	reporter.asyncStarted({ id: "run1" });
	reporter.agentStart(makeContext(SESSION_A));
	reporter.agentSettled(makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	assert.ok(requests.some((request) => request.params.state === "working"));
	assert.ok(!requests.some((request) => request.params.state === "idle"));

	requests.length = 0;
	reporter.asyncComplete({ runId: "run1" });
	await sleep(30);
	await reporter.flush();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.params.state, "idle");
});

await runTest("child status tracks children per run before going idle", async () => {
	const { reporter, requests } = makeReporter({ idleDebounceMs: 10 });
	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	requests.length = 0;

	reporter.childStatus({ runId: "r1", childId: "c1", status: "started" });
	reporter.childStatus({ runId: "r1", childId: "c2", status: "started" });
	await reporter.flush();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.params.state, "working");

	requests.length = 0;
	reporter.childStatus({ runId: "r1", childId: "c1", status: "stopped" });
	await sleep(30);
	await reporter.flush();
	assert.equal(requests.length, 0);

	reporter.childStatus({ runId: "r1", childId: "c2", status: "stopped" });
	await sleep(30);
	await reporter.flush();
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.params.state, "idle");
});

await runTest("session report falls back to agent_session_id when no path exists", async () => {
	const { reporter, requests } = makeReporter();
	reporter.sessionStart({ reason: "startup" }, makeContext(undefined, { sessionId: "sess-123" }));
	await reporter.flush();

	assert.equal(requests[0]!.method, "pane.report_agent_session");
	assert.equal(requests[0]!.params.agent_session_id, "sess-123");
	assert.equal("agent_session_path" in requests[0]!.params, false);
	assert.equal(requests[1]!.params.agent_session_id, "sess-123");
});

await runTest("slow session send keeps session ahead of queued states and coalesces latest state", async () => {
	let releaseSession: (() => void) | undefined;
	const requests: HerdrRequest[] = [];
	const reporter = createHerdrReporter({
		paneId: PANE_ID,
		source: HERDR_SOURCE,
		now: () => 1000,
		sendRequest: (request) => {
			if (request.method === "pane.report_agent_session") {
				return new Promise<boolean>((resolve) => {
					releaseSession = () => {
						requests.push(request);
						resolve(true);
					};
				});
			}
			requests.push(request);
			return Promise.resolve(true);
		},
	});

	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	// The session report is now in flight; queue two state changes behind it.
	reporter.agentStart(makeContext(SESSION_A));
	reporter.blocked({ active: true, label: "approval" });
	assert.equal(requests.length, 0);

	releaseSession!();
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	assert.equal(requests[0]!.params.agent_session_path, SESSION_A);
	assert.equal(requests[1]!.params.state, "blocked");
	assert.equal(requests[1]!.params.message, "approval");
});

await runTest("failed session report is retried before the next state report", async () => {
	let sessionDelivered = false;
	const requests: HerdrRequest[] = [];
	const reporter = createHerdrReporter({
		paneId: PANE_ID,
		source: HERDR_SOURCE,
		now: () => 1000,
		sendRequest: async (request) => {
			if (request.method === "pane.report_agent_session" && !sessionDelivered) {
				return false;
			}
			requests.push(request);
			return true;
		},
	});

	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	// Session send failed, so only the idle state went out.
	assert.deepEqual(methods(requests), ["pane.report_agent"]);
	assert.equal(requests[0]!.params.state, "idle");

	requests.length = 0;
	sessionDelivered = true;
	reporter.agentStart(makeContext(SESSION_A));
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	assert.equal(requests[0]!.params.agent_session_path, SESSION_A);
	assert.equal(requests[0]!.params.session_start_source, "startup");
	assert.equal(requests[1]!.params.state, "working");

	// Once delivered, later turns do not repeat the session report.
	requests.length = 0;
	reporter.agentSettled(makeContext(SESSION_A, { idle: true }));
	reporter.agentStart(makeContext(SESSION_A));
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent", "pane.report_agent"]);
});

await runTest("retried session report keeps the following state report above its seq", async () => {
	let sessionDelivered = false;
	const requests: HerdrRequest[] = [];
	const reporter = createHerdrReporter({
		paneId: PANE_ID,
		source: HERDR_SOURCE,
		now: () => 1000,
		sendRequest: async (request) => {
			if (request.method === "pane.report_agent_session" && !sessionDelivered) {
				return false;
			}
			requests.push(request);
			return true;
		},
	});

	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	await reporter.flush();
	// Session send failed, so only the idle state went out.
	assert.deepEqual(methods(requests), ["pane.report_agent"]);
	requests.length = 0;

	// A state-only event (no session ref change) triggers the synthesized retry.
	sessionDelivered = true;
	reporter.asyncStarted({ id: "run1" });
	await reporter.flush();
	assert.deepEqual(methods(requests), ["pane.report_agent_session", "pane.report_agent"]);
	const session = requests[0]!;
	const state = requests[1]!;
	assert.equal(session.params.session_start_source, "startup");
	assert.equal(state.params.state, "working");
	assert.ok(
		Number(state.params.seq) > Number(session.params.seq),
		`state seq ${state.params.seq} must exceed retried session seq ${session.params.seq}`,
	);
});

await runTest("session queued during an in-flight session send is not overtaken by a state", async () => {
	let releaseFirstSession: (() => void) | undefined;
	let sessionSends = 0;
	const requests: HerdrRequest[] = [];
	const reporter = createHerdrReporter({
		paneId: PANE_ID,
		source: HERDR_SOURCE,
		now: () => 1000,
		sendRequest: (request) => {
			if (request.method === "pane.report_agent_session") {
				sessionSends += 1;
				if (sessionSends === 1) {
					return new Promise<boolean>((resolve) => {
						releaseFirstSession = () => {
							requests.push(request);
							resolve(true);
						};
					});
				}
			}
			requests.push(request);
			return Promise.resolve(true);
		},
	});

	reporter.sessionStart({ reason: "startup" }, makeContext(SESSION_A, { idle: true }));
	// A second session switch arrives while the first session report is in flight.
	reporter.sessionStart({ reason: "new" }, makeContext(SESSION_B, { idle: true }));
	assert.equal(requests.length, 0);

	releaseFirstSession!();
	await reporter.flush();

	assert.deepEqual(methods(requests), [
		"pane.report_agent_session",
		"pane.report_agent_session",
		"pane.report_agent",
	]);
	assert.equal(requests[0]!.params.agent_session_path, SESSION_A);
	assert.equal(requests[1]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[1]!.params.session_start_source, "new");
	assert.equal(requests[2]!.params.agent_session_path, SESSION_B);
	assert.equal(requests[2]!.params.state, "idle");
	const seqs = requests.map((request) => Number(request.params.seq));
	for (let i = 1; i < seqs.length; i++) {
		assert.ok(seqs[i]! > seqs[i - 1]!, `seq ${seqs[i]} should exceed ${seqs[i - 1]}`);
	}
	// The state referencing session B must not precede session B's report.
	assert.ok(requests.indexOf(requests[2]!) > requests.indexOf(requests[1]!));
});

await runTest("session_shutdown unsubscribes herdr event listeners on the shared bus", async () => {
	const previousEnv = {
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
		HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
	};
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = PANE_ID;
	process.env.HERDR_SOCKET_PATH = "/tmp/herdr-test.sock";
	const disposed: string[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const fakePi = {
		events: {
			on: (channel: string, _handler: (data: unknown) => void) => {
				return () => {
					disposed.push(channel);
				};
			},
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
			handlers.set(event, handler);
			return () => {};
		},
	};
	try {
		const extension = (await import("../index.ts")).default;
		extension(fakePi as never);
		assert.deepEqual([...handlers.keys()].sort(), ["agent_settled", "agent_start", "session_shutdown", "session_start"]);
		handlers.get("session_shutdown")!({ type: "session_shutdown" }, {});
		assert.deepEqual(disposed.sort(), [
			"herdr:blocked",
			"subagent:async-complete",
			"subagent:async-started",
			"subagent:child-status",
		]);
	} finally {
		for (const [key, value] of Object.entries(previousEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
});
