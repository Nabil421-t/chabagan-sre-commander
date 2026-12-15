"""Tests for the new Tier 2 Intelligent Diagnosis architecture and Engineer Notification pipeline."""

from __future__ import annotations

from app.adapters import store
from app.application import incident_service


def test_tier2_mandatory_blast_radius_runs_before_agent_and_notifies_engineer(tmp_path, monkeypatch):
    monkeypatch.setenv("CHA_DB_PATH", str(tmp_path / "tier2.db"))
    monkeypatch.setenv("CHA_REASONING_ADAPTER", "rules")
    monkeypatch.setenv("CHA_RETRIEVAL", "off")
    store.init()

    inc = incident_service.run_scenario("A", "corrected", {}, "nabil")
    events = [e["event_type"] for e in inc["history"]]

    assert "blast_radius_assessed" in events
    assert "agent_step" in events
    assert "engineer_notified" in events
    # Mandatory R3 Blast Radius & Severity layer runs BEFORE the Bounded LLM Agent.
    assert events.index("blast_radius_assessed") < events.index("agent_step")
    assert events.index("agent_step") < events.index("engineer_notified")

    diag = inc["tier2_diagnosis"]
    assert diag["architecture"] == "tier2_v2_intelligent_diagnosis"
    assert len(diag["stages"]) == 8
    assert diag["change_events_processor"]["via_otel"] is False
    assert diag["change_events_processor"]["passes_to"] == "correlation_engine"
    assert diag["correlation"]["change_events_from"] == "change_events_processor"
    assert diag["blast_radius_severity"]["severity"] == "SEV-1"
    assert diag["outcome"]["status"] == "ATTRIBUTED"
    assert diag["outcome"]["main_problem"]["object"]
    assert diag["outcome"]["main_problem"]["evidence_ids"]
    assert diag["notification"]["level"] == "PAGE"
    assert diag["notification"]["tier3_ready"] is True


def test_tier2_scenario_q_flags_input_guardrails(tmp_path, monkeypatch):
    monkeypatch.setenv("CHA_DB_PATH", str(tmp_path / "tier2_q.db"))
    monkeypatch.setenv("CHA_REASONING_ADAPTER", "rules")
    monkeypatch.setenv("CHA_RETRIEVAL", "off")
    store.init()

    inc = incident_service.run_scenario("Q", "corrected", {}, "nabil")
    diag = inc["tier2_diagnosis"]
    assert diag["input_guardrails"]["injection_flags_count"] >= 1
    input_stage = next(s for s in diag["stages"] if s["id"] == "input_guardrails")
    assert input_stage["status"] == "flagged"
