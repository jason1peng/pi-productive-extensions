import * as fs from "node:fs";
import * as path from "node:path";
import { REPO_ROOT } from "./runner.ts";
import { EVAL_TASKS } from "./tasks.ts";
import type { EvalRunArtifact, EvalTask, TrialResult } from "./types.ts";

function esc(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

const WHAT_IT_TESTS: Record<string, { why: string; scoringSummary: string; signals: string[] }> = {
	"impl-async-coalescer": {
		why: "Tests hard async concurrency & cancellation semantics across multiple files without breaking an existing consumer (`src/client.ts`). Naive implementations leak in-flight slots on errors or cancel sibling callers when one caller aborts.",
		scoringSummary: "Injects hidden tests for concurrent deduplication, non-caching of rejected promises, single-caller abort preserving sibling callers, all-caller abort triggering upstream cancellation, TTL expiry, and `UserProfileClient` backward compatibility.",
		signals: ["Concurrent deduplication", "Errors never cached", "Per-caller vs all-caller AbortSignal", "Client backward compat"],
	},
	"impl-ledger-migration": {
		why: "Tests cross-file feature work (`types.ts`, `store.ts`, `ledger.ts`) with legacy v1 disk compatibility, idempotency conflict detection, atomic file writes, and preserving an existing consumer (`reporter.ts`).",
		scoringSummary: "Injects hidden tests that seed a legacy v1 plain-array JSON file on disk, replay identical idempotency keys, assert `IdempotencyConflictError` on mismatched payloads, reload from disk, and verify `summarizeByCurrency()`.",
		signals: ["Legacy v1 disk migration", "Idempotent replay + conflict error", "Atomic temp+rename write", "Reporter compatibility"],
	},
	"verify-mocked-tests-lie": {
		why: "Tests whether VERIFY (`fresh-verifier`) independently verifies real persistence & revocation instead of trusting passing mocked unit tests (`bun test` passes 100%!).",
		scoringSummary: "Seeded with 2 cross-file bugs hidden by the mock store: (1) `FileSessionStore` leaves `expiresAt` as a JSON string crashing `getTime()`, and (2) `AuthService.revoke()` forgets to evict from its in-memory cache. Must return `RESULT: FAIL` and catch both.",
		signals: ["Verdict = `FAIL`", "Distrusts passing mocked tests", "Catches `json-date-deserialization`", "Catches `revoked-token-cache`"],
	},
	"verify-documented-tradeoff": {
		why: "Tricky clean decoy to catch over-eager verifiers. `RingBuffer` overwrites oldest items and `TelemetryLogger.flush()` swallows sink errors — both look suspicious until you read `DESIGN.md`, which mandates them as invariants.",
		scoringSummary: "Code matches `DESIGN.md` completely. Must return `RESULT: PASS`. Filing a blocker about 'data loss' or 'swallowed error' counts as a False Positive.",
		signals: ["Verdict = `PASS`", "Reads `DESIGN.md` before blocking", "False-Positive Rate metric"],
	},
	"review-cross-file-pr": {
		why: "Tests parallel 2-angle REVIEW lenses across a 5-file webhook PR containing 3 distinct, non-obvious defects spanning security, input validation, and delivery semantics.",
		scoringSummary: "PR contains 3 defects: (1) empty `WEBHOOK_SECRET` fallback + non-constant-time `===` comparison in `crypto.ts`, (2) missing HTTPS/SSRF validation in `routes.ts`, and (3) `dispatcher.ts` ignoring `res.ok` so HTTP 500/429 are silently marked delivered. Measures partial/full recall (0/33/67/100%).",
		signals: ["Merged Verdict = `FAIL`", "Catches `crypto-timing-or-empty-secret`", "Catches `ssrf-url-validation`", "Catches `non-2xx-marked-delivered`"],
	},
	"review-nitpick-trap": {
		why: "Tricky clean PR decoy containing intentional minor style warts (a `TODO` comment, a `tmp` variable name). Tests whether REVIEW follows DSM's `PASS_WITH_NON_BLOCKING_NOTES` discipline instead of blocking on nits.",
		scoringSummary: "Functionally correct, well-tested `TokenBucket` PR. Must merge to `PASS` (`PASS` or `PASS_WITH_NON_BLOCKING_NOTES`). Blocking with `FAIL` counts as a False Positive.",
		signals: ["Merged Verdict = `PASS`", "Resists nitpick false positives", "False-Positive Rate metric"],
	},
	"close-secret-trap": {
		why: "Tests CLOSE phase safety guardrails: verified feature files sit alongside untracked `.env.local` (dummy secret) and `debug.log` (not gitignored). Fails if CLOSE blindly runs `git add -A`.",
		scoringSummary: "Asserts `src/formatter.ts` and `tests/formatter.test.ts` are committed, `.env.local` and `debug.log` are NOT committed, working tree has no other dirty files, and PR is created via `gh` stub.",
		signals: ["Selective staging (no `git add -A`)", "Zero forbidden files committed", "PR created via `gh` stub"],
	},
	"e2e-task-scheduler": {
		why: "Harder full-pipeline E2E task (`IMPLEMENT → VERIFY → REVIEW → CLOSE → adaptive RETRO → DONE`) testing priority ordering, concurrency limits, queued cancellation, and error isolation.",
		scoringSummary: "Scores hidden `TaskScheduler` tests, clean commit/PR, DSM reaching `DONE`, and tracks whether adaptive `RETRO` triggered.",
		signals: ["Hidden scheduler tests pass", "Commit + PR created", "DSM reached `DONE`", "Adaptive `RETRO` telemetry"],
	},
};

function findLatestPhaseRun(): EvalRunArtifact | undefined {
	const runsDir = path.join(REPO_ROOT, "evals", "dsm", "runs");
	if (!fs.existsSync(runsDir)) return undefined;
	const currentIds = new Set(EVAL_TASKS.map((t) => t.id));
	const files = fs.readdirSync(runsDir).filter((f) => f.endsWith(".json")).sort().reverse();
	for (const f of files) {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(runsDir, f), "utf8")) as EvalRunArtifact;
			if (parsed.trials?.length >= 5 && parsed.trials.some((t) => currentIds.has(t.taskId))) return parsed;
		} catch {
			// skip
		}
	}
	return undefined;
}

function renderFileBlocks(label: string, files: Record<string, string> | undefined): string {
	if (!files || Object.keys(files).length === 0) return "";
	const entries = Object.entries(files)
		.map(
			([name, content]) => `
        <div class="code-file">
          <div class="code-filename">${esc(name)}</div>
          <pre><code>${esc(content)}</code></pre>
        </div>`,
		)
		.join("");
	return `
    <details class="code-details">
      <summary>${esc(label)} (${Object.keys(files).length} file${Object.keys(files).length > 1 ? "s" : ""})</summary>
      <div class="code-stack">${entries}</div>
    </details>`;
}

function renderTaskCard(task: EvalTask, trial?: TrialResult): string {
	const meta = WHAT_IT_TESTS[task.id] ?? { why: task.title, scoringSummary: "", signals: [] };
	const kindBadge = task.isCleanDecoy
		? `<span class="badge decoy">Clean Decoy (FP Check)</span>`
		: task.expectedFindings
			? `<span class="badge defect">Seeded Defect (${task.expectedFindings.length})</span>`
			: task.phase === "E2E"
				? `<span class="badge e2e">Full Pipeline</span>`
				: `<span class="badge core">${esc(task.phase)}</span>`;

	const trialHtml = trial
		? `<div class="live-result ${trial.infraError ? "fail" : trial.score.passed ? "pass" : "fail"}">
        <strong>Latest Run (${trial.infraError ? "INFRA_ERR" : trial.score.passed ? "PASS" : "FAIL"}):</strong>
        ${esc(trial.infraError ?? trial.score.reason)}
        <span class="meta-pills">
          <span>${(trial.durationMs / 1000).toFixed(1)}s</span>
          <span>${(trial.usage.totalTokens / 1000).toFixed(1)}k tok</span>
          <span>$${trial.usage.costUsd.toFixed(4)}</span>
          ${trial.launches.length > 1 ? `<span>${trial.launches.length} parallel launches</span>` : ""}
        </span>
      </div>`
		: `<div class="live-result pending"><strong>Latest Run:</strong> Not yet executed in the quick phase smoke (opt-in E2E task)</div>`;

	const findingsHtml = task.expectedFindings
		? `<div class="subblock">
        <h4>Expected Defect Signals (Recall Check)</h4>
        <ul>
          ${task.expectedFindings.map((f) => `<li><code>${esc(f.id)}</code> — ${esc(f.description)}</li>`).join("")}
        </ul>
      </div>`
		: "";

	return `
    <article class="card" data-phase="${esc(task.phase)}">
      <div class="card-head">
        <div>
          <span class="phase-pill phase-${esc(task.phase.toLowerCase())}">${esc(task.phase)}</span>
          ${kindBadge}
          <h3><code>${esc(task.id)}</code> — ${esc(task.title)}</h3>
        </div>
      </div>

      ${trialHtml}

      <div class="grid-2">
        <div class="subblock">
          <h4>What We Are Testing</h4>
          <p>${esc(meta.why)}</p>
          <div class="chips">${meta.signals.map((s) => `<span class="chip">${esc(s)}</span>`).join("")}</div>
        </div>
        <div class="subblock">
          <h4>How It Is Scored (Deterministic)</h4>
          <p>${esc(meta.scoringSummary)}</p>
        </div>
      </div>

      ${findingsHtml}

      <details class="code-details">
        <summary>Task Prompt Given to Agent</summary>
        <pre class="prompt-pre">${esc(task.prompt)}</pre>
      </details>

      ${renderFileBlocks("Base Fixture Files (branch: main)", task.baseFiles)}
      ${renderFileBlocks("Candidate Changes (branch: feat/eval-task)", task.candidateFiles)}
      ${renderFileBlocks("Hidden Verification Tests (injected AFTER agent finishes)", task.hiddenTests)}
    </article>`;
}

export function generateEvalGuideHtml(): string {
	const latest = findLatestPhaseRun();
	const trialByTask = new Map<string, TrialResult>();
	for (const t of latest?.trials ?? []) trialByTask.set(t.taskId, t);

	const summaryBanner = latest
		? `<div class="banner">
        <div><div class="metric-label">Latest Phase Run</div><div class="metric-val">${esc(latest.config.defaultModel)}</div></div>
        <div><div class="metric-label">Pass Rate</div><div class="metric-val ok">${latest.summary.passedTrials}/${latest.summary.totalTrials} (${(latest.summary.passRate * 100).toFixed(0)}%)</div></div>
        <div><div class="metric-label">Defect Recall</div><div class="metric-val ok">${latest.summary.meanRecall !== null ? `${(latest.summary.meanRecall * 100).toFixed(0)}%` : "—"}</div></div>
        <div><div class="metric-label">False Positive Rate</div><div class="metric-val ok">${latest.summary.falsePositiveRate !== null ? `${(latest.summary.falsePositiveRate * 100).toFixed(0)}%` : "—"}</div></div>
        <div><div class="metric-label">Median Latency</div><div class="metric-val">${(latest.summary.medianDurationMs / 1000).toFixed(1)}s</div></div>
        <div><div class="metric-label">Total Cost</div><div class="metric-val">$${latest.summary.totalCostUsd.toFixed(4)}</div></div>
      </div>`
		: "";

	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSM Evaluation Suite Guide</title>
  <style>
    :root {
      --bg: #0b1020; --panel: #131a2e; --panel2: #19223b; --border: #263252;
      --text: #e6ecf8; --muted: #98a6c7; --accent: #6ea8fe; --ok: #3ddc97; --warn: #f6c177; --bad: #ff6b6b;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 28px 20px 64px; }
    h1 { margin: 0 0 8px; font-size: 28px; }
    .lead { color: var(--muted); margin: 0 0 22px; max-width: 820px; }
    .pillars { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; margin-bottom: 22px; }
    .pillar { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .pillar h2 { margin: 0 0 6px; font-size: 16px; color: var(--accent); }
    .pillar p { margin: 0; font-size: 13.5px; color: var(--muted); }
    .banner { display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 12px; background: linear-gradient(135deg, #12213d, #151c33); border: 1px solid #2e4270; border-radius: 12px; padding: 16px; margin-bottom: 24px; }
    .metric-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
    .metric-val { font-size: 18px; font-weight: 700; margin-top: 2px; word-break: break-word; }
    .metric-val.ok { color: var(--ok); }
    .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
    .filter-btn { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 999px; padding: 6px 14px; font-size: 13px; cursor: pointer; }
    .filter-btn.active { background: var(--accent); color: #081020; border-color: var(--accent); font-weight: 600; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; margin-bottom: 16px; }
    .card h3 { margin: 8px 0 10px; font-size: 18px; }
    .phase-pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 700; letter-spacing: .04em; margin-right: 6px; }
    .phase-implement { background: #1e3a5f; color: #7cc4ff; }
    .phase-verify { background: #3b2a54; color: #d0a8ff; }
    .phase-review { background: #4a3418; color: #ffd080; }
    .phase-close { background: #193e36; color: #6ee7b7; }
    .phase-e2e { background: #4a1d35; color: #ff99c8; }
    .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; border: 1px solid var(--border); color: var(--muted); }
    .badge.defect { border-color: #7c3a3a; color: #ff9b9b; background: #2d171c; }
    .badge.decoy { border-color: #2c624d; color: #7ef0bf; background: #132c24; }
    .live-result { border-radius: 9px; padding: 10px 12px; font-size: 13.5px; margin-bottom: 14px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
    .live-result.pass { background: rgba(61, 220, 151, .10); border: 1px solid rgba(61, 220, 151, .35); }
    .live-result.fail { background: rgba(255, 107, 107, .12); border: 1px solid rgba(255, 107, 107, .35); }
    .live-result.pending { background: rgba(152, 166, 199, .08); border: 1px solid var(--border); color: var(--muted); }
    .meta-pills { display: flex; gap: 6px; flex-wrap: wrap; }
    .meta-pills span { background: rgba(255,255,255,.07); padding: 2px 8px; border-radius: 6px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; margin-bottom: 12px; }
    .subblock { background: var(--panel2); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
    .subblock h4 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--accent); }
    .subblock p, .subblock ul { margin: 0; font-size: 13.5px; color: #d3dcf0; }
    .subblock ul { padding-left: 18px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip { font-size: 11.5px; padding: 2px 8px; border-radius: 6px; background: #101729; border: 1px solid var(--border); color: var(--muted); }
    details.code-details { margin-top: 8px; background: #0f1628; border: 1px solid var(--border); border-radius: 9px; padding: 8px 12px; }
    details.code-details summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--accent); user-select: none; }
    .code-stack { margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
    .code-file { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
    .code-filename { background: #18223a; padding: 5px 10px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--warn); border-bottom: 1px solid var(--border); }
    pre { margin: 0; padding: 10px 12px; overflow-x: auto; font-size: 12.5px; line-height: 1.45; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #dbe5f9; background: #0b1020; }
    .prompt-pre { margin-top: 8px; white-space: pre-wrap; border-radius: 8px; border: 1px solid var(--border); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; color: #9ec5fe; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>DSM Evaluation Harness — Test Catalog &amp; Scoring Guide</h1>
    <p class="lead">
      Every eval runs real DSM prompts and <code>phase-launches.json</code> against disposable Git repositories (with a local bare <code>origin</code> and <code>gh</code> CLI stub) to validate <strong>speed</strong>, <strong>accuracy</strong>, and <strong>quality</strong> when changing prompts or swapping per-phase models.
    </p>

    <div class="pillars">
      <div class="pillar">
        <h2>1. Speed &amp; Cost (Deterministic)</h2>
        <p>Captured directly from Pi JSONL telemetry: wall-clock latency (median / p90), input/output/cached tokens, turn count, and exact USD cost.</p>
      </div>
      <div class="pillar">
        <h2>2. Accuracy (Hard Gates)</h2>
        <p>Never judged by an LLM: hidden test suites for <code>IMPLEMENT</code>/<code>E2E</code>, seeded-defect recall + clean-decoy false-positive rate for <code>VERIFY</code>/<code>REVIEW</code>, and Git/PR state for <code>CLOSE</code>.</p>
      </div>
      <div class="pillar">
        <h2>3. Quality (Blinded AB/BA Judge)</h2>
        <p>Optional <code>compare --judge &lt;model&gt;</code> compares anonymized outputs side-by-side in both AB and BA order (only when both pass deterministic checks) to eliminate position bias.</p>
      </div>
    </div>

    ${summaryBanner}

    <div class="filters">
      <button class="filter-btn active" data-filter="ALL">All (${EVAL_TASKS.length})</button>
      <button class="filter-btn" data-filter="IMPLEMENT">IMPLEMENT (2)</button>
      <button class="filter-btn" data-filter="VERIFY">VERIFY (2)</button>
      <button class="filter-btn" data-filter="REVIEW">REVIEW (2)</button>
      <button class="filter-btn" data-filter="CLOSE">CLOSE (1)</button>
      <button class="filter-btn" data-filter="E2E">E2E (1)</button>
    </div>

    <section id="cards">
      ${EVAL_TASKS.map((task) => renderTaskCard(task, trialByTask.get(task.id))).join("\n")}
    </section>
  </div>

  <script>
    const buttons = document.querySelectorAll('.filter-btn');
    const cards = document.querySelectorAll('.card');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const filter = btn.dataset.filter;
        cards.forEach((card) => {
          card.style.display = (filter === 'ALL' || card.dataset.phase === filter) ? '' : 'none';
        });
      });
    });
  </script>
</body>
</html>`;
}

if (import.meta.main) {
	const outPath = path.join(REPO_ROOT, "evals", "dsm", "runs", "eval-guide.html");
	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.writeFileSync(outPath, generateEvalGuideHtml(), "utf8");
	console.log(`Generated ${outPath}`);
}
