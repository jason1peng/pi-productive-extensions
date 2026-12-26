import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { REPO_ROOT } from "./runner.ts";
import type { EvalTask, ExpectedFinding } from "./types.ts";

export interface MartianComment {
	comment: string;
	severity: "Critical" | "High" | "Medium" | "Low" | string;
	category: string;
}

export interface MartianPrEntry {
	pr_title: string;
	url: string;
	comments: MartianComment[];
}

export const MARTIAN_REPOS = ["cal_dot_com", "grafana", "sentry", "discourse", "keycloak"] as const;
export type MartianRepoKey = (typeof MARTIAN_REPOS)[number];

const STOPWORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "when", "into", "only", "not", "are", "was", "were",
	"can", "could", "should", "would", "will", "have", "has", "had", "been", "being", "may", "might", "must",
	"use", "used", "using", "uses", "make", "makes", "made", "cause", "causes", "caused", "lead", "leads",
	"also", "such", "than", "then", "them", "they", "their", "there", "these", "those", "here", "where",
	"code", "file", "line", "method", "function", "value", "values", "error", "errors", "issue", "issues",
	"check", "checks", "handle", "handles", "handling", "ensure", "proper", "properly", "without", "because",
	"state", "index", "array", "return", "returns", "false", "empty", "catch", "throw", "async", "await",
	"event", "events", "field", "fields", "token", "tokens", "input", "output", "string", "number", "object",
	"request", "requests", "response", "result", "results", "update", "updates", "change", "changes", "before",
	"after", "under", "about", "while", "since", "still", "every", "other", "first", "second", "third", "which",
]);

/**
 * Extracts high-signal technical tokens/phrases from a Martian golden comment
 * so deterministic recall works offline without requiring an LLM judge.
 */
export function extractFindingPatterns(comment: string, category: string): string[] {
	const patterns = new Set<string>();

	// 1. Backticked identifiers or camelCase/snake_case code tokens (e.g. forEach, backupCodes, indexOf)
	for (const m of comment.matchAll(/`([^`]{2,40})`/g)) {
		patterns.add(escapeRegex(m[1]));
	}
	for (const m of comment.matchAll(/\b([a-z]+[A-Z][a-zA-Z0-9_]*|[a-z]+_[a-z0-9_]+)\b/g)) {
		if (m[1].length >= 4) patterns.add(escapeRegex(m[1]));
	}

	// 2. High-signal technical keywords (>= 5 chars, non-stopword)
	const words = comment
		.toLowerCase()
		.replace(/[^a-z0-9_.\s-]/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 5 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

	for (const w of words.slice(0, 8)) {
		patterns.add(escapeRegex(w));
	}

	if (category && category !== "bug" && category !== "style") {
		patterns.add(escapeRegex(category));
	}

	return [...patterns].slice(0, 10);
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parsePrUrl(url: string): { owner: string; repo: string; number: string } | undefined {
	const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
	if (!m) return undefined;
	return { owner: m[1], repo: m[2], number: m[3] };
}

/**
 * Converts a Martian CodeReviewBench PR + diff into a standard DSM EvalTask.
 */
export function martianPrToEvalTask(entry: MartianPrEntry, diffText: string, prBody = ""): EvalTask {
	const parsed = parsePrUrl(entry.url);
	const slug = parsed ? `${parsed.repo.replace(/[^a-zA-Z0-9]/g, "-")}-pr-${parsed.number}` : entry.pr_title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);

	const blockingComments = entry.comments.filter((c) => c.severity === "Critical" || c.severity === "High");
	const expectedVerdict = blockingComments.length > 0 ? "FAIL" : "PASS";
	const expectedFindings: ExpectedFinding[] = blockingComments.map((c, idx) => {
		const patterns = extractFindingPatterns(c.comment, c.category);
		return {
			id: `${c.category || "defect"}-${idx + 1}`,
			description: `[${c.severity}/${c.category}] ${c.comment}`,
			patterns,
			minPatternMatches: patterns.length >= 2 ? 2 : 1,
		};
	});

	return {
		id: `martian-${slug}`,
		phase: "REVIEW",
		title: `[Martian] ${entry.pr_title}`,
		prompt: [
			`Review the real-world pull request diff in \`pr.diff\` (context in \`PR_CONTEXT.md\`).`,
			`PR: ${entry.pr_title} (${entry.url})`,
			"Note: This is a diff-only review workspace (`PR_CONTEXT.md` and `pr.diff` only; the full upstream repository is not checked out, so inspect `pr.diff` directly and do not waste turns running builds/tests).",
			"Focus on genuine blocking defects (correctness, concurrency/race conditions, security, data loss, broken invariants).",
			"Return `RESULT: FAIL` if there is any must-fix blocking defect, or `RESULT: PASS` / `RESULT: PASS_WITH_NON_BLOCKING_NOTES` otherwise.",
		].join("\n"),
		baseFiles: {
			"PR_CONTEXT.md": [
				`# ${entry.pr_title}`,
				"",
				`- Source: ${entry.url}`,
				`- Dataset: withmartian/code-review-benchmark`,
				"",
				prBody.trim() ? `## PR Description\n\n${prBody.trim().slice(0, 4000)}` : "",
			].filter(Boolean).join("\n"),
			"pr.diff": diffText,
		},
		expectedVerdict,
		isCleanDecoy: blockingComments.length === 0,
		expectedFindings: expectedFindings.length > 0 ? expectedFindings : undefined,
	};
}

function ghApi(endpoint: string, accept?: string): string {
	const args = ["api", endpoint];
	if (accept) args.push("-H", `Accept: ${accept}`);
	return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
}

export function importMartianDataset(options: {
	repo: MartianRepoKey;
	limit?: number;
	maxDiffBytes?: number;
	outPath?: string;
}): { outPath: string; tasks: EvalTask[]; skipped: Array<{ url: string; reason: string }> } {
	const limit = options.limit ?? 5;
	const maxDiffBytes = options.maxDiffBytes ?? 35_000;

	const rawMeta = JSON.parse(ghApi(`repos/withmartian/code-review-benchmark/contents/offline/golden_comments/${options.repo}.json`)) as { content: string };
	const entries = JSON.parse(Buffer.from(rawMeta.content, "base64").toString("utf8")) as MartianPrEntry[];

	const tasks: EvalTask[] = [];
	const skipped: Array<{ url: string; reason: string }> = [];

	for (const entry of entries) {
		if (tasks.length >= limit) break;
		const parsed = parsePrUrl(entry.url);
		if (!parsed) {
			skipped.push({ url: entry.url, reason: "Unparseable PR URL" });
			continue;
		}
		try {
			const diffText = ghApi(`repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`, "application/vnd.github.v3.diff");
			if (Buffer.byteLength(diffText, "utf8") > maxDiffBytes) {
				skipped.push({ url: entry.url, reason: `Diff too large (${Buffer.byteLength(diffText, "utf8")} > ${maxDiffBytes} bytes)` });
				continue;
			}
			let prBody = "";
			try {
				const prJson = JSON.parse(ghApi(`repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`)) as { body?: string };
				prBody = prJson.body ?? "";
			} catch {
				// optional
			}
			tasks.push(martianPrToEvalTask(entry, diffText, prBody));
		} catch (err) {
			skipped.push({ url: entry.url, reason: (err as Error).message.split("\n")[0] });
		}
	}

	const outPath = options.outPath ?? path.join(REPO_ROOT, "evals", "dsm", "datasets", `martian-${options.repo}.json`);
	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.writeFileSync(
		outPath,
		JSON.stringify(
			{
				schemaVersion: 1,
				source: `withmartian/code-review-benchmark/${options.repo}`,
				importedAt: new Date().toISOString(),
				tasks,
			},
			null,
			2,
		),
		"utf8",
	);

	return { outPath, tasks, skipped };
}
