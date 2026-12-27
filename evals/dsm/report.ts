import type { EvalRunArtifact, JudgeSummary } from "./types.ts";

function pct(v: number | null): string {
	if (v === null) return "—";
	return `${(v * 100).toFixed(0)}%`;
}

function sec(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

function tokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function usd(v: number): string {
	return `$${v.toFixed(4)}`;
}

function deltaPct(base: number, cand: number, lowerIsBetter = false): string {
	if (base === 0) return "";
	const diff = ((cand - base) / base) * 100;
	const sign = diff > 0 ? "+" : "";
	const tag = lowerIsBetter ? (diff < -2 ? " faster/cheaper" : diff > 2 ? " slower/pricier" : "") : "";
	return ` (${sign}${diff.toFixed(0)}%${tag})`;
}

function escCell(s: string): string {
	return s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function formatRunReport(run: EvalRunArtifact): string {
	const s = run.summary;
	const lines: string[] = [
		`# DSM Eval Run: ${run.config.label}`,
		"",
		`- **Run ID:** \`${run.runId}\``,
		`- **Git SHA:** \`${run.gitSha ?? "unknown"}\``,
		`- **Default Model:** \`${run.config.defaultModel}\``,
		...(Object.keys(run.config.modelOverrides).length > 0
			? [`- **Model Overrides:** ${Object.entries(run.config.modelOverrides).map(([k, v]) => `${k}=\`${v}\``).join(", ")}`]
			: []),
		...(run.config.promptsDir ? [`- **Prompts Dir:** \`${run.config.promptsDir}\``] : []),
		"",
		"## Summary",
		"",
		"| Metric | Value |",
		"|---|---|",
		`| Pass Rate | ${s.passedTrials}/${s.totalTrials - s.infraErrors} (${pct(s.passRate)})${s.infraErrors > 0 ? `, ${s.infraErrors} infra err` : ""} |`,
		`| Defect Recall | ${pct(s.meanRecall)} (${s.defectTasks} trials) |`,
		`| False Positive Rate | ${pct(s.falsePositiveRate)} (${s.falsePositives}/${s.cleanDecoyTasks}) |`,
		`| Median / P90 Latency | ${sec(s.medianDurationMs)} / ${sec(s.p90DurationMs)} |`,
		`| Total Tokens | ${tokens(s.totalTokens)} |`,
		`| Total Est. Cost | ${usd(s.totalCostUsd)} |`,
		"",
		"## By Phase",
		"",
		"| Phase | Pass | Median Time | Tokens | Cost |",
		"|---|---|---|---|---|",
	];

	for (const [phase, b] of Object.entries(s.byPhase)) {
		const scored = b.trials - (b.infraErrors ?? 0);
		const infraSuffix = b.infraErrors ? `, ${b.infraErrors} infra err` : "";
		lines.push(`| ${phase} | ${b.passed}/${scored} (${pct(b.passRate)})${infraSuffix} | ${sec(b.medianDurationMs)} | ${tokens(b.totalTokens)} | ${usd(b.totalCostUsd)} |`);
	}

	lines.push("", "## Trials", "", "| Task | Phase | Rep | Status | Time | Tokens | Cost | Notes |", "|---|---|---|---|---|---|---|---|");
	for (const t of run.trials) {
		const status = t.infraError ? "INFRA_ERR" : t.score.passed ? "PASS" : "FAIL";
		const note = escCell(t.infraError ?? t.score.reason);
		lines.push(`| ${t.taskId} | ${t.phase} | ${t.rep} | ${status} | ${sec(t.durationMs)} | ${tokens(t.usage.totalTokens)} | ${usd(t.usage.costUsd)} | ${note} |`);
	}

	const e2eTrials = run.trials.filter((t) => Boolean(t.e2eJourney));
	if (e2eTrials.length > 0) {
		lines.push("", "## E2E Delivery Experience");
		for (const t of e2eTrials) {
			const j = t.e2eJourney!;
			lines.push(
				"",
				`### \`${t.taskId}\` #${t.rep} — Final: \`${j.finalPhase}\` (${sec(t.durationMs)})`,
				`- **Friction:** ${j.repairRounds} repair round(s), ${j.verifyAttempts} VERIFY attempt(s), ${j.reviewAttempts} REVIEW attempt(s), adaptive RETRO: **${j.adaptiveRetroUsed ? "yes (auto)" : "no"}**, escalated: **${j.escalatedToDecision ? "yes" : "no"}**`,
				`- **Cost / Tokens (${j.usageAttribution}):** Total ${tokens(j.totalDeliveryTokens)} (${usd(j.totalDeliveryCostUsd)}) = Outer ${tokens(j.outerTokens)} (${usd(j.outerCostUsd)}) + Children ${tokens(j.childTokens)} (${usd(j.childCostUsd)})`,
				"",
				"| Phase | Attempts | Launches | Verdicts | Child Time | Child Tokens | Child Cost |",
				"|---|---|---|---|---|---|---|",
			);
			for (const p of j.phases) {
				const verdicts = p.autoCompleted ? "DONE (auto)" : p.verdicts.join(", ") || "—";
				lines.push(`| ${p.phase} | ${p.attempts} | ${p.childLaunches} | ${verdicts} | ${sec(p.durationMs)} | ${tokens(p.tokens)} | ${usd(p.costUsd)} |`);
			}
		}
	}

	return lines.join("\n");
}

export function formatCompareReport(runA: EvalRunArtifact, runB: EvalRunArtifact, judge?: JudgeSummary): string {
	const a = runA.summary;
	const b = runB.summary;

	const lines: string[] = [
		`# DSM Eval Comparison: ${runA.config.label} (A) vs ${runB.config.label} (B)`,
		"",
		"| Variant | Pass Rate | Recall | FP Rate | Judge Win | Median Time | Tokens | Est. Cost |",
		"|---|---|---|---|---|---|---|---|",
		`| **A:** ${runA.config.label} | ${a.passedTrials}/${a.totalTrials - a.infraErrors} (${pct(a.passRate)}) | ${pct(a.meanRecall)} | ${pct(a.falsePositiveRate)} | ${judge ? `${judge.winsA}/${judge.comparedPairs} (${pct(judge.winRateA)})` : "—"} | ${sec(a.medianDurationMs)} | ${tokens(a.totalTokens)} | ${usd(a.totalCostUsd)} |`,
		`| **B:** ${runB.config.label} | ${b.passedTrials}/${b.totalTrials - b.infraErrors} (${pct(b.passRate)}) | ${pct(b.meanRecall)} | ${pct(b.falsePositiveRate)} | ${judge ? `${judge.winsB}/${judge.comparedPairs} (${pct(judge.winRateB)})` : "—"} | ${sec(b.medianDurationMs)}${deltaPct(a.medianDurationMs, b.medianDurationMs, true)} | ${tokens(b.totalTokens)}${deltaPct(a.totalTokens, b.totalTokens, true)} | ${usd(b.totalCostUsd)}${deltaPct(a.totalCostUsd, b.totalCostUsd, true)} |`,
	];

	if (judge) {
		lines.push(
			"",
			`## Blinded Pairwise Judge (\`${judge.judgeModel}\`, AB+BA position-swapped)`,
			"",
			`- Compared: **${judge.comparedPairs}** pairs (skipped ${judge.skippedPairs} where either side failed deterministic checks)`,
			`- Result: **A wins ${judge.winsA}**, **B wins ${judge.winsB}**, **Ties ${judge.ties}** (judge cost: ${usd(judge.totalJudgeCostUsd)})`,
			"",
			"| Task | Phase | Rep | AB | BA (mapped) | Final | Rationale |",
			"|---|---|---|---|---|---|---|",
		);
		for (const item of judge.items) {
			const rationale = item.forwardWinner !== item.swappedWinner
				? `AB: ${item.forwardReason} / BA: ${item.swappedReason}`
				: item.forwardReason;
			lines.push(`| ${item.taskId} | ${item.phase} | ${item.rep} | ${item.forwardWinner} | ${item.swappedWinner} | **${item.finalWinner}** | ${escCell(rationale)} |`);
		}
	}

	return lines.join("\n");
}
