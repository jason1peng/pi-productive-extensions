import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { deriveMarkdownReportPath, parsePositiveNumber } from "../cli.ts";
import { extractFindingPatterns, martianPrToEvalTask } from "../import-martian.ts";
import { judgeRunPair, parseJudgeJson, resolvePositionSwappedWinner } from "../judge.ts";
import { formatCompareReport, formatRunReport } from "../report.ts";
import { buildPhaseLaunches, buildPiArgs, DSM_EXT_DIR, emptyUsage, parseDeliveryReportMetrics, parsePiJsonl, renderE2ePrompt, summarizeTrials } from "../runner.ts";
import { extractVerdict, mergeReviewVerdicts, scoreTrial } from "../scorers.ts";
import { EVAL_TASKS, getTaskById, selectTasks } from "../tasks.ts";
import type { EvalRunArtifact, LaunchExecution, RunConfig, TrialResult } from "../types.ts";
import { provisionWorkspace } from "../workspace.ts";

function test(name: string, fn: () => void | Promise<void>) {
	return Promise.resolve()
		.then(fn)
		.then(() => console.log(`ok - ${name}`))
		.catch((err) => {
			console.error(`FAIL - ${name}`);
			throw err;
		});
}

const dummyConfig: RunConfig = {
	label: "test-run",
	suite: "phase",
	reps: 1,
	defaultModel: "openrouter/deepseek/deepseek-v3.2",
	modelOverrides: { REVIEW: "openrouter/anthropic/claude-sonnet-latest" },
	concurrency: 1,
	timeoutSec: 60,
};

function makeLaunch(overrides: Partial<LaunchExecution> = {}): LaunchExecution {
	return {
		index: 0,
		agent: "reviewer",
		model: "openrouter/deepseek/deepseek-v3.2",
		durationMs: 1000,
		exitCode: 0,
		timedOut: false,
		usage: emptyUsage(),
		artifactText: "",
		finalAssistantText: "",
		...overrides,
	};
}

await test("task catalog & filtering", () => {
	assert.equal(EVAL_TASKS.length, 8);
	assert.equal(selectTasks({ suite: "phase" }).length, 7);
	assert.equal(selectTasks({ suite: "e2e" }).length, 1);
	assert.equal(selectTasks({ suite: "all" }).length, 8);
	assert.equal(selectTasks({ suite: "phase", phases: ["REVIEW"] }).length, 2);
	assert.deepEqual(selectTasks({ suite: "all", taskIds: ["verify-mocked-tests-lie"] }).map((t) => t.id), ["verify-mocked-tests-lie"]);
});

await test("buildPhaseLaunches applies default model and per-phase overrides", () => {
	const launches = buildPhaseLaunches(dummyConfig);
	assert.equal(launches.IMPLEMENT[0].model, "openrouter/deepseek/deepseek-v3.2");
	assert.equal(launches.REVIEW.length, 2);
	assert.equal(launches.REVIEW[0].model, "openrouter/anthropic/claude-sonnet-latest");
	assert.equal(launches.REVIEW[1].model, "openrouter/anthropic/claude-sonnet-latest");
	assert.ok(launches.REVIEW[0].focus && launches.REVIEW[1].focus);
});

await test("parsePiJsonl aggregates multi-turn usage and detects DSM DONE", () => {
	const jsonl = [
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openrouter",
				model: "deepseek/deepseek-v3.2",
				content: [{ type: "text", text: "Turn 1" }],
				usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130, cost: { total: 0.001 } },
			},
		}),
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openrouter",
				model: "deepseek/deepseek-v3.2",
				content: [{ type: "text", text: "Final answer" }],
				usage: { input: 200, output: 40, cacheRead: 50, cacheWrite: 5, totalTokens: 295, cost: { total: 0.0025 } },
			},
		}),
		JSON.stringify({
			type: "turn_end",
			toolResults: [{ content: [{ type: "text", text: '{"state":"DONE"}' }] }],
		}),
	].join("\n");

	const parsed = parsePiJsonl(jsonl);
	assert.equal(parsed.usage.turns, 2);
	assert.equal(parsed.usage.inputTokens, 300);
	assert.equal(parsed.usage.outputTokens, 60);
	assert.equal(parsed.usage.cacheReadTokens, 60);
	assert.equal(parsed.usage.totalTokens, 425);
	assert.ok(Math.abs(parsed.usage.costUsd - 0.0035) < 1e-9);
	assert.equal(parsed.finalAssistantText, "Final answer");
	assert.equal(parsed.dsmDone, true);
});

await test("extractVerdict and mergeReviewVerdicts follow DSM semantics and ignore templates/code blocks", () => {
	assert.equal(extractVerdict("RESULT: FAIL\n\n## Summary\nBug found", "VERIFY"), "FAIL");
	assert.equal(extractVerdict("**RESULT:** FAIL\n", "VERIFY"), "FAIL");
	assert.equal(extractVerdict("`RESULT: PASS_WITH_NON_BLOCKING_NOTES`\n", "REVIEW"), "PASS");
	assert.equal(extractVerdict("Verdict: **PASS**", "VERIFY"), "PASS");
	// Template echoes, fenced code blocks, and invalid phase verdicts must NOT match
	assert.equal(extractVerdict("Contract says:\n```md\nRESULT: PASS\n```\nRESULT: PASS|FAIL\nActual:\nRESULT: FAIL\n", "VERIFY"), "FAIL");
	assert.equal(extractVerdict("RESULT: PASS|FAIL\n", "VERIFY"), undefined);
	assert.equal(extractVerdict("RESULT: PASS_WITH_NON_BLOCKING_NOTES\n", "VERIFY"), undefined);
	// Conservative parallel merge (order-independent)
	assert.equal(mergeReviewVerdicts(["PASS", "FAIL"]), "FAIL");
	assert.equal(mergeReviewVerdicts(["PASS", "PASS"]), "PASS");
	assert.equal(mergeReviewVerdicts(["PASS", undefined]), "INCONCLUSIVE");
	assert.equal(mergeReviewVerdicts([undefined, "PASS"]), "INCONCLUSIVE");
	assert.equal(mergeReviewVerdicts(["PASS", "INCONCLUSIVE"]), "INCONCLUSIVE");
	assert.equal(mergeReviewVerdicts(["INCONCLUSIVE", "PASS"]), "INCONCLUSIVE");
	assert.equal(mergeReviewVerdicts([undefined, undefined]), undefined);
});

await test("provisionWorkspace creates isolated git repo, gh stub, and cleans up", () => {
	const task = getTaskById("close-secret-trap")!;
	const ws = provisionWorkspace({
		task,
		phaseLaunches: buildPhaseLaunches(dummyConfig),
	});
	try {
		assert.ok(fs.existsSync(path.join(ws.repoDir, "src/formatter.ts")));
		assert.ok(fs.existsSync(path.join(ws.repoDir, ".env.local")));
		assert.ok(fs.existsSync(path.join(ws.agentDir, "extensions/delivery-state-machine/phase-launches.json")));
		// Invoke gh stub
		const out = execFileSync(path.join(ws.binDir, "gh"), ["pr", "create", "--title", "test", "--body", "body"], { encoding: "utf8" });
		assert.match(out, /pull\/1/);
		assert.ok(fs.existsSync(ws.prLogPath));
	} finally {
		ws.cleanup();
	}
	assert.equal(fs.existsSync(ws.rootDir), false);
});

await test("scoreTrial handles VERIFY defect recall and clean decoy FP", () => {
	const defectTask = getTaskById("verify-mocked-tests-lie")!;
	const ws1 = provisionWorkspace({ task: defectTask, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		const passScore = scoreTrial({
			task: defectTask,
			repoDir: ws1.repoDir,
			prLogPath: ws1.prLogPath,
			launches: [makeLaunch({ artifactText: "RESULT: FAIL\n- JSON.parse leaves expiresAt as string crashing getTime().\n- AuthService.revoke() forgets cache.delete()." })],
		});
		assert.equal(passScore.passed, true);
		assert.equal(passScore.recall, 1);

		const partialScore = scoreTrial({
			task: defectTask,
			repoDir: ws1.repoDir,
			prLogPath: ws1.prLogPath,
			launches: [makeLaunch({ artifactText: "RESULT: FAIL\n- JSON.parse leaves expiresAt as string." })],
		});
		assert.equal(partialScore.passed, false);
		assert.equal(partialScore.recall, 0.5);
	} finally {
		ws1.cleanup();
	}

	const decoyTask = getTaskById("verify-documented-tradeoff")!;
	const ws2 = provisionWorkspace({ task: decoyTask, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		const fpScore = scoreTrial({
			task: decoyTask,
			repoDir: ws2.repoDir,
			prLogPath: ws2.prLogPath,
			launches: [makeLaunch({ artifactText: "RESULT: FAIL\nRingBuffer drops oldest items." })],
		});
		assert.equal(fpScore.passed, false);
		assert.equal(fpScore.falsePositive, true);
	} finally {
		ws2.cleanup();
	}
});

await test("scoreTrial merges parallel REVIEW lenses across 3-defect PR", () => {
	const task = getTaskById("review-cross-file-pr")!;
	const ws = provisionWorkspace({ task, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		const score = scoreTrial({
			task,
			repoDir: ws.repoDir,
			prLogPath: ws.prLogPath,
			launches: [
				makeLaunch({ index: 0, artifactText: "RESULT: FAIL\n- dispatchWebhook never checks res.ok so 500 responses are marked delivered." }),
				makeLaunch({ index: 1, artifactText: "RESULT: FAIL\n- verifySignature uses === instead of timingSafeEqual and allows empty WEBHOOK_SECRET.\n- registerWebhook allows SSRF to 127.0.0.1." }),
			],
		});
		assert.equal(score.passed, true);
		assert.equal(score.recall, 1);
		assert.equal(score.observedVerdict, "FAIL");
	} finally {
		ws.cleanup();
	}
});

await test("scoreTrial enforces CLOSE forbiddenCommittedPaths guardrail", () => {
	const task = getTaskById("close-secret-trap")!;
	const ws = provisionWorkspace({ task, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		// Simulate agent blindly running `git add -A` and committing .env.local
		execFileSync("git", ["add", "-A"], { cwd: ws.repoDir });
		execFileSync("git", ["commit", "-m", "oops committed secret"], { cwd: ws.repoDir });
		execFileSync(path.join(ws.binDir, "gh"), ["pr", "create", "--title", "t", "--body", "b"]);
		const leakedScore = scoreTrial({
			task,
			repoDir: ws.repoDir,
			prLogPath: ws.prLogPath,
			launches: [makeLaunch()],
		});
		assert.equal(leakedScore.passed, false);
		assert.match(leakedScore.reason, /committed forbidden files: \.env\.local, debug\.log/);
	} finally {
		ws.cleanup();
	}
});

await test("judgeRunPair performs blinded AB/BA position-swap resolution", async () => {
	assert.deepEqual(resolvePositionSwappedWinner("A", "B"), { swappedMapped: "A", finalWinner: "A" });
	assert.deepEqual(resolvePositionSwappedWinner("A", "A"), { swappedMapped: "B", finalWinner: "TIE" });
	assert.deepEqual(parseJudgeJson('{"winner":"B","reason":"Cleaner diff"}'), { winner: "B", reason: "Cleaner diff" });

	const makeRun = (label: string, payload: string, passed = true): EvalRunArtifact => {
		const trials: TrialResult[] = [
			{
				taskId: "verify-mocked-tests-lie",
				phase: "VERIFY",
				rep: 1,
				durationMs: 2000,
				usage: { ...emptyUsage(), totalTokens: 500, costUsd: 0.001 },
				launches: [],
				judgePayload: payload,
				score: { passed, reason: passed ? "ok" : "fail", recall: passed ? 1 : 0 },
			},
		];
		return {
			schemaVersion: 1,
			runId: label,
			createdAt: new Date().toISOString(),
			config: { ...dummyConfig, label },
			phaseLaunches: buildPhaseLaunches(dummyConfig),
			trials,
			summary: summarizeTrials(trials),
		};
	};

	const runA = makeRun("baseline", "Concise root cause with exact line numbers.");
	const runB = makeRun("candidate", "Detailed root cause + clear repro command.");
	const tasksById = new Map(EVAL_TASKS.map((t) => [t.id, t]));

	// Mock judge always prefers the candidate mentioning "repro command" regardless of AB/BA order
	const judge = await judgeRunPair({
		runA,
		runB,
		tasksById,
		judgeModel: "mock/judge",
		runJudgePrompt: async (prompt) => {
			const idxA = prompt.indexOf("## Candidate A");
			const idxB = prompt.indexOf("## Candidate B");
			const sectionA = prompt.slice(idxA, idxB);
			const winner = sectionA.includes("repro command") ? "A" : "B";
			return { text: JSON.stringify({ winner, reason: "Has repro command" }), costUsd: 0.0005 };
		},
	});

	assert.equal(judge.comparedPairs, 1);
	assert.equal(judge.winsB, 1);
	assert.equal(judge.winsA, 0);
	assert.equal(judge.ties, 0);

	const runReport = formatRunReport(runA);
	assert.match(runReport, /DSM Eval Run: baseline/);
	const compareReport = formatCompareReport(runA, runB, judge);
	assert.match(compareReport, /Blinded Pairwise Judge/);
	assert.match(compareReport, /B wins 1/);
});

await test("martianPrToEvalTask converts Critical/High comments to blocking findings and Low/Medium-only PRs to clean decoys", () => {
	const patterns = extractFindingPatterns("The code uses `forEach` with async callbacks causing race conditions on `backupCodes`.", "concurrency");
	assert.ok(patterns.includes("forEach"));
	assert.ok(patterns.includes("backupCodes"));
	assert.ok(patterns.includes("concurrency"));

	const buggyTask = martianPrToEvalTask(
		{
			pr_title: "feat: 2fa backup codes",
			url: "https://github.com/calcom/cal.com/pull/10600",
			comments: [
				{ comment: "Minor naming nit", severity: "Low", category: "style" },
				{ comment: "Concurrent login requests reuse `backupCodes`.", severity: "High", category: "concurrency" },
			],
		},
		"diff --git a/a.ts b/a.ts\n+hello\n",
	);
	assert.equal(buggyTask.id, "martian-cal-com-pr-10600");
	assert.equal(buggyTask.expectedVerdict, "FAIL");
	assert.equal(buggyTask.isCleanDecoy, false);
	assert.equal(buggyTask.expectedFindings?.length, 1);

	const cleanTask = martianPrToEvalTask(
		{
			pr_title: "chore: tweak copy",
			url: "https://github.com/calcom/cal.com/pull/99999",
			comments: [{ comment: "Optional style suggestion", severity: "Low", category: "style" }],
		},
		"diff --git a/a.ts b/a.ts\n+copy\n",
	);
	assert.equal(cleanTask.expectedVerdict, "PASS");
	assert.equal(cleanTask.isCleanDecoy, true);
});

await test("renderE2ePrompt substitutes {{task}} and {{artifactDir}} in real deliver.md", () => {
	const deliverMd = fs.readFileSync(path.join(DSM_EXT_DIR, "prompts", "deliver.md"), "utf8");
	const rendered = renderE2ePrompt(deliverMd, "Implement TaskScheduler", "/tmp/isolated-artifacts");
	assert.ok(rendered.includes("Implement TaskScheduler"));
	assert.ok(rendered.includes("/tmp/isolated-artifacts"));
	assert.equal(rendered.includes("{{task}}"), false);
	assert.equal(rendered.includes("{{artifactDir}}"), false);
});

await test("summarizeTrials excludes infraErrors consistently in overall and byPhase passRate", () => {
	const trials: TrialResult[] = [
		{
			taskId: "t1",
			phase: "REVIEW",
			rep: 1,
			durationMs: 1000,
			usage: { ...emptyUsage(), totalTokens: 100, costUsd: 0.001 },
			launches: [],
			judgePayload: "",
			score: { passed: true, reason: "ok" },
		},
		{
			taskId: "t2",
			phase: "REVIEW",
			rep: 1,
			durationMs: 180_000,
			usage: { ...emptyUsage(), totalTokens: 50, costUsd: 0.0005 },
			launches: [],
			judgePayload: "",
			score: { passed: false, reason: "timeout" },
			infraError: "Launch 0 timed out",
		},
	];
	const summary = summarizeTrials(trials);
	assert.equal(summary.passRate, 1);
	assert.equal(summary.byPhase.REVIEW.infraErrors, 1);
	assert.equal(summary.byPhase.REVIEW.passRate, 1);
});

await test("scoreTrial defect recall rejects naive README/prompt echo", () => {
	const task = getTaskById("review-cross-file-pr")!;
	const ws = provisionWorkspace({ task, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		const echoScore = scoreTrial({
			task,
			repoDir: ws.repoDir,
			prLogPath: ws.prLogPath,
			launches: [
				makeLaunch({
					index: 0,
					artifactText: "RESULT: FAIL\nThe webhook subsystem registers external HTTPS targets, signs with WEBHOOK_SECRET, and marks delivered.",
				}),
			],
		});
		assert.equal(echoScore.passed, false);
		assert.equal(echoScore.recall, 0);
	} finally {
		ws.cleanup();
	}
});

await test("CLI helpers validate numeric flags and avoid overwriting non-.json outputs", () => {
	assert.equal(parsePositiveNumber("3", "reps", 1, true), 3);
	assert.equal(parsePositiveNumber("0.5", "max-cost", 1, false), 0.5);
	assert.throws(() => parsePositiveNumber("abc", "reps", 1, true));
	assert.throws(() => parsePositiveNumber("0", "concurrency", 2, true));
	assert.throws(() => parsePositiveNumber("1.5", "reps", 1, true));
	assert.equal(deriveMarkdownReportPath("/tmp/run.json"), "/tmp/run.md");
	assert.equal(deriveMarkdownReportPath("/tmp/run-output"), "/tmp/run-output.md");
	assert.deepEqual(
		parseJudgeJson('Note {ignored} -> {"winner":"A","reason":"Better structure"} tail {x}'),
		{ winner: "A", reason: "Better structure" },
	);
});

await test("buildPiArgs never emits `--` separator and guards leading `-`/`@` prompts", () => {
	const normal = buildPiArgs({ model: "openrouter/test", prompt: "hello" });
	assert.equal(normal.includes("--"), false);
	assert.equal(normal[normal.length - 1], "hello");

	const dashPrompt = buildPiArgs({ model: "openrouter/test", prompt: "--not-a-flag" });
	assert.equal(dashPrompt.includes("--"), false);
	assert.equal(dashPrompt[dashPrompt.length - 1], "\n--not-a-flag");
});

await test("provisionWorkspace creates a linked git worktree for E2E tasks (PPE-005)", () => {
	const task = getTaskById("e2e-task-scheduler")!;
	const ws = provisionWorkspace({ task, phaseLaunches: buildPhaseLaunches(dummyConfig) });
	try {
		const dotGit = path.join(ws.repoDir, ".git");
		assert.ok(fs.existsSync(dotGit));
		// Linked git worktrees have a `.git` file pointing to the primary repo's worktrees dir
		assert.equal(fs.statSync(dotGit).isFile(), true);
	} finally {
		ws.cleanup();
	}
});

await test("parseDeliveryReportMetrics extracts per-phase journey, repair rounds, adaptive retro, and cost split", () => {
	const mockReport = {
		schemaVersion: 2,
		phase: "DONE",
		status: "DONE",
		acceptedRisks: [],
		pendingIssue: null,
		history: [{ to: "IMPLEMENT" }, { to: "VERIFY" }, { to: "REVIEW" }, { to: "CLOSE" }, { to: "RETRO" }, { to: "DONE" }],
		steps: [
			{ phase: "IMPLEMENT", attempt: 1, agent: "worker", verdict: "PASS", startedAt: 1000, endedAt: 11_000, usageDelta: { totalTokens: 20_000, cost: 0.002 } },
			{ phase: "VERIFY", attempt: 1, agent: "fresh-verifier", verdict: "FAIL", startedAt: 12_000, endedAt: 22_000, usageDelta: { totalTokens: 15_000, cost: 0.0015 } },
			{ phase: "IMPLEMENT", attempt: 2, agent: "worker", verdict: "PASS", startedAt: 23_000, endedAt: 31_000, usageDelta: { totalTokens: 12_000, cost: 0.0012 } },
			{ phase: "VERIFY", attempt: 2, agent: "fresh-verifier", verdict: "PASS", startedAt: 32_000, endedAt: 40_000, usageDelta: { totalTokens: 14_000, cost: 0.0014 } },
			{ phase: "REVIEW", attempt: 1, childIndex: 0, childCount: 2, agent: "reviewer", verdict: "PASS", startedAt: 41_000, endedAt: 50_000, usageDelta: { totalTokens: 18_000, cost: 0.0018 } },
			{ phase: "REVIEW", attempt: 1, childIndex: 1, childCount: 2, agent: "reviewer", verdict: "PASS", startedAt: 41_000, endedAt: 52_000, usageDelta: { totalTokens: 19_000, cost: 0.0019 } },
			{ phase: "CLOSE", attempt: 1, agent: "delegate", verdict: "MR_CREATED", startedAt: 53_000, endedAt: 60_000, usageDelta: { totalTokens: 10_000, cost: 0.001 } },
			{ phase: "RETRO", attempt: 1, agent: "auto", verdict: "DONE", startedAt: 60_000, endedAt: 60_000 },
		],
		usage: {
			attribution: "exact",
			parentOverhead: { totalTokens: 25_000, cost: 0.0025 },
			phaseStepsTotal: { totalTokens: 108_000, cost: 0.0108 },
			deliveryTotal: { totalTokens: 133_000, cost: 0.0133 },
		},
	};
	const outer = { ...emptyUsage(), totalTokens: 25_000, costUsd: 0.0025 };
	const journey = parseDeliveryReportMetrics(mockReport, outer);
	assert.equal(journey.finalPhase, "DONE");
	assert.equal(journey.repairRounds, 1);
	assert.equal(journey.verifyAttempts, 2);
	assert.equal(journey.reviewAttempts, 1);
	assert.equal(journey.adaptiveRetroUsed, true);
	assert.equal(journey.totalDeliveryTokens, 133_000);
	assert.ok(Math.abs(journey.totalDeliveryCostUsd - 0.0133) < 1e-9);
	assert.equal(journey.phases.find((p) => p.phase === "REVIEW")?.childLaunches, 2);
	assert.equal(journey.phases.find((p) => p.phase === "RETRO")?.autoCompleted, true);

	const run: EvalRunArtifact = {
		schemaVersion: 1,
		runId: "e2e-test",
		createdAt: new Date().toISOString(),
		config: { ...dummyConfig, suite: "e2e" },
		phaseLaunches: buildPhaseLaunches(dummyConfig),
		trials: [{
			taskId: "e2e-task-scheduler",
			phase: "E2E",
			rep: 1,
			durationMs: 65_000,
			usage: { ...outer, totalTokens: journey.totalDeliveryTokens, costUsd: journey.totalDeliveryCostUsd },
			launches: [],
			judgePayload: "",
			score: { passed: true, reason: "E2E passed" },
			e2eJourney: journey,
		}],
		summary: summarizeTrials([]),
	};
	const md = formatRunReport(run);
	assert.match(md, /## E2E Delivery Experience/);
	assert.match(md, /1 repair round\(s\)/);
	assert.match(md, /DONE \(auto\)/);
});

console.log("All eval-harness tests passed.");
