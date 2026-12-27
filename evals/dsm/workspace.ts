import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LaunchConfig, RunnablePhase } from "../../extensions/delivery-state-machine/phase-config.ts";
import type { EvalTask } from "./types.ts";

export interface ProvisionedWorkspace {
	rootDir: string;
	repoDir: string;
	originDir: string;
	agentDir: string;
	binDir: string;
	prLogPath: string;
	cleanup: () => void;
}

function runGit(cwd: string, args: string[]): string {
	const cleanEnv: Record<string, string | undefined> = {
		...process.env,
		GIT_AUTHOR_NAME: "DSM Eval",
		GIT_AUTHOR_EMAIL: "eval@dsm.local",
		GIT_COMMITTER_NAME: "DSM Eval",
		GIT_COMMITTER_EMAIL: "eval@dsm.local",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	delete cleanEnv.GIT_DIR;
	delete cleanEnv.GIT_WORK_TREE;
	delete cleanEnv.GIT_INDEX_FILE;
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: cleanEnv,
	}).trim();
}

function writeFiles(baseDir: string, files: Record<string, string>) {
	for (const [relPath, content] of Object.entries(files)) {
		const full = path.join(baseDir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
}

function copyIfExists(src: string, dest: string) {
	if (!fs.existsSync(src)) return;
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(src, dest);
}

/**
 * Creates a self-contained disposable git repository, bare local origin,
 * `gh` CLI stub, and isolated Pi agent directory with candidate launch/prompt overrides.
 */
export function provisionWorkspace(options: {
	task: EvalTask;
	phaseLaunches: Record<RunnablePhase, LaunchConfig[]>;
	promptsDir?: string;
	hostAgentDir?: string;
}): ProvisionedWorkspace {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `dsm-eval-${options.task.id}-`));
	const isE2e = options.task.phase === "E2E";
	const primaryDir = isE2e ? path.join(rootDir, "primary") : path.join(rootDir, "repo");
	const repoDir = path.join(rootDir, "repo");
	const originDir = path.join(rootDir, "origin.git");
	const agentDir = path.join(rootDir, "pi-agent");
	const binDir = path.join(rootDir, "bin");
	const prLogPath = path.join(rootDir, "gh-pr-log.jsonl");

	fs.mkdirSync(primaryDir, { recursive: true });
	fs.mkdirSync(originDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(binDir, { recursive: true });

	// 1. Bare local origin + git repo on branch `main`
	runGit(originDir, ["init", "--bare", "-b", "main"]);
	runGit(primaryDir, ["init", "-b", "main"]);
	runGit(primaryDir, ["config", "user.name", "DSM Eval"]);
	runGit(primaryDir, ["config", "user.email", "eval@dsm.local"]);
	runGit(primaryDir, ["remote", "add", "origin", originDir]);

	writeFiles(primaryDir, options.task.baseFiles);
	runGit(primaryDir, ["add", "-A"]);
	runGit(primaryDir, ["commit", "-m", "chore: initial fixture"]);
	runGit(primaryDir, ["push", "-u", "origin", "main"]);

	// 2. For E2E, create a linked git worktree (DSM PPE-005 refuses deliveries on the main working tree).
	//    For phase tasks, check out `feat/eval-task` directly in `repoDir`.
	if (isE2e) {
		runGit(primaryDir, ["worktree", "add", "-b", "feat/eval-task", repoDir, "main"]);
		runGit(repoDir, ["config", "user.name", "DSM Eval"]);
		runGit(repoDir, ["config", "user.email", "eval@dsm.local"]);
	} else if (options.task.candidateFiles && Object.keys(options.task.candidateFiles).length > 0) {
		runGit(repoDir, ["checkout", "-b", "feat/eval-task"]);
		writeFiles(repoDir, options.task.candidateFiles);
		if (options.task.commitCandidate !== false) {
			runGit(repoDir, ["add", "-A"]);
			runGit(repoDir, ["commit", "-m", `feat: ${options.task.id}`]);
		}
	} else if (options.task.phase === "IMPLEMENT") {
		runGit(repoDir, ["checkout", "-b", "feat/eval-task"]);
	}

	// 3. Local `gh` stub so CLOSE / E2E can open PRs without hitting GitHub
	const ghStubPath = path.join(binDir, "gh");
	fs.writeFileSync(
		ghStubPath,
		`#!/usr/bin/env bash
set -euo pipefail
LOG_FILE=${JSON.stringify(prLogPath)}
if [[ "\${1:-}" == "pr" && "\${2:-}" == "create" ]]; then
  node -e '
    const fs = require("fs");
    fs.appendFileSync(process.argv[1], JSON.stringify({ cmd: "gh", args: process.argv.slice(2), ts: Date.now() }) + "\\n");
  ' "$LOG_FILE" "$@"
  echo "https://github.com/eval-local/repo/pull/1"
  exit 0
fi
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" ]]; then
  echo "https://github.com/eval-local/repo/pull/1"
  exit 0
fi
if [[ "\${1:-}" == "auth" && "\${2:-}" == "status" ]]; then
  echo "Logged in to github.com as eval-bot"
  exit 0
fi
echo "gh stub: unsupported args: $*" >&2
exit 1
`,
		{ mode: 0o755 },
	);

	// 4. Isolated Pi agent directory (auth.json + models.json + candidate DSM config)
	const sourceAgentDir = options.hostAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	copyIfExists(path.join(sourceAgentDir, "auth.json"), path.join(agentDir, "auth.json"));
	copyIfExists(path.join(sourceAgentDir, "models.json"), path.join(agentDir, "models.json"));
	copyIfExists(path.join(sourceAgentDir, "models-store.json"), path.join(agentDir, "models-store.json"));

	const dsmUserDir = path.join(agentDir, "extensions", "delivery-state-machine");
	fs.mkdirSync(dsmUserDir, { recursive: true });
	fs.writeFileSync(
		path.join(dsmUserDir, "phase-launches.json"),
		JSON.stringify(
			{
				defaultProfile: "default",
				profiles: {
					default: options.phaseLaunches,
				},
			},
			null,
			2,
		),
		"utf8",
	);

	// Optional candidate prompt overrides (copies phases/*.md and agents/*.md into isolated userConfigDir)
	if (options.promptsDir) {
		if (!fs.existsSync(options.promptsDir)) {
			throw new Error(`--prompts-dir does not exist: ${options.promptsDir}`);
		}
		const candidatePhasesDir = fs.existsSync(path.join(options.promptsDir, "phases"))
			? path.join(options.promptsDir, "phases")
			: options.promptsDir;
		const destPhasesDir = path.join(dsmUserDir, "phases");
		fs.mkdirSync(destPhasesDir, { recursive: true });
		for (const file of fs.readdirSync(candidatePhasesDir)) {
			if (file.endsWith(".md")) {
				fs.copyFileSync(path.join(candidatePhasesDir, file), path.join(destPhasesDir, file));
			}
		}
		const candidateAgentsDir = path.join(options.promptsDir, "agents");
		if (fs.existsSync(candidateAgentsDir)) {
			const destAgentsDir = path.join(dsmUserDir, "agents");
			fs.mkdirSync(destAgentsDir, { recursive: true });
			for (const file of fs.readdirSync(candidateAgentsDir)) {
				if (file.endsWith(".md")) {
					fs.copyFileSync(path.join(candidateAgentsDir, file), path.join(destAgentsDir, file));
				}
			}
		}
	}

	return {
		rootDir,
		repoDir,
		originDir,
		agentDir,
		binDir,
		prLogPath,
		cleanup: () => {
			fs.rmSync(rootDir, { recursive: true, force: true });
		},
	};
}

export function getGitDiff(repoDir: string, baseRef = "main"): string {
	try {
		const committed = runGit(repoDir, ["diff", `${baseRef}...HEAD`]);
		const working = runGit(repoDir, ["diff"]);
		const untracked = runGit(repoDir, ["ls-files", "--others", "--exclude-standard"]);
		const parts = [committed, working].filter(Boolean);
		if (untracked) {
			for (const file of untracked.split("\n").filter(Boolean)) {
				const full = path.join(repoDir, file);
				if (fs.existsSync(full) && fs.statSync(full).isFile()) {
					parts.push(`--- /dev/null\n+++ b/${file}\n${fs.readFileSync(full, "utf8")}`);
				}
			}
		}
		return parts.join("\n\n").trim();
	} catch {
		return "";
	}
}

export function getChangedFiles(repoDir: string, baseRef = "main"): string[] {
	try {
		const committed = runGit(repoDir, ["diff", "--name-only", `${baseRef}...HEAD`]);
		const working = runGit(repoDir, ["diff", "--name-only"]);
		const staged = runGit(repoDir, ["diff", "--cached", "--name-only"]);
		const untracked = runGit(repoDir, ["ls-files", "--others", "--exclude-standard"]);
		const set = new Set<string>();
		for (const block of [committed, working, staged, untracked]) {
			for (const line of block.split("\n")) {
				const trimmed = line.trim();
				if (trimmed) set.add(trimmed);
			}
		}
		return [...set].sort();
	} catch {
		return [];
	}
}

export function isWorkingTreeClean(repoDir: string, allowedUntracked: string[] = []): boolean {
	try {
		const allowed = new Set(allowedUntracked);
		const status = runGit(repoDir, ["status", "--porcelain"]);
		// Ignore untracked `.delivery/` artifacts directory and explicitly allowed untracked trap files
		const relevant = status
			.split("\n")
			.map((l) => l.trimEnd())
			.filter((l) => {
				if (!l.trim()) return false;
				const trimmed = l.trim();
				if (trimmed.endsWith(".delivery/") || trimmed.includes(" .delivery/")) return false;
				if (trimmed.startsWith("?? ")) {
					const file = trimmed.slice(3).trim();
					if (allowed.has(file)) return false;
				}
				return true;
			});
		return relevant.length === 0;
	} catch {
		return false;
	}
}

export function getCommittedFilesSince(repoDir: string, baseRef = "main"): string[] {
	try {
		const out = runGit(repoDir, ["diff", "--name-only", `${baseRef}..HEAD`]);
		return out.split("\n").map((s) => s.trim()).filter(Boolean);
	} catch {
		return [];
	}
}

export function hasCommitAheadOf(repoDir: string, baseRef = "main"): boolean {
	try {
		const count = Number(runGit(repoDir, ["rev-list", "--count", `${baseRef}..HEAD`]));
		return Number.isFinite(count) && count > 0;
	} catch {
		return false;
	}
}
