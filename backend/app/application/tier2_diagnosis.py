"""Tier 2 Intelligent Diagnosis Pipeline (backend/app/application/tier2_diagnosis.py)

Replaces the legacy Tier 2 flow with the explicit guardrailed diagnosis architecture:
  STEP 1: Telemetry & Change Ingestion — summarize OTel observability data & change events (R7, R9)
  STEP 2: SLI + Exclusions + Burn Rate — summarize multi-window burn rate & thresholds (R1)
  STEP 3: Service Dependency Graph & Correlation — correlate topology, traces & change events (R2)
  STEP 4: Blast Radius & Severity Assessment (R3 — New Mandatory Analysis Layer) — compute affected
          routes, internal vs. user-visible error rate, retry amplification & SEV-1/2/3 BEFORE the LLM
  STEP 5: Input Guardrails (Scenario Q) + Bounded LLM Agent + Deterministic Rules Fallback (R15, R16)
  STEP 6: Output Guardrails — verify schema, evidence IDs, step/tool/token/time limits & loop detection
  STEP 7: Diagnosis Outcome & Engineer Notification — split ATTRIBUTED vs. NEEDS_REVIEW, surface
          operator corrections feedback loop, and emit the Engineer UI / ChatOps alert + Tier 3 handoff
"""

from __future__ import annotations

from app import config as config_mod
from app.adapters import store
from app.ai import reasoning
from app.application import advanced
from app.domain import impact

# --------------------------------------------------------------------
# CONSTANTS
# --------------------------------------------------------------------

SYSTEM = "platform"
ARCHITECTURE_ID = "tier2_v2_intelligent_diagnosis"


# --------------------------------------------------------------------
# STEP 4: MANDATORY BLAST RADIUS & SEVERITY ASSESSMENT (R3)
# --------------------------------------------------------------------

def compute_impact_snapshot(inc: dict, obs: dict) -> dict:
    """Return the R3 blast radius and retry amplification snapshot for any Part I or Part II incident."""
    if advanced.is_advanced(inc):
        return advanced.impact(inc)
    context = inc["bundle"].get("context") or {}
    return {
        "blast_radius": impact.blast_radius(
            inc["attribution"],
            obs["routes"],
            context.get("edge_path", []),
            context.get("services", []),
        ),
        "retries": impact.retry_numbers(
            inc["groups"],
            inc["bundle"].get("metric_series", []),
            obs.get("indicator"),
        ),
    }


def compute_severity_assessment(inc: dict, obs: dict) -> tuple[str, str]:
    """Return (severity, reason) from the burn ladder and R3 blast radius, respecting human overrides."""
    tier1 = obs["ladder"]["tiers"][0]
    sev, reason = impact.severity(
        obs["ladder"],
        tier1["short_burn"],
        tier1["factor"],
        inc["attribution"],
        obs["minutes_to_tier1"],
    )
    if obs.get("sli_summary"):
        reason = f'{reason}; {obs["sli_summary"]}'
    override = inc.get("severity_override")
    if override:
        sev = override["severity"]
        reason = f'set by {override["by"]}: {override["rationale"]} (computed: {sev}, {reason})'
    return sev, reason


def assess_blast_radius_and_severity(inc: dict, obs: dict) -> dict:
    """Run the mandatory R3 Blast Radius & Severity layer BEFORE the Bounded LLM Agent and persist its audit event."""
    snap = compute_impact_snapshot(inc, obs)
    sev, reason = compute_severity_assessment(inc, obs)
    inc["impact"] = snap
    inc["blast_radius_assessment"] = {
        "severity": sev,
        "severity_reason": reason,
        "scope": snap["blast_radius"].get("scope"),
        "call_path": snap["blast_radius"].get("call_path") or [],
        "affected_routes": len(snap["blast_radius"].get("routes") or []),
        "internal_error_rate": snap["retries"].get("internal_error_rate"),
        "user_visible_error_rate": snap["retries"].get("user_visible_error_rate"),
        "retry_amplification": snap["retries"].get("attempts_per_failed_request"),
        "load_amplification": snap["retries"].get("load_amplification"),
    }
    previous_sev = inc.get("severity")
    inc["severity"] = sev
    inc["severity_reason"] = reason
    with store.transaction() as conn:
        store.add_event(
            conn,
            inc["id"],
            "blast_radius_assessed",
            SYSTEM,
            None,
            (
                f'R3 mandatory layer: {sev}, scope={snap["blast_radius"].get("scope")}, '
                f'affected_routes={len(snap["blast_radius"].get("routes") or [])}, '
                f'{snap["retries"].get("summary") or "no retry summary"}'
            ),
            inc["blast_radius_assessment"],
            inc.get("scenario_now"),
        )
        if sev != previous_sev:
            store.add_event(
                conn,
                inc["id"],
                "severity_changed",
                SYSTEM,
                None,
                f"{previous_sev or 'none'} -> {sev}: {reason}",
                {"severity": sev},
                inc.get("scenario_now"),
            )
        store.save_incident(conn, inc)
    return inc["blast_radius_assessment"]


# --------------------------------------------------------------------
# STEP 5: INPUT GUARDRAILS + BOUNDED LLM AGENT + RULES FALLBACK
# --------------------------------------------------------------------

def run_guarded_diagnosis(inc: dict, cfg: dict) -> dict:
    """Run Input Guardrails (Scenario Q), Bounded LLM Agent, and explicit Deterministic Rules Fallback."""
    ai_result = reasoning.read(inc, cfg)
    status = ai_result.get("status")
    adapter = ai_result.get("adapter")
    fallback_used = False
    fallback_reason = None
    if adapter == "rules":
        fallback_used = False
    elif status in ("unavailable", "manual_review") or ai_result.get("stopped"):
        fallback_used = True
        fallback_reason = ai_result.get("error") or ai_result.get("stopped") or "LLM unavailable; deterministic rules reading active"
    ai_result["fallback_used"] = fallback_used
    ai_result["fallback_reason"] = fallback_reason
    return ai_result


# --------------------------------------------------------------------
# STEP 6 & 7: STRUCTURED TIER 2 DIAGNOSIS & ENGINEER NOTIFICATION VIEW
# --------------------------------------------------------------------

def _format_percent(ratio: float | None) -> str:
    """Format an error ratio as a readable percentage string."""
    if ratio is None:
        return "n/a"
    return f"{ratio * 100:.2f}%"


def _extract_main_problem(inc: dict) -> dict:
    """Build the structured 'Main Problem Identified' payload from attribution and AI outputs."""
    att = inc.get("attribution") or {}
    finding = att.get("finding") or {}
    ai = inc.get("ai") or {}
    llm = ai.get("llm") or {}
    fields: list[dict] = []
    for item in finding.get("fields") or []:
        fields.append({
            "field": item.get("field"),
            "previous_value": item.get("previous_value"),
            "current_value": item.get("current_value"),
        })
    evidence_ids: list[str] = []
    for ev in att.get("evidence") or []:
        if ev.get("id"):
            evidence_ids.append(ev["id"])
    ruled_out: list[dict] = []
    for alt in att.get("ruled_out") or []:
        ruled_out.append({
            "alternative": alt.get("alternative") or "",
            "reason": alt.get("reason") or "",
        })
    obj = finding.get("object")
    change_event = finding.get("change_event")
    if obj and fields:
        first = fields[0]
        short_field = (first["field"] or "config").split(".")[-1]
        headline = f"{obj}: {short_field} ({first['previous_value']} → {first['current_value']})"
    elif obj:
        headline = f"{obj} ({att.get('failure_mode') or 'anomaly'})"
    else:
        headline = finding.get("statement") or finding.get("reason") or inc.get("title") or "Unattributed service degradation"
    question = llm.get("question_for_author") or ai.get("question") or ((att.get("gaps") or [None])[0])
    return {
        "headline": headline,
        "object": obj,
        "fields": fields,
        "commit": change_event,
        "author": finding.get("author"),
        "author_type": finding.get("author_type"),
        "source": finding.get("source"),
        "failure_mode": att.get("failure_mode"),
        "narrative": llm.get("narrative") or ai.get("rules_narrative") or finding.get("statement") or "",
        "evidence_ids": evidence_ids,
        "ruled_out": ruled_out,
        "gaps": list(att.get("gaps") or []),
        "question": question,
    }


def _build_engineer_notification(inc: dict, outcome_status: str, main_problem: dict, blast: dict) -> dict:
    """Build the Operator UI / ChatOps engineer notification payload from severity, blast radius, and outcome."""
    sev = inc.get("severity") or "SEV-3"
    if sev == "SEV-1":
        level = "PAGE"
        channel = "PagerDuty + Operator UI + ChatOps"
    elif sev == "SEV-2":
        level = "ALERT"
        channel = "ChatOps + Operator UI"
    elif outcome_status == "NEEDS_REVIEW":
        level = "REVIEW"
        channel = "Operator UI + ChatOps"
    else:
        level = "TICKET"
        channel = "Operator UI"

    inc_status = inc.get("status") or "ATTRIBUTED"
    if outcome_status == "NEEDS_REVIEW" or inc_status == "NEEDS_REVIEW":
        action_required = "Review ambiguous evidence, confirm or decline the suspected cause, or submit an operator correction."
        tier3_ready = False
    elif inc_status == "AWAITING_APPROVAL":
        action_required = "Cause attributed and Tier 3 fix is held by safety guards. Review and approve or reject."
        tier3_ready = True
    elif inc_status == "ESCALATED":
        action_required = "Automated remediation refused or escalated by safety chain. Human owner required."
        tier3_ready = False
    elif inc_status in ("EXECUTING", "VERIFYING", "RESOLVED"):
        action_required = f"Handed off to Tier 3 ({inc_status.replace('_', ' ').lower()})."
        tier3_ready = True
    else:
        action_required = "Confirm diagnosis to proceed to Tier 3 remediation planning."
        tier3_ready = True

    routes_count = len(blast.get("routes") or [])
    vis_pct = _format_percent(blast.get("user_visible_error_rate"))
    int_pct = _format_percent(blast.get("internal_error_rate"))
    amp = blast.get("retry_amplification")
    amp_text = f" · retry amplification {amp:g}x" if amp and amp > 1.0 else ""
    summary = (
        f'{main_problem["headline"]}. '
        f'Blast radius: {blast.get("scope") or "service"} ({routes_count} affected route(s), '
        f'user-visible {vis_pct} vs internal {int_pct}{amp_text}).'
    )
    return {
        "level": level,
        "channel": channel,
        "severity": sev,
        "severity_reason": inc.get("severity_reason") or "",
        "title": f'[{sev}] {main_problem["headline"]}',
        "summary": summary,
        "action_required": action_required,
        "tier3_ready": tier3_ready,
        "notified_at": inc.get("scenario_now"),
    }


def build_tier2_diagnosis(inc: dict, cfg: dict | None = None, obs: dict | None = None) -> dict:
    """Build the complete Tier 2 Intelligent Diagnosis architecture view for an incident."""
    cfg = cfg or config_mod.effective()
    obs = obs or inc.get("observe") or {}
    att = inc.get("attribution") or {}
    ai = inc.get("ai") or {}
    bundle = inc.get("bundle") or {}
    imp = inc.get("impact") or compute_impact_snapshot(inc, obs)
    br = imp.get("blast_radius") or {}
    retries = imp.get("retries") or {}

    metrics_count = len(bundle.get("metric_series") or []) + len(bundle.get("counters") or [])
    logs_count = len(bundle.get("log_lines") or [])
    traces_count = len(bundle.get("trace_spans") or [])
    changes_count = len(bundle.get("config_revisions") or [])

    indicator = obs.get("indicator") or {}
    ladder = obs.get("ladder") or {}
    rules_list = indicator.get("rules") or []
    exclusions_applied = sum(1 for r in rules_list if r.get("enabled") and (r.get("removed") or 0) > 0)

    flags = ai.get("injection_flags") or []
    trajectory = ai.get("trajectory") or []
    input_step = next((s for s in trajectory if s.get("tool") == "input_guardrail"), None)
    pii_redacted = bool(input_step and "redacted" in str(input_step.get("result") or "").lower())

    tool_calls = sum(
        1 for s in trajectory
        if s.get("tool") not in ("input_guardrail", "agent_engine", "propose_attribution", "stop", "model_call", "model_output")
    )
    rejections = ai.get("guardrail_rejections") or []
    stopped = ai.get("stopped")
    loop_detected = bool(stopped and "loop" in str(stopped).lower())
    fallback_used = bool(
        ai.get("fallback_used")
        or ai.get("status") in ("unavailable", "manual_review")
        or (ai.get("adapter") == "llm" and not ai.get("llm"))
    )
    fallback_reason = ai.get("fallback_reason") or (ai.get("error") if fallback_used else None)

    is_attributed = att.get("status") == "attributed" and ai.get("agreement") != "disagrees"
    outcome_status = "ATTRIBUTED" if is_attributed else "NEEDS_REVIEW"

    main_problem = _extract_main_problem(inc)
    blast_summary = {
        "severity": inc.get("severity") or "SEV-3",
        "severity_reason": inc.get("severity_reason") or "",
        "scope": br.get("scope") or "service",
        "call_path": list(br.get("call_path") or []),
        "routes": list(br.get("routes") or []),
        "internal_error_rate": retries.get("internal_error_rate"),
        "user_visible_error_rate": retries.get("user_visible_error_rate"),
        "retry_amplification": retries.get("attempts_per_failed_request"),
        "load_amplification": retries.get("load_amplification"),
        "not_affected": br.get("not_affected") or "",
    }
    notification = _build_engineer_notification(inc, outcome_status, main_problem, blast_summary)

    decision = inc.get("attribution_decision") or {}
    correction_reused = None
    if decision.get("state") == "correction_reused":
        reused_from = decision.get("reused_from") or {}
        correction_reused = {
            "reused": True,
            "from_incident": reused_from.get("incident"),
            "by": decision.get("by"),
            "intent_reading": decision.get("intent_correction"),
        }

    stages = [
        {
            "id": "ingestion",
            "label": "Telemetry & Change Ingestion",
            "badge": "OTel + GitOps (R7, R9)",
            "status": "ok",
            "summary": f"{metrics_count} metrics, {logs_count} logs, {traces_count} traces, {changes_count} change events",
        },
        {
            "id": "sli_burn",
            "label": "SLI + Exclusions + Burn Rate",
            "badge": "Multi-window (R1)",
            "status": "warn" if ladder.get("page") else "ok",
            "summary": (
                f'SLI error {_format_percent(indicator.get("error_ratio"))} · '
                f'burn {ladder.get("single_window_burn", 0)}x · {exclusions_applied} exclusion(s) active'
            ),
        },
        {
            "id": "correlation",
            "label": "Dependency Graph & Correlation",
            "badge": "Topology + Changes",
            "status": "ok" if att.get("status") == "attributed" else "warn",
            "summary": (
                f'Path: {" → ".join(br.get("call_path") or ["edge"])} · '
                f'mode {att.get("failure_mode") or "unknown"} · {len(att.get("candidates") or []) or len(att.get("evidence") or [])} signal(s)'
            ),
        },
        {
            "id": "blast_radius_severity",
            "label": "Blast Radius & Severity Assessment",
            "badge": "New Mandatory Layer (R3)",
            "status": "warn" if blast_summary["severity"] in ("SEV-1", "SEV-2") else "ok",
            "summary": (
                f'{blast_summary["severity"]} · scope {blast_summary["scope"]} · '
                f'{len(blast_summary["routes"])} route(s) · '
                f'visible {_format_percent(blast_summary["user_visible_error_rate"])} vs internal {_format_percent(blast_summary["internal_error_rate"])}'
            ),
        },
        {
            "id": "input_guardrails",
            "label": "Input Guardrails",
            "badge": "Scenario Q Security",
            "status": "flagged" if flags else "ok",
            "summary": (
                f"{len(flags)} prompt-injection attempt(s) neutralised as data"
                if flags else "All untrusted logs & commit messages sanitised; 0 injections"
            ),
        },
        {
            "id": "bounded_agent",
            "label": "Bounded LLM Agent + Rules Fallback",
            "badge": "Deterministic Fallback" if fallback_used else f'{ai.get("engine") or "langgraph"} · {ai.get("adapter") or "rules"}',
            "status": "fallback" if fallback_used else "ok",
            "summary": (
                f'Rules fallback active ({fallback_reason})'
                if fallback_used else f'Model {ai.get("model") or ai.get("adapter") or "rules"} · {len(trajectory)} steps · {tool_calls} tool call(s)'
            ),
        },
        {
            "id": "output_guardrails",
            "label": "Output & Budget Guardrails",
            "badge": "Schema + Evidence + Limits",
            "status": "flagged" if (rejections or loop_detected or stopped) else "ok",
            "summary": (
                f'{len(main_problem["evidence_ids"])} evidence ID(s) verified · '
                f'{len(rejections)} rejection(s) · {"loop/budget stopped" if (loop_detected or stopped) else "within limits"}'
            ),
        },
    ]

    return {
        "architecture": ARCHITECTURE_ID,
        "stages": stages,
        "blast_radius_severity": blast_summary,
        "input_guardrails": {
            "injection_flags_count": len(flags),
            "pii_redacted": pii_redacted,
            "flags": flags,
        },
        "agent_reasoning": {
            "engine": ai.get("engine") or "langgraph",
            "adapter": ai.get("adapter") or "rules",
            "model": ai.get("model"),
            "status": ai.get("status") or "ok",
            "fallback_used": fallback_used,
            "fallback_reason": fallback_reason,
            "steps_used": len(trajectory),
            "tool_calls": tool_calls,
            "elapsed_ms": ai.get("elapsed_ms"),
        },
        "output_guardrails": {
            "schema_valid": len(rejections) == 0,
            "evidence_verified": len(main_problem["evidence_ids"]) > 0,
            "evidence_count": len(main_problem["evidence_ids"]),
            "rejections_count": len(rejections),
            "loop_detected": loop_detected,
            "budget_stopped": bool(stopped),
        },
        "outcome": {
            "status": outcome_status,
            "main_problem": main_problem,
            "operator_correction_reused": correction_reused,
        },
        "notification": notification,
    }


def record_engineer_notification(conn, inc: dict, obs: dict, cfg: dict) -> dict:
    """Build the Tier 2 diagnosis summary and write an engineer_notified audit event inside the transaction."""
    diagnosis = build_tier2_diagnosis(inc, cfg, obs=obs)
    notif = diagnosis["notification"]
    store.add_event(
        conn,
        inc["id"],
        "engineer_notified",
        SYSTEM,
        None,
        f'{notif["level"]} via {notif["channel"]}: {notif["title"]} — {notif["action_required"]}',
        {
            "level": notif["level"],
            "channel": notif["channel"],
            "severity": notif["severity"],
            "outcome": diagnosis["outcome"]["status"],
            "tier3_ready": notif["tier3_ready"],
        },
        inc.get("scenario_now"),
    )
    return diagnosis
