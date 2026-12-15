"""Edge-case tests for the unified Tier 3: Plan, Approve, Remediate & Verify architecture."""

from __future__ import annotations

from app.adapters import store
from app.application import approval_service, execution_service, incident_service


def _init_db(tmp_path, monkeypatch, name: str = "tier3.db") -> None:
    monkeypatch.setenv("CHA_DB_PATH", str(tmp_path / name))
    monkeypatch.setenv("CHA_REASONING_ADAPTER", "rules")
    monkeypatch.setenv("CHA_RETRIEVAL", "off")
    store.init()


def test_tier2_to_tier3_full_lifecycle_with_idempotent_replay(tmp_path, monkeypatch):
    """Scenario A: Tier 2 handoff -> 7-rung ladder -> 8-guard chain -> Approve -> Dispatch + Replay -> Dual Verify -> Human Closure."""
    _init_db(tmp_path, monkeypatch, "a.db")
    inc = incident_service.run_scenario("A", "corrected", {}, "nabil")
    t3 = inc["tier3_remediation"]

    assert t3["architecture"] == "tier3_v2_guardrailed_remediation"
    assert t3["handoff_from_tier2"]["connected"] is True
    assert t3["handoff_from_tier2"]["tier2_outcome"] == "ATTRIBUTED"
    assert t3["plan_builder"]["never_starts_with_restart"] is True
    assert len(t3["plan_builder"]["rungs"]) == 7
    assert len(t3["safety_chain"]["guards"]) == 8
    assert t3["safety_chain"]["verdict"] == "needs_approval"
    assert t3["approval_gate"]["state"] == "waiting"

    act_id = t3["plan_builder"]["primary_action_id"]
    approval_service.approve(inc["id"], act_id, "approve", "nabil", "sre", "verified safe rollback", None)

    # Reliable dispatch: first call applies effect once, second call with same key is suppressed as replay.
    key = f"{inc['id']}-{act_id}-idem"
    status1, res1 = execution_service.execute(inc["id"], act_id, key, "nabil", "sre")
    status2, res2 = execution_service.execute(inc["id"], act_id, key, "nabil", "sre")
    assert status1 == 200 and res1["replayed"] is False
    assert status2 == 200 and res2["replayed"] is True

    after_exec = incident_service.view(inc["id"])
    rd = after_exec["tier3_remediation"]["saga_dispatch"]["reliable_dispatch"]
    assert rd["effects_applied"] == 1
    assert rd["replays_suppressed"] == 1

    # Dual Verification Gate (Q1 + Q2) -> Human Closure -> RESOLVED.
    execution_service.verify(inc["id"], "nabil", "sre")
    after_ver = incident_service.view(inc["id"])
    dv = after_ver["tier3_remediation"]["dual_verification"]
    assert dv["q1_cause_removed"] is True
    assert dv["q2_symptom_resolved"] is True
    assert dv["outcome"] == "both_yes_awaiting_closure"

    execution_service.close(inc["id"], "nabil", "sre", "confirmed stable")
    closed = incident_service.view(inc["id"])
    assert closed["status"] == "RESOLVED"
    assert closed["tier3_remediation"]["dual_verification"]["outcome"] == "resolved"


def test_tier3_edge_case_human_gate_edit_and_reject(tmp_path, monkeypatch):
    """Edge cases: EDIT stores correction on plan; REJECT returns incident to NEEDS_REVIEW."""
    _init_db(tmp_path, monkeypatch, "edit_reject.db")

    # EDIT at Human Approval Gate
    inc_edit = incident_service.run_scenario("A", "corrected", {}, "nabil")
    act_edit = inc_edit["tier3_remediation"]["plan_builder"]["primary_action_id"]
    approval_service.approve(
        inc_edit["id"],
        act_edit,
        "approve",
        "nabil",
        "sre",
        "safer intermediate pool size",
        {"set": {"trafficPolicy.connectionPool.tcp.maxConnections": "150"}},
    )
    edited_view = incident_service.view(inc_edit["id"])
    assert edited_view["tier3_remediation"]["approval_gate"]["edited_as_correction"] is True
    assert edited_view["tier3_remediation"]["safety_chain"]["verdict"] == "allowed"

    # REJECT at Human Approval Gate
    inc_rej = incident_service.run_scenario("A", "corrected", {}, "nabil")
    act_rej = inc_rej["tier3_remediation"]["plan_builder"]["primary_action_id"]
    approval_service.approve(inc_rej["id"], act_rej, "reject", "nabil", "sre", "wait for author", None)
    rej_view = incident_service.view(inc_rej["id"])
    assert rej_view["status"] == "NEEDS_REVIEW"
    assert rej_view["tier3_remediation"]["approval_gate"]["state"] == "rejected"


def test_tier3_edge_case_approval_timeout_escalates_never_auto_approves(tmp_path, monkeypatch):
    """Edge case: Approval timeout transitions to ESCALATED and never auto-approves."""
    _init_db(tmp_path, monkeypatch, "timeout.db")
    inc = incident_service.run_scenario("A", "corrected", {}, "nabil")

    with store.transaction() as conn:
        execution_service.expire_approval(conn, {"incident_id": inc["id"], "payload": {"minutes": 15}})
    updated = incident_service.view(inc["id"])
    assert updated["status"] == "ESCALATED"
    assert updated["tier3_remediation"]["approval_gate"]["timed_out"] is True
    assert updated["tier3_remediation"]["escalated"]["is_escalated"] is True


def test_tier3_edge_cases_scenarios_f_g_h_i_m_and_kill_switch(tmp_path, monkeypatch):
    """Edge cases: F (human recency + emergency), G (self-heal refused), H (prior value invalid), I (GitOps saga), M (symptom persists), Kill Switch."""
    _init_db(tmp_path, monkeypatch, "edge.db")

    # Scenario F: human_recency + emergency guards hold
    inc_f = incident_service.run_scenario("F", "corrected", {}, "nabil")
    guards_f = {g["guard"]: g["decision"] for g in inc_f["tier3_remediation"]["safety_chain"]["guards"]}
    assert guards_f["human_recency"] == "REQUIRE_APPROVAL"
    assert guards_f["emergency"] == "REQUIRE_APPROVAL"

    # Scenario G: confirm cause -> self-heal guard refuses direct apply -> ESCALATED
    inc_g = incident_service.run_scenario("G", "corrected", {}, "nabil")
    approval_service.decide_attribution(inc_g["id"], "confirm", "nabil", "sre", "confirmed", None)
    after_g = incident_service.view(inc_g["id"])
    assert after_g["status"] == "ESCALATED"
    assert after_g["tier3_remediation"]["safety_chain"]["refused_by"] == "self_heal"
    assert after_g["tier3_remediation"]["escalated"]["is_escalated"] is True

    # Scenario H: prior_value_valid refuses rollback to 0 -> ESCALATED
    inc_h = incident_service.run_scenario("H", "corrected", {}, "nabil")
    assert inc_h["status"] == "ESCALATED"
    assert inc_h["tier3_remediation"]["safety_chain"]["refused_by"] == "prior_value_valid"

    # Scenario I: GitOps Saga Remediation Engine (revert PR -> CI -> GitOps sync)
    inc_i = incident_service.run_scenario("I", "corrected", {}, "nabil")
    act_i = inc_i["tier3_remediation"]["plan_builder"]["primary_action_id"]
    approval_service.approve(inc_i["id"], act_i, "approve", "nabil", "sre", "approve git revert PR", None)
    execution_service.execute(inc_i["id"], act_i, f"{inc_i['id']}-{act_i}", "nabil", "sre")
    after_i = incident_service.view(inc_i["id"])
    assert after_i["tier3_remediation"]["saga_dispatch"]["channel"] == "git_pr"
    assert after_i["tier3_remediation"]["saga_dispatch"]["saga_status"] == "completed"

    # Scenario M: cause removed but symptom persists -> held load-shedding step, no loop
    inc_m = incident_service.run_scenario("M", "corrected", {}, "nabil")
    dv_m = inc_m["tier3_remediation"]["dual_verification"]
    assert dv_m["q1_cause_removed"] is True
    assert dv_m["q2_symptom_resolved"] is False
    assert dv_m["outcome"] == "cause_removed_symptom_persists"

    # Kill Switch: drops all incidents to L0
    approval_service.change_config("kill_switch", True, "nabil", "sre")
    inc_k = incident_service.run_scenario("A", "corrected", {}, "nabil")
    assert inc_k["tier3_remediation"]["controls"]["kill_switch"] is True
    assert inc_k["tier3_remediation"]["controls"]["autonomy_level"] == "L0"
    assert inc_k["tier3_remediation"]["plan_builder"]["has_plan"] is False
