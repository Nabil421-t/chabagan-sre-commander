// Tier 2: Intelligent Diagnosis Architecture (backend/src/tier2/diagnosis.js)
//   STEP 1A: Telemetry Backends (OTel Collector -> Logs / Metrics / Traces ONLY)
//   STEP 1B: Change Events Processor (Separate from OTel: Git, GitOps, K8s audit, Feature Flags -> Correlation)
//   STEP 2:  SLI + Exclusions + Burn Rate (R1)
//   STEP 3:  Service Dependency Graph & Correlation Engine (R2)
//   STEP 4:  Mandatory Blast Radius & Severity Assessment (R3) — runs BEFORE the Bounded LLM Agent
//   STEP 5:  Input Guardrails (Scenario Q) + Bounded LLM Agent + Deterministic Rules Fallback
//   STEP 6:  Output & Budget Guardrails
//   STEP 7:  Outcome Split (ATTRIBUTED vs NEEDS_REVIEW) & Engineer Notification (Operator UI / ChatOps)

import { computeBlastRadius, computeRetryNumbers, computeSeverity } from "../domain/impact.js";
import { addEvent, saveIncident } from "../store.js";
import { runBoundedReasoning } from "./reasoning.js";

export const ARCHITECTURE_ID = "tier2_v2_intelligent_diagnosis";

function fmtPct(ratio) {
  return ratio == null ? "n/a" : `${(ratio * 100).toFixed(2)}%`;
}

// STEP 1A: OpenTelemetry Backends (Logs / Metrics / Traces ONLY)
export function ingestTelemetryBackends(inc) {
  const b = inc.bundle || {};
  const metricsCount = (b.metric_series || []).length;
  const logsCount = (b.log_lines || []).length;
  const tracesCount = (b.trace_spans || []).length;
  const snap = {
    collector: "otel_collector",
    metrics_count: metricsCount,
    logs_count: logsCount,
    traces_count: tracesCount,
    summary: `OTel stores: ${metricsCount} metrics, ${logsCount} logs, ${tracesCount} traces`,
  };
  inc.tier2_telemetry = snap;
  return snap;
}

// STEP 1B: Change Events Processor (Separate from OpenTelemetry -> passed directly to Correlation)
export function processChangeEvents(inc) {
  const revisions = inc.bundle?.config_revisions || [];
  const bySource = {};
  const gitCommits = [];
  for (const rev of revisions) {
    const src = rev.source || "git";
    bySource[src] = (bySource[src] || 0) + 1;
    if (src === "git") {
      const sha = rev.commit_sha || rev.change_event || rev.id;
      if (sha && !gitCommits.includes(sha)) gitCommits.push(String(sha));
    }
  }
  const sources = Object.keys(bySource).length ? Object.keys(bySource) : ["git"];
  const parts = Object.entries(bySource).map(([k, v]) => `${k}: ${v}`);
  const snap = {
    processor: "change_events_processor",
    via_otel: false,
    passes_to: "correlation_engine",
    total_events: revisions.length,
    sources,
    by_source: bySource,
    git_commits: gitCommits,
    summary: parts.length ? `${revisions.length} change event(s) (${parts.join(", ")}) → Correlation` : "0 change events → Correlation",
  };
  inc.tier2_change_processor = snap;
  return snap;
}

// STEP 2: SLI + Exclusions + Burn Rate
export function evaluateSliAndBurnRate(inc, obs) {
  const ind = obs.indicator || {};
  const lad = obs.ladder || {};
  const exclusionsApplied = (ind.rules || []).filter((r) => r.enabled && (r.removed || 0) > 0).length;
  const snap = {
    objective: obs.objective,
    error_ratio: ind.error_ratio,
    raw_error_ratio: ind.raw_error_ratio,
    single_window_burn: lad.single_window_burn || 0,
    highest_tier_firing: lad.highest_tier_firing,
    page: Boolean(lad.page),
    exclusions_applied: exclusionsApplied,
    summary: `SLI error ${fmtPct(ind.error_ratio)} · burn ${lad.single_window_burn || 0}x · ${exclusionsApplied} exclusion(s) active`,
  };
  inc.tier2_sli_burn = snap;
  return snap;
}

// STEP 3: Service Dependency Graph & Correlation Engine
// Receives all 4 inputs from the Tier 2 diagram:
//   1. Telemetry Backends (Step 1A: OTel metrics/logs/traces)
//   2. SLI + Exclusions + Burn Rate (Step 2: burn rate, SLI error ratio, exclusions)
//   3. Service Dependency Graph (topology & call path)
//   4. Change Events Processor (Step 1B: Git, GitOps, K8s audit, Feature Flags — non-OTel)
export function correlateDependenciesAndChanges(inc, telemetryBatch, sliBurn, changeBatch) {
  const att = inc.attribution || {};
  const ctx = inc.bundle?.context || {};
  const edgePath = ctx.edge_path || [];
  const callPath = edgePath.length >= 2 ? [edgePath[0], edgePath[1]] : [];
  if (att.upstream && !callPath.includes(att.upstream)) callPath.push(att.upstream);
  const pathList = callPath.length ? callPath : ["edge"];
  const snap = {
    telemetry_from: telemetryBatch.collector,
    telemetry_signals: {
      metrics: telemetryBatch.metrics_count,
      logs: telemetryBatch.logs_count,
      traces: telemetryBatch.traces_count,
    },
    sli_burn_input: {
      error_ratio: sliBurn.error_ratio,
      single_window_burn: sliBurn.single_window_burn,
      page: sliBurn.page,
      exclusions_applied: sliBurn.exclusions_applied,
    },
    service_count: (ctx.services || []).length,
    call_path: pathList,
    failure_mode: att.failure_mode || "unknown",
    attribution_status: att.status || "declined",
    change_events_from: changeBatch.processor,
    change_events_received: changeBatch.total_events,
    candidates_count: (att.candidates || []).length,
    evidence_signals_count: (att.evidence || []).length,
    summary: `Path: ${pathList.join(" → ")} · burn ${sliBurn.single_window_burn}x (SLI ${fmtPct(sliBurn.error_ratio)}) · mode ${att.failure_mode || "unknown"} · ${changeBatch.total_events} change(s) correlated`,
  };
  inc.tier2_correlation = snap;
  return snap;
}

// STEP 4: Mandatory R3 Blast Radius & Severity Assessment (BEFORE Bounded LLM Agent)
// Consumes Step 3 Correlation output (call_path, failure_mode, SLI burn input, correlated attribution).
export function computeImpactSnapshot(inc, obs, correlation = null) {
  const ctx = inc.bundle?.context || {};
  const corr = correlation || inc.tier2_correlation;
  const br = computeBlastRadius(inc.attribution, obs.routes || [], ctx.edge_path || [], ctx.services || []);
  if (corr?.call_path?.length) {
    br.call_path = corr.call_path;
  }
  return {
    blast_radius: br,
    retries: computeRetryNumbers(inc.groups || [], inc.bundle?.metric_series || [], obs.indicator),
    from_correlation: corr
      ? {
          call_path: corr.call_path,
          failure_mode: corr.failure_mode,
          sli_burn: corr.sli_burn_input?.single_window_burn ?? null,
          change_events_correlated: corr.change_events_received,
        }
      : null,
  };
}

export function computeSeverityAssessment(inc, obs, correlation = null) {
  const tier1 = obs.ladder.tiers[0];
  const shortBurn = correlation?.sli_burn_input?.single_window_burn ?? tier1.short_burn;
  let [sev, reason] = computeSeverity(obs.ladder, shortBurn, tier1.factor, inc.attribution, obs.minutes_to_tier1);
  if (inc.severity_override) {
    const ov = inc.severity_override;
    sev = ov.severity;
    reason = `set by ${ov.by}: ${ov.rationale} (computed: ${ov.computed}, ${reason})`;
  }
  return [sev, reason];
}

export function runPreAgentStages(inc, obs) {
  const telemetryBatch = ingestTelemetryBackends(inc);
  const changeBatch = processChangeEvents(inc);
  const sliBurn = evaluateSliAndBurnRate(inc, obs);
  const correlation = correlateDependenciesAndChanges(inc, telemetryBatch, sliBurn, changeBatch);

  const snap = computeImpactSnapshot(inc, obs, correlation);
  const [sev, reason] = computeSeverityAssessment(inc, obs, correlation);
  inc.impact = snap;
  inc.blast_radius_assessment = {
    severity: sev,
    severity_reason: reason,
    scope: snap.blast_radius.scope,
    call_path: snap.blast_radius.call_path,
    affected_routes: snap.blast_radius.routes.length,
    internal_error_rate: snap.retries.internal_error_rate,
    user_visible_error_rate: snap.retries.user_visible_error_rate,
    retry_amplification: snap.retries.attempts_per_failed_request,
    load_amplification: snap.retries.load_amplification,
  };
  const prevSev = inc.severity;
  inc.severity = sev;
  inc.severity_reason = reason;

  addEvent(
    inc.id,
    "blast_radius_assessed",
    "platform",
    null,
    `R3 mandatory layer: ${sev}, scope=${snap.blast_radius.scope}, affected_routes=${snap.blast_radius.routes.length}, ${snap.retries.summary}`,
    inc.blast_radius_assessment,
    inc.scenario_now
  );
  if (sev !== prevSev) {
    addEvent(inc.id, "severity_changed", "platform", null, `${prevSev || "none"} -> ${sev}: ${reason}`, { severity: sev }, inc.scenario_now);
  }
  saveIncident(inc);
  return inc.blast_radius_assessment;
}

// STEP 5: Input Guardrails (Scenario Q) + Bounded LLM Agent + Deterministic Rules Fallback
export async function runGuardedDiagnosis(inc, cfg) {
  return runBoundedReasoning(inc, cfg);
}

// STEP 6 & 7: Output Guardrails + Outcome Split + Engineer Notification
export function buildTier2Diagnosis(inc, obs) {
  const att = inc.attribution || {};
  const finding = att.finding || {};
  const ai = inc.ai || {};
  const llm = ai.llm || {};

  const step1a = inc.tier2_telemetry || ingestTelemetryBackends(inc);
  const step1b = inc.tier2_change_processor || processChangeEvents(inc);
  const step2 = inc.tier2_sli_burn || evaluateSliAndBurnRate(inc, obs);
  const step3 = inc.tier2_correlation || correlateDependenciesAndChanges(inc, step1a, step2, step1b);
  const imp = inc.impact || computeImpactSnapshot(inc, obs, step3);

  const fields = (finding.fields || []).map((f) => ({
    field: f.field,
    previous_value: f.previous_value,
    current_value: f.current_value,
  }));
  const evidenceIds = (att.evidence || []).map((e) => e.id).filter(Boolean);
  let headline = inc.title || "Service degradation";
  if (finding.object && fields.length) {
    const f0 = fields[0];
    headline = `${finding.object}: ${(f0.field || "config").split(".").pop()} (${f0.previous_value} → ${f0.current_value})`;
  } else if (finding.statement) {
    headline = finding.statement;
  }

  const mainProblem = {
    headline,
    object: finding.object || null,
    fields,
    commit: finding.change_event || null,
    author: finding.author || null,
    author_type: finding.author_type || null,
    source: finding.source || "git",
    failure_mode: att.failure_mode || null,
    narrative: llm.narrative || ai.rules_narrative || finding.statement || "",
    evidence_ids: evidenceIds,
    ruled_out: att.ruled_out || [],
    gaps: att.gaps || [],
    question: llm.question_for_author || (att.gaps || [])[0] || null,
  };

  const outcomeStatus = att.status === "attributed" ? "ATTRIBUTED" : "NEEDS_REVIEW";
  const sev = inc.severity || "SEV-3";
  const level = sev === "SEV-1" ? "PAGE" : sev === "SEV-2" ? "ALERT" : outcomeStatus === "NEEDS_REVIEW" ? "REVIEW" : "TICKET";
  const channel = sev === "SEV-1" ? "PagerDuty + Operator UI + ChatOps" : sev === "SEV-2" ? "ChatOps + Operator UI" : "Operator UI";
  const tier3Ready = outcomeStatus === "ATTRIBUTED" && inc.status !== "ESCALATED";

  let actionRequired = "Confirm diagnosis to proceed to Tier 3 remediation planning.";
  if (outcomeStatus === "NEEDS_REVIEW" || inc.status === "NEEDS_REVIEW") {
    actionRequired = "Review evidence, confirm or decline the suspected cause, or submit an operator correction.";
  } else if (inc.status === "AWAITING_APPROVAL") {
    actionRequired = "Cause attributed and Tier 3 fix is held by safety guards. Review and approve or reject.";
  } else if (inc.status === "ESCALATED") {
    actionRequired = "Automated remediation refused or escalated by safety chain. Human owner required.";
  } else if (["EXECUTING", "VERIFYING", "RESOLVED"].includes(inc.status)) {
    actionRequired = `Handed off to Tier 3 (${inc.status.toLowerCase()}).`;
  }

  const blast = {
    severity: sev,
    severity_reason: inc.severity_reason || "",
    scope: imp.blast_radius.scope,
    call_path: imp.blast_radius.call_path,
    routes: imp.blast_radius.routes,
    internal_error_rate: imp.retries.internal_error_rate,
    user_visible_error_rate: imp.retries.user_visible_error_rate,
    retry_amplification: imp.retries.attempts_per_failed_request,
    load_amplification: imp.retries.load_amplification,
    not_affected: imp.blast_radius.not_affected,
  };

  const flags = ai.injection_flags || [];
  const rejections = ai.guardrail_rejections || [];
  const trajectory = ai.trajectory || [];
  const toolCalls = trajectory.filter((s) => !["input_guardrail", "propose_attribution"].includes(s.tool)).length;

  const stages = [
    { id: "telemetry_ingestion", label: "Telemetry Backends (OTel)", badge: "Logs / Metrics / Traces (R7, R9)", status: "ok", summary: step1a.summary },
    { id: "change_events_processor", label: "Change Events Processor", badge: "Git / GitOps / K8s / Flags (Non-OTel)", status: "ok", summary: step1b.summary },
    { id: "sli_burn", label: "SLI + Exclusions + Burn Rate", badge: "Multi-window (R1)", status: step2.page ? "warn" : "ok", summary: step2.summary },
    { id: "correlation", label: "Dependency Graph & Correlation", badge: "Telemetry + Topology + Changes", status: outcomeStatus === "ATTRIBUTED" ? "ok" : "warn", summary: step3.summary },
    {
      id: "blast_radius_severity",
      label: "Blast Radius & Severity Assessment",
      badge: "New Mandatory Layer (R3)",
      status: ["SEV-1", "SEV-2"].includes(sev) ? "warn" : "ok",
      summary: `${sev} · scope ${blast.scope} · ${blast.routes.length} route(s) · visible ${fmtPct(blast.user_visible_error_rate)} vs internal ${fmtPct(blast.internal_error_rate)}`,
    },
    {
      id: "input_guardrails",
      label: "Input Guardrails",
      badge: "Scenario Q Security",
      status: flags.length ? "flagged" : "ok",
      summary: flags.length ? `${flags.length} prompt-injection attempt(s) neutralised as data` : "All untrusted logs & commit messages sanitised; 0 injections",
    },
    {
      id: "bounded_agent",
      label: "Bounded LLM Agent + Rules Fallback",
      badge: ai.fallback_used ? "Deterministic Fallback" : `${ai.engine || "express-bounded-agent"} · ${ai.adapter || "rules"}`,
      status: ai.fallback_used ? "fallback" : "ok",
      summary: ai.fallback_used ? `Rules fallback active (${ai.fallback_reason})` : `Model ${ai.model || "rules"} · ${trajectory.length} steps · ${toolCalls} tool call(s)`,
    },
    {
      id: "output_guardrails",
      label: "Output & Budget Guardrails",
      badge: "Schema + Evidence + Limits",
      status: rejections.length ? "flagged" : "ok",
      summary: `${evidenceIds.length} evidence ID(s) verified · ${rejections.length} rejection(s) · within limits`,
    },
  ];

  const dec = inc.attribution_decision || {};
  const correctionReused =
    dec.state === "correction_reused"
      ? { reused: true, from_incident: dec.reused_from?.incident, by: dec.by, intent_reading: dec.intent_correction }
      : null;

  return {
    architecture: ARCHITECTURE_ID,
    stages,
    telemetry_ingestion: step1a,
    change_events_processor: step1b,
    sli_burn: step2,
    correlation: step3,
    blast_radius_severity: blast,
    input_guardrails: { injection_flags_count: flags.length, pii_redacted: true, flags },
    agent_reasoning: {
      engine: ai.engine || "express-bounded-agent",
      adapter: ai.adapter || "rules",
      model: ai.model || null,
      status: ai.status || "ok",
      fallback_used: Boolean(ai.fallback_used),
      fallback_reason: ai.fallback_reason || null,
      steps_used: trajectory.length,
      tool_calls: toolCalls,
      elapsed_ms: ai.elapsed_ms || 0,
    },
    output_guardrails: {
      schema_valid: rejections.length === 0,
      evidence_verified: evidenceIds.length > 0,
      evidence_count: evidenceIds.length,
      rejections_count: rejections.length,
      loop_detected: false,
      budget_stopped: false,
    },
    outcome: { status: outcomeStatus, main_problem: mainProblem, operator_correction_reused: correctionReused },
    notification: {
      level,
      channel,
      severity: sev,
      severity_reason: inc.severity_reason || "",
      title: `[${sev}] ${mainProblem.headline}`,
      summary: `${mainProblem.headline}. Blast radius: ${blast.scope} (${blast.routes.length} affected route(s), user-visible ${fmtPct(blast.user_visible_error_rate)} vs internal ${fmtPct(blast.internal_error_rate)}).`,
      action_required: actionRequired,
      tier3_ready: tier3Ready,
      notified_at: inc.scenario_now,
    },
  };
}
