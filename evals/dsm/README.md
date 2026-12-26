# DSM Evaluation Harness (`evals/dsm`)

A lean, real-execution evaluation harness for the Delivery State Machine (DSM). It validates **speed**, **accuracy**, and **quality** when you change **prompts** or swap **per-phase models**.

## What It Measures

1. **Speed & Cost (100% deterministic):** Wall-clock latency (median / p90), input/output/cached tokens, and estimated USD cost from Pi JSON telemetry.
2. **Accuracy (100% deterministic — hard gates):**
   - `IMPLEMENT`: Hidden verification test suite injected after execution + diff scope check.
   - `VERIFY` & `REVIEW`: Seeded-defect fixtures (measures **recall**) paired with clean decoy fixtures (measures **false-positive rate**). `REVIEW` runs all configured parallel reviewers (with their `focus` lenses) and merges verdicts using DSM semantics.
   - `CLOSE`: Clean working tree, commit ahead of `main`, and PR creation via a local `gh` stub.
   - `E2E`: Full DSM pipeline (`IMPLEMENT → VERIFY → REVIEW → CLOSE → RETRO → DONE`) scored on hidden tests, commit/PR state, and `DONE` completion.
3. **Quality (Blinded Pairwise AB/BA LLM-as-Judge):**
   - Optional pairwise comparator (`compare --judge <model>`) run **only** on matching pairs where both sides passed deterministic accuracy checks.
   - Position-swapped (`A vs B` and `B vs A`) to eliminate position bias; inconsistent orders resolve to `TIE`.

## Commands

```bash
# List available tasks
npm run eval:dsm -- list

# Dry-run to inspect resolved config & tasks without calling models
npm run eval:dsm -- run --suite phase --dry-run

# Run phase evals with OpenRouter DeepSeek (default)
npm run eval:dsm -- run --suite phase --label baseline --reps 2

# Test a per-phase model swap (e.g., swap REVIEW model only)
npm run eval:dsm -- run --suite phase --phase REVIEW \
  --model openrouter/~deepseek/deepseek-flash-latest \
  --model-override REVIEW=openrouter/~deepseek/deepseek-pro-latest \
  --label review-pro --reps 2

# Test candidate prompt changes against baseline
npm run eval:dsm -- run --suite phase \
  --prompts-dir ./extensions/delivery-state-machine \
  --label prompt-candidate --reps 2

# Run full E2E delivery eval
npm run eval:dsm -- run --suite e2e --label e2e-deepseek --timeout 300

# Import real-world PR review tasks from Martian CodeReviewBench (cal.com TypeScript, grafana Go, sentry Python, etc.)
npm run eval:dsm -- import-martian --repo cal_dot_com --limit 5

# Run DSM REVIEW against the imported real-world PRs
npm run eval:dsm -- run --dataset evals/dsm/datasets/martian-cal_dot_com.json \
  --model openrouter/nvidia/nemotron-3.5-lightning:free \
  --label martian-calcom --concurrency 2

# Compare two runs (+ optional blinded AB/BA quality judge using a different model family)
npm run eval:dsm -- compare evals/dsm/runs/run-a.json evals/dsm/runs/run-b.json \
  --judge openrouter/google/gemini-flash-latest \
  --out evals/dsm/runs/comparison.md
```

## Run Artifacts

Results are written to `evals/dsm/runs/` (gitignored) as both `.json` (raw telemetry, scores, and judge payloads) and `.md` (summary table).
