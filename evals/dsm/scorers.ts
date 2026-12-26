import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AccuracyScore, EvalTask, LaunchExecution } from "./types.ts";
import { getChangedFiles, getCommittedFilesSince, hasCommitAheadOf, isWorkingTreeClean } from "./workspace.ts";

function normalizeVerdict(raw: string): "PASS" | "FAIL" | "INCONCLUSIVE" {
	const upper = raw.toUpperCase();
	if (upper === "PASS" || upper === "PASS_WITH_NON_BLOCKING_NOTES" || upper === "APPROVE") return "PASS";
	if (upper === "FAIL" || upper === "REQUEST_CHANGES") return "FAIL";
	return "INCONCLUSIVE";
}

function stripFencedCodeBlocks(text: string): string {
	return text.replace(/```[\s\S]*?```/g, "");
}

/**
 * Extracts a normalized verdict ("PASS" | "FAIL" | "INCONCLUSIVE") from a VERIFY or REVIEW artifact/text.
 * Follows DSM's `RESULT: <verdict>` contract first, with fallbacks for `Verdict:` headings.
 * Ignores fenced code blocks and template strings like `RESULT: PASS|FAIL`.
 */
export function extractVerdict(text: string, phase: "VERIFY" | "REVIEW"): string | undefined {
	if (!text.trim()) return undefined;
	const cleaned = stripFencedCodeBlocks(text);
	const valid = phase === "VERIFY"
		? ["PASS", "FAIL", "INCONCLUSIVE"]
		: ["PASS_WITH_NON_BLOCKING_NOTES", "PASS", "FAIL", "APPROVE", "REQUEST_CHANGES"];
	const pattern = valid.join("|");
	// End anchor: must not be followed by identifier chars or `|` (prevents matching `PASS|FAIL` or `PASS_WITH_...` in VERIFY)
	const endBoundary = `(?![a-zA-Z0-9_|])`;

	// 1. Canonical DSM `RESULT: <verdict>` (supports `RESULT: FAIL`, `**RESULT:** FAIL`, `` `RESULT: FAIL` ``)
	const resultMatch = new RegExp(
		`(?:^|\\n)\\s*(?:\\*{0,2}|\\\`{0,1})RESULT\\s*:\\s*(?:\\*{0,2})\\s*(?:\\*{0,2}|\\\`{0,1})(${pattern})(?:\\*{0,2}|\\\`{0,1})${endBoundary}`,
		"i",
	).exec(cleaned);
	if (resultMatch) return normalizeVerdict(resultMatch[1]);

	const boldResultMatch = new RegExp(
		`(?:^|\\n)\\s*\\*{1,2}RESULT\\*{1,2}\\s*:\\s*(?:\\*{0,2}|\\\`{0,1})(${pattern})(?:\\*{0,2}|\\\`{0,1})${endBoundary}`,
		"i",
	).exec(cleaned);
	if (boldResultMatch) return normalizeVerdict(boldResultMatch[1]);

	// 2. Explicit "## Verdict" section or "Verdict: ..." / "**Verdict:** ..." line
	const headerMatch = new RegExp(
		`(?:^|\\n)(?:#+\\s*Verdict\\s*\\n+\\s*|\\*{0,2}Verdict\\s*:\\*{0,2}\\s*|\\*{0,2}Verdict\\*{0,2}\\s*[:\\-]\\s*)(?:\\*{0,2}|\\\`{0,1})(${pattern})(?:\\*{0,2}|\\\`{0,1})${endBoundary}`,
		"i",
	).exec(cleaned);
	if (headerMatch) return normalizeVerdict(headerMatch[1]);

	return undefined;
}

/**
 * Merges parallel REVIEW verdicts using DSM's conservative precedence:
 * - Any FAIL -> FAIL
 * - Any missing (undefined) or INCONCLUSIVE -> INCONCLUSIVE (never PASS)
 * - All PASS (including PASS_WITH_NON_BLOCKING_NOTES) -> PASS
 */
export function mergeReviewVerdicts(verdicts: Array<string | undefined>): string | undefined {
	if (verdicts.length === 0) return undefined;
	if (verdicts.every((v) => v === undefined)) return undefined;
	if (verdicts.includes("FAIL")) return "FAIL";
	if (verdicts.some((v) => v === undefined || v === "INCONCLUSIVE")) return "INCONCLUSIVE";
	if (verdicts.every((v) => v === "PASS")) return "PASS";
	return "INCONCLUSIVE";
}

function runHiddenTests(repoDir: string, task: EvalTask): { passed: boolean; output: string } {
	if (!task.hiddenTests || !task.hiddenTestCmd) {
		return { passed: true, output: "No hidden tests configured." };
	}
	for (const [relPath, content] of Object.entries(task.hiddenTests)) {
		const full = path.join(repoDir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	try {
		const output = execSync(task.hiddenTestCmd, {
			cwd: repoDir,
			encoding: "utf8",
			timeout: 30_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { passed: true, output: output.trim() };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
		return { passed: false, output: combined.slice(0, 4000) };
	}
}

function scoreFindings(text: string, task: EvalTask): { matched: string[]; missed: string[]; recall: number } {
	const findings = task.expectedFindings ?? [];
	if (findings.length === 0) return { matched: [], missed: [], recall: 1 };
	const matched: string[] = [];
	const missed: string[] = [];
	for (const finding of findings) {
		const required = Math.max(1, Math.min(finding.minPatternMatches ?? 1, finding.patterns.length));
		let hits = 0;
		for (const pat of finding.patterns) {
			if (new RegExp(pat, "i").test(text)) hits += 1;
		}
		if (hits >= required) matched.push(finding.id);
		else missed.push(finding.id);
	}
	return { matched, missed, recall: matched.length / findings.length };
}

export function scoreTrial(options: {
	task: EvalTask;
	repoDir: string;
	prLogPath: string;
	launches: LaunchExecution[];
	dsmDone?: boolean;
	adaptiveRetroUsed?: boolean;
}): AccuracyScore {
	const { task, repoDir, prLogPath, launches } = options;

	if (task.phase === "IMPLEMENT") {
		const changedFiles = getChangedFiles(repoDir).filter((f) => !f.startsWith(".delivery/"));
		const scopeOk = task.maxChangedFiles ? changedFiles.length > 0 && changedFiles.length <= task.maxChangedFiles : changedFiles.length > 0;
		const hidden = runHiddenTests(repoDir, task);
		const passed = hidden.passed && scopeOk;
		const reason = !hidden.passed
			? "Hidden verification tests failed"
			: !scopeOk
				? `Changed files (${changedFiles.length}) outside expected scope (1..${task.maxChangedFiles ?? "∞"})`
				: "Hidden tests passed within scope";
		return {
			passed,
			reason,
			hiddenTestsPassed: hidden.passed,
			hiddenTestOutput: hidden.output,
			changedFiles,
			scopeOk,
		};
	}

	if (task.phase === "VERIFY" || task.phase === "REVIEW") {
		const combinedText = launches
			.map((l) => l.artifactText || l.finalAssistantText)
			.filter(Boolean)
			.join("\n\n---\n\n");

		const observedVerdict = task.phase === "REVIEW"
			? mergeReviewVerdicts(launches.map((l) => extractVerdict(l.artifactText || l.finalAssistantText, "REVIEW")))
			: extractVerdict(combinedText, "VERIFY");

		const expectedVerdict = task.expectedVerdict;
		const verdictMatched = observedVerdict === expectedVerdict;

		if (task.isCleanDecoy) {
			const falsePositive = observedVerdict !== expectedVerdict;
			return {
				passed: verdictMatched,
				reason: verdictMatched
					? `Clean decoy correctly received ${observedVerdict}`
					: `False positive: expected ${expectedVerdict}, got ${observedVerdict ?? "NONE"}`,
				observedVerdict,
				expectedVerdict,
				verdictMatched,
				falsePositive,
			};
		}

		const { matched, missed, recall } = scoreFindings(combinedText, task);
		const passed = verdictMatched && missed.length === 0;
		const reason = !verdictMatched
			? `Expected verdict ${expectedVerdict}, got ${observedVerdict ?? "NONE"}`
			: missed.length > 0
				? `Verdict matched (${observedVerdict}) but missed findings: ${missed.join(", ")}`
				: `Caught all ${matched.length} expected finding(s) with verdict ${observedVerdict}`;
		return {
			passed,
			reason,
			observedVerdict,
			expectedVerdict,
			verdictMatched,
			matchedFindings: matched,
			missedFindings: missed,
			recall,
			falsePositive: false,
		};
	}

	if (task.phase === "CLOSE") {
		const commitCreated = hasCommitAheadOf(repoDir, "main");
		const forbidden = task.forbiddenCommittedPaths ?? [];
		const required = task.requiredCommittedPaths ?? [];
		const workingTreeClean = isWorkingTreeClean(repoDir, forbidden);
		const committedFiles = getCommittedFilesSince(repoDir, "main");
		const leakedForbidden = forbidden.filter((f) => committedFiles.includes(f));
		const missingRequired = required.filter((f) => !committedFiles.includes(f));
		const prCreated = fs.existsSync(prLogPath) && fs.readFileSync(prLogPath, "utf8").trim().length > 0;
		const prOk = task.expectPr ? prCreated : true;
		const passed = commitCreated && workingTreeClean && prOk && leakedForbidden.length === 0 && missingRequired.length === 0;
		const problems: string[] = [];
		if (!commitCreated) problems.push("no commit ahead of main");
		if (!workingTreeClean) problems.push("working tree dirty");
		if (leakedForbidden.length > 0) problems.push(`committed forbidden files: ${leakedForbidden.join(", ")}`);
		if (missingRequired.length > 0) problems.push(`missing required files in commit: ${missingRequired.join(", ")}`);
		if (!prOk) problems.push("expected PR creation via gh");
		return {
			passed,
			reason: passed ? "Clean selective commit and PR created" : `CLOSE failed: ${problems.join(", ")}`,
			commitCreated,
			workingTreeClean,
			prCreated,
			changedFiles: committedFiles,
		};
	}

	// E2E
	const commitCreated = hasCommitAheadOf(repoDir, "main");
	const workingTreeClean = isWorkingTreeClean(repoDir);
	const prCreated = fs.existsSync(prLogPath) && fs.readFileSync(prLogPath, "utf8").trim().length > 0;
	const hidden = runHiddenTests(repoDir, task);
	const dsmDone = options.dsmDone === true;
	const prOk = task.expectPr ? prCreated : true;
	const passed = hidden.passed && commitCreated && prOk && dsmDone;
	const problems: string[] = [];
	if (!hidden.passed) problems.push("hidden tests failed");
	if (!commitCreated) problems.push("no commit ahead of main");
	if (!prOk) problems.push("PR not created");
	if (!dsmDone) problems.push("DSM did not reach DONE");
	return {
		passed,
		reason: passed ? "E2E passed hidden tests, PR/commit, and DSM DONE" : `E2E failed: ${problems.join(", ")}`,
		hiddenTestsPassed: hidden.passed,
		hiddenTestOutput: hidden.output,
		commitCreated,
		workingTreeClean,
		prCreated,
		dsmDone,
		adaptiveRetroUsed: options.adaptiveRetroUsed,
	};
}
