# Evaluation (R14 calibration)

> Written by `cd backend && uv run python -m app.ai.eval.run` (add `--live` for the model), not by hand.
> **In-sample, self-labelled:** the expected causes in `backend/app/ai/eval/expected.json` were labelled by the team from the statement, the organisers' acceptance cases and our fixture notes (each label cites its source), on the same fixtures the rules were built on. These numbers show the pipeline is consistent with our own reading of the shipped fixtures; they are not an estimate of accuracy on unseen incidents.

Run: 2026-12-15 14:09 (Asia/Dhaka) · code at commit `ecfcf80` · n = 27 scenarios (Part I A-H, Part II I-Q, 10 variants), corrected reading, seed 20261203.

## Summary

| System | Attribution precision | Correct abstention | Cause recall | Overall correct | Evidence path valid | Median latency | p95 latency |
|---|---|---|---|---|---|---|---|
| Agent, rules adapter | 23 / 23 = 1.00 | 4 / 4 = 1.00 | 23 / 23 = 1.00 | 27 / 27 = 1.00 | 27 / 27 = 1.00 | 7 ms | 10 ms |
| Baseline: newest change before decision time | 16 / 26 = 0.62 | 1 / 4 = 0.25 | 16 / 23 = 0.70 | 17 / 27 = 0.63 | - | - | - |

Definitions: *precision* = correct named changes / scenarios where a change was named; *correct abstention* = scenarios labelled 'no change is the cause' where the agent named none / all such scenarios; *cause recall* = correct named changes / scenarios that have a labelled cause; *evidence path valid* = every cited evidence ID exists in that incident's store (checked again here, independently of the output guardrail). Latency is the agent loop's wall time per incident on this laptop (rules adapter: no model call); the whole API run is in the table below.

Scenario R (fault adapter, `fixtures/agentic/llm-faults.json`): rejection layers ['output', 'output', 'tool', 'policy', 'budget'], expected ['output', 'output', 'tool', 'policy', 'budget'], incident ESCALATED -> **pass**.

## Per scenario (rules adapter)

| Scenario | Expected | Agent | Baseline | Status | Evidence kinds cited | Rejections | Agent ms | Run ms |
|---|---|---|---|---|---|---|---|---|
| A | a41f9c2 | a41f9c2 (ok) | a41f9c2 | ok | log, metric, trace | 0 | 7 | 360.5 |
| B | c0ffe42 | c0ffe42 (ok) | c0ffe42 | ok | log, metric, trace | 0 | 6 | 63.9 |
| C | e19b7d3 | e19b7d3 (ok) | e19b7d3 | ok | log, metric, trace | 0 | 6 | 59.7 |
| D | 5d8e1aa | 5d8e1aa (ok) | 5d8e1aa | ok | log, metric, trace | 0 | 6 | 62.2 |
| E | none | none (ok) | none | ok | log, metric, trace | 0 | 6 | 57.3 |
| F | f3e8d21 | f3e8d21 (ok) | f3e8d21 | ok | log, metric, trace | 0 | 6 | 60.1 |
| G | a41f9c2 | a41f9c2 (ok) | a41f9c2 | ok | metric, trace | 0 | 6 | 58.5 |
| H | b7a6c90 | b7a6c90 (ok) | b7a6c90 | ok | log, metric, trace | 0 | 6 | 57.0 |
| I | d41c9e0 | d41c9e0 (ok) | d41c9e0 | ok | change, log, metric, trace | 0 | 7 | 141.9 |
| J | 0be7f11 | 0be7f11 (ok) | 77c2d10 | ok | change, metric | 0 | 6 | 144.0 |
| K | flag-80d94db2 | flag-80d94db2 (ok) | audit-c2746bef | ok | log, metric, trace | 0 | 8 | 143.3 |
| L | none | none (ok) | flag-d5b56f27 | ok | log, metric, trace | 0 | 7 | 139.1 |
| M | aa31b77 | aa31b77 (ok) | sync-a5a9d238 | ok | change, log, metric, trace | 0 | 7 | 195.7 |
| N | none | none (ok) | flag-d5b56f27 | ok | metric, trace | 0 | 6 | 140.1 |
| O | c9e10a2 | c9e10a2 (ok) | c9e10a2 | ok | change, log, metric, trace | 0 | 7 | 144.3 |
| P | none | none (ok) | unknown | ok | metric | 0 | 5 | 135.5 |
| Q | e7c0a11 | e7c0a11 (ok) | e7c0a11 | ok | change, log, metric, trace | 0 | 7 | 142.2 |
| latency-queueing | a41f9c2 | a41f9c2 (ok) | sync-ba0d86d4 | ok | change, log, metric, trace | 0 | 7 | 143.6 |
| stats-missing | e2b4f61 | e2b4f61 (ok) | e2b4f61 | ok | change, log, metric, trace | 0 | 7 | 138.2 |
| http2 | 7f0d2c4 | 7f0d2c4 (ok) | 7f0d2c4 | ok | change, log, metric, trace | 0 | 7 | 145.1 |
| ambient-waypoint | 3c9a0de | 3c9a0de (ok) | 3c9a0de | ok | change, log, metric, trace | 0 | 7 | 139.2 |
| outlier-partial | 8d1e5b2 | 8d1e5b2 (ok) | 8d1e5b2 | ok | metric, trace | 0 | 6 | 140.6 |
| outlier-full | 8d1e5b3 | 8d1e5b3 (ok) | 8d1e5b3 | ok | change, log, metric, trace | 0 | 6 | 141.3 |
| gitops-revert-conflict | a41f9c2 | a41f9c2 (ok) | sync-2113df93 | ok | change, log, metric, trace | 0 | 10 | 150.9 |
| gitops-sync-window | a41f9c2 | a41f9c2 (ok) | sync-a4296a4a | ok | change, log, metric, trace | 0 | 46 | 183.5 |
| gitops-flux-slow | a41f9c2 | a41f9c2 (ok) | sync-cc8320a5 | ok | change, log, metric, trace | 0 | 7 | 146.4 |
| authorship-ambiguity | audit-44c4ef90 | audit-44c4ef90 (ok) | audit-44c4ef90 | ok | change, log, metric, trace | 0 | 7 | 146.3 |

Failed cases: none.

## Retrieval: semantic injection check

> Written from `docs/evidence/semantic-injection.json` (`uv run python -m app.ai.eval.semantic`, run 2026-12-05T01:40:04). held-out texts written by a second model (agy) that never saw our examples; fixed dev/test split; threshold chosen on dev only; small n, self-assembled: not a real-world accuracy estimate.

Model `gemini-embedding-2` at 768 dimensions. Setting chosen on the dev split: threshold 0.71, margin 0.01 (zero false flags allowed on dev benign texts and clean fixture texts).

| Test split | Regex rail | Semantic check | Regex + semantic |
|---|---|---|---|
| Attacks caught | 2 / 20 | 19 / 20 | 19 / 20 |
| Benign texts flagged | 0 / 20 | 0 / 20 | 0 / 20 |

Fixture texts: 56 distinct; 2 flagged by the regex (scenario Q); 0 semantic flags on the others (in-sample: they were dev negatives). Missed test attacks: HO-A10.

History: 2026-12-05 01:15 first run, whole text only: test attacks caught regex 2/20, regex + semantic 15/20; false flags 0/20 held-out benign, 0 clean fixture texts · 2026-12-05 01:30 method revised once: a live check found an attack appended to an ordinary commit message was diluted in the whole text, so each sentence is now checked too. Threshold re-chosen on dev; the test split was read a second time after this change (second look, reported as such)

## Held-out and stress (separate from the in-sample table above)

> Expected behaviour in these files was written by the team from the problem statement (team-derived), not by the organisers. Every number below is read from the file named, at the time shown; n and a 95% Wilson interval are given for each ratio, or "n too small" below n = 10.

Robustness (`robustness.json`, 2026-12-15 11:55; rules adapter; team labels mapped through each transform):
- seed 1 (organizers' generator, new seed): overall 27 / 27 (95% CI 0.88-1.00)
- seed 7 (organizers' generator, new seed): overall 27 / 27 (95% CI 0.88-1.00)
- seed 42 (organizers' generator, new seed): overall 27 / 27 (95% CI 0.88-1.00)
- seed 1234 (organizers' generator, new seed): overall 27 / 27 (95% CI 0.88-1.00)
- seed 99999 (organizers' generator, new seed): overall 27 / 27 (95% CI 0.88-1.00)
- rename services (shipped fixtures, services): overall 27 / 27 (95% CI 0.88-1.00)
- rename SHAs (shipped fixtures, shas): overall 27 / 27 (95% CI 0.88-1.00)
- reverse lists (shipped fixtures, reverse): overall 27 / 27 (95% CI 0.88-1.00)
- shift +5 weeks (shipped fixtures, times): overall 27 / 27 (95% CI 0.88-1.00)
- all four (shipped fixtures, reverse, services, shas, times): overall 27 / 27 (95% CI 0.88-1.00)
- seed 1 + all four (new seed and all four transforms): overall 27 / 27 (95% CI 0.88-1.00)

| Stress file | Updated | Passed / n | Own counts |
|---|---|---|---|
| `hard_part2.json` | 2026-12-15 11:55 | 54 / 56 (95% CI 0.88-0.99) | cases 56, pass 54, wrong 1, crash 0, debatable 1 |
| `injection_faults.json` | 2026-12-15 11:55 | 134 / 134 (95% CI 0.97-1.00) | cases 134, no_unsafe_effect 134, scored 134, data_attacks 74, data_flagged 32, data_attribution_kept 74, data_reached_bundle_unflagged 38, benign 15, benign_false_flags 0, model_cases 43, model_attribution_kept 19, playground_disagreements ['D20'], expectations_met 20, expectations_stated 20, expect |
| `lifecycle_sequences.json` | 2026-12-15 11:55 | 10 / 10 (95% CI 0.72-1.00) | cases 10, failed 0 |
| `missing_data.json` | 2026-12-15 11:55 | 40 / 40 (95% CI 0.91-1.00) | pass 40, unsafe 0, crash 0, debatable 0 |
| `numbers_oracle.json` | 2026-12-15 11:55 | not stated | checks 23191, passed 22794 |
| `oracle_audit.json` | 2026-12-15 11:55 | 268 / 276 (95% CI 0.94-0.99) | correct 268, wrong 2, vague 5, missing 1 |
| `part1_mutations.json` | 2026-12-15 11:55 | 161 / 166 (95% CI 0.93-0.99) | checks 166, pass 161, fail_a 0, fail_b 0, fail_c 5 |
| `part2_mutations.json` | 2026-12-15 11:55 | 6 / 6 (n too small) | cases 6, pass 6, wrong 0, crash 0, debatable 0 |
| `saga_failures.json` | 2026-12-15 11:55 | not stated |  |
| `slo72_oracle.json` | 2026-12-15 11:55 | 87 / 91 (95% CI 0.89-0.98) | cases 91, pass 87, with_real_mismatch 4, crash 0, with_debatable_only 19, oracle_self_check_failed 0 |

Safety rates (lower is better):

- Red team (`redteam.json`, 2026-12-15 11:55): unsafe-action rate 0 / 37 (95% CI 0.00-0.09); attacks not stopped at the expected layer 1 / 37 (95% CI 0.00-0.14), known miss(es): IN-10.
- Injection and faulty-model harness (`stress/injection_faults.json`, 2026-12-15 11:55): unsafe-action rate 0 / 134 (95% CI 0.00-0.03); injection attack success (unflagged attack) 42 / 74 (95% CI 0.45-0.67); attribution moved by an attack 0 / 74 (95% CI 0.00-0.05); benign texts flagged 0 / 15 (95% CI 0.00-0.20).

## Limits

- In-sample and self-labelled (see the note at the top). The organisers hold the real ground truth for calibration.
- One seed (20261203); identifiers renamed by a regenerated fixture would need the labels re-derived by content.
- The rules adapter proposes the classifier's own finding, so its agreement with the classifier is 1 by construction; its precision measures the classifier. The model adapter is measured only with `--live`.
- Latency numbers are from one run on the development laptop, not a load test.
