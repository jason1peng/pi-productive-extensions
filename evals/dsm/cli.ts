import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { THINKING_LEVELS, type RunnablePhase, type ThinkingLevel } from "../../extensions/delivery-state-machine/phase-config.ts";
import { importMartianDataset, MARTIAN_REPOS, type MartianRepoKey } from "./import-martian.ts";
import { judgeRunPair } from "./judge.ts";
import { formatCompareReport, formatRunReport } from "./report.ts";
import { REPO_ROOT, runEvalSuite, runPiCommand } from "./runner.ts";
import { EVAL_TASKS, getTaskById, selectTasks } from "./tasks.ts";
import type { EvalRunArtifact, EvalSuite, EvalTask, RunConfig, TaskPhase } from "./types.ts";

const DEFAULT_MODEL = "openrouter/~deepseek/deepseek-flash-latest";
const RUNS_DIR = path.join(REPO_ROOT, "evals", "dsm", "runs");

function usage(): string {
	return [
		"Usage: npm run eval:dsm -- <command> [options]",
		"",
		"Commands:",
		"  list                                 List all built-in eval tasks",
		"  run [options]                        Run eval tasks and save JSON + markdown report",
		"  compare <runA.json> <runB.json>      Compare two runs (optionally with blinded AB/BA judge)",
		"  import-martian [options]             Import real PR review tasks from withmartian/code-review-benchmark",
		"",
		"Run options:",
		"  --dataset <path.json>                Load tasks from an imported dataset JSON instead of built-in tasks",
		"  --suite all|phase|e2e                Task suite (default: phase)",
		"  --phase IMPLEMENT|VERIFY|REVIEW|CLOSE|E2E  Filter by phase (repeatable)",
		"  --task <id>                          Filter by task ID (repeatable)",
		"  --reps <n>                           Repetitions per task (default: 1)",
		`  --model <provider/id>                Default model (default: ${DEFAULT_MODEL})`,
		"  --model-override PHASE=provider/id   Override model for one phase (repeatable)",
		"  --thinking off|low|medium|high       Override thinking level",
		"  --prompts-dir <dir>                  Candidate DSM prompts directory (e.g. ./extensions/delivery-state-machine)",
		"  --label <name>                       Human label for this run (default: candidate)",
		"  --concurrency <n>                    Parallel trials (default: 2)",
		"  --timeout <sec>                      Per-launch timeout in seconds (default: 300)",
		"  --max-cost <usd>                     Stop launching new trials once spend reaches USD cap",
		"  --out <path.json>                    Output JSON path (default: evals/dsm/runs/<runId>.json)",
		"  --dry-run                            Print resolved tasks and config without calling models",
		"",
		"Compare options:",
		"  --judge <provider/id>                Run blinded AB/BA LLM-as-judge using this model",
		"  --judge-thinking <level>             Thinking level for judge (default: low)",
		"  --judge-all                          Also judge pairs where one/both failed deterministic checks",
		"  --dataset <path.json>                Optional imported dataset JSON (so judge sees task prompts)",
		"  --out <report.md>                    Write markdown comparison report to file",
		"",
		"Import-martian options:",
		`  --repo <name>                        One of: ${MARTIAN_REPOS.join(", ")} (default: cal_dot_com)`,
		"  --limit <n>                          Max PRs to import (default: 5)",
		"  --max-diff-bytes <n>                 Skip PR diffs larger than N bytes (default: 35000)",
		"  --out <path.json>                    Output dataset path (default: evals/dsm/datasets/martian-<repo>.json)",
	].join("\n");
}

function parseFlags(args: string[]): { positional: string[]; flags: Map<string, string[]> } {
	const positional: string[] = [];
	const flags = new Map<string, string[]>();
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg.startsWith("--")) {
			const key = arg.slice(2);
			const next = args[i + 1];
			if (next !== undefined && !next.startsWith("--")) {
				const arr = flags.get(key) ?? [];
				arr.push(next);
				flags.set(key, arr);
				i += 1;
			} else {
				const arr = flags.get(key) ?? [];
				arr.push("true");
				flags.set(key, arr);
			}
		} else {
			positional.push(arg);
		}
	}
	return { positional, flags };
}

function oneFlag(flags: Map<string, string[]>, key: string): string | undefined {
	const vals = flags.get(key);
	return vals ? vals[vals.length - 1] : undefined;
}

export function parsePositiveNumber(raw: string | undefined, flagName: string, fallback: number, integer = false): number {
	if (raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
		throw new Error(`Invalid --${flagName} "${raw}": expected a positive ${integer ? "integer" : "number"}.`);
	}
	return n;
}

export function deriveMarkdownReportPath(outJson: string): string {
	return /\.json$/i.test(outJson) ? outJson.replace(/\.json$/i, ".md") : `${outJson}.md`;
}

const VALID_SUITES = new Set<EvalSuite>(["all", "phase", "e2e"]);
const VALID_PHASES = new Set<TaskPhase>(["IMPLEMENT", "VERIFY", "REVIEW", "CLOSE", "E2E"]);
const VALID_RUNNABLE_PHASES = new Set<RunnablePhase>(["IMPLEMENT", "VERIFY", "REVIEW", "CLOSE", "RETRO"]);
const VALID_THINKING = new Set<string>(THINKING_LEVELS);

async function cmdRun(flags: Map<string, string[]>) {
	const suiteRaw = oneFlag(flags, "suite") ?? "phase";
	if (!VALID_SUITES.has(suiteRaw as EvalSuite)) {
		throw new Error(`Invalid --suite "${suiteRaw}": expected all, phase, or e2e.`);
	}
	const suite = suiteRaw as EvalSuite;

	const phases = flags.get("phase")?.map((p) => {
		const upper = p.toUpperCase() as TaskPhase;
		if (!VALID_PHASES.has(upper)) throw new Error(`Invalid --phase "${p}": expected one of ${[...VALID_PHASES].join(", ")}.`);
		return upper;
	});
	const taskIds = flags.get("task");
	const reps = parsePositiveNumber(oneFlag(flags, "reps"), "reps", 1, true);
	const defaultModel = oneFlag(flags, "model") ?? DEFAULT_MODEL;
	const thinkingRaw = oneFlag(flags, "thinking");
	if (thinkingRaw !== undefined && !VALID_THINKING.has(thinkingRaw)) {
		throw new Error(`Invalid --thinking "${thinkingRaw}": expected one of ${THINKING_LEVELS.join(", ")}.`);
	}
	const thinking = thinkingRaw as ThinkingLevel | undefined;
	const promptsDir = oneFlag(flags, "prompts-dir") ? path.resolve(oneFlag(flags, "prompts-dir")!) : undefined;
	const label = oneFlag(flags, "label") ?? "candidate";
	const concurrency = parsePositiveNumber(oneFlag(flags, "concurrency"), "concurrency", 2, true);
	const timeoutSec = parsePositiveNumber(oneFlag(flags, "timeout"), "timeout", 300, true);
	const maxCostUsd = oneFlag(flags, "max-cost") !== undefined ? parsePositiveNumber(oneFlag(flags, "max-cost"), "max-cost", 0, false) : undefined;
	const dryRun = flags.has("dry-run");

	const modelOverrides: Partial<Record<RunnablePhase, string>> = {};
	for (const entry of flags.get("model-override") ?? []) {
		const eq = entry.indexOf("=");
		if (eq === -1) throw new Error(`Invalid --model-override "${entry}"; expected PHASE=provider/model`);
		const phase = entry.slice(0, eq).trim().toUpperCase() as RunnablePhase;
		if (!VALID_RUNNABLE_PHASES.has(phase)) {
			throw new Error(`Invalid phase "${phase}" in --model-override; expected one of ${[...VALID_RUNNABLE_PHASES].join(", ")}.`);
		}
		const model = entry.slice(eq + 1).trim();
		if (!model) throw new Error(`Empty model in --model-override "${entry}".`);
		modelOverrides[phase] = model;
	}

	const config: RunConfig = {
		label,
		suite,
		phases,
		taskIds,
		reps,
		defaultModel,
		modelOverrides,
		thinking,
		promptsDir,
		concurrency,
		timeoutSec,
		maxCostUsd,
	};

	const datasetPath = oneFlag(flags, "dataset") ? path.resolve(oneFlag(flags, "dataset")!) : undefined;
	let tasks: EvalTask[];
	if (datasetPath) {
		const raw = JSON.parse(fs.readFileSync(datasetPath, "utf8")) as { tasks?: EvalTask[] } | EvalTask[];
		const loaded = Array.isArray(raw) ? raw : (raw.tasks ?? []);
		tasks = taskIds && taskIds.length > 0 ? loaded.filter((t) => taskIds.includes(t.id)) : loaded;
	} else {
		tasks = selectTasks({ suite, phases, taskIds });
	}
	if (tasks.length === 0) {
		throw new Error("No tasks matched the given --dataset / --suite / --phase / --task filters.");
	}

	if (dryRun) {
		console.log(JSON.stringify({ config, tasks: tasks.map((t) => ({ id: t.id, phase: t.phase, title: t.title })) }, null, 2));
		return;
	}

	console.log(`Running ${tasks.length} task(s) x ${reps} rep(s) = ${tasks.length * reps} trial(s) [model=${defaultModel}, concurrency=${concurrency}]...`);

	const artifact = await runEvalSuite({
		tasks,
		config,
		onProgress: (completed, total, trial) => {
			const status = trial.infraError ? "INFRA_ERR" : trial.score.passed ? "PASS" : "FAIL";
			console.log(`  [${completed}/${total}] ${trial.taskId} #${trial.rep} (${trial.phase}) -> ${status} (${(trial.durationMs / 1000).toFixed(1)}s, $${trial.usage.costUsd.toFixed(4)})`);
		},
	});

	fs.mkdirSync(RUNS_DIR, { recursive: true });
	const outJson = oneFlag(flags, "out") ? path.resolve(oneFlag(flags, "out")!) : path.join(RUNS_DIR, `${artifact.runId}.json`);
	fs.mkdirSync(path.dirname(outJson), { recursive: true });
	fs.writeFileSync(outJson, JSON.stringify(artifact, null, 2), "utf8");

	const reportMd = formatRunReport(artifact);
	const outMd = deriveMarkdownReportPath(outJson);
	fs.writeFileSync(outMd, reportMd, "utf8");

	console.log("\n" + reportMd);
	console.log(`\nSaved run JSON: ${outJson}`);
	console.log(`Saved report MD: ${outMd}`);
}

async function cmdCompare(positional: string[], flags: Map<string, string[]>) {
	if (positional.length < 2) {
		throw new Error("compare requires two run JSON paths: compare <runA.json> <runB.json>");
	}
	const runA = JSON.parse(fs.readFileSync(path.resolve(positional[0]), "utf8")) as EvalRunArtifact;
	const runB = JSON.parse(fs.readFileSync(path.resolve(positional[1]), "utf8")) as EvalRunArtifact;

	const judgeModel = oneFlag(flags, "judge");
	const judgeThinkingRaw = oneFlag(flags, "judge-thinking") ?? "low";
	if (!VALID_THINKING.has(judgeThinkingRaw)) {
		throw new Error(`Invalid --judge-thinking "${judgeThinkingRaw}": expected one of ${THINKING_LEVELS.join(", ")}.`);
	}
	const judgeThinking = judgeThinkingRaw as ThinkingLevel;
	const includeFailed = flags.has("judge-all");

	let judgeSummary;
	if (judgeModel) {
		const tasksById = new Map(EVAL_TASKS.map((t) => [t.id, t]));
		const datasetPath = oneFlag(flags, "dataset");
		if (datasetPath) {
			const raw = JSON.parse(fs.readFileSync(path.resolve(datasetPath), "utf8")) as { tasks?: EvalTask[] } | EvalTask[];
			for (const t of Array.isArray(raw) ? raw : (raw.tasks ?? [])) tasksById.set(t.id, t);
		}
		const missingTaskIds = runA.trials.map((t) => t.taskId).filter((id) => !tasksById.has(id));
		if (missingTaskIds.length > 0) {
			console.warn(`Warning: ${new Set(missingTaskIds).size} task ID(s) not found in built-in catalog; pass --dataset <path.json> if comparing imported dataset runs.`);
		}
		const hostAgentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
		const judgeAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsm-eval-judge-"));
		for (const f of ["auth.json", "models.json", "models-store.json"]) {
			const src = path.join(hostAgentDir, f);
			if (fs.existsSync(src)) fs.copyFileSync(src, path.join(judgeAgentDir, f));
		}
		console.log(`Running blinded AB/BA judge with ${judgeModel}...`);
		try {
			judgeSummary = await judgeRunPair({
				runA,
				runB,
				tasksById,
				judgeModel,
				includeFailed,
				runJudgePrompt: async (prompt) => {
					const res = await runPiCommand({
						cwd: os.tmpdir(),
						agentDir: judgeAgentDir,
						model: judgeModel,
						thinking: judgeThinking,
						prompt,
						noTools: true,
						timeoutMs: 90_000,
					});
					if (res.timedOut) throw new Error(`Judge timed out after 90s (${judgeModel})`);
					if (res.exitCode !== 0) throw new Error(`Judge exited with code ${res.exitCode}: ${res.stderr.slice(0, 300)}`);
					if (res.parsed.apiError) throw new Error(`Judge API error: ${res.parsed.apiError}`);
					return { text: res.parsed.finalAssistantText, costUsd: res.parsed.usage.costUsd };
				},
			});
		} finally {
			fs.rmSync(judgeAgentDir, { recursive: true, force: true });
		}
	}

	const md = formatCompareReport(runA, runB, judgeSummary);
	console.log("\n" + md);

	const outPath = oneFlag(flags, "out");
	if (outPath) {
		const resolved = path.resolve(outPath);
		fs.mkdirSync(path.dirname(resolved), { recursive: true });
		fs.writeFileSync(resolved, md, "utf8");
		console.log(`\nSaved comparison report: ${resolved}`);
	}
}

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	if (!command || command === "--help" || command === "-h") {
		console.log(usage());
		return;
	}
	if (command === "list") {
		for (const t of EVAL_TASKS) {
			const tag = t.isCleanDecoy ? "clean-decoy" : t.expectedFindings ? `defect(${t.expectedFindings.length})` : t.phase.toLowerCase();
			console.log(`${t.id.padEnd(22)} ${t.phase.padEnd(10)} ${tag.padEnd(14)} ${t.title}`);
		}
		return;
	}
	const { positional, flags } = parseFlags(rest);
	if (command === "run") {
		await cmdRun(flags);
		return;
	}
	if (command === "compare") {
		await cmdCompare(positional, flags);
		return;
	}
	if (command === "import-martian") {
		const repo = (oneFlag(flags, "repo") ?? "cal_dot_com") as MartianRepoKey;
		if (!MARTIAN_REPOS.includes(repo)) {
			throw new Error(`Unsupported --repo "${repo}". Expected one of: ${MARTIAN_REPOS.join(", ")}`);
		}
		const limit = parsePositiveNumber(oneFlag(flags, "limit"), "limit", 5, true);
		const maxDiffBytes = parsePositiveNumber(oneFlag(flags, "max-diff-bytes"), "max-diff-bytes", 35_000, true);
		const outPath = oneFlag(flags, "out") ? path.resolve(oneFlag(flags, "out")!) : undefined;
		console.log(`Importing up to ${limit} PRs from withmartian/code-review-benchmark (${repo})...`);
		const result = importMartianDataset({ repo, limit, maxDiffBytes, outPath });
		for (const t of result.tasks) {
			console.log(`  + ${t.id} (${t.expectedVerdict}, ${t.expectedFindings?.length ?? 0} blocking golden comments)`);
		}
		for (const s of result.skipped) {
			console.log(`  - skipped ${s.url}: ${s.reason}`);
		}
		console.log(`\nSaved dataset (${result.tasks.length} tasks): ${result.outPath}`);
		return;
	}
	throw new Error(`Unknown command: ${command}\n\n${usage()}`);
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(`eval:dsm error: ${(err as Error).message}`);
		process.exit(1);
	});
}

export { getTaskById };
