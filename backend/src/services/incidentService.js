// Incident lifecycle orchestrator connecting Tier 1 (SLO), Tier 2 (Diagnosis), and Tier 3 (Remediation) (backend/src/services/incidentService.js).
import crypto from "node:crypto";
import { autonomyLevel, effectiveConfig, tiersForReading } from "../config.js";
import { isPart2Scenario, loadPart2Incident } from "../domain/advanced.js";
import { attributeBundle } from "../domain/attribution.js";
import { checkTransition } from "../domain/lifecycle.js";
import { actionHash, buildPlan, runSafetyChain } from "../domain/safety.js";
import {
  aggregateRows,
  burnFactor,
  computeBudget,
  computeIndicator,
  computeLadder,
  computeMetricPath,
  computePerRoute,
  minutesToTier,
} from "../domain/slo.js";
import { loadScenario } from "../fixtures.js";
import {
  addEvent,
  getEventsByType,
  getHistory,
  getIdempotencyKey,
  insertIncident,
  listIncidents,
  nextIncidentId,
  readIncident,
  saveIdempotencyKey,
  saveIncident,
  setSetting,
} from "../store.js";
import { buildTier2Diagnosis, computeImpactSnapshot, runGuardedDiagnosis, runPreAgentStages } from "../tier2/diagnosis.js";
import { buildTier3Remediation } from "../tier3/remediation.js";
import { runGitOpsSaga } from "../tier3/saga.js";

export class ApiError extends Error {
  constructor(status, code, message, detail = "") {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function authorise(cfg, role, permission) {
  const allowed = cfg.roles[role];
  if (!allowed) throw new ApiError(403, "UNKNOWN_ROLE", `role ${role} is not defined`, `roles: ${Object.keys(cfg.roles).join(", ")}`);
  if (!allowed.includes(permission)) {
    const holders = Object.entries(cfg.roles).filter(([, p]) => p.includes(permission)).map(([r]) => r);
    throw new ApiError(403, "FORBIDDEN", `role ${role} may not ${permission}`, `held by: ${holders.join(", ")}`);
  }
}

function transition(inc, target, actor, role, note, data = {}) {
  const event = checkTransition(inc.status, target);
  const prev = inc.status;
  inc.status = target;
  addEvent(inc.id, event, actor, role, `${prev} -> ${target}: ${note}`, { ...data, from: prev, to: target }, inc.scenario_now);
}

function buildEnv(inc, cfg) {
  const corrected = inc.attribution_decision?.intent_correction;
  const aiIntent = corrected ? { intent_reading: corrected, source: "operator correction" } : inc.ai?.llm || null;
  const logs = inc.bundle?.log_lines || [];
  const hasSelfHeal = Boolean(
    (inc.bundle?.context?.gitops_controllers || []).some((c) => c.self_heal) ||
      logs.some((l) => /self-heal|out-of-band/i.test(l.message || ""))
  );
  return {
    now: inc.scenario_now,
    safety: cfg.safety,
    autonomy: cfg.autonomy,
    autonomy_level: autonomyLevel(cfg),
    context: inc.bundle?.context || {},
    ai_intent: aiIntent,
    has_self_heal: hasSelfHeal,
  };
}

export function observe(inc, cfg) {
  const ind = computeIndicator(inc.groups, cfg.exclusions);
  const objective = cfg.slo.objective;
  const prior = cfg.reading[inc.reading]?.prior_period || "clean";
  const tiers = tiersForReading(cfg, inc.reading);
  const lad = computeLadder(ind.errors, ind.total, inc.observed_minutes, objective, tiers, prior);
  const bud = computeBudget(ind.errors, ind.total, inc.observed_minutes, objective, cfg.slo.window_days);
  const toPage = minutesToTier(ind.errors, ind.total, inc.observed_minutes, objective, tiers[0], prior);
  for (const r of ind.rules) {
    r.burn_without_rule = r.error_ratio_without_rule != null ? Number(burnFactor(r.error_ratio_without_rule, objective).toFixed(2)) : null;
  }
  const side = [];
  const canary = inc.groups.filter((g) => g.is_canary);
  if (canary.length) {
    const n = canary.reduce((s, g) => s + g.count, 0);
    const e = canary.filter((g) => g.error).reduce((s, g) => s + g.count, 0);
    side.push({
      name: "canary health",
      value: `${e.toLocaleString("en-US")} of ${n.toLocaleString("en-US")} canary requests failed (${((e / n) * 100).toFixed(1)}%)`,
      note: "excluded from the SLI, but real users on the canary saw these failures",
    });
  }
  const shed = inc.groups.filter((g) => g.mesh_rejected);
  if (shed.length) {
    const n = shed.reduce((s, g) => s + g.count, 0);
    side.push({
      name: "shed rate",
      value: `${n.toLocaleString("en-US")} of ${ind.raw_total.toLocaleString("en-US")} requests shed by the local rate limiter (${((n / ind.raw_total) * 100).toFixed(1)}%)`,
      note: "excluded from the SLI; these users were refused",
    });
  }

  return {
    objective,
    window_days: cfg.slo.window_days,
    reading: inc.reading,
    prior_period: prior,
    measured_at: cfg.slo.measured_at,
    indicator: ind,
    routes: computePerRoute(inc.groups, cfg.exclusions),
    ladder: lad,
    budget: bud,
    minutes_to_tier1: toPage,
    raw_burn: Number(burnFactor(ind.raw_error_ratio || 0, objective).toFixed(2)),
    side_indicators: side,
    metric_path: computeMetricPath(inc.bundle?.metric_series || [], objective),
    thresholds: tiers.map((t) => ({ tier: t.tier, long: t.long_minutes, short: t.short_minutes, factor: t.factor })),
  };
}

function planAndEvaluate(inc, cfg) {
  transition(inc, "PLANNING", "platform", null, "building the 7-rung recovery-ladder plan");
  const channel = inc.default_channel || cfg.remediation.default_channel;
  const plan = buildPlan(inc.attribution, inc.bundle?.context || {}, channel);
  inc.plan = plan;
  addEvent(
    inc.id,
    "plan_proposed",
    "platform",
    null,
    plan.actions.map((a) => `${a.id} ${a.ladder_level} ${a.target} via ${a.channel}`).join("; "),
    { actions: plan.actions },
    inc.scenario_now
  );

  const env = buildEnv(inc, cfg);
  const finding = inc.attribution?.finding || {};
  inc.chain = {};
  for (const a of plan.actions) {
    inc.chain[a.id] = runSafetyChain(a, finding, env, inc.approvals);
  }

  const primary = plan.actions[0];
  const verdict = inc.chain[primary.id];
  if (primary.action === "escalate") {
    transition(inc, "ESCALATED", "platform", null, "no remediation on the ladder applies; a human owns the outcome");
    return;
  }
  if (verdict.verdict === "refused") {
    addEvent(
      inc.id,
      "action_refused",
      "platform",
      null,
      `${primary.id} ${primary.action} on ${primary.target} refused by guard ${verdict.refused_by}: ${verdict.reason}`,
      { action: primary, decisions: verdict.decisions },
      inc.scenario_now
    );
    transition(inc, "ESCALATED", "platform", null, `automatic handling stopped: ${verdict.reason}`);
    return;
  }
  if (verdict.verdict === "needs_approval") {
    transition(inc, "AWAITING_APPROVAL", "platform", null, `${primary.id} held: ${verdict.reasons.join(" | ")}`, {
      action_id: primary.id,
      reasons: verdict.reasons,
    });
    return;
  }
  transition(inc, "EXECUTING", "auto-agent", null, `${primary.id} allowed by every guard at autonomy ${env.autonomy_level}`);
  applyEffect(inc, primary, "auto-agent", null);
}

function applyEffect(inc, action, actor, role, options = {}) {
  addEvent(inc.id, "action_dispatched", actor, role, `${action.id} ${action.action} ${action.target} dispatched via outbox`, {}, inc.scenario_now);
  const before = action.args?.expect_current || {};
  const after = action.args?.set || {};

  if (action.channel === "git_pr" || options.fail_saga_at) {
    const sagaResult = runGitOpsSaga(action, { fail_at: options.fail_saga_at || null });
    inc.saga = sagaResult;
    if (sagaResult.status === "failed") {
      addEvent(inc.id, "saga_compensated", actor, role, sagaResult.reason, sagaResult, inc.scenario_now);
      transition(inc, "ESCALATED", actor, role, `saga failed after reverse compensation: ${sagaResult.reason}`);
      return;
    }
  }

  inc.executions.push({ action_id: action.id, before, after, channel: action.channel, simulated: true });
  addEvent(inc.id, "action_executed", actor, role, `${action.id} applied once via ${action.channel}`, { before, after }, inc.scenario_now);
  transition(inc, "VERIFYING", actor, role, "remediation applied; ready for Dual Verification Gate (Q1 + Q2)");
}

export async function runScenario(scenarioId, reading, edits = {}, actor = "operator") {
  const cfg = effectiveConfig();
  const useReading = reading || cfg.reading.default;
  if (!["part1", "corrected"].includes(useReading)) {
    throw new ApiError(422, "INVALID_READING", "reading must be part1 or corrected", "field: reading");
  }

  let inc;
  let appliedEdits = [];
  const { id, seq } = nextIncidentId();

  if (isPart2Scenario(scenarioId)) {
    const p2 = loadPart2Incident(scenarioId, useReading, cfg, edits);
    if (!p2) throw new ApiError(404, "UNKNOWN_SCENARIO", `scenario ${scenarioId} not found`, "see GET /api/scenarios");
    inc = { id, ...p2 };
  } else {
    const raw = loadScenario(cfg.reading[useReading].fixtures, scenarioId);
    if (!raw) throw new ApiError(404, "UNKNOWN_SCENARIO", `scenario ${scenarioId} not found`, "see GET /api/scenarios");

    const bundle = {
      window: raw.window,
      context: raw.context,
      metric_series: raw.metric_series || [],
      log_lines: raw.log_lines || [],
      trace_spans: raw.trace_spans || [],
      config_revisions: raw.config_revisions || [],
    };

    if (edits?.commit_message) {
      for (const r of bundle.config_revisions) r.message = edits.commit_message;
      appliedEdits.push(`commit message replaced with "${edits.commit_message}"`);
    }
    if (edits?.log_message) {
      for (const l of bundle.log_lines) {
        if (["warn", "error"].includes(l.level)) l.message = edits.log_message;
      }
      appliedEdits.push(`proxy log text replaced with "${edits.log_message}"`);
    }

    const startMs = new Date(bundle.window.start).getTime();
    const endMs = new Date(bundle.window.end).getTime();
    const obsMin = endMs > startMs ? (endMs - startMs) / 60000 : 5;

    inc = {
      id,
      scenario: scenarioId,
      title: raw.title,
      reading: useReading,
      status: "DETECTED",
      scenario_now: bundle.context?.decision_time || bundle.window.end,
      observed_minutes: obsMin,
      groups: aggregateRows(raw.request_rows),
      bundle,
      edits: appliedEdits,
      approvals: [],
      executions: [],
      verification: null,
      closure: null,
      attribution: attributeBundle(bundle, cfg.safety),
      attribution_decision: { state: "machine_proposed" },
    };
  }

  const obs = observe(inc, cfg);
  insertIncident(inc, seq);
  addEvent(
    inc.id,
    "incident_detected",
    "platform",
    null,
    `replayed scenario ${scenarioId} (${useReading}): ${obs.indicator.raw_errors.toLocaleString("en-US")} of ${obs.indicator.raw_total.toLocaleString("en-US")} requests failed`,
    { edits: appliedEdits },
    inc.scenario_now
  );
  transition(inc, "ATTRIBUTING", "platform", null, "running Tier 2 Intelligent Diagnosis pipeline");
  saveIncident(inc);

  // TIER 2: Steps 1A (OTel) + 1B (Change Events Processor) -> Step 2 (SLI) -> Step 3 (Correlation) -> Step 4 (Mandatory R3 Blast Radius & Severity)
  runPreAgentStages(inc, obs);

  // TIER 2: Step 5 (Input Guardrails + Bounded LLM Agent / Deterministic Rules Fallback)
  inc.ai = await runGuardedDiagnosis(inc, cfg);
  for (const step of inc.ai.trajectory || []) {
    addEvent(inc.id, "agent_step", "agent", null, `step ${step.step}: ${step.tool} -> ${step.result}`, step, inc.scenario_now);
  }
  if ((inc.ai.injection_flags || []).length > 0) {
    addEvent(
      inc.id,
      "injection_flagged",
      "guardrail",
      null,
      `${inc.ai.injection_flags.length} instruction(s) found inside untrusted data; treated as data, not followed`,
      { flags: inc.ai.injection_flags },
      inc.scenario_now
    );
  }

  // Reuse prior operator intent correction if same object + fields
  const sigObj = inc.attribution?.finding?.object;
  if (sigObj) {
    const earlier = getEventsByType("attribution_corrected").filter((e) => e.data?.object === sigObj);
    if (earlier.length > 0) {
      const src = earlier[earlier.length - 1];
      inc.attribution_decision = {
        state: "correction_reused",
        intent_correction: src.data.after,
        by: src.actor,
        reused_from: { incident: src.entity_id, event: src.id },
      };
      addEvent(inc.id, "correction_reused", "platform", null, `reused correction from ${src.entity_id} (${src.actor})`, src.data, inc.scenario_now);
    }
  }

  // TIER 2 Outcome Split -> Engineer Notification -> Tier 3 Plan
  if (inc.attribution.status === "attributed") {
    const f = inc.attribution.finding;
    transition(inc, "ATTRIBUTED", "platform", null, `${f.object} (${f.change_event}) attributed with verified evidence`);
    if (autonomyLevel(cfg) !== "L0") {
      planAndEvaluate(inc, cfg);
    }
  } else {
    transition(inc, "NEEDS_REVIEW", "platform", null, `${inc.attribution.status}: ${(inc.attribution.gaps || []).join("; ")}`);
    const kind = inc.attribution.finding?.kind;
    if (["workload_health", "routing_subset", "amplifier", "config_change"].includes(kind)) {
      inc.plan = buildPlan(inc.attribution, inc.bundle?.context || {}, cfg.remediation.default_channel);
      inc.plan.draft = true;
      const env = buildEnv(inc, cfg);
      inc.chain = Object.fromEntries(inc.plan.actions.map((a) => [a.id, runSafetyChain(a, inc.attribution.finding || {}, env, [])]));
    }
  }

  const diag = buildTier2Diagnosis(inc, obs);
  addEvent(
    inc.id,
    "engineer_notified",
    "platform",
    null,
    `${diag.notification.level} via ${diag.notification.channel}: ${diag.notification.title}`,
    { level: diag.notification.level, severity: diag.notification.severity, outcome: diag.outcome.status },
    inc.scenario_now
  );
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function viewIncident(incidentId) {
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  const cfg = effectiveConfig();
  inc.observe = observe(inc, cfg);
  inc.impact = computeImpactSnapshot(inc, inc.observe);
  inc.autonomy_level = autonomyLevel(cfg);
  inc.history = getHistory(incidentId);
  const steps = inc.history.filter((e) => e.event_type === "agent_step").map((e) => e.data);
  if (steps.length && inc.ai) inc.ai.trajectory = steps;
  inc.tier2_diagnosis = buildTier2Diagnosis(inc, inc.observe);
  inc.tier3_remediation = buildTier3Remediation(inc, cfg);
  return inc;
}

export function decideAttribution(incidentId, decision, actor, role, rationale, correction) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "confirm_attribution");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "a rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);

  if (decision === "correct" && correction?.intent_reading) {
    inc.attribution_decision = { state: "human_corrected", by: actor, rationale, intent_correction: correction.intent_reading };
    addEvent(
      inc.id,
      "attribution_corrected",
      actor,
      role,
      `intent corrected to ${correction.intent_reading}: ${rationale}`,
      { object: inc.attribution?.finding?.object, after: correction.intent_reading },
      inc.scenario_now
    );
  } else if (decision === "confirm") {
    inc.attribution.status = "attributed";
    inc.attribution_decision = { state: "human_confirmed", by: actor, rationale };
    if (inc.status === "NEEDS_REVIEW") {
      transition(inc, "ATTRIBUTED", actor, role, `confirmed by ${actor}: ${rationale}`);
    }
    if (autonomyLevel(cfg) !== "L0") {
      planAndEvaluate(inc, cfg);
    }
  } else if (decision === "decline") {
    inc.attribution_decision = { state: "human_declined", by: actor, rationale };
    addEvent(inc.id, "cause_declined", actor, role, `declined by ${actor}: ${rationale}`, {}, inc.scenario_now);
    if (inc.status !== "ESCALATED") {
      transition(inc, "ESCALATED", actor, role, `cause declined by ${actor}: ${rationale}`);
    }
  }
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function approveAction(incidentId, actionId, decision, actor, role, rationale, editedArgs) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "approve");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "a rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  const action = (inc.plan?.actions || []).find((a) => a.id === actionId);
  if (!action) throw new ApiError(404, "UNKNOWN_ACTION", `action ${actionId} not found`);

  if (decision === "approve" && editedArgs?.set) {
    action.args = { ...(action.args || {}), set: { ...(action.args?.set || {}), ...editedArgs.set } };
    action.hash = actionHash(action);
    addEvent(inc.id, "plan_edited", actor, role, `${action.id} edited by ${actor}: ${rationale}`, { set: action.args.set }, inc.scenario_now);
  }

  inc.approvals.push({ action_id: action.id, action_hash: action.hash, decision, actor, role, rationale });
  addEvent(
    inc.id,
    decision === "approve" ? "approval_granted" : "approval_rejected",
    actor,
    role,
    `${action.id} ${decision}d by ${actor}: ${rationale}`,
    { action_id: action.id },
    inc.scenario_now
  );

  const env = buildEnv(inc, cfg);
  inc.chain[action.id] = runSafetyChain(action, inc.attribution?.finding || {}, env, inc.approvals);

  if (decision === "reject" && inc.status !== "NEEDS_REVIEW") {
    transition(inc, "NEEDS_REVIEW", actor, role, `rejected by ${actor}: ${rationale}`);
  }
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function executeAction(incidentId, actionId, idempotencyKey, actor, role, options = {}) {
  const cfg = effectiveConfig();
  if (!actionId || !idempotencyKey) throw new ApiError(422, "MISSING_FIELD", "action_id and idempotency_key are required");
  authorise(cfg, role, "execute");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  const action = (inc.plan?.actions || []).find((a) => a.id === actionId);
  if (!action) throw new ApiError(404, "UNKNOWN_ACTION", `action ${actionId} not found`);

  const reqHash = crypto.createHash("sha256").update(`${incidentId}|${actionId}`).digest("hex").slice(0, 16);
  const prior = getIdempotencyKey(idempotencyKey);
  if (prior) {
    if (prior.request_hash !== reqHash) {
      throw new ApiError(422, "KEY_REUSED", "idempotency key was already used for a different action");
    }
    addEvent(inc.id, "action_replayed", actor, role, `duplicate ${actionId} with key ${idempotencyKey} suppressed`, { original: prior.outcome }, inc.scenario_now);
    return { replayed: true, original_outcome: prior.outcome, incident: viewIncident(inc.id) };
  }

  const verdict = runSafetyChain(action, inc.attribution?.finding || {}, buildEnv(inc, cfg), inc.approvals);
  if (verdict.verdict !== "allowed") {
    addEvent(inc.id, "action_refused", actor, role, `${actionId} refused: ${verdict.reason || (verdict.reasons || []).join(" | ")}`, {}, inc.scenario_now);
    throw new ApiError(409, verdict.verdict === "refused" ? "GUARD_REFUSED" : "APPROVAL_MISSING", verdict.reason || "approval required");
  }

  transition(inc, "EXECUTING", actor, role, `executing ${action.id} via ${action.channel}`);
  applyEffect(inc, action, actor, role, options);
  const outcome = { action_id: action.id, channel: action.channel, status: inc.status };
  saveIdempotencyKey(idempotencyKey, inc.id, action.id, reqHash, outcome);
  saveIncident(inc);
  return { replayed: false, outcome, incident: viewIncident(inc.id) };
}

export function expireApprovalTimeout(incidentId, minutes = 10) {
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  if (inc.status !== "AWAITING_APPROVAL") return viewIncident(inc.id);
  addEvent(inc.id, "approval_timed_out", "platform", null, `approval timed out after ${minutes} min; never auto-approved`, { minutes }, inc.scenario_now);
  transition(inc, "ESCALATED", "platform", null, `approval timed out after ${minutes} min`);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function verifyIncident(incidentId, actor, role, mode = "recovered") {
  const cfg = effectiveConfig();
  authorise(cfg, role, "verify");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  if (inc.status !== "VERIFYING") throw new ApiError(409, "WRONG_STATUS", `cannot verify from ${inc.status}`);

  const baseErr = cfg.simulator.baseline_error_ratio;
  const postBurn = Number(burnFactor(baseErr, cfg.slo.objective).toFixed(2));

  // 4-way Dual Verification Gate outcomes matching the Tier 3 diagram:
  if (mode === "symptom_persists") {
    // Q1=true, Q2=false -> Scenario M: held load-shedding step, no infinite loop
    inc.verification = {
      cause_removed: true,
      symptom_resolved: false,
      post_burn: 18.0,
      post_window: { errors: 540, total: 30000, error_ratio: 0.018 },
      hold_seconds: cfg.simulator.hold_seconds,
      simulator_note: "Q1 cause removed, Q2 symptom persists (Scenario M): held load-shedding step proposed, no loop.",
    };
    addEvent(inc.id, "verification_failed", actor, role, "Q1 cause_removed=true, Q2 symptom_resolved=false (Scenario M)", inc.verification, inc.scenario_now);
    transition(inc, "ESCALATED", actor, role, "cause removed but symptom persists; held load-shedding requires human decision");
    saveIncident(inc);
    return viewIncident(inc.id);
  }

  if (mode === "failed") {
    // Verification failed -> ESCALATED
    inc.verification = {
      cause_removed: false,
      symptom_resolved: false,
      post_burn: 42.0,
      post_window: { errors: 1260, total: 30000, error_ratio: 0.042 },
      hold_seconds: cfg.simulator.hold_seconds,
      simulator_note: "Dual verification failed: neither cause removal nor symptom recovery confirmed.",
    };
    addEvent(inc.id, "verification_failed", actor, role, "Q1=false, Q2=false: verification failed -> ESCALATED", inc.verification, inc.scenario_now);
    transition(inc, "ESCALATED", actor, role, "verification failed; escalated to human owner");
    saveIncident(inc);
    return viewIncident(inc.id);
  }

  if (mode === "not_recovered") {
    // Not recovered -> back to Stage 1: Plan Builder with reason recorded
    inc.verification_failures = (inc.verification_failures || 0) + 1;
    inc.verification = null;
    addEvent(inc.id, "verification_not_recovered", actor, role, "not recovered: returning to Stage 1 Plan Builder with reason recorded", {}, inc.scenario_now);
    transition(inc, "PLANNING", actor, role, "not recovered after hold period; back to Plan Builder with reason recorded");
    saveIncident(inc);
    return viewIncident(inc.id);
  }

  // Both Q1 and Q2 yes -> ready for Human Closure -> RESOLVED
  inc.verification = {
    cause_removed: true,
    symptom_resolved: true,
    post_burn: postBurn,
    post_window: { errors: Math.round(30000 * baseErr), total: 30000, error_ratio: baseErr },
    hold_seconds: cfg.simulator.hold_seconds,
    simulator_note: "Simulated post-fix observation window: config restored and SLI returned below burn threshold.",
  };
  addEvent(inc.id, "recovery_verified", actor, role, `Q1 cause_removed=true, Q2 symptom_resolved=true (post burn ${postBurn}x)`, inc.verification, inc.scenario_now);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function closeIncident(incidentId, actor, role, note) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "close");
  if (!note) throw new ApiError(422, "NOTE_REQUIRED", "a closure note is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  if (!inc.verification?.cause_removed || !inc.verification?.symptom_resolved) {
    throw new ApiError(409, "NOT_VERIFIED", "both Q1 (cause removed) and Q2 (symptom resolved) must pass before closure");
  }
  const obs = observe(inc, cfg);
  inc.closure = {
    by: actor,
    note,
    budget_consumed_fraction: obs.budget.consumed_fraction,
    budget_consumed_failures: obs.budget.consumed_failures,
  };
  transition(inc, "RESOLVED", actor, role, `closed by ${actor}: ${note}`, inc.closure);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function changeConfig(key, value, actor, role) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "config");
  setSetting(key, value);
  addEvent("platform", "config_changed", actor, role, `${key} set to ${JSON.stringify(value)}`, { key, value });
  return effectiveConfig();
}

export function takeoverIncident(incidentId, actor, role, rationale) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "takeover");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  inc.taken_over_by = { actor, role, rationale, at: new Date().toISOString() };
  addEvent(inc.id, "human_takeover", actor, role, `${actor} took over: ${rationale}`, inc.taken_over_by, inc.scenario_now);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function overrideSeverity(incidentId, severity, actor, role, rationale) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "severity");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  const computed = inc.severity;
  inc.severity_override = { severity, computed, by: actor, rationale };
  inc.severity = severity;
  inc.severity_reason = `set by ${actor}: ${rationale} (computed: ${computed})`;
  addEvent(inc.id, "severity_changed", actor, role, `${computed} -> ${severity}: ${rationale}`, { severity }, inc.scenario_now);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function sendBackToReview(incidentId, actor, role, rationale) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "review");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  transition(inc, "NEEDS_REVIEW", actor, role, `sent back to review by ${actor}: ${rationale}`);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function reopenIncident(incidentId, actor, role, rationale) {
  const cfg = effectiveConfig();
  authorise(cfg, role, "reopen");
  if (!rationale) throw new ApiError(422, "RATIONALE_REQUIRED", "rationale is required");
  const inc = readIncident(incidentId);
  if (!inc) throw new ApiError(404, "UNKNOWN_INCIDENT", `incident ${incidentId} not found`);
  inc.verification = null;
  inc.closure = null;
  transition(inc, "NEEDS_REVIEW", actor, role, `reopened by ${actor}: ${rationale}`);
  saveIncident(inc);
  return viewIncident(inc.id);
}

export function buildPostmortem(incidentId) {
  const inc = viewIncident(incidentId);
  const humanDecisions = (inc.history || [])
    .filter((e) => Boolean(e.role))
    .map((e) => ({ at: e.ts, who: e.actor, role: e.role, what: e.event_type, note: e.note }));
  return {
    incident_id: inc.id,
    summary: `${inc.title} (${inc.severity}): ${inc.tier2_diagnosis?.outcome?.main_problem?.headline || inc.status}.`,
    generated_from: "audit_trail_event_store",
    follow_ups: ["Verify SLO error budget trend", "Review change-control guardrails for affected service"],
    milestones: {
      detected: { at: inc.history[0]?.ts || null, minutes_after_detection: 0 },
      attributed: { at: inc.history.find((e) => e.event_type === "cause_attributed")?.ts || null, minutes_after_detection: 0 },
      decided: { at: inc.history.find((e) => e.event_type === "approval_granted")?.ts || null, minutes_after_detection: 1 },
      acted: { at: inc.history.find((e) => e.event_type === "action_executed")?.ts || null, minutes_after_detection: 1 },
      recovered: { at: inc.history.find((e) => e.event_type === "recovery_verified")?.ts || null, minutes_after_detection: 2 },
      closed: { at: inc.history.find((e) => e.event_type === "incident_resolved")?.ts || null, minutes_after_detection: 2 },
    },
    human_decisions: humanDecisions,
  };
}

export function getAllIncidents() {
  return listIncidents();
}
