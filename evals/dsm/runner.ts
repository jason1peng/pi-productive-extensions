import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	materializePhaseConfigs,
	validatePhaseLaunches,
	type LaunchConfig,
	type PhasePromptContext,
	type RunnablePhase,
	type ThinkingLevel,
} from "../../extensions/delivery-state-machine/phase-config.ts";
import { PHASE_CONTRACTS } from "../../extensions/delivery-state-machine/phase-contract.ts";
import { scoreTrial } from "./scorers.ts";
import type {
	E2eJourneyMetrics,
	E2ePhaseMetric,
	EvalRunArtifact,
	EvalTask,
	LaunchExecution,
	RunConfig,
	RunSummary,
	TelemetryUsage,
	TrialResult,
} from "./types.ts";
import { getGitDiff, provisionWorkspace } from "./workspace.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, "../..");
export const DSM_EXT_DIR = path.join(REPO_ROOT, "extensions", "delivery-state-machine");

export function emptyUsage(): TelemetryUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		costUsd: 0,
		turns: 0,
	};
}

export function sumUsage(items: TelemetryUsage[]): TelemetryUsage {
	const total = emptyUsage();
	for (const u of items) {
		total.inputTokens += u.inputTokens;
		total.outputTokens += u.outputTokens;
		total.cacheReadTokens += u.cacheReadTokens;
		total.cacheWriteTokens += u.cacheWriteTokens;
		total.totalTokens += u.totalTokens;
		total.costUsd += u.costUsd;
		total.turns += u.turns;
		if (!total.model && u.model) total.model = u.model;
		if (!total.provider && u.provider) total.provider = u.provider;
	}
	return total;
}

export interface ParsedPiJsonl {
	usage: TelemetryUsage;
	finalAssistantText: string;
	dsmDone: boolean;
	apiError?: string;
}

/**
 * Parses `pi --mode json` JSONL stdout into aggregated usage, final assistant text,
 * and DSM DONE detection.
 */
export function parsePiJsonl(stdout: string): ParsedPiJsonl {
	const usage = emptyUsage();
	let finalAssistantText = "";
	let dsmDone = false;
	let apiError: string | undefined;

	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("{")) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}

		if (event.type === "message_end" && event.message && typeof event.message === "object") {
			const msg = event.message as Record<string, unknown>;
			if (msg.role === "assistant") {
				usage.turns += 1;
				if (msg.stopReason === "error" && typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
					apiError = msg.errorMessage.trim().slice(0, 300);
				}
				if (typeof msg.model === "string") usage.model = msg.model;
				if (typeof msg.provider === "string") usage.provider = msg.provider;

				const u = msg.usage as Record<string, unknown> | undefined;
				if (u && typeof u === "object") {
					usage.inputTokens += Number(u.input ?? 0) || 0;
					usage.outputTokens += Number(u.output ?? 0) || 0;
					usage.cacheReadTokens += Number(u.cacheRead ?? 0) || 0;
					usage.cacheWriteTokens += Number(u.cacheWrite ?? 0) || 0;
					usage.totalTokens += Number(u.totalTokens ?? 0) || 0;
					const cost = u.cost as Record<string, unknown> | undefined;
					if (cost && typeof cost === "object") {
						usage.costUsd += Number(cost.total ?? 0) || 0;
					}
				}

				if (Array.isArray(msg.content)) {
					const textParts: string[] = [];
					for (const part of msg.content) {
						if (part && typeof part === "object") {
							const p = part as Record<string, unknown>;
							if (p.type === "text" && typeof p.text === "string") {
								textParts.push(p.text);
							}
						}
					}
					if (textParts.length > 0) {
						finalAssistantText = textParts.join("\n").trim();
					}
				}
			}
		}

		// Detect DSM terminal state in tool results or final output
		if (event.type === "turn_end" && Array.isArray(event.toolResults)) {
			for (const tr of event.toolResults) {
				const raw = JSON.stringify(tr);
				if (/\\?"(?:phase|state)\\?"\s*:\s*\\?"DONE\\?"/i.test(raw) || raw.includes("Delivery complete")) {
					dsmDone = true;
				}
			}
		}
	}

	return { usage, finalAssistantText, dsmDone, apiError };
}

function resolvePiBin(): string {
	if (process.env.PI_BIN) return process.env.PI_BIN;
	const localBinDir = path.join(REPO_ROOT, "node_modules", ".bin");
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir || path.resolve(dir) === localBinDir) continue;
		const candidate = path.join(dir, "pi");
		if (fs.existsSync(candidate)) return candidate;
	}
	return "pi";
}

export function buildPiArgs(options: {
	model: string;
	thinking?: ThinkingLevel;
	prompt: string;
	appendSystemPrompt?: string;
	extensions?: string[];
	noTools?: boolean;
}): string[] {
	const args: string[] = [
		"--mode", "json",
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--model", options.model,
	];

	if (options.thinking) {
		args.push("--thinking", options.thinking);
	}
	if (options.noTools) {
		args.push("--no-tools");
	}
	if (options.appendSystemPrompt) {
		args.push("--append-system-prompt", options.appendSystemPrompt);
	}
	for (const ext of options.extensions ?? []) {
		args.push("-e", ext);
	}
	// Pi's CLI parser does not treat `--` as end-of-options; prefix leading `-`/`@` with a newline
	const safePrompt = /^[-@]/.test(options.prompt) ? `\n${options.prompt}` : options.prompt;
	args.push(safePrompt);
	return args;
}

export async function runPiCommand(options: {
	cwd: string;
	agentDir: string;
	binDir?: string;
	extraEnv?: Record<string, string>;
	model: string;
	thinking?: ThinkingLevel;
	prompt: string;
	appendSystemPrompt?: string;
	extensions?: string[];
	noTools?: boolean;
	timeoutMs: number;
}): Promise<{
	exitCode: number;
	timedOut: boolean;
	durationMs: number;
	stdout: string;
	stderr: string;
	parsed: ParsedPiJsonl;
}> {
	const piBin = resolvePiBin();
	const args = buildPiArgs(options);

	// Strip host PI_DELIVERY_* variables so host profile/artifact settings never leak into evals
	const env: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (k.startsWith("PI_DELIVERY_")) continue;
		env[k] = v;
	}
	env.PI_CODING_AGENT_DIR = options.agentDir;
	env.PATH = options.binDir ? `${options.binDir}:${process.env.PATH ?? ""}` : process.env.PATH;
	if (options.extraEnv) {
		Object.assign(env, options.extraEnv);
	}

	const startedAt = Date.now();
	return await new Promise((resolve) => {
		const child = spawn(piBin, args, {
			cwd: options.cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
			killTimer.unref();
		}, options.timeoutMs);

		child.on("close", (code) => {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			const durationMs = Date.now() - startedAt;
			const parsed = parsePiJsonl(stdout);
			resolve({
				exitCode: code ?? (timedOut ? 124 : 1),
				timedOut,
				durationMs,
				stdout,
				stderr,
				parsed,
			});
		});

		child.on("error", (err) => {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			const durationMs = Date.now() - startedAt;
			resolve({
				exitCode: 1,
				timedOut: false,
				durationMs,
				stdout,
				stderr: `${stderr}\n${err.message}`.trim(),
				parsed: { usage: emptyUsage(), finalAssistantText: "", dsmDone: false },
			});
		});
	});
}

export function renderE2ePrompt(deliverTemplate: string, taskPrompt: string, artifactDir: string): string {
	const rendered = deliverTemplate
		.replace(/\{\{\s*task\s*\}\}/g, () => taskPrompt)
		.replace(/\{\{\s*artifactDir\s*\}\}/g, () => artifactDir);
	if (/\{\{\s*(?:task|artifactDir)\s*\}\}/.test(rendered)) {
		throw new Error("E2E deliver prompt still contains unresolved placeholders.");
	}
	return rendered;
}

interface RawUsageTotals {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: number | { total?: number };
}

function readCost(cost: RawUsageTotals["cost"]): number {
	if (typeof cost === "number") return Number.isFinite(cost) ? cost : 0;
	if (cost && typeof cost === "object" && typeof cost.total === "number") return Number.isFinite(cost.total) ? cost.total : 0;
	return 0;
}

/**
 * Parses DSM's `delivery-report.json` (Schema v2) into structured E2E journey metrics
 * covering per-phase timing, child+outer token/cost breakdown, repair rounds, and adaptive retro.
 */
export function parseDeliveryReportMetrics(report: Record<string, unknown>, outerUsage: TelemetryUsage): E2eJourneyMetrics {
	const finalPhase = String(report.phase ?? report.status ?? "UNKNOWN");
	const rawSteps = Array.isArray(report.steps) ? (report.steps as Array<Record<string, unknown>>) : [];
	const acceptedRisks = Array.isArray(report.acceptedRisks) ? report.acceptedRisks : [];
	const history = Array.isArray(report.history) ? (report.history as Array<Record<string, unknown>>) : [];

	const byPhase = new Map<string, {
		attempts: Set<number>;
		childLaunches: number;
		verdicts: string[];
		durationMs: number;
		tokens: number;
		costUsd: number;
		autoCompleted: boolean;
	}>();

	let childTokensSum = 0;
	let childCostSum = 0;
	let adaptiveRetroUsed = false;

	for (const step of rawSteps) {
		const phase = String(step.phase ?? "UNKNOWN");
		const attempt = Number(step.attempt ?? 1) || 1;
		const hasParallelChildren = rawSteps.some(
			(s) => String(s.phase ?? "") === phase && (Number(s.attempt ?? 1) || 1) === attempt && typeof s.childIndex === "number",
		);
		const isAggregate = hasParallelChildren && typeof step.childIndex !== "number";
		const isChild = !isAggregate;
		const isAuto = step.agent === "auto";
		if (phase === "RETRO" && isAuto) adaptiveRetroUsed = true;

		const bucket = byPhase.get(phase) ?? {
			attempts: new Set<number>(),
			childLaunches: 0,
			verdicts: [],
			durationMs: 0,
			tokens: 0,
			costUsd: 0,
			autoCompleted: false,
		};
		bucket.attempts.add(attempt);
		if (isAuto) bucket.autoCompleted = true;
		if (isChild && !isAuto) bucket.childLaunches += 1;
		if (isChild && typeof step.verdict === "string" && step.verdict) {
			bucket.verdicts.push(step.verdict);
		}
		const startedAt = Number(step.startedAt ?? 0);
		const endedAt = Number(step.endedAt ?? 0);
		if (startedAt > 0 && endedAt >= startedAt && isChild) {
			bucket.durationMs += endedAt - startedAt;
		}
		const delta = step.usageDelta as RawUsageTotals | undefined;
		if (delta && typeof delta === "object" && isChild) {
			const tok = Number(delta.totalTokens ?? 0) || 0;
			const cost = readCost(delta.cost);
			bucket.tokens += tok;
			bucket.costUsd += cost;
			childTokensSum += tok;
			childCostSum += cost;
		}
		byPhase.set(phase, bucket);
	}

	const phaseOrder = ["IMPLEMENT", "VERIFY", "REVIEW", "CLOSE", "RETRO"];
	const phases: E2ePhaseMetric[] = [];
	for (const p of [...phaseOrder, ...[...byPhase.keys()].filter((k) => !phaseOrder.includes(k))]) {
		const b = byPhase.get(p);
		if (!b) continue;
		phases.push({
			phase: p,
			attempts: b.attempts.size,
			childLaunches: b.childLaunches,
			verdicts: b.verdicts,
			durationMs: b.durationMs,
			tokens: b.tokens,
			costUsd: b.costUsd,
			...(b.autoCompleted ? { autoCompleted: true } : {}),
		});
	}

	const implAttempts = byPhase.get("IMPLEMENT")?.attempts.size ?? 0;
	const verifyAttempts = byPhase.get("VERIFY")?.attempts.size ?? 0;
	const reviewAttempts = byPhase.get("REVIEW")?.attempts.size ?? 0;
	const repairRounds = Math.max(0, implAttempts - 1);
	const escalatedToDecision =
		finalPhase === "WAITING_DECISION" ||
		Boolean(report.pendingIssue) ||
		history.some((h) => String(h.to ?? h.phase ?? "") === "WAITING_DECISION");

	const usageObj = (report.usage && typeof report.usage === "object" ? report.usage : {}) as Record<string, unknown>;
	const phaseStepsTotal = usageObj.phaseStepsTotal as RawUsageTotals | undefined;
	const parentOverhead = usageObj.parentOverhead as RawUsageTotals | undefined;
	const deliveryTotal = usageObj.deliveryTotal as RawUsageTotals | undefined;

	const childTokens = Number(phaseStepsTotal?.totalTokens ?? childTokensSum) || childTokensSum;
	const childCostUsd = readCost(phaseStepsTotal?.cost) || childCostSum;
	const outerTokens = Number(parentOverhead?.totalTokens ?? outerUsage.totalTokens) || outerUsage.totalTokens;
	const outerCostUsd = readCost(parentOverhead?.cost) || outerUsage.costUsd;
	const totalDeliveryTokens = Number(deliveryTotal?.totalTokens ?? 0) || (outerTokens + childTokens);
	const totalDeliveryCostUsd = readCost(deliveryTotal?.cost) || (outerCostUsd + childCostUsd);

	return {
		finalPhase,
		totalSteps: rawSteps.length,
		repairRounds,
		verifyAttempts,
		reviewAttempts,
		adaptiveRetroUsed,
		acceptedRisksCount: acceptedRisks.length,
		escalatedToDecision,
		usageAttribution: String(usageObj.attribution ?? "unavailable"),
		outerTokens,
		outerCostUsd,
		childTokens,
		childCostUsd,
		totalDeliveryTokens,
		totalDeliveryCostUsd,
		phases,
	};
}

function findFileRecursive(rootDir: string, fileName: string): string | undefined {
	if (!fs.existsSync(rootDir)) return undefined;
	for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
		const full = path.join(rootDir, entry.name);
		if (entry.isFile() && entry.name === fileName) return full;
		if (entry.isDirectory()) {
			const found = findFileRecursive(full, fileName);
			if (found) return found;
		}
	}
	return undefined;
}

function stripFrontmatter(markdown: string): string {
	if (!markdown.startsWith("---\n")) return markdown;
	const end = markdown.indexOf("\n---", 4);
	if (end === -1) return markdown;
	return markdown.slice(end + "\n---".length).trim();
}

function readCandidateFile(promptsDir: string | undefined, relPath: string): string {
	if (promptsDir) {
		const candidate = path.join(promptsDir, relPath);
		if (fs.existsSync(candidate)) return fs.readFileSync(candidate, "utf8");
	}
	return fs.readFileSync(path.join(DSM_EXT_DIR, relPath), "utf8");
}

/**
 * Builds the effective phase launches map from the candidate or bundled `phase-launches.json`
 * (never leaking host `~/.pi/agent` global overrides) plus `--model`, `--model-override`, and `--thinking`.
 */
export function buildPhaseLaunches(config: RunConfig): Record<RunnablePhase, LaunchConfig[]> {
	const rawText = readCandidateFile(config.promptsDir, "phase-launches.json");
	const parsed = JSON.parse(rawText) as { defaultProfile?: string; profiles: Record<string, unknown> };
	const profileName = parsed.defaultProfile ?? "default";
	const base = validatePhaseLaunches(parsed.profiles[profileName], "eval phase-launches.json");
	const phases: RunnablePhase[] = ["IMPLEMENT", "VERIFY", "REVIEW", "CLOSE", "RETRO"];
	const out = {} as Record<RunnablePhase, LaunchConfig[]>;

	for (const phase of phases) {
		const overrideModel = config.modelOverrides[phase] ?? config.defaultModel;
		out[phase] = base[phase].map((launch) => ({
			...launch,
			model: overrideModel,
			...(config.thinking ? { thinking: config.thinking } : {}),
		}));
	}
	return out;
}

function resolvePiSubagentsExtension(): string {
	const candidates = [
		path.join(process.env.HOME ?? "", ".pi", "agent", "npm", "node_modules", "pi-subagents", "index.js"),
		path.join(REPO_ROOT, "node_modules", "pi-subagents", "index.js"),
		path.join(process.env.HOME ?? "", ".pi", "agent", "npm", "node_modules", "pi-subagents", "index.ts"),
		path.join(REPO_ROOT, "node_modules", "pi-subagents", "index.ts"),
	];
	for (const c of candidates) {
		if (fs.existsSync(c)) return c;
	}
	throw new Error("Could not locate pi-subagents extension entry point (index.js / index.ts).");
}

export async function runTrial(options: {
	task: EvalTask;
	rep: number;
	config: RunConfig;
	phaseLaunches: Record<RunnablePhase, LaunchConfig[]>;
}): Promise<TrialResult> {
	const { task, rep, config, phaseLaunches } = options;
	const ws = provisionWorkspace({
		task,
		phaseLaunches,
		promptsDir: config.promptsDir,
	});

	const startedAt = Date.now();
	try {
		if (task.phase === "E2E") {
			const deliverTemplate = stripFrontmatter(readCandidateFile(config.promptsDir, path.join("prompts", "deliver.md")));
			const isolatedArtifactRoot = path.join(ws.rootDir, "delivery-artifacts");
			fs.mkdirSync(isolatedArtifactRoot, { recursive: true });
			const prompt = renderE2ePrompt(deliverTemplate, task.prompt, isolatedArtifactRoot);
			const dsmExt = path.join(DSM_EXT_DIR, "index.ts");
			const subagentsExt = resolvePiSubagentsExtension();

			const res = await runPiCommand({
				cwd: ws.repoDir,
				agentDir: ws.agentDir,
				binDir: ws.binDir,
				extraEnv: { PI_DELIVERY_ARTIFACT_ROOT: isolatedArtifactRoot },
				model: config.defaultModel,
				thinking: config.thinking,
				prompt,
				extensions: [subagentsExt, dsmExt],
				timeoutMs: config.timeoutSec * 1000,
			});

			const reportJsonPath = findFileRecursive(isolatedArtifactRoot, "delivery-report.json");
			let e2eJourney: E2eJourneyMetrics | undefined;
			if (reportJsonPath && fs.existsSync(reportJsonPath)) {
				try {
					const parsedReport = JSON.parse(fs.readFileSync(reportJsonPath, "utf8")) as Record<string, unknown>;
					e2eJourney = parseDeliveryReportMetrics(parsedReport, res.parsed.usage);
				} catch {
					// keep undefined if malformed
				}
			}

			const retroPath = findFileRecursive(isolatedArtifactRoot, "05-retro.md");
			const retroText = retroPath && fs.existsSync(retroPath) ? fs.readFileSync(retroPath, "utf8") : "";
			const adaptiveRetroUsed = e2eJourney?.adaptiveRetroUsed ?? /auto-retro|clean first-pass/i.test(retroText);
			const dsmDone = e2eJourney?.finalPhase === "DONE" || res.parsed.dsmDone;

			const totalUsage: TelemetryUsage = e2eJourney
				? {
					...res.parsed.usage,
					totalTokens: e2eJourney.totalDeliveryTokens,
					costUsd: e2eJourney.totalDeliveryCostUsd,
				}
				: res.parsed.usage;

			const launch: LaunchExecution = {
				index: 0,
				agent: "dsm-orchestrator",
				model: config.defaultModel,
				thinking: config.thinking,
				durationMs: res.durationMs,
				exitCode: res.exitCode,
				timedOut: res.timedOut,
				usage: res.parsed.usage,
				artifactPath: reportJsonPath ?? retroPath,
				artifactText: retroText,
				finalAssistantText: res.parsed.finalAssistantText,
				error: res.exitCode !== 0 ? res.stderr.slice(0, 1000) : res.parsed.apiError,
			};

			const infraError = res.timedOut
				? `Timed out after ${config.timeoutSec}s`
				: res.exitCode !== 0
					? `Pi exited with code ${res.exitCode}`
					: res.parsed.apiError
						? `API error: ${res.parsed.apiError}`
						: undefined;

			const judgePayload = getGitDiff(ws.repoDir, "main") || res.parsed.finalAssistantText;
			const score = infraError
				? { passed: false, reason: infraError }
				: scoreTrial({
					task,
					repoDir: ws.repoDir,
					prLogPath: ws.prLogPath,
					launches: [launch],
					dsmDone,
					adaptiveRetroUsed,
				});

			return {
				taskId: task.id,
				phase: task.phase,
				rep,
				durationMs: Date.now() - startedAt,
				usage: totalUsage,
				launches: [launch],
				judgePayload,
				score,
				e2eJourney,
				infraError,
			};
		}

		// Phase trial: materialize real DSM phase prompts (honoring ws.agentDir overrides)
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		let phaseConfig;
		try {
			process.env.PI_CODING_AGENT_DIR = ws.agentDir;
			phaseConfig = materializePhaseConfigs(phaseLaunches)[task.phase];
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}

		const deliveryDir = path.join(ws.repoDir, ".delivery");
		fs.mkdirSync(deliveryDir, { recursive: true });
		const baseArtifactStem = PHASE_CONTRACTS[task.phase].artifactStem;
		const launches = phaseConfig.launches;

		const launchPromises = launches.map(async (launch, index): Promise<LaunchExecution> => {
			const artifactFileName = launches.length > 1
				? `${baseArtifactStem}-${index + 1}.md`
				: `${baseArtifactStem}.md`;
			const artifactRelPath = path.join(".delivery", artifactFileName);
			const artifactAbsPath = path.join(ws.repoDir, artifactRelPath);

			const ctx: PhasePromptContext = {
				task: task.prompt,
				artifactGuidance: `Write your phase artifact to \`${artifactRelPath}\`.`,
				verifyRound: 1,
				maxRepairRounds: 2,
				pendingIssueInstruction: "",
			};

			const basePrompt = phaseConfig.childPrompt(ctx, launch.agent);
			const focusLine = launch.focus ? `\n\nFocus: ${launch.focus}` : "";
			const fullPrompt = `${basePrompt}${focusLine}`;

			let appendSystemPrompt: string | undefined;
			if (launch.agent === "fresh-verifier") {
				appendSystemPrompt = stripFrontmatter(readCandidateFile(config.promptsDir, path.join("agents", "fresh-verifier.md")));
			}

			const model = launch.model ?? config.defaultModel;
			const res = await runPiCommand({
				cwd: ws.repoDir,
				agentDir: ws.agentDir,
				binDir: ws.binDir,
				model,
				thinking: launch.thinking,
				prompt: fullPrompt,
				appendSystemPrompt,
				timeoutMs: config.timeoutSec * 1000,
			});

			const artifactText = fs.existsSync(artifactAbsPath) ? fs.readFileSync(artifactAbsPath, "utf8") : "";
			return {
				index,
				agent: launch.agent,
				model,
				thinking: launch.thinking,
				focus: launch.focus,
				durationMs: res.durationMs,
				exitCode: res.exitCode,
				timedOut: res.timedOut,
				usage: res.parsed.usage,
				artifactPath: fs.existsSync(artifactAbsPath) ? artifactRelPath : undefined,
				artifactText,
				finalAssistantText: res.parsed.finalAssistantText,
				error: res.exitCode !== 0 ? res.stderr.slice(0, 1000) : res.parsed.apiError,
			};
		});

		const executedLaunches = await Promise.all(launchPromises);
		const totalUsage = sumUsage(executedLaunches.map((l) => l.usage));
		const failedLaunch = executedLaunches.find((l) => l.timedOut || l.exitCode !== 0 || Boolean(l.error));
		const infraError = failedLaunch
			? failedLaunch.timedOut
				? `Launch ${failedLaunch.index} timed out after ${config.timeoutSec}s`
				: failedLaunch.exitCode !== 0
					? `Launch ${failedLaunch.index} exited with code ${failedLaunch.exitCode}`
					: `Launch ${failedLaunch.index} API error: ${failedLaunch.error}`
			: undefined;

		const score = infraError
			? { passed: false, reason: infraError }
			: scoreTrial({
				task,
				repoDir: ws.repoDir,
				prLogPath: ws.prLogPath,
				launches: executedLaunches,
			});

		const judgePayload = task.phase === "IMPLEMENT"
			? getGitDiff(ws.repoDir, "main")
			: executedLaunches
				.map((l, idx) => (executedLaunches.length > 1 ? `### Reviewer ${idx + 1}${l.focus ? ` (${l.focus})` : ""}\n${l.artifactText || l.finalAssistantText}` : l.artifactText || l.finalAssistantText))
				.join("\n\n");

		return {
			taskId: task.id,
			phase: task.phase,
			rep,
			durationMs: Date.now() - startedAt,
			usage: totalUsage,
			launches: executedLaunches,
			judgePayload,
			score,
			infraError,
		};
	} finally {
		ws.cleanup();
	}
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx];
}

export function summarizeTrials(trials: TrialResult[]): RunSummary {
	const totalTrials = trials.length;
	const infraErrors = trials.filter((t) => Boolean(t.infraError)).length;
	const scored = trials.filter((t) => !t.infraError);
	const passedTrials = scored.filter((t) => t.score.passed).length;

	const defectTrials = scored.filter((t) => typeof t.score.recall === "number");
	const meanRecall = defectTrials.length > 0
		? defectTrials.reduce((acc, t) => acc + (t.score.recall ?? 0), 0) / defectTrials.length
		: null;

	const decoyTrials = scored.filter((t) => t.score.falsePositive !== undefined && t.score.expectedVerdict !== undefined && t.score.recall === undefined);
	const falsePositives = decoyTrials.filter((t) => t.score.falsePositive === true).length;
	const falsePositiveRate = decoyTrials.length > 0 ? falsePositives / decoyTrials.length : null;

	const durations = scored.map((t) => t.durationMs);
	const totalTokens = trials.reduce((acc, t) => acc + t.usage.totalTokens, 0);
	const totalCostUsd = trials.reduce((acc, t) => acc + t.usage.costUsd, 0);

	const byPhase: RunSummary["byPhase"] = {};
	for (const trial of trials) {
		const bucket = (byPhase[trial.phase] ??= {
			trials: 0,
			infraErrors: 0,
			passed: 0,
			passRate: 0,
			medianDurationMs: 0,
			totalTokens: 0,
			totalCostUsd: 0,
		});
		bucket.trials += 1;
		if (trial.infraError) bucket.infraErrors += 1;
		else if (trial.score.passed) bucket.passed += 1;
		bucket.totalTokens += trial.usage.totalTokens;
		bucket.totalCostUsd += trial.usage.costUsd;
	}
	for (const [phase, bucket] of Object.entries(byPhase)) {
		const phaseScored = bucket.trials - bucket.infraErrors;
		const phaseDurations = trials.filter((t) => t.phase === phase && !t.infraError).map((t) => t.durationMs);
		bucket.passRate = phaseScored > 0 ? bucket.passed / phaseScored : 0;
		bucket.medianDurationMs = percentile(phaseDurations, 50);
	}

	return {
		totalTrials,
		infraErrors,
		passedTrials,
		passRate: scored.length > 0 ? passedTrials / scored.length : 0,
		defectTasks: defectTrials.length,
		meanRecall,
		cleanDecoyTasks: decoyTrials.length,
		falsePositives,
		falsePositiveRate,
		medianDurationMs: percentile(durations, 50),
		p90DurationMs: percentile(durations, 90),
		totalTokens,
		totalCostUsd,
		byPhase,
	};
}

export function currentGitSha(): string | undefined {
	try {
		return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
}

export async function runEvalSuite(options: {
	tasks: EvalTask[];
	config: RunConfig;
	onProgress?: (completed: number, total: number, trial: TrialResult) => void;
}): Promise<EvalRunArtifact> {
	const { tasks, config, onProgress } = options;
	const phaseLaunches = buildPhaseLaunches(config);
	const queue: Array<{ task: EvalTask; rep: number }> = [];
	for (const task of tasks) {
		for (let rep = 1; rep <= config.reps; rep += 1) {
			queue.push({ task, rep });
		}
	}

	const trials: TrialResult[] = [];
	let cursor = 0;
	let spentUsd = 0;
	let budgetExceeded = false;

	const workers = Array.from({ length: Math.max(1, Math.min(config.concurrency, queue.length)) }, async () => {
		while (cursor < queue.length && !budgetExceeded) {
			if (config.maxCostUsd !== undefined && spentUsd >= config.maxCostUsd) {
				budgetExceeded = true;
				break;
			}
			const item = queue[cursor++];
			const result = await runTrial({
				task: item.task,
				rep: item.rep,
				config,
				phaseLaunches,
			});
			spentUsd += result.usage.costUsd;
			trials.push(result);
			onProgress?.(trials.length, queue.length, result);
		}
	});

	await Promise.all(workers);

	// Deterministic ordering by taskId + rep
	trials.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.rep - b.rep);

	const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${config.label.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
	return {
		schemaVersion: 1,
		runId,
		createdAt: new Date().toISOString(),
		gitSha: currentGitSha(),
		config,
		phaseLaunches,
		trials,
		summary: summarizeTrials(trials),
	};
}
