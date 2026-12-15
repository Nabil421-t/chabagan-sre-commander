// View model of GET /api/incidents/{id}: only the fields the incident screen reads.
// The backend returns more; the source of truth is backend/app/application/service.py (view()).

export type Rule = { id: string; enabled: boolean; removed: number; removed_errors: number; explain: string; error_ratio_without_rule: number | null; burn_without_rule: number | null };
export type TierRow = { tier: number; long_window: string; short_window: string; factor: number; long_burn: number; short_burn: number; fires: boolean; action: string };
export type Evidence = { id: string; kind: string; detail: string };
// Part II changes from k8s audit or feature flags may not record the field or its values.
export type Field = { field: string | null; previous_value: string | null; current_value: string | null };
export type Decision = { guard: string; decision: "ALLOW" | "REQUIRE_APPROVAL" | "REFUSE"; reason: string };
export type Chain = { verdict: "allowed" | "needs_approval" | "refused"; decisions: Decision[]; refused_by?: string; reason?: string; reasons?: string[] };
export type Action = { id: string; ladder_level: string; ladder_position: number; action: string; target: string; args: Record<string, unknown>; idempotency_class: string; reversibility: string; blast_radius: string; channel: string; rationale: string; hash: string };
export type HistoryEvent = { id: number; entity_id: string; event_type: string; actor: string; role: string | null; ts: string; scenario_ts: string | null; note: string };
export type Route = { route: string; service: string; total: number; errors: number; error_ratio: number | null };

export type Incident = {
  id: string; scenario: string; title: string; reading: string; status: string; severity: string; severity_reason: string;
  scenario_now: string; edits: string[]; autonomy_level: string;
  observe: {
    advanced?: Slo72;
    objective: number; window_days: number; reading: string; prior_period: string; measured_at: string;
    indicator: { raw_errors: number; raw_total: number; raw_error_ratio: number; errors: number; total: number; error_ratio: number; sli: number; rules: Rule[] };
    routes: Route[]; ladder: { tiers: TierRow[]; single_window_burn: number; single_window: string; page: boolean; ticket: boolean; highest_tier_firing: number | null };
    budget: { allowed_failures: number; consumed_failures: number; consumed_fraction: number; remaining_fraction: number; window_requests: number };
    minutes_to_tier1: number | null; raw_burn: number; side_indicators: { name: string; value: string; note: string }[];
    metric_path: { total: number; errors: number; error_ratio: number; burn: number; removed: string[]; series: string[]; note: string } | null;
  };
  attribution: {
    failure_mode: string; upstream: string | null; status: "attributed" | "correlated" | "declined";
    mode_info: { flag: string; mode: string; owner: string; first_response: string } | null;
    finding: { kind: string; object?: string; fields?: Field[]; change_event?: string; author?: string; author_type?: string; committed_at?: string; at?: string; source?: string; merged_at?: string; synced_at?: string; message?: string; statement?: string; reason?: string; pod?: string } | null;
    evidence: Evidence[]; ruled_out: { alternative: string; reason: string }[]; gaps: string[]; notes?: string[];
    sources_searched: { source: string; searched: boolean; records: number; candidates?: number; note?: string }[];
    // Part II only (backend/app/domain/changes.py)
    candidates?: Candidate[]; discriminator?: string; lookback_minutes?: number;
  };
  attribution_decision: { state: string; by?: string; rationale?: string; intent_correction?: string; model_reading?: string };
  ai: {
    adapter: string; model?: string; status: string; error?: string;
    rules_intent: { intent_reading: string; quoted_words: string[]; rationale: string } | null; rules_narrative: string;
    llm?: { intent_reading: string; quoted_words: string[]; rationale: string; question_for_author: string; narrative: string; unknowns: string[]; evidence_ids: string[] };
    injection_flags: { record: string; field: string; text: string; layer: string; rule?: string; similarity?: number; example?: string; part?: string }[];
    guardrail_rejections: { layer: string; reason: string; output_id?: string }[];
    trajectory: { step: number; tool: string; input_digest: string; result: string; role?: string; reasoning_summary?: string; tokens?: number | null; guardrail?: string | null; reason?: string | null; expected_guardrail?: string; ms?: number }[];
    stopped?: string | null;
  };
  impact: {
    blast_radius: { scope: string; call_path: string[]; routes: Route[]; user_visible_requests: number; user_visible_errors: number; pod: string | null; not_affected: string };
    retries: { summary?: string; attempts: number; requests: number; retries: number; failed_attempts: number; failed_requests: number; internal_error_rate: number; user_visible_error_rate: number; rate_ratio: number | null; attempts_per_failed_request: number | null; load_amplification: number | null; counters: Record<string, { id: string; value: number }> };
  };
  plan?: { actions: Action[]; considered_not_proposed: { action: string; why_not: string }[]; draft?: boolean };
  chain?: Record<string, Chain>;
  approvals: { action_id: string; decision: string; actor: string; role: string; rationale: string }[];
  executions: { action_id: string; before: Record<string, string>; after: Record<string, string>; channel: string; simulated: boolean }[];
  verification: { cause_removed: boolean; symptom_resolved: boolean; post_burn: number; post_window: { errors: number; total: number; error_ratio: number }; hold_seconds: number; simulator_note: string } | null;
  closure: { by: string; note: string; budget_consumed_fraction: number; budget_consumed_failures: number } | null;
  history: HistoryEvent[];
  // Human controls (backend/app/application/controls.py) and Git remediation (domain/gitops.py, saga.py, recovery.py)
  taken_over_by?: { actor: string; role: string; rationale: string; at: string };
  severity_override?: { severity: string; computed: string; by: string; rationale: string };
  earlier_closures?: { closure: unknown; verification: unknown }[];
  gitops?: {
    owner: { reason: string }; sync_window: { covered: boolean; reason: string }; out_of_band: { will_regress: boolean; reason: string };
    flap: { flapping: boolean; reason: string }; revert: { mode: string; reason: string };
  };
  saga?: { status: string; steps: { step: string; status: string; reason: string }[]; compensations?: { step: string; reason: string }[] };
  recovery?: { applies: boolean; cause_removed: boolean; symptom_resolved: boolean; reason: string };
  tier2_diagnosis?: Tier2Diagnosis;
  tier3_remediation?: Tier3Remediation;
};

export type Tier3Guard = {
  order: number;
  guard: string;
  label: string;
  detail: string;
  scenario_hint?: string | null;
  decision: "ALLOW" | "REQUIRE_APPROVAL" | "REFUSE" | "PENDING";
  reason: string;
};

export type Tier3Remediation = {
  architecture: string;
  handoff_from_tier2: {
    connected: boolean;
    tier2_outcome: string;
    ready: boolean;
    object?: string | null;
    fields: Field[];
    commit?: string | null;
    evidence_ids: string[];
    headline: string;
  };
  plan_builder: {
    has_plan: boolean;
    draft: boolean;
    never_starts_with_restart: boolean;
    rungs: { position: number; key: string; label: string; active: boolean; proposed: boolean }[];
    primary_action_id?: string | null;
    actions: Action[];
    considered_not_proposed: { action: string; why_not: string }[];
    note?: string | null;
  };
  safety_chain: {
    action_id?: string | null;
    verdict: string;
    refused_by?: string | null;
    reason?: string | null;
    reasons: string[];
    approved_by?: string | null;
    guards: Tier3Guard[];
    extra_decisions: Decision[];
    model_cannot_override: boolean;
  };
  approval_gate: {
    state: "waiting" | "approved" | "rejected" | "timed_out" | "refused" | "passed" | "idle";
    action_id?: string | null;
    can_approve: boolean;
    edited_as_correction: boolean;
    timed_out: boolean;
    latest_decision?: { action_id: string; decision: string; actor: string; role: string; rationale: string } | null;
    approvals_count: number;
  };
  saga_dispatch: {
    channel?: string | null;
    saga_status: string;
    saga_steps: { step: string; label?: string; status: string; reason?: string }[];
    compensations: { step: string; reason: string }[];
    reliable_dispatch: {
      outbox_dispatched: number;
      effects_applied: number;
      replays_suppressed: number;
      idempotent_guarantee: string;
    };
    executions: { action_id: string; before: Record<string, string>; after: Record<string, string>; channel: string; simulated: boolean }[];
  };
  dual_verification: {
    q1_cause_removed: boolean | null;
    q2_symptom_resolved: boolean | null;
    outcome: "resolved" | "both_yes_awaiting_closure" | "cause_removed_symptom_persists" | "verification_failed" | "not_recovered" | "pending";
    can_verify: boolean;
    can_close: boolean;
    post_burn?: number | null;
    post_error_ratio?: number | null;
    hold_seconds?: number | null;
    closure?: { by: string; note: string; budget_consumed_fraction: number; budget_consumed_failures: number } | null;
    scenario_m_note?: string | null;
  };
  escalated: {
    is_escalated: boolean;
    reason?: string | null;
    taken_over_by?: { actor: string; role: string; rationale: string; at: string } | null;
  };
  controls: {
    autonomy_level: string;
    kill_switch: boolean;
    levels: { level: string; label: string }[];
    taken_over_by?: { actor: string; role: string; rationale: string; at: string } | null;
    guarantee: string;
  };
  audit_trail: {
    total_events: number;
    human_decisions: number;
    last_event?: HistoryEvent | null;
  };
};

export type Tier2Stage = {
  id: string;
  label: string;
  badge: string;
  status: "ok" | "warn" | "fallback" | "flagged";
  summary: string;
};

export type Tier2Diagnosis = {
  architecture: string;
  stages: Tier2Stage[];
  telemetry_ingestion?: {
    collector: string;
    metrics_count: number;
    logs_count: number;
    traces_count: number;
    summary: string;
  };
  change_events_processor?: {
    processor: string;
    via_otel: boolean;
    passes_to: string;
    total_events: number;
    sources: string[];
    by_source: Record<string, number>;
    git_commits: string[];
    summary: string;
  };
  blast_radius_severity: {
    severity: string;
    severity_reason: string;
    scope: string;
    call_path: string[];
    routes: Route[];
    internal_error_rate: number | null;
    user_visible_error_rate: number | null;
    retry_amplification: number | null;
    load_amplification: number | null;
    not_affected: string;
  };
  input_guardrails: {
    injection_flags_count: number;
    pii_redacted: boolean;
    flags: { record: string; field: string; text: string; layer: string; rule?: string }[];
  };
  agent_reasoning: {
    engine: string;
    adapter: string;
    model?: string | null;
    status: string;
    fallback_used: boolean;
    fallback_reason?: string | null;
    steps_used: number;
    tool_calls: number;
    elapsed_ms?: number | null;
  };
  output_guardrails: {
    schema_valid: boolean;
    evidence_verified: boolean;
    evidence_count: number;
    rejections_count: number;
    loop_detected: boolean;
    budget_stopped: boolean;
  };
  outcome: {
    status: "ATTRIBUTED" | "NEEDS_REVIEW";
    main_problem: {
      headline: string;
      object?: string | null;
      fields: Field[];
      commit?: string | null;
      author?: string | null;
      author_type?: string | null;
      source?: string | null;
      failure_mode?: string | null;
      narrative: string;
      evidence_ids: string[];
      ruled_out: { alternative: string; reason: string }[];
      gaps: string[];
      question?: string | null;
    };
    operator_correction_reused?: {
      reused: boolean;
      from_incident?: string | null;
      by?: string | null;
      intent_reading?: string | null;
    } | null;
  };
  notification: {
    level: "PAGE" | "ALERT" | "TICKET" | "REVIEW";
    channel: string;
    severity: string;
    severity_reason: string;
    title: string;
    summary: string;
    action_required: string;
    tier3_ready: boolean;
    notified_at?: string | null;
  };
};

export type PostIncidentReview = {
  incident_id: string; summary: string; generated_from: string; follow_ups: string[];
  milestones: Record<"detected" | "attributed" | "decided" | "acted" | "recovered" | "closed", { at: string | null; minutes_after_detection: number | null }>;
  human_decisions: { at: string; who: string; role: string; what: string; note: string }[];
};

export type IncidentRow = { id: string; scenario: string; title: string; reading: string; status: string; severity: string };

// R8 evaluator output for the Part II scenarios (backend/app/domain/slo72.py evaluate()).
export type Slo72Tier = {
  tier: number; long_window: string; short_window: string; factor: number; action: string;
  long_burn: number | null; short_burn: number | null; firing_now: boolean; suppressed_now: boolean;
  first_fired_at: string | null; suppressed_reason: string | null;
};
export type Slo72Breakdown = { name: string; good: number; bad: number; error_ratio: number; first_fired_at: string | null; tiers: Slo72Tier[] };
export type Slo72Budget = { method: string; good: number; valid: number; sli: number; burn: number };
export type Slo72 = {
  service: string; evaluated_at: string;
  sli: { good: number; bad: number; total: number; error_ratio: number; assumption: string };
  series_used: { role: string; name: string; labels: Record<string, string>; increase: number }[];
  burns: { window: string; burn: number | null; spans_gap: boolean }[];
  tiers: Slo72Tier[];
  no_data_alerts: { start: string; end: string; minutes: number }[];
  budgeting: { chosen: Slo72Budget; occurrences: Slo72Budget; timeslices: Slo72Budget };
  budget: { consumed_fraction: number; assumption: string };
  merchants: Slo72Breakdown[]; routes: Slo72Breakdown[];
  latency: {
    available: boolean; threshold_ms: number; objective: number; fraction_under_threshold: number; reason?: string;
    degradation_onset_minute?: number | null; latency_before_first_5xx?: boolean;
  };
  exports: Record<string, unknown>;
};

export type Candidate = {
  rank: number; change_id: string; change_event: string; source: string; at: string | null; object: string;
  fields: { field: string | null; previous_value: string | null; current_value: string | null }[];
  author: string | null; author_type: string | null; mechanism_match: string; verdict: string; reason: string;
};
