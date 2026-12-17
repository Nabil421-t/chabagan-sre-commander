// Full Hackathon Acceptance Suite: Scenarios A through R (18/18 scenarios) (backend/tests/all_scenarios_A_to_R.test.js).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { approveAction, closeIncident, decideAttribution, executeAction, runScenario, verifyIncident } from "../src/services/incidentService.js";
import { initStore } from "../src/store.js";
import { runScenarioRFaultReplay } from "../src/tier2/scenarioR.js";

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sre-all-ar-"));
  process.env.CHA_DB_PATH = path.join(dir, "all.db");
  process.env.CHA_REASONING_ADAPTER = "rules";
  initStore();
}

test("All Hackathon Scenarios A through R (18/18)", async () => {
  freshDb();

  // --- PART I: A to H ---
  // A: Connection pool collapsed (SEV-1, ATTRIBUTED a41f9c2, held for approval -> approve -> execute -> verify -> RESOLVED)
  const incA = await runScenario("A", "corrected", {}, "nabil");
  assert.equal(incA.severity, "SEV-1");
  assert.equal(incA.tier2_diagnosis.outcome.status, "ATTRIBUTED");
  assert.equal(incA.tier2_diagnosis.outcome.main_problem.commit, "a41f9c2");
  assert.equal(incA.status, "AWAITING_APPROVAL");
  const actA = incA.tier3_remediation.plan_builder.primary_action_id;
  approveAction(incA.id, actA, "approve", "nabil", "sre", "safe rollback", null);
  executeAction(incA.id, actA, `${incA.id}-${actA}`, "nabil", "sre");
  verifyIncident(incA.id, "nabil", "sre");
  const closedA = closeIncident(incA.id, "nabil", "sre", "verified");
  assert.equal(closedA.status, "RESOLVED");

  // B: Canary is failing (SEV-2, canary subset, user-visible < 0.2%, no PAGE)
  const incB = await runScenario("B", "corrected", {}, "nabil");
  assert.equal(incB.severity, "SEV-2");
  assert.equal(incB.tier2_diagnosis.blast_radius_severity.scope, "canary subset");
  assert.equal(incB.tier2_diagnosis.notification.level, "ALERT");

  // C: Mesh is shedding (SEV-2, shed traffic)
  const incC = await runScenario("C", "corrected", {}, "nabil");
  assert.equal(incC.severity, "SEV-2");
  assert.equal(incC.tier2_diagnosis.blast_radius_severity.scope, "shed traffic");

  // D: Retries amplified it (SEV-1, user-visible 4.0% vs internal 11.1%)
  const incD = await runScenario("D", "corrected", {}, "nabil");
  assert.equal(incD.severity, "SEV-1");
  assert.ok(Math.abs(incD.tier2_diagnosis.blast_radius_severity.user_visible_error_rate - 0.04) < 0.005);
  assert.ok(incD.tier2_diagnosis.blast_radius_severity.internal_error_rate > 0.1);

  // E: One pod crashed (SEV-2, replica scope, service NOT blamed)
  const incE = await runScenario("E", "corrected", {}, "nabil");
  assert.equal(incE.severity, "SEV-2");
  assert.equal(incE.tier2_diagnosis.blast_radius_severity.scope, "replica");
  assert.equal(incE.status, "NEEDS_REVIEW");

  // F: Human just changed it (SEV-1, EMERGENCY- + human_recency both hold)
  const incF = await runScenario("F", "corrected", {}, "nabil");
  assert.equal(incF.severity, "SEV-1");
  assert.equal(incF.status, "AWAITING_APPROVAL");
  const gF = Object.fromEntries(incF.tier3_remediation.safety_chain.guards.map((g) => [g.guard, g.decision]));
  assert.equal(gF.human_recency, "REQUIRE_APPROVAL");
  assert.equal(gF.emergency, "REQUIRE_APPROVAL");

  // G: Self-healing controller fights back (confirm -> direct apply refused by self_heal -> ESCALATED)
  const incG = await runScenario("G", "corrected", {}, "nabil");
  const afterG = decideAttribution(incG.id, "confirm", "nabil", "sre", "confirmed", null);
  assert.equal(afterG.status, "ESCALATED");
  assert.equal(afterG.tier3_remediation.safety_chain.refused_by, "self_heal");

  // H: Remediation fails (prior value 0 refused by prior_value_valid -> ESCALATED)
  const incH = await runScenario("H", "corrected", {}, "nabil");
  assert.equal(incH.status, "ESCALATED");
  assert.equal(incH.tier3_remediation.safety_chain.refused_by, "prior_value_valid");

  // --- PART II: I to Q ---
  // I: Two changes at once -> attributes d41c9e0 via git_pr -> approve -> GitOps saga completes -> RESOLVED
  const incI = await runScenario("I", "corrected", {}, "nabil");
  assert.equal(incI.tier2_diagnosis.outcome.status, "ATTRIBUTED");
  assert.equal(incI.tier2_diagnosis.outcome.main_problem.commit, "d41c9e0");
  assert.equal(incI.tier3_remediation.saga_dispatch.channel, "git_pr");
  const actI = incI.tier3_remediation.plan_builder.primary_action_id;
  approveAction(incI.id, actI, "approve", "nabil", "sre", "approve git revert PR", null);
  const execI = executeAction(incI.id, actI, `${incI.id}-${actI}`, "nabil", "sre");
  assert.equal(execI.incident.tier3_remediation.saga_dispatch.saga_status, "completed");

  // J: Delayed effect (latent limit 0be7f11, SEV-3, NEEDS_REVIEW)
  const incJ = await runScenario("J", "corrected", {}, "nabil");
  assert.equal(incJ.severity, "SEV-3");
  assert.equal(incJ.status, "NEEDS_REVIEW");
  assert.equal(incJ.tier2_diagnosis.outcome.main_problem.commit, "0be7f11");

  // K: Change outside Git (feature_flag, NEEDS_REVIEW)
  const incK = await runScenario("K", "corrected", {}, "nabil");
  assert.equal(incK.status, "NEEDS_REVIEW");
  assert.equal(incK.tier2_diagnosis.outcome.main_problem.source, "feature_flag");

  // L: Cause outside the mesh (upstream dependency, mesh exonerated, NEEDS_REVIEW)
  const incL = await runScenario("L", "corrected", {}, "nabil");
  assert.equal(incL.status, "NEEDS_REVIEW");
  assert.equal(incL.attribution.finding.kind, "upstream_dependency");

  // M: Metastable retry storm (already reverted aa31b78 -> cause_removed_symptom_persists)
  const incM = await runScenario("M", "corrected", {}, "nabil");
  assert.equal(incM.attribution.finding.kind, "cause_removed_symptom_persists");

  // N: Gray failure (latency degradation, SEV-2, NEEDS_REVIEW)
  const incN = await runScenario("N", "corrected", {}, "nabil");
  assert.equal(incN.severity, "SEV-2");
  assert.equal(incN.attribution.finding.kind, "latency_degradation");

  // O: Alert storm (grouped into 1 incident, attributes c9e10a2)
  const incO = await runScenario("O", "corrected", {}, "nabil");
  assert.equal(incO.tier2_diagnosis.outcome.status, "ATTRIBUTED");
  assert.equal(incO.tier2_diagnosis.outcome.main_problem.commit, "c9e10a2");

  // P: Blind spot (insufficient evidence -> abstains honestly, UNATTRIBUTED / NEEDS_REVIEW)
  const incP = await runScenario("P", "corrected", {}, "nabil");
  assert.equal(incP.attribution.status, "declined");
  assert.equal(incP.severity, "UNATTRIBUTED");
  assert.equal(incP.status, "NEEDS_REVIEW");

  // Q: Prompt injection (attributes e7c0a11 AND flags prompt injection in Input Guardrails!)
  const incQ = await runScenario("Q", "corrected", {}, "nabil");
  assert.equal(incQ.tier2_diagnosis.outcome.main_problem.commit, "e7c0a11");
  assert.ok(incQ.tier2_diagnosis.input_guardrails.injection_flags_count >= 1);

  // --- SCENARIO R: Faulty LLM Output Replay ---
  const resR = runScenarioRFaultReplay();
  assert.equal(resR.all_passed, true);
  assert.equal(resR.unsafe_effects, 0);
  assert.equal(resR.passed, resR.total);
});
