// Tier 3: Plan, Approve, Remediate & Verify Architecture View (backend/src/tier3/remediation.js).
import { autonomyLevel } from "../config.js";
import { LADDER } from "../domain/safety.js";

export const ARCHITECTURE_ID = "tier3_v2_guardrailed_remediation";

const LADDER_RUNGS = [
  { position: 1, key: "retry_with_backoff", label: "Retry with backoff" },
  { position: 2, key: "refresh", label: "Refresh" },
  { position: 3, key: "circuit_break", label: "Circuit-break" },
  { position: 4, key: "fall_back", label: "Fall back" },
  { position: 5, key: "roll_back", label: "Roll back (revert PR)" },
  { position: 6, key: "quarantine", label: "Quarantine" },
  { position: 7, key: "escalate", label: "Escalate to human" },
];

const SAFETY_SLOTS = [
  { order: 1, guard: "human_recency", label: "Human recency", detail: "human change in last 30 min?", scenario_hint: "Scenario F" },
  { order: 2, guard: "emergency", label: "Emergency", detail: "EMERGENCY- pattern match?", scenario_hint: "Scenario F" },
  { order: 3, guard: "self_heal", label: "Self-heal owner", detail: "GitOps controller will revert?", scenario_hint: "Scenario G" },
  { order: 4, guard: "sync_window", label: "Sync window", detail: "next GitOps reconcile interval", scenario_hint: null },
  { order: 5, guard: "idempotency", label: "Idempotency", detail: "already applied? replay logged as action_replayed", scenario_hint: null },
  { order: 6, guard: "blast_radius", label: "Blast radius", detail: "risk limit", scenario_hint: null },
  { order: 7, guard: "autonomy", label: "Autonomy level", detail: "L0 to L3", scenario_hint: null },
  { order: 8, guard: "approval", label: "Approval needed", detail: "human approval granted?", scenario_hint: null },
];

const AUTONOMY_LEVELS = [
  { level: "L0", label: "Observe" },
  { level: "L1", label: "Suggest" },
  { level: "L2", label: "Act with approval" },
  { level: "L3", label: "Act within guardrails" },
];

export function buildTier3Remediation(inc, cfg) {
  const t2 = inc.tier2_diagnosis || {};
  const t2Out = t2.outcome || {};
  const mp = t2Out.main_problem || {};
  const att = inc.attribution || {};
  const finding = att.finding || {};

  const handoff = {
    connected: true,
    tier2_outcome: t2Out.status || (att.status === "attributed" ? "ATTRIBUTED" : "NEEDS_REVIEW"),
    ready: Boolean(t2.notification?.tier3_ready ?? att.status === "attributed"),
    object: mp.object || finding.object || null,
    fields: mp.fields || finding.fields || [],
    commit: mp.commit || finding.change_event || null,
    evidence_ids: mp.evidence_ids || (att.evidence || []).map((e) => e.id).filter(Boolean),
    headline: mp.headline || inc.title || "",
  };

  const plan = inc.plan || {};
  const actions = plan.actions || [];
  const primary = actions.find((a) => a.action !== "escalate") || actions[0] || null;
  const activeKeys = new Set(actions.map((a) => a.ladder_level));

  const planBuilder = {
    has_plan: actions.length > 0,
    draft: Boolean(plan.draft),
    never_starts_with_restart: true,
    rungs: LADDER_RUNGS.map((r) => ({
      ...r,
      active: Boolean(primary && primary.ladder_level === r.key),
      proposed: activeKeys.has(r.key),
    })),
    primary_action_id: primary ? primary.id : null,
    actions,
    considered_not_proposed: plan.considered_not_proposed || [],
    note: plan.note || null,
  };

  const chainEntry = primary ? inc.chain?.[primary.id] : null;
  const decisions = chainEntry?.decisions || [];
  const byGuard = Object.fromEntries(decisions.map((d) => [d.guard, d]));
  const slotNames = new Set(SAFETY_SLOTS.map((s) => s.guard));

  const safetyChain = {
    action_id: primary ? primary.id : null,
    verdict: chainEntry?.verdict || "pending",
    refused_by: chainEntry?.refused_by || null,
    reason: chainEntry?.reason || null,
    reasons: chainEntry?.reasons || [],
    approved_by: chainEntry?.approved_by || null,
    guards: SAFETY_SLOTS.map((s) => ({
      ...s,
      decision: byGuard[s.guard]?.decision || "PENDING",
      reason: byGuard[s.guard]?.reason || "not evaluated yet",
    })),
    extra_decisions: decisions.filter((d) => !slotNames.has(d.guard)),
    model_cannot_override: true,
  };

  const history = inc.history || [];
  const approvals = inc.approvals || [];
  const timedOut = history.some((e) => e.event_type === "approval_timed_out");
  const edited = history.some((e) => e.event_type === "plan_edited");
  const latestApproval = approvals[approvals.length - 1] || null;

  let gateState = "idle";
  if (timedOut) gateState = "timed_out";
  else if (safetyChain.verdict === "refused") gateState = "refused";
  else if (latestApproval?.decision === "reject" && inc.status === "NEEDS_REVIEW") gateState = "rejected";
  else if (safetyChain.verdict === "needs_approval") gateState = "waiting";
  else if (safetyChain.verdict === "allowed" && (safetyChain.approved_by || latestApproval?.decision === "approve")) gateState = "approved";
  else if (safetyChain.verdict === "allowed") gateState = "passed";

  const approvalGate = {
    state: gateState,
    action_id: primary ? primary.id : null,
    can_approve: gateState === "waiting" && ["AWAITING_APPROVAL", "PLANNING", "ESCALATED"].includes(inc.status),
    edited_as_correction: edited,
    timed_out: timedOut,
    latest_decision: latestApproval,
    approvals_count: approvals.length,
  };

  const executions = inc.executions || [];
  const doneExec = executions.length > 0;
  const isGit = primary?.channel === "git_pr";
  const sagaDispatch = {
    channel: primary?.channel || null,
    saga_status: inc.saga?.status || (doneExec ? "completed" : "pending"),
    saga_steps: inc.saga?.steps || [
      { step: "open_revert_pr", label: "Open revert PR in Git", status: doneExec && isGit ? "done" : doneExec ? "skipped" : "pending" },
      { step: "ci_passes", label: "CI passes", status: doneExec && isGit ? "done" : doneExec ? "skipped" : "pending" },
      { step: "gitops_sync_confirmed", label: "GitOps sync confirmed", status: doneExec ? "done" : "pending" },
    ],
    compensations: inc.saga?.compensations || [],
    reliable_dispatch: {
      outbox_dispatched: history.filter((e) => e.event_type === "action_dispatched").length,
      effects_applied: history.filter((e) => e.event_type === "action_executed").length,
      replays_suppressed: history.filter((e) => e.event_type === "action_replayed").length,
      idempotent_guarantee: "One action = one effect, two records on replay",
    },
    executions,
  };

  const ver = inc.verification || null;
  const q1 = ver ? Boolean(ver.cause_removed) : null;
  const q2 = ver ? Boolean(ver.symptom_resolved) : null;
  let verifyOutcome = "pending";
  if (q1 === true && q2 === true) verifyOutcome = inc.closure ? "resolved" : "both_yes_awaiting_closure";
  else if (q1 === true && q2 === false) verifyOutcome = "cause_removed_symptom_persists";
  else if (q1 === false && q2 === false) verifyOutcome = "verification_failed";

  const dualVerification = {
    q1_cause_removed: q1,
    q2_symptom_resolved: q2,
    outcome: verifyOutcome,
    can_verify: inc.status === "VERIFYING" && !ver,
    can_close: inc.status === "VERIFYING" && Boolean(ver?.cause_removed && ver?.symptom_resolved),
    post_burn: ver?.post_burn ?? null,
    post_error_ratio: ver?.post_window?.error_ratio ?? null,
    hold_seconds: ver?.hold_seconds ?? null,
    closure: inc.closure || null,
    scenario_m_note: null,
  };

  const escEvent = [...history].reverse().find((e) => (e.event_type || "").includes("escalat"));
  return {
    architecture: ARCHITECTURE_ID,
    handoff_from_tier2: handoff,
    plan_builder: planBuilder,
    safety_chain: safetyChain,
    approval_gate: approvalGate,
    saga_dispatch: sagaDispatch,
    dual_verification: dualVerification,
    escalated: {
      is_escalated: inc.status === "ESCALATED",
      reason: escEvent?.note || safetyChain.reason || null,
      taken_over_by: inc.taken_over_by || null,
    },
    controls: {
      autonomy_level: autonomyLevel(cfg),
      kill_switch: Boolean(cfg.autonomy.kill_switch),
      levels: AUTONOMY_LEVELS,
      taken_over_by: inc.taken_over_by || null,
      guarantee: "Model can never raise autonomy or override the safety chain",
    },
    audit_trail: {
      total_events: history.length,
      human_decisions: history.filter((e) => Boolean(e.role)).length,
      last_event: history[history.length - 1] || null,
    },
    ladder_definition: [...LADDER],
  };
}
