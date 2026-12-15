"""Tier 3 Remediation Architecture View & Handoff (backend/app/application/tier3_remediation.py)

Implements the unified Tier 3: Plan, Approve, Remediate & Verify architecture connected directly to Tier 2:
  HANDOFF: Attributed Incident from Tier 2 (object, field old->new, commit, evidence IDs)
  STAGE 1: Plan Builder — 7-rung Recovery Ladder (never starts with restart)
  STAGE 2: Safety Chain (Chain of Responsibility) — 8 ordered guards; each refusal names the guard
  STAGE 3: Human Approval Gate (L2) — APPROVE | EDIT (stored as correction) | REJECT (NEEDS_REVIEW) | timeout -> ESCALATED
  STAGE 4: Saga Remediation Engine & Reliable Dispatch — Git revert PR -> CI -> GitOps sync (+ reverse compensations)
           and transactional outbox + idempotency key (one action = one effect, two records on replay)
  STAGE 5: Dual Verification Gate (Q1 Cause removed? + Q2 Symptom resolved?) -> Human Closure -> RESOLVED,
           or Scenario M (held load-shedding, no loop), or Verification failed -> ESCALATED
  CONTROLS & AUDIT TRAIL: Autonomy Levels (L0-L3), Kill Switch (all drop to L0), and event-sourced Audit Trail
"""

from __future__ import annotations

from app import config as config_mod
from app.domain import safety

# --------------------------------------------------------------------
# CONSTANTS
# --------------------------------------------------------------------

ARCHITECTURE_ID = "tier3_v2_guardrailed_remediation"

LADDER_RUNGS = (
    {"position": 1, "key": "retry_with_backoff", "label": "Retry with backoff"},
    {"position": 2, "key": "refresh", "label": "Refresh"},
    {"position": 3, "key": "circuit_break", "label": "Circuit-break"},
    {"position": 4, "key": "fall_back", "label": "Fall back"},
    {"position": 5, "key": "roll_back", "label": "Roll back (revert PR)"},
    {"position": 6, "key": "quarantine", "label": "Quarantine"},
    {"position": 7, "key": "escalate", "label": "Escalate to human"},
)

SAFETY_CHAIN_SLOTS = (
    {"order": 1, "guard": "human_recency", "label": "Human recency", "detail": "human change in last 30 min?", "scenario_hint": "Scenario F"},
    {"order": 2, "guard": "emergency", "label": "Emergency", "detail": "EMERGENCY- pattern match?", "scenario_hint": "Scenario F"},
    {"order": 3, "guard": "self_heal", "label": "Self-heal owner", "detail": "GitOps controller will revert?", "scenario_hint": "Scenario G"},
    {"order": 4, "guard": "sync_window", "label": "Sync window", "detail": "next GitOps reconcile interval", "scenario_hint": None},
    {"order": 5, "guard": "idempotency", "label": "Idempotency", "detail": "already applied? replay logged as action_replayed", "scenario_hint": None},
    {"order": 6, "guard": "blast_radius", "label": "Blast radius", "detail": "risk limit", "scenario_hint": None},
    {"order": 7, "guard": "autonomy", "label": "Autonomy level", "detail": "L0 to L3", "scenario_hint": None},
    {"order": 8, "guard": "approval", "label": "Approval needed", "detail": "human approval granted?", "scenario_hint": None},
)

AUTONOMY_LEVELS = (
    {"level": "L0", "label": "Observe"},
    {"level": "L1", "label": "Suggest"},
    {"level": "L2", "label": "Act with approval"},
    {"level": "L3", "label": "Act within guardrails"},
)


# --------------------------------------------------------------------
# HANDOFF FROM TIER 2
# --------------------------------------------------------------------

def build_tier2_handoff(inc: dict) -> dict:
    """Extract the attributed incident handoff from Tier 2 into Tier 3."""
    t2 = inc.get("tier2_diagnosis") or {}
    outcome = t2.get("outcome") or {}
    main_problem = outcome.get("main_problem") or {}
    att = inc.get("attribution") or {}
    finding = att.get("finding") or {}
    return {
        "connected": True,
        "tier2_outcome": outcome.get("status") or ("ATTRIBUTED" if att.get("status") == "attributed" else "NEEDS_REVIEW"),
        "ready": bool((t2.get("notification") or {}).get("tier3_ready", att.get("status") == "attributed")),
        "object": main_problem.get("object") or finding.get("object"),
        "fields": main_problem.get("fields") or finding.get("fields") or [],
        "commit": main_problem.get("commit") or finding.get("change_event"),
        "evidence_ids": main_problem.get("evidence_ids") or [e["id"] for e in (att.get("evidence") or []) if e.get("id")],
        "headline": main_problem.get("headline") or inc.get("title") or "",
    }


# --------------------------------------------------------------------
# STAGE 1: PLAN BUILDER (7-RUNG RECOVERY LADDER)
# --------------------------------------------------------------------

def build_plan_builder_view(inc: dict) -> dict:
    """Build the 7-rung Recovery Ladder view showing proposed actions and ruled-out rungs."""
    plan = inc.get("plan") or {}
    actions = list(plan.get("actions") or [])
    primary = next((a for a in actions if a.get("action") != "escalate"), actions[0] if actions else None)
    active_keys = {a.get("ladder_level") for a in actions}
    rungs: list[dict] = []
    for rung in LADDER_RUNGS:
        is_primary = bool(primary and primary.get("ladder_level") == rung["key"])
        is_proposed = rung["key"] in active_keys
        rungs.append({
            "position": rung["position"],
            "key": rung["key"],
            "label": rung["label"],
            "active": is_primary,
            "proposed": is_proposed,
        })
    return {
        "has_plan": len(actions) > 0,
        "draft": bool(plan.get("draft")),
        "never_starts_with_restart": True,
        "rungs": rungs,
        "primary_action_id": primary["id"] if primary else None,
        "actions": actions,
        "considered_not_proposed": list(plan.get("considered_not_proposed") or []),
        "note": plan.get("note"),
    }


# --------------------------------------------------------------------
# STAGE 2: SAFETY CHAIN (8-GUARD CHAIN OF RESPONSIBILITY)
# --------------------------------------------------------------------

def build_safety_chain_view(inc: dict, primary: dict | None) -> dict:
    """Map the primary action's safety-chain decisions onto the 8 numbered guards plus any pre-guard refusal."""
    chain_map = inc.get("chain") or {}
    entry = chain_map.get(primary["id"]) if primary else None
    decisions = list((entry or {}).get("decisions") or [])
    by_guard: dict[str, dict] = {}
    for dec in decisions:
        by_guard[dec["guard"]] = dec

    guards: list[dict] = []
    for slot in SAFETY_CHAIN_SLOTS:
        dec = by_guard.get(slot["guard"])
        guards.append({
            "order": slot["order"],
            "guard": slot["guard"],
            "label": slot["label"],
            "detail": slot["detail"],
            "scenario_hint": slot["scenario_hint"],
            "decision": dec["decision"] if dec else "PENDING",
            "reason": dec["reason"] if dec else "not evaluated yet",
        })

    extra_decisions: list[dict] = []
    slot_names = {s["guard"] for s in SAFETY_CHAIN_SLOTS}
    for dec in decisions:
        if dec["guard"] not in slot_names:
            extra_decisions.append(dec)

    return {
        "action_id": primary["id"] if primary else None,
        "verdict": (entry or {}).get("verdict") or "pending",
        "refused_by": (entry or {}).get("refused_by"),
        "reason": (entry or {}).get("reason"),
        "reasons": list((entry or {}).get("reasons") or []),
        "approved_by": (entry or {}).get("approved_by"),
        "guards": guards,
        "extra_decisions": extra_decisions,
        "model_cannot_override": True,
    }


# --------------------------------------------------------------------
# STAGE 3: HUMAN APPROVAL GATE (L2)
# --------------------------------------------------------------------

def build_approval_gate_view(inc: dict, primary: dict | None, chain_view: dict) -> dict:
    """Return the Human Approval Gate state: waiting, approved, rejected, timed_out, refused, or bypassed (L3)."""
    history = inc.get("history") or []
    approvals = inc.get("approvals") or []
    timed_out = any(e.get("event_type") == "approval_timed_out" for e in history)
    edited = any(e.get("event_type") == "plan_edited" for e in history)
    latest = approvals[-1] if approvals else None
    verdict = chain_view["verdict"]

    if timed_out:
        state = "timed_out"
    elif verdict == "refused":
        state = "refused"
    elif latest and latest.get("decision") == "reject" and inc.get("status") == "NEEDS_REVIEW":
        state = "rejected"
    elif verdict == "needs_approval":
        state = "waiting"
    elif verdict == "allowed" and (chain_view.get("approved_by") or (latest and latest.get("decision") == "approve")):
        state = "approved"
    elif verdict == "allowed":
        state = "passed"
    else:
        state = "idle"

    return {
        "state": state,
        "action_id": primary["id"] if primary else None,
        "can_approve": state == "waiting" and inc.get("status") in ("AWAITING_APPROVAL", "PLANNING", "ESCALATED"),
        "edited_as_correction": edited,
        "timed_out": timed_out,
        "latest_decision": latest,
        "approvals_count": len(approvals),
    }


# --------------------------------------------------------------------
# STAGE 4: SAGA REMEDIATION ENGINE & RELIABLE DISPATCH
# --------------------------------------------------------------------

def build_saga_dispatch_view(inc: dict, primary: dict | None) -> dict:
    """Build the GitOps Saga Remediation Engine and transactional outbox / idempotency dispatch view."""
    history = inc.get("history") or []
    executions = inc.get("executions") or []
    saga_data = inc.get("saga") or {}
    raw_steps = list(saga_data.get("steps") or [])
    compensations = list(saga_data.get("compensations") or [])

    executed_events = [e for e in history if e.get("event_type") == "action_executed"]
    replayed_events = [e for e in history if e.get("event_type") == "action_replayed"]
    dispatched_events = [e for e in history if e.get("event_type") == "action_dispatched"]

    saga_status = saga_data.get("status") or ("completed" if executions else "pending")
    if not raw_steps:
        is_git = bool(primary and primary.get("channel") == "git_pr")
        done = len(executions) > 0
        raw_steps = [
            {"step": "open_revert_pr", "label": "Open revert PR in Git", "status": "done" if (done and is_git) else ("skipped" if done else "pending")},
            {"step": "ci_passes", "label": "CI passes", "status": "done" if (done and is_git) else ("skipped" if done else "pending")},
            {"step": "gitops_sync_confirmed", "label": "GitOps sync confirmed", "status": "done" if done else "pending"},
        ]

    return {
        "channel": primary.get("channel") if primary else None,
        "saga_status": saga_status,
        "saga_steps": raw_steps,
        "compensations": compensations,
        "reliable_dispatch": {
            "outbox_dispatched": len(dispatched_events),
            "effects_applied": len(executed_events),
            "replays_suppressed": len(replayed_events),
            "idempotent_guarantee": "One action = one effect, two records on replay",
        },
        "executions": executions,
    }


# --------------------------------------------------------------------
# STAGE 5: DUAL VERIFICATION GATE (Q1 + Q2) & HUMAN CLOSURE
# --------------------------------------------------------------------

def build_dual_verification_view(inc: dict) -> dict:
    """Build the Q1 (Cause removed?) + Q2 (Symptom resolved?) Dual Verification Gate and 4-way outcome."""
    ver = inc.get("verification")
    rec = inc.get("recovery") or {}
    closure = inc.get("closure")
    history = inc.get("history") or []
    finding = (inc.get("attribution") or {}).get("finding") or {}
    failed_events = [e for e in history if e.get("event_type") == "verification_failed"]

    if ver is not None:
        q1 = bool(ver.get("cause_removed"))
        q2 = bool(ver.get("symptom_resolved"))
    elif finding.get("kind") == "cause_removed_symptom_persists" or rec.get("cause_removed"):
        q1 = True
        q2 = bool(rec.get("symptom_resolved", False))
    else:
        q1 = None
        q2 = None

    if q1 is True and q2 is True:
        outcome = "resolved" if closure else "both_yes_awaiting_closure"
    elif q1 is True and q2 is False:
        outcome = "cause_removed_symptom_persists"
    elif failed_events or (q1 is False and q2 is False):
        outcome = "verification_failed"
    elif inc.get("verification_failures", 0) > 0:
        outcome = "not_recovered"
    else:
        outcome = "pending"

    return {
        "q1_cause_removed": q1,
        "q2_symptom_resolved": q2,
        "outcome": outcome,
        "can_verify": inc.get("status") == "VERIFYING" and ver is None,
        "can_close": inc.get("status") == "VERIFYING" and bool(ver and ver.get("cause_removed") and ver.get("symptom_resolved")),
        "post_burn": ver.get("post_burn") if ver else None,
        "post_error_ratio": (ver.get("post_window") or {}).get("error_ratio") if ver else None,
        "hold_seconds": ver.get("hold_seconds") if ver else None,
        "closure": closure,
        "scenario_m_note": rec.get("reason") if outcome == "cause_removed_symptom_persists" else None,
    }


# --------------------------------------------------------------------
# MAIN ENTRYPOINT
# --------------------------------------------------------------------

def build_tier3_remediation(inc: dict, cfg: dict | None = None) -> dict:
    """Build the complete Tier 3: Plan, Approve, Remediate & Verify view for an incident."""
    cfg = cfg or config_mod.effective()
    handoff = build_tier2_handoff(inc)
    plan_builder = build_plan_builder_view(inc)
    actions = plan_builder["actions"]
    primary = next((a for a in actions if a.get("id") == plan_builder["primary_action_id"]), None)
    safety_chain = build_safety_chain_view(inc, primary)
    approval_gate = build_approval_gate_view(inc, primary, safety_chain)
    saga_dispatch = build_saga_dispatch_view(inc, primary)
    dual_verification = build_dual_verification_view(inc)

    history = inc.get("history") or []
    human_events = [e for e in history if e.get("role")]
    escalation_event = next((e for e in reversed(history) if "escalat" in (e.get("event_type") or "")), None)

    return {
        "architecture": ARCHITECTURE_ID,
        "handoff_from_tier2": handoff,
        "plan_builder": plan_builder,
        "safety_chain": safety_chain,
        "approval_gate": approval_gate,
        "saga_dispatch": saga_dispatch,
        "dual_verification": dual_verification,
        "escalated": {
            "is_escalated": inc.get("status") == "ESCALATED",
            "reason": escalation_event.get("note") if escalation_event else safety_chain.get("reason"),
            "taken_over_by": inc.get("taken_over_by"),
        },
        "controls": {
            "autonomy_level": config_mod.autonomy_level(cfg),
            "kill_switch": bool(cfg.get("autonomy", {}).get("kill_switch")),
            "levels": list(AUTONOMY_LEVELS),
            "taken_over_by": inc.get("taken_over_by"),
            "guarantee": "Model can never raise autonomy or override the safety chain",
        },
        "audit_trail": {
            "total_events": len(history),
            "human_decisions": len(human_events),
            "last_event": history[-1] if history else None,
        },
        "ladder_definition": list(safety.LADDER),
    }
