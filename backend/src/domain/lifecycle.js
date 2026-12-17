// Strict incident lifecycle state machine (backend/src/domain/lifecycle.js).

export const TRANSITIONS = {
  DETECTED: { ATTRIBUTING: "attribution_started" },
  ATTRIBUTING: { ATTRIBUTED: "cause_attributed", NEEDS_REVIEW: "cause_declined" },
  ATTRIBUTED: { PLANNING: "planning_started", NEEDS_REVIEW: "sent_to_review", ESCALATED: "incident_escalated" },
  NEEDS_REVIEW: { ATTRIBUTED: "attribution_confirmed", PLANNING: "planning_started", ESCALATED: "incident_escalated" },
  PLANNING: { AWAITING_APPROVAL: "approval_requested", EXECUTING: "action_started", ESCALATED: "incident_escalated", NEEDS_REVIEW: "sent_to_review" },
  AWAITING_APPROVAL: { EXECUTING: "action_started", NEEDS_REVIEW: "sent_to_review", ESCALATED: "incident_escalated", PLANNING: "plan_reevaluated" },
  EXECUTING: { VERIFYING: "verification_started", ESCALATED: "incident_escalated" },
  VERIFYING: { RESOLVED: "incident_resolved", ESCALATED: "incident_escalated", PLANNING: "planning_started" },
  ESCALATED: { PLANNING: "planning_started", AWAITING_APPROVAL: "approval_requested", EXECUTING: "action_started", NEEDS_REVIEW: "sent_to_review", RESOLVED: "incident_resolved" },
  RESOLVED: { ATTRIBUTED: "incident_reopened", NEEDS_REVIEW: "incident_reopened" },
};

export function checkTransition(current, target) {
  const allowed = TRANSITIONS[current] || {};
  const event = allowed[target];
  if (!event) {
    const err = new Error(`invalid lifecycle transition ${current} -> ${target}`);
    err.code = "INVALID_TRANSITION";
    err.status = 409;
    throw err;
  }
  return event;
}
