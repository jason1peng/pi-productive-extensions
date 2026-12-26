import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RunnablePhase, ThinkingLevel } from "../../extensions/delivery-state-machine/phase-config.ts";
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
		"  --max-diff-bytes <n>                 Skip PR diffs larger than N bytes (default: 60000)",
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

async function cmdRun(flags: Map<string, string[]>) {
	const suite = (oneFlag(flags, "suite") ?? "phase") as EvalSuite;
	const phases = flags.get("phase")?.map((p) => p.toUpperCase() as TaskPhase);
	const taskIds = flags.get("task");
	const reps = Math.max(1, Number(oneFlag(flags, "reps") ?? "1"));
	const defaultModel = oneFlag(flags, "model") ?? DEFAULT_MODEL;
	const thinking = oneFlag(flags, "thinking") as ThinkingLevel | undefined;
	const promptsDir = oneFlag(flags, "prompts-dir") ? path.resolve(oneFlag(flags, "prompts-dir")!) : undefined;
	const label = oneFlag(flags, "label") ?? "candidate";
	const concurrency = Math.max(1, Number(oneFlag(flags, "concurrency") ?? "2"));
	const timeoutSec = Math.max(15, Number(oneFlag(flags, "timeout") ?? "300"));
	const maxCostUsd = oneFlag(flags, "max-cost") ? Number(oneFlag(flags, "max-cost")) : undefined;
	const dryRun = flags.has("dry-run");

	const modelOverrides: Partial<Record<RunnablePhase, string>> = {};
	for (const entry of flags.get("model-override") ?? []) {
		const eq = entry.indexOf("=");
		if (eq === -1) throw new Error(`Invalid --model-override "${entry}"; expected PHASE=provider/model`);
		const phase = entry.slice(0, eq).trim().toUpperCase() as RunnablePhase;
		const model = entry.slice(eq + 1).trim();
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
	const outMd = outJson.replace(/\.json$/i, ".md");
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
	const judgeThinking = (oneFlag(flags, "judge-thinking") ?? "low") as ThinkingLevel;
	const includeFailed = flags.has("judge-all");

	let judgeSummary;
	if (judgeModel) {
		const tasksById = new Map(EVAL_TASKS.map((t) => [t.id, t]));
		const datasetPath = oneFlag(flags, "dataset");
		if (datasetPath) {
			const raw = JSON.parse(fs.readFileSync(path.resolve(datasetPath), "utf8")) as { tasks?: EvalTask[] } | EvalTask[];
			for (const t of Array.isArray(raw) ? raw : (raw.tasks ?? [])) tasksById.set(t.id, t);
		}
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
		console.log(`Running blinded AB/BA judge with ${judgeModel}...`);
		judgeSummary = await judgeRunPair({
			runA,
			runB,
			tasksById,
			judgeModel,
			includeFailed,
			runJudgePrompt: async (prompt) => {
				const res = await runPiCommand({
					cwd: os.tmpdir(),
					agentDir,
					model: judgeModel,
					thinking: judgeThinking,
					prompt,
					noTools: true,
					timeoutMs: 90_000,
				});
				return { text: res.parsed.finalAssistantText, costUsd: res.parsed.usage.costUsd };
			},
		});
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
		const limit = Math.max(1, Number(oneFlag(flags, "limit") ?? "5"));
		const maxDiffBytes = Math.max(5_000, Number(oneFlag(flags, "max-diff-bytes") ?? "60000"));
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
