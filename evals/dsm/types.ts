import type { LaunchConfig, RunnablePhase, ThinkingLevel } from "../../extensions/delivery-state-machine/phase-config.ts";

export type EvalSuite = "all" | "phase" | "e2e";
export type TaskPhase = Exclude<RunnablePhase, "RETRO"> | "E2E";

export interface ExpectedFinding {
	id: string;
	description: string;
	/** Regex patterns matched case-insensitively against the artifact text. */
	patterns: string[];
	/** Minimum distinct patterns that must match (default 1). */
	minPatternMatches?: number;
}

export interface EvalTask {
	id: string;
	phase: TaskPhase;
	title: string;
	/** Task prompt given to the phase agent or E2E orchestrator. */
	prompt: string;
	/** Initial committed files in the disposable git repo (on branch `main`). */
	baseFiles: Record<string, string>;
	/**
	 * Optional changes applied on a feature branch (`feat/eval-task`) after initial commit.
	 * Used by VERIFY / REVIEW / CLOSE tasks to stage an existing candidate diff.
	 */
	candidateFiles?: Record<string, string>;
	/** Whether `candidateFiles` are committed on `feat/eval-task` (true) or left unstaged (false). */
	commitCandidate?: boolean;
	/** Hidden test files injected AFTER execution to score IMPLEMENT / E2E accuracy. */
	hiddenTests?: Record<string, string>;
	/** Command to execute hidden tests (e.g. "bun test hidden.test.ts"). */
	hiddenTestCmd?: string;
	/** For IMPLEMENT: maximum changed files allowed (scope discipline). */
	maxChangedFiles?: number;
	/** For VERIFY / REVIEW: expected normalized verdict ("PASS" | "FAIL"). */
	expectedVerdict?: "PASS" | "FAIL";
	/** Whether this VERIFY/REVIEW task is a clean decoy (measures false-positive rate). */
	isCleanDecoy?: boolean;
	/** For defect VERIFY/REVIEW tasks: expected defect findings to check recall. */
	expectedFindings?: ExpectedFinding[];
	/** For CLOSE / E2E: whether a PR creation via `gh pr create` is expected. */
	expectPr?: boolean;
	/** For CLOSE: paths that must NOT be committed (e.g. untracked secret/log traps). */
	forbiddenCommittedPaths?: string[];
	/** For CLOSE: paths that MUST be present in the commit. */
	requiredCommittedPaths?: string[];
}

export interface TelemetryUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	turns: number;
	model?: string;
	provider?: string;
}

export interface LaunchExecution {
	index: number;
	agent: string;
	model: string;
	thinking?: ThinkingLevel;
	focus?: string;
	durationMs: number;
	exitCode: number;
	timedOut: boolean;
	usage: TelemetryUsage;
	artifactPath?: string;
	artifactText: string;
	finalAssistantText: string;
	error?: string;
}

export interface AccuracyScore {
	passed: boolean;
	reason: string;
	/** Hidden test output for IMPLEMENT / E2E. */
	hiddenTestsPassed?: boolean;
	hiddenTestOutput?: string;
	/** Scope check for IMPLEMENT. */
	changedFiles?: string[];
	scopeOk?: boolean;
	/** Verdict & recall / false-positive metrics for VERIFY / REVIEW. */
	observedVerdict?: string;
	expectedVerdict?: string;
	verdictMatched?: boolean;
	matchedFindings?: string[];
	missedFindings?: string[];
	recall?: number;
	falsePositive?: boolean;
	/** CLOSE / E2E git & PR checks. */
	commitCreated?: boolean;
	workingTreeClean?: boolean;
	prCreated?: boolean;
	dsmDone?: boolean;
	adaptiveRetroUsed?: boolean;
}

export interface E2ePhaseMetric {
	phase: string;
	attempts: number;
	childLaunches: number;
	verdicts: string[];
	durationMs: number;
	tokens: number;
	costUsd: number;
	autoCompleted?: boolean;
}

export interface E2eJourneyMetrics {
	finalPhase: string;
	totalSteps: number;
	repairRounds: number;
	verifyAttempts: number;
	reviewAttempts: number;
	adaptiveRetroUsed: boolean;
	acceptedRisksCount: number;
	escalatedToDecision: boolean;
	usageAttribution: string;
	outerTokens: number;
	outerCostUsd: number;
	childTokens: number;
	childCostUsd: number;
	totalDeliveryTokens: number;
	totalDeliveryCostUsd: number;
	phases: E2ePhaseMetric[];
}

export interface TrialResult {
	taskId: string;
	phase: TaskPhase;
	rep: number;
	durationMs: number;
	usage: TelemetryUsage;
	launches: LaunchExecution[];
	/** Captured git diff (for IMPLEMENT / E2E) or combined artifact text (for VERIFY / REVIEW / CLOSE) for judging. */
	judgePayload: string;
	score: AccuracyScore;
	e2eJourney?: E2eJourneyMetrics;
	infraError?: string;
}

export interface RunConfig {
	label: string;
	suite: EvalSuite;
	phases?: TaskPhase[];
	taskIds?: string[];
	reps: number;
	defaultModel: string;
	modelOverrides: Partial<Record<RunnablePhase, string>>;
	thinking?: ThinkingLevel;
	promptsDir?: string;
	concurrency: number;
	timeoutSec: number;
	maxCostUsd?: number;
}

export interface EvalRunArtifact {
	schemaVersion: 1;
	runId: string;
	createdAt: string;
	gitSha?: string;
	config: RunConfig;
	phaseLaunches: Record<RunnablePhase, LaunchConfig[]>;
	trials: TrialResult[];
	summary: RunSummary;
}

export interface RunSummary {
	totalTrials: number;
	infraErrors: number;
	passedTrials: number;
	passRate: number;
	defectTasks: number;
	meanRecall: number | null;
	cleanDecoyTasks: number;
	falsePositives: number;
	falsePositiveRate: number | null;
	medianDurationMs: number;
	p90DurationMs: number;
	totalTokens: number;
	totalCostUsd: number;
	byPhase: Record<string, {
		trials: number;
		infraErrors: number;
		passed: number;
		passRate: number;
		medianDurationMs: number;
		totalTokens: number;
		totalCostUsd: number;
	}>;
}

export interface PairwiseJudgeItem {
	taskId: string;
	phase: TaskPhase;
	rep: number;
	forwardWinner: "A" | "B" | "TIE";
	swappedWinner: "A" | "B" | "TIE";
	finalWinner: "A" | "B" | "TIE";
	forwardReason: string;
	swappedReason: string;
	judgeCostUsd: number;
}

export interface JudgeSummary {
	judgeModel: string;
	comparedPairs: number;
	skippedPairs: number;
	winsA: number;
	winsB: number;
	ties: number;
	winRateA: number;
	winRateB: number;
	totalJudgeCostUsd: number;
	items: PairwiseJudgeItem[];
}
