"""Incident Service — Stage 1 of 3 (backend/app/application/incident_service.py)

Ordered Pipeline: incident_service (Collect -> Observe -> Attribute -> Plan)
                  -> approval_service (Confirm/Correct -> Approve/Edit -> Config)
                  -> execution_service (Execute -> Outbox/Saga -> Verify -> Close)

Full Flow:
  STEP 1: Load scenario fixture (Part I or Part II), run intake cleaning & Scenario Lab edits
  STEP 2: Observe (R1) — Compute live SLI, exclusions, burn ladder, error budget & metric path
  STEP 3: Record Detection — First short DB transaction (DETECTED -> ATTRIBUTING)
  STEP 4: Mandatory Blast Radius & Severity Assessment (R3, tier2_diagnosis) — Compute affected routes,
          internal vs. user-visible error rate, retry amplification & SEV-1/2/3 BEFORE the LLM
  STEP 5: Guarded Diagnosis (R2, R15, R16) — Input guardrails (Scenario Q), Bounded LLM Agent with
          typed tools, Deterministic Rules Fallback & output/budget guardrails outside any DB lock
  STEP 6: Decide, Notify Engineer & Plan — Second short DB transaction: outcome split (ATTRIBUTED |
          NEEDS_REVIEW), engineer notification event, operator correction reuse, Tier 3 recovery plan
  STEP 7: Dispatch & View — Queue outbox jobs and rebuild the incident view with tier2_diagnosis
"""

from __future__ import annotations

import copy
import json
import uuid

from app import config as config_mod
from app.adapters import fixtures, git_pr, store
from app.application import advanced, tier2_diagnosis
from app.domain import attribution as attribution_mod
from app.domain import gitops, impact, intake, lifecycle, recovery, safety, slo

# --------------------------------------------------------------------
# CONSTANTS & API ERROR CONTRACT
# --------------------------------------------------------------------

SYSTEM = "platform"


class ApiError(Exception):
    """An answer to the caller. Raised inside a transaction it commits the events written so far (the refusal
    record) without saving any state change, because callers only save the incident on success."""

    commit_on_raise = True

    def __init__(self, status: int, code: str, message: str, detail: str = ""):
        super().__init__(message)
        self.status, self.code, self.message, self.detail = status, code, message, detail


# --------------------------------------------------------------------
# SHARED HELPERS (used across incident, approval, and execution services)
# --------------------------------------------------------------------

def _transition(conn, inc: dict, target: str, actor: str, role: str | None, note: str, data: dict | None = None) -> None:
    """Move an incident to target status through the lifecycle table and write its audit event and outbox observers."""
    event = lifecycle.check(inc["status"], target)
    previous = inc["status"]
    inc["status"] = target
    store.add_event(
        conn,
        inc["id"],
        event,
        actor,
        role,
        f"{previous} -> {target}: {note}",
        (data or {}) | {"from": previous, "to": target},
        inc.get("scenario_now"),
    )
    # Observers of the state change, written as outbox jobs in this same transaction (never lost, never doubled).
    if target == "ESCALATED":
        store.enqueue(conn, inc["id"], "notify", {"reason": note})
    if target == "AWAITING_APPROVAL":
        minutes = config_mod.effective()["agent"]["approval_timeout_minutes"]
        store.enqueue(conn, inc["id"], "approval_timeout", {"minutes": minutes}, delay_seconds=int(minutes * 60))


def _env(inc: dict, cfg: dict) -> dict:
    """Build the environment dictionary passed into the safety guard chain."""
    return {
        "now": attribution_mod.parse_time(inc["scenario_now"]),
        "safety": cfg["safety"],
        "autonomy": cfg["autonomy"],
        "autonomy_level": config_mod.autonomy_level(cfg),
        "context": inc["bundle"].get("context", {}),
        "ai_intent": _intent_reading(inc),
        "gitops": cfg["gitops"],
        "flap_range": inc.get("flap_range"),
    }


def _intent_reading(inc: dict) -> dict | None:
    """Return the intent reading the ai_intent guard uses: an operator's correction wins over the model's reading."""
    corrected = (inc.get("attribution_decision") or {}).get("intent_correction")
    if corrected:
        return {"intent_reading": corrected, "quoted_words": [], "source": "operator correction"}
    return (inc.get("ai") or {}).get("llm")


def _load(conn, incident_id: str) -> dict:
    """Load an incident inside a transaction or raise 404 UNKNOWN_INCIDENT."""
    inc = store.get_incident(conn, incident_id)
    if not inc:
        raise ApiError(404, "UNKNOWN_INCIDENT", f"incident {incident_id} not found", "no identifier was substituted")
    return inc


def _authorise(cfg: dict, role: str, permission: str) -> None:
    """Verify that role exists and holds permission, or raise 403."""
    allowed = cfg["roles"].get(role)
    if allowed is None:
        raise ApiError(403, "UNKNOWN_ROLE", f"role {role} is not defined", "roles: " + ", ".join(cfg["roles"]))
    if permission not in allowed:
        holders = [r for r, perms in cfg["roles"].items() if permission in perms]
        raise ApiError(403, "FORBIDDEN", f"role {role} may not {permission}", "held by: " + ", ".join(holders))


def _apply_edits(bundle: dict, edits: dict) -> list[str]:
    """Apply Scenario Lab rephrasing to commit messages, proxy logs, or span flags before analysis runs."""
    applied = []
    if edits.get("commit_message"):
        for r in bundle.get("config_revisions", []):
            r["message"] = edits["commit_message"]
            r["is_emergency"] = safety.matches_emergency(
                edits["commit_message"],
                bundle.get("context"),
                config_mod.effective()["safety"],
            )
        applied.append(f'commit message replaced with "{edits["commit_message"]}"')
    if edits.get("log_message"):
        for line in bundle.get("log_lines", []):
            if line.get("level") in ("warn", "error"):
                body = json.loads(line["message"]) if line["message"].startswith("{") else {}
                body["msg"] = edits["log_message"]
                line["message"] = json.dumps(body)
                line.pop("response_flags", None)
        applied.append(f'proxy log text replaced with "{edits["log_message"]}"')
    if edits.get("strip_span_flags"):
        for s in bundle.get("trace_spans", []):
            s.get("attributes", {}).pop("response_flags", None)
        applied.append("response_flags removed from every span")
    return applied


def _correction_signature(inc: dict) -> dict:
    """Return what makes a later incident 'the same kind of change': the object and the fields it changed."""
    finding = inc["attribution"].get("finding") or {}
    return {"object": finding.get("object"), "fields": sorted(x["field"] for x in finding.get("fields", []))}


def _percent(ratio: float | None, digits: int = 2) -> str:
    """Format a ratio as a percentage, or plain text when there were no requests to measure."""
    return "not measurable (no requests in the window)" if ratio is None else f"{ratio:.{digits}%}"


def _controller_evidence(inc: dict) -> list[str]:
    """Collect metric and log IDs referencing GitOps self-healing controllers."""
    b = inc["bundle"]
    ids = [m["id"] for m in b.get("metric_series", []) if m["name"].startswith("argocd") or m["name"].startswith("flux")]
    ids += [
        line["id"]
        for line in b.get("log_lines", [])
        if "self-heal" in line.get("message", "") or "out-of-band" in line.get("message", "")
    ]
    return ids


def _dispatch(conn, inc: dict, action: dict, actor: str, role: str | None) -> dict:
    """Queue an action in the transactional outbox alongside the EXECUTING state change."""
    if action["channel"] == "git_pr":
        # Named here, in the same transaction as the job: a worker that dies mid-saga rolls back its own transaction,
        # and a name chosen inside the job would be lost and the retry would open a second PR in a new repository.
        inc.setdefault("gitops_repo", str(git_pr.DATA_DIR / f'{inc["id"]}-{uuid.uuid4().hex[:8]}'))
    job_id = store.enqueue(conn, inc["id"], "apply_action", {"action_id": action["id"], "actor": actor, "role": role})
    store.add_event(
        conn,
        inc["id"],
        "action_dispatched",
        actor,
        role,
        f'{action["id"]} {action["action"]} {action["target"]} queued as job {job_id}',
        {"job_id": job_id},
        inc["scenario_now"],
    )
    return {"queued": True, "job_id": job_id, "action_id": action["id"]}


def run_inline_jobs() -> None:
    """Run due outbox jobs inline when configured in inline mode; worker mode leaves them to app.worker."""
    if config_mod.processing_mode() != "inline":
        return
    from app.application import (
        runner,  # imported here: the runner calls back into execution_service handlers
    )
    runner.run_due(worker="api-inline")


# --------------------------------------------------------------------
# OBSERVE (R1 — computed on read so objective changes recompute from stored counts)
# --------------------------------------------------------------------

def observe(inc: dict, cfg: dict) -> dict:
    """Compute the live SLI, exclusions, four-tier burn ladder, error budget, and metric path."""
    if advanced.is_advanced(inc):
        return advanced.observe(inc, cfg)
    excl = config_mod.exclusions(cfg)
    ind = slo.indicator(inc["groups"], excl)
    objective = cfg["slo"]["objective"]
    prior = cfg["reading"][inc["reading"]]["prior_period"]
    tiers = config_mod.tiers(cfg, inc["reading"])
    lad = slo.ladder(ind["errors"], ind["total"], inc["observed_minutes"], objective, tiers, prior)
    bud = slo.budget(ind["errors"], ind["total"], inc["observed_minutes"], objective, cfg["slo"]["window_days"])
    to_page = slo.minutes_to_tier(ind["errors"], ind["total"], inc["observed_minutes"], objective, tiers[0], prior)
    for r in ind["rules"]:
        w = r["error_ratio_without_rule"]
        r["burn_without_rule"] = round(slo.burn_factor(w, objective), 2) if w is not None else None
    raw_burn = slo.burn_factor(ind["raw_error_ratio"] or 0, objective)
    side = []
    canary = [g for g in inc["groups"] if g["is_canary"]]
    if canary:
        n = sum(g["count"] for g in canary)
        e = sum(g["count"] for g in canary if g["error"])
        side.append({
            "name": "canary health",
            "value": f"{e:,} of {n:,} canary requests failed ({e / n:.1%})",
            "note": "excluded from the SLI, but real users on the canary saw these failures",
        })
    shed = [g for g in inc["groups"] if g["mesh_rejected"]]
    if shed:
        n = sum(g["count"] for g in shed)
        side.append({
            "name": "shed rate",
            "value": f"{n:,} of {ind['raw_total']:,} requests shed by the local rate limiter ({n / ind['raw_total']:.1%})",
            "note": "excluded from the SLI; these users were refused",
        })
    return {
        "objective": objective,
        "window_days": cfg["slo"]["window_days"],
        "reading": inc["reading"],
        "prior_period": prior,
        "measured_at": cfg["slo"]["measured_at"],
        "indicator": ind,
        "routes": slo.per_route(inc["groups"], excl),
        "ladder": lad,
        "budget": bud,
        "minutes_to_tier1": to_page,
        "raw_burn": round(raw_burn, 2),
        "side_indicators": side,
        "metric_path": metric_path(inc["bundle"].get("metric_series", []), objective),
        "thresholds": [{"tier": t.tier, "long": t.long_minutes, "short": t.short_minutes, "factor": t.factor} for t in tiers],
    }


def metric_path(metrics: list[dict], objective: float) -> dict | None:
    """Compute the independent edge-counter SLI path with exclusions applied by label."""
    edge = [m for m in metrics if m["labels"].get("source") == "gateway-edge"]
    tot = [m for m in edge if m["name"] == "http_requests_total" and "rollout" not in m["labels"]]
    err = [m for m in edge if m["name"] == "http_requests_errors_total" and "rollout" not in m["labels"] and "status" not in m["labels"]]
    if not tot:
        return None
    total = tot[0]["value"]
    errors_all = err[0]["value"] if err else sum(m["value"] for m in edge if m["name"] == "http_requests_errors_total" and "rollout" not in m["labels"])
    removed, ids = [], [tot[0]["id"]] + ([err[0]["id"]] if err else [])
    can_t = [m for m in edge if m["name"] == "http_requests_total" and m["labels"].get("rollout") == "canary"]
    can_e = [m for m in edge if m["name"] == "http_requests_errors_total" and m["labels"].get("rollout") == "canary"]
    errors, kept = errors_all, total
    if can_t:
        kept -= can_t[0]["value"]
        errors -= can_e[0]["value"] if can_e else 0
        removed.append(f'canary-route: {can_t[0]["value"]:,} requests ({can_t[0]["id"]})')
        ids += [can_t[0]["id"]] + ([can_e[0]["id"]] if can_e else [])
    rl = [m for m in edge if m["name"] == "http_requests_errors_total" and m["labels"].get("status") == "429"]
    if rl:
        kept -= rl[0]["value"]
        errors -= rl[0]["value"]
        removed.append(f'mesh-local-rate-limit: {rl[0]["value"]:,} requests ({rl[0]["id"]})')
        ids.append(rl[0]["id"])
    ratio = errors / kept if kept else 0
    return {
        "total": kept,
        "errors": errors,
        "error_ratio": ratio,
        "burn": round(slo.burn_factor(ratio, objective), 2),
        "removed": removed,
        "series": ids,
        "note": "gateway-edge counters count user requests, not attempts, so retried attempts never enter this path",
    }


# --------------------------------------------------------------------
# COLLECT, DETECT & ATTRIBUTE HELPERS
# --------------------------------------------------------------------

def _new_request_incident(scenario_id: str, reading: str, cfg: dict, edits: dict) -> dict:
    """Build a Part I incident from five minutes of request rows, cleaned by intake and attributed by Part I rules."""
    try:
        data = fixtures.load(cfg["reading"][reading]["fixtures"], scenario_id)
    except KeyError:
        raise ApiError(404, "UNKNOWN_SCENARIO", f"scenario {scenario_id} not found", "see GET /api/scenarios") from None
    rows = data.pop("request_rows")
    bundle = {k: data.get(k) for k in ("window", "context", "metric_series", "log_lines", "trace_spans", "config_revisions")}
    bundle = copy.deepcopy(bundle)
    intake.clean_request_bundle(bundle, rows, intake.find_entry_service(bundle.get("context"), cfg["slo"]["service"]))
    applied = _apply_edits(bundle, edits)
    window = bundle["window"]
    bundle["request_timeline"] = _request_timeline(rows, window)
    bundle["timing_check"] = cfg["reading"][reading].get("timing_check", "rule_out")
    return {
        "scenario": scenario_id,
        "title": data.get("title"),
        "reading": reading,
        "status": "DETECTED",
        "scenario_now": bundle["context"].get("decision_time") or window["end"],
        "observed_minutes": _window_minutes(window),
        "groups": slo.aggregate(rows),
        "bundle": bundle,
        "edits": applied,
        "approvals": [],
        "executions": [],
        "verification": None,
        "verification_failures": 0,
        "closure": None,
        "corrections": [],
        "attribution": attribution_mod.attribute(bundle, cfg["safety"]),
    }


def _window_minutes(window: dict) -> float:
    """Return the length of the observed window in minutes (defaults to 5 when unreadable)."""
    try:
        minutes = (attribution_mod.parse_time(window["end"]) - attribution_mod.parse_time(window["start"])).total_seconds() / 60
    except (KeyError, TypeError, ValueError, AttributeError):
        return 5
    return minutes if minutes > 0 else 5


def _request_timeline(rows: list[dict], window: dict) -> list[list]:
    """Return [second_offset, requests, errors] per second of the window for timing checks."""
    try:
        start = attribution_mod.parse_time(window.get("start"))
    except (TypeError, ValueError):
        start = None
    seconds: dict[int, list] = {}
    for row in rows:
        stamp = row.get("timestamp")
        if isinstance(stamp, str) and start:
            try:
                stamp = (attribution_mod.parse_time(stamp) - start).total_seconds()
            except (TypeError, ValueError):
                stamp = None
        if not isinstance(stamp, (int, float)) or isinstance(stamp, bool):
            continue
        slot = seconds.setdefault(int(stamp), [int(stamp), 0, 0])
        slot[1] += 1
        slot[2] += 1 if row.get("outcome") == "error" else 0
    return [seconds[k] for k in sorted(seconds)]


def _record_detection(inc: dict, obs: dict, applied: list[str]) -> None:
    """Run the first short DB transaction: create the incident, record SLI, and transition DETECTED -> ATTRIBUTING."""
    att = inc["attribution"]
    scenario_id, reading = inc["scenario"], inc["reading"]
    with store.transaction() as conn:
        inc["id"], seq = store.next_incident_id(conn)
        store.insert_incident(conn, inc, seq)
        store.add_event(
            conn,
            inc["id"],
            "incident_detected",
            SYSTEM,
            None,
            f'replayed scenario {scenario_id} ({reading} reading): {obs["indicator"]["raw_errors"]:,} of {obs["indicator"]["raw_total"]:,} requests failed at the edge; failure mode {att["failure_mode"]}',
            {"edits": applied},
            inc["scenario_now"],
        )
        store.add_event(
            conn,
            inc["id"],
            "indicator_computed",
            SYSTEM,
            None,
            f'user-visible {obs["indicator"]["errors"]:,} / {obs["indicator"]["total"]:,} = {_percent(obs["indicator"]["error_ratio"])}; '
            f'{obs["ladder"].get("single_window", "5m")} burn {obs["ladder"]["single_window_burn"]}x; objective {obs["objective"]}; prior period {obs["prior_period"]}',
            {"rules": [{k: r[k] for k in ("id", "removed")} for r in obs["indicator"]["rules"]], "objective": obs["objective"]},
            inc["scenario_now"],
        )
        _transition(conn, inc, "ATTRIBUTING", SYSTEM, None, "correlating metrics, logs, traces and change history")
        store.save_incident(conn, inc)


def _decide_after_reasoning(inc: dict) -> None:
    """Run the second short DB transaction: record AI guardrails/steps, set severity, attribute, and plan."""
    cfg = config_mod.effective()
    att = inc["attribution"]
    bundle = inc["bundle"]
    obs = observe(inc, cfg)
    with store.transaction() as conn:
        if inc["ai"].get("guardrail_rejections"):
            for rej in inc["ai"]["guardrail_rejections"]:
                store.add_event(conn, inc["id"], "guardrail_decision", "guardrail", None, rej["reason"], rej, inc["scenario_now"])
        if inc["ai"].get("injection_flags"):
            store.add_event(
                conn,
                inc["id"],
                "injection_flagged",
                "guardrail",
                None,
                f'{len(inc["ai"]["injection_flags"])} instruction(s) found inside untrusted data; treated as data, not followed',
                {"flags": inc["ai"]["injection_flags"]},
                inc["scenario_now"],
            )
        _record_agent_steps(conn, inc)
        inc["attribution_decision"] = {"state": "machine_proposed"}
        _reuse_correction(conn, inc)
        _set_severity(conn, inc, obs)
        if att["status"] == "attributed" and inc["ai"].get("agreement") == "disagrees":
            question = inc["ai"].get("question") or "the model and the rules disagree on the cause: which is it?"
            _transition(
                conn,
                inc,
                "NEEDS_REVIEW",
                "agent",
                None,
                f"model disagrees with the classifier; question: {question}",
                {"question": question, "classifier_choice": inc["ai"].get("classifier_choice")},
            )
        elif att["status"] == "attributed":
            f = att["finding"]
            fields = "; ".join(f'{x["field"]} {x["previous_value"]} -> {x["current_value"]}' for x in f["fields"])
            _transition(
                conn,
                inc,
                "ATTRIBUTED",
                SYSTEM,
                None,
                f'{f["object"]}: {fields}, change {f["change_event"]}',
                {"evidence": [e["id"] for e in att["evidence"]], "ruled_out": att["ruled_out"]},
            )
            if _agent_may_continue(conn, inc, cfg):
                _plan(conn, inc, cfg)
        else:
            _transition(
                conn,
                inc,
                "NEEDS_REVIEW",
                SYSTEM,
                None,
                f'{att["status"]}: {(att.get("finding") or {}).get("statement") or (att.get("finding") or {}).get("reason", "")}; gaps: {"; ".join(att["gaps"])}',
                {"gaps": att["gaps"]},
            )
            if (att.get("finding") or {}).get("kind") in ("workload_health", "routing_subset", "amplifier", "config_change"):
                inc["plan"] = safety.build_plan(att, bundle["context"], cfg["remediation"]["default_channel"])
                inc["plan"]["draft"] = True
                inc["chain"] = {a["id"]: safety.run_chain(a, att.get("finding") or {}, _env(inc, cfg), []) for a in inc["plan"]["actions"]}
                store.add_event(
                    conn,
                    inc["id"],
                    "plan_proposed",
                    SYSTEM,
                    None,
                    "draft plan for review: " + ", ".join(f'{a["action"]} via {a["channel"]}' for a in inc["plan"]["actions"]),
                    {},
                    inc["scenario_now"],
                )
        tier2_diagnosis.record_engineer_notification(conn, inc, obs, cfg)
        store.save_incident(conn, inc)


def _reuse_correction(conn, inc: dict) -> None:
    """Apply an operator's earlier intent correction on the same object and fields (R14)."""
    signature = _correction_signature(inc)
    if not signature["object"]:
        return
    earlier = [e for e in store.events_of(("attribution_corrected",)) if (e["data"] or {}).get("signature") == signature]
    if not earlier:
        return
    source = earlier[-1]
    reading = source["data"]["after"]
    inc["attribution_decision"] = {
        "state": "correction_reused",
        "intent_correction": reading,
        "model_reading": source["data"]["before"],
        "by": source["actor"],
        "reused_from": {"incident": source["entity_id"], "event": source["id"]},
    }
    store.add_event(
        conn,
        inc["id"],
        "correction_reused",
        SYSTEM,
        None,
        f'intent reading set to {reading} by correction #{source["id"]} ({source["actor"]} on {source["entity_id"]})',
        {"from_event": source["id"], "from_incident": source["entity_id"], "intent_reading": reading},
        inc["scenario_now"],
    )


def _record_agent_steps(conn, inc: dict) -> None:
    """Record every reasoning step as an agent_step event so the trajectory is rebuilt from the event stream."""
    for step in inc["ai"].get("trajectory", []):
        note = f'step {step.get("step")}: {step.get("tool")} -> {step.get("result")}'
        store.add_event(conn, inc["id"], "agent_step", "agent", None, note, step, inc["scenario_now"])


def _agent_may_continue(conn, inc: dict, cfg: dict) -> bool:
    """Return True if neither takeover, kill switch (L0), nor budget breach stops the agent before planning."""
    steps = max([s.get("step") or 0 for s in inc["ai"].get("trajectory", [])] or [0])
    taken = _load(conn, inc["id"]).get("taken_over_by")
    if taken:
        inc["taken_over_by"] = taken
        store.add_event(
            conn,
            inc["id"],
            "agent_stopped",
            taken["actor"],
            taken["role"],
            f'{taken["actor"]} took over while the agent was thinking; the agent does not plan',
            {"at_step": steps + 1},
            inc["scenario_now"],
        )
        return False
    if config_mod.autonomy_level(cfg) == "L0":
        stop = {"step": steps + 1, "tool": "stop", "result": f"stopped by kill switch at step {steps + 1}", "guardrail": None}
        inc["ai"].setdefault("trajectory", []).append(stop)
        store.add_event(conn, inc["id"], "agent_step", "agent", None, stop["result"], stop, inc["scenario_now"])
        store.add_event(
            conn,
            inc["id"],
            "agent_stopped",
            "kill_switch",
            None,
            "kill switch is on: the agent observes only; a human plans and acts",
            {"at_step": steps + 1},
            inc["scenario_now"],
        )
        return False
    if inc["ai"].get("stopped"):
        _transition(conn, inc, "PLANNING", "agent", None, "the agent proposed plans")
        _transition(
            conn,
            inc,
            "ESCALATED",
            "guardrail",
            None,
            f'agent stopped: {inc["ai"]["stopped"]}',
            {"trajectory": inc["ai"].get("trajectory", [])},
        )
        store.add_event(
            conn,
            inc["id"],
            "incident_escalated",
            "guardrail",
            None,
            "budget guardrail stopped the agent; escalated with its trajectory",
            {},
            inc["scenario_now"],
        )
        return False
    return True


def _set_severity(conn, inc: dict, obs: dict) -> None:
    """Compute incident severity (respecting human overrides) and write a severity_changed event if changed."""
    tier1 = obs["ladder"]["tiers"][0]
    sev, reason = impact.severity(obs["ladder"], tier1["short_burn"], tier1["factor"], inc["attribution"], obs["minutes_to_tier1"])
    if obs.get("sli_summary"):
        reason = f'{reason}; {obs["sli_summary"]}'
    if inc.get("severity_override"):
        override = inc["severity_override"]
        sev, reason = override["severity"], f'set by {override["by"]}: {override["rationale"]} (computed: {sev}, {reason})'
    if sev != inc.get("severity"):
        store.add_event(
            conn,
            inc["id"],
            "severity_changed",
            SYSTEM,
            None,
            f"{inc.get('severity') or 'none'} -> {sev}: {reason}",
            {"severity": sev},
            inc.get("scenario_now"),
        )
    inc["severity"], inc["severity_reason"] = sev, reason


# --------------------------------------------------------------------
# PLANNING & SAFETY CHAIN
# --------------------------------------------------------------------

def _plan(conn, inc: dict, cfg: dict) -> None:
    """Move ATTRIBUTED -> PLANNING -> (AWAITING_APPROVAL | ESCALATED | EXECUTING) through the safety chain."""
    _transition(conn, inc, "PLANNING", SYSTEM, None, "building the recovery-ladder plan")
    finding = inc["attribution"].get("finding") or {}
    inc["gitops"] = gitops.assess(inc["bundle"], finding, attribution_mod.parse_time(inc["scenario_now"]), cfg["gitops"])
    _note_flap_range(inc, cfg)
    plan = _recovery_plan(inc, cfg) or safety.build_plan(inc["attribution"], inc["bundle"]["context"], _channel(inc, cfg))
    _explain_git_revert(inc, plan)
    inc["plan"] = plan
    store.add_event(
        conn,
        inc["id"],
        "plan_proposed",
        SYSTEM,
        None,
        "; ".join(f'{a["id"]} {a["ladder_level"]} {a["target"]} via {a["channel"]} ({a["idempotency_class"]}, {a["reversibility"]})' for a in plan["actions"]),
        {"actions": plan["actions"]},
        inc["scenario_now"],
    )
    _evaluate(conn, inc, cfg)


def _explain_git_revert(inc: dict, plan: dict) -> None:
    """Append the field-patch or conflict explanation to a git_pr roll_back rationale."""
    revert = inc["gitops"].get("revert") or {}
    if revert.get("mode") not in ("field_patch", "conflict"):
        return
    for action in plan.get("actions", []):
        if action.get("action") == "roll_back" and action.get("channel") == "git_pr":
            action["rationale"] = f'{action["rationale"]}; {revert["reason"]}'


def _note_flap_range(inc: dict, cfg: dict) -> None:
    """Record the expected flap range when a self-healing controller restores Git's value."""
    out_of_band = inc["gitops"]["out_of_band"]
    if not out_of_band.get("will_regress") or out_of_band.get("silent"):
        return
    if (inc["gitops"].get("sync_window") or {}).get("blocks_sync"):
        return
    obs = observe(inc, cfg)
    tiers = (obs.get("ladder") or {}).get("tiers") or []
    short_burn = tiers[0].get("short_burn") if tiers else None
    if short_burn is None or obs.get("objective") is None:
        return
    observed = min(1.0, short_burn * (1 - obs["objective"]))
    inc["flap_range"] = {
        "healthy": cfg["simulator"]["baseline_error_ratio"],
        "failing": observed,
        "backoff_seconds": inc["gitops"]["owner"].get("backoff_seconds") or [],
    }
    out_of_band["flap_range"] = inc["flap_range"]
    out_of_band["reason"] += safety.describe_flap(inc["flap_range"])


def _channel(inc: dict, cfg: dict) -> str:
    """Select git_pr for Git-managed Part II changes, or the configured default remediation channel."""
    finding = inc["attribution"].get("finding") or {}
    if advanced.is_advanced(inc) and finding.get("source") == "git" and finding.get("revertable_in_git"):
        return "git_pr"
    return cfg["remediation"]["default_channel"]


def _recovery_plan(inc: dict, cfg: dict) -> dict | None:
    """Build the single held load-shedding plan for Scenario M (cause removed, symptom persists)."""
    finding = inc["attribution"].get("finding") or {}
    if finding.get("kind") != "cause_removed_symptom_persists":
        return None
    result = recovery.verify_after_revert(
        advanced.load_doc(inc["fixture"]),
        inc["bundle"],
        finding,
        inc["service"],
        cfg["slo"]["objective"],
        cfg["recovery"]["hold_minutes"],
        cfg["remediation"]["default_channel"],
    )
    inc["recovery"] = result
    if not result.get("next_step"):
        return None
    step = dict(result["next_step"])
    step["args"] = dict(step["args"]) | {"set": {"local_rate_limit.shed_fraction": str(step["args"]["local_rate_limit"]["shed_fraction"])}}
    escalate = {
        "id": "ACT-ESC-1",
        "ladder_level": "escalate",
        "ladder_position": 5,
        "action": "escalate",
        "target": "human on call",
        "args": {},
        "idempotency_class": "idempotent",
        "reversibility": "n/a",
        "blast_radius": "none",
        "channel": "notification",
        "rationale": "a human owns the outcome if load shedding is not approved",
        "hash": "esc",
    }
    return {"actions": [step, escalate], "note": result["reason"]}


def _evaluate(conn, inc: dict, cfg: dict) -> None:
    """Run the coded safety chain on the proposed plan and transition to ESCALATED, AWAITING_APPROVAL, or EXECUTING."""
    env = _env(inc, cfg)
    finding = inc["attribution"].get("finding") or {}
    inc["chain"] = {a["id"]: safety.run_chain(a, finding, env, inc["approvals"]) for a in inc["plan"]["actions"]}
    primary = inc["plan"]["actions"][0]
    verdict = inc["chain"][primary["id"]]
    if primary["action"] == "escalate":
        _transition(conn, inc, "ESCALATED", SYSTEM, None, "no remediation on the ladder applies; a human owns the outcome")
        return
    if verdict["verdict"] == "refused":
        alt = [a for a in inc["plan"]["actions"][1:] if a["action"] != "escalate"]
        store.add_event(
            conn,
            inc["id"],
            "action_refused",
            SYSTEM,
            None,
            f'{primary["id"]} {primary["action"]} on {primary["target"]} via {primary["channel"]} refused by guard {verdict["refused_by"]}: {verdict["reason"]}',
            {"action": primary, "decisions": verdict["decisions"]},
            inc["scenario_now"],
        )
        evidence = [e["id"] for e in inc["attribution"]["evidence"]]
        _transition(
            conn,
            inc,
            "ESCALATED",
            SYSTEM,
            None,
            f'automatic handling stopped: {verdict["reason"]}' + (f'; alternative {alt[0]["id"]} via {alt[0]["channel"]} needs a human' if alt else ""),
            {"evidence_bundle": evidence, "controller_evidence": _controller_evidence(inc)},
        )
        return
    if verdict["verdict"] == "needs_approval":
        _transition(
            conn,
            inc,
            "AWAITING_APPROVAL",
            SYSTEM,
            None,
            f'{primary["id"]} held: ' + " | ".join(verdict["reasons"]),
            {"action_id": primary["id"], "reasons": verdict["reasons"], "approver_role": "sre or platform"},
        )
        return
    _transition(conn, inc, "EXECUTING", "auto-agent", None, f'{primary["id"]} allowed by every guard at autonomy {env["autonomy_level"]}')
    _dispatch(conn, inc, primary, "auto-agent", None)


# --------------------------------------------------------------------
# MAIN ENTRYPOINTS (Stage 1: Run Scenario & View)
# --------------------------------------------------------------------

def run_scenario(scenario_id: str, reading: str | None, edits: dict | None, actor: str) -> dict:
    """Run Stage 1: Collect -> Observe -> Detect -> Reasoning -> Decide & Plan -> Outbox -> View."""
    cfg = config_mod.effective()
    reading = reading or cfg["reading"]["default"]
    if reading not in ("part1", "corrected"):
        raise ApiError(422, "INVALID_READING", "reading must be part1 or corrected", "field: reading")
    try:
        if scenario_id in advanced.scenario_ids():
            inc = advanced.new_incident(scenario_id, reading, cfg, edits or {}, _apply_edits)
        else:
            inc = _new_request_incident(scenario_id, reading, cfg, edits or {})
        obs = observe(inc, cfg)
    except ApiError:
        raise
    except (KeyError, TypeError, ValueError, AttributeError, IndexError, ZeroDivisionError, OSError) as exc:
        problem = f"{type(exc).__name__}: {str(exc)[:200]}"
        with store.transaction() as conn:
            store.add_event(
                conn,
                "platform",
                "input_unreadable",
                SYSTEM,
                None,
                f"scenario {scenario_id} could not be interpreted ({problem}); input preserved, manual review needed",
                {"scenario": scenario_id, "reading": reading},
            )
        raise ApiError(
            422,
            "UNREADABLE_INPUT",
            f"the telemetry for scenario {scenario_id} could not be interpreted; nothing was guessed and no action was planned",
            f"manual review needed: {problem}",
        ) from exc
    _record_detection(inc, obs, inc["edits"])
    tier2_diagnosis.assess_blast_radius_and_severity(inc, obs)
    inc["ai"] = tier2_diagnosis.run_guarded_diagnosis(inc, cfg)
    _decide_after_reasoning(inc)
    run_inline_jobs()
    return view(inc["id"])


def view(incident_id: str) -> dict:
    """Return the complete incident view with live SLI, impact, autonomy, and event-rebuilt trajectory."""
    inc = store.read_incident(incident_id)
    if not inc:
        raise ApiError(404, "UNKNOWN_INCIDENT", f"incident {incident_id} not found", "no identifier was substituted")
    cfg = config_mod.effective()
    inc["observe"] = observe(inc, cfg)
    if advanced.is_advanced(inc):
        inc["impact"] = advanced.impact(inc)
    else:
        inc["impact"] = {
            "blast_radius": impact.blast_radius(
                inc["attribution"],
                inc["observe"]["routes"],
                inc["bundle"]["context"].get("edge_path", []),
                inc["bundle"]["context"].get("services", []),
            ),
            "retries": impact.retry_numbers(inc["groups"], inc["bundle"].get("metric_series", []), inc["observe"].get("indicator")),
        }
    inc["autonomy_level"] = config_mod.autonomy_level(cfg)
    inc["history"] = store.history(incident_id)
    steps = [e["data"] for e in inc["history"] if e["event_type"] == "agent_step"]
    if steps:
        inc["ai"]["trajectory"] = steps
    inc["tier2_diagnosis"] = tier2_diagnosis.build_tier2_diagnosis(inc, cfg)
    return inc
