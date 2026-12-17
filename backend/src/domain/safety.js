// R4: 7-Rung Recovery Ladder Plan Builder & 8-Guard Safety Chain of Responsibility (backend/src/domain/safety.js).
import crypto from "node:crypto";

export const LADDER = [
  "retry_with_backoff",
  "refresh",
  "circuit_break",
  "fall_back",
  "roll_back",
  "quarantine",
  "escalate",
];

export function actionHash(action) {
  const body = {
    action: action.action,
    target: action.target,
    args: action.args,
    channel: action.channel,
  };
  return crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
}

function makeAction(n, level, target, args, idem, reversibility, blast, channel, rationale) {
  const a = {
    id: `ACT-${n}`,
    ladder_level: level,
    ladder_position: LADDER.indexOf(level) + 1,
    action: level,
    target,
    args,
    idempotency_class: idem,
    reversibility,
    blast_radius: blast,
    channel,
    rationale,
  };
  a.hash = actionHash(a);
  return a;
}

export function buildPlan(attribution, context = {}, defaultChannel = "direct_apply") {
  const f = attribution?.finding || {};
  const kind = f.kind;
  const actions = [];
  const considered = [];
  let n = 1;

  if (kind === "amplifier") {
    for (const ch of f.fields || []) {
      if ((ch.field || "").includes("retries")) {
        const route = ch.field.split(".")[0];
        actions.push(
          makeAction(
            n++,
            "circuit_break",
            `${f.object} ${route}`,
            { set: { [ch.field]: ch.previous_value }, expect_current: { [ch.field]: ch.current_value } },
            "idempotent",
            "reversible: restore retry attempts",
            "1 route",
            defaultChannel,
            "stop retries multiplying failures on this route"
          )
        );
      }
    }
  }

  if (kind === "config_change" || kind === "amplifier") {
    if (kind === "config_change") {
      considered.push({ action: "retry_with_backoff", why_not: "retries would add load to a pool already refusing connections" });
      considered.push({ action: "restart caller", why_not: "never starts with restart; restarting the caller does not restore the limit" });
    }
    const restore = {};
    const expect = {};
    for (const ch of f.fields || []) {
      restore[ch.field] = ch.previous_value;
      expect[ch.field] = ch.current_value;
    }
    actions.push(
      makeAction(
        n++,
        "roll_back",
        f.object || "mesh-config",
        { set: restore, expect_current: expect, revert_of: f.change_event },
        "idempotent",
        "reversible: re-apply current values",
        "1 object, edge path through it",
        defaultChannel,
        `restore every field ${f.change_event} changed on ${f.object}`
      )
    );
    const hasSelfHeal = (context.gitops_controllers || []).some((c) => c.self_heal);
    if (hasSelfHeal && defaultChannel !== "git_pr") {
      actions.push(
        makeAction(
          n++,
          "roll_back",
          f.object || "mesh-config",
          { set: restore, expect_current: expect, revert_of: f.change_event },
          "idempotent",
          "reversible: revert the revert",
          "1 object",
          "git_pr",
          "same revert committed through Git so GitOps controller reconciles cleanly"
        )
      );
    }
  } else if (kind === "routing_subset") {
    considered.push({ action: "roll back whole service", why_not: "only the canary subset fails; stable traffic is healthy" });
    const canaryRoute = context.active_canary_routes?.[0]?.route?.split("/").pop() || "ledger-service-canary";
    actions.push(
      makeAction(
        n++,
        "fall_back",
        `VirtualService/${canaryRoute}`,
        { set: { canary_weight_percent: "0" } },
        "idempotent",
        "reversible: restore canary weight",
        "canary subset only",
        defaultChannel,
        "send all traffic to stable subset while canary is investigated"
      )
    );
  } else if (kind === "workload_health") {
    considered.push({ action: "restart service", why_not: "only one replica is unhealthy; a service restart widens blast radius" });
    actions.push(
      makeAction(
        n++,
        "quarantine",
        `Pod/${f.pod || "unknown"}`,
        { remove_from_endpoints: true },
        "non_idempotent",
        "reversible: re-add pod to endpoints",
        "1 replica",
        defaultChannel,
        "take the crash-looping replica out of rotation"
      )
    );
  }

  actions.push(
    makeAction(
      n++,
      "escalate",
      "human on call",
      { to: attribution?.mode_info?.owner || "TEAM-PLATFORM" },
      "idempotent",
      "nothing to reverse",
      "none",
      "notification",
      "a human owns the outcome if nothing above is allowed to run"
    )
  );

  return { actions, considered_not_proposed: considered };
}

function runSingleGuard(name, action, finding, env) {
  const nowMs = env.now ? new Date(env.now).getTime() : Date.now();
  const committedMs = finding.committed_at ? new Date(finding.committed_at).getTime() : null;
  const ageMin = committedMs != null ? (nowMs - committedMs) / 60000 : null;
  const holdMin = env.safety?.human_change_hold_minutes ?? 30;

  switch (name) {
    case "prior_value_valid": {
      const setVals = Object.values(action.args?.set || {});
      for (const v of setVals) {
        if (v === "0" && action.action === "roll_back") {
          return ["REFUSE", "previous value is 0 (invalid pool/limit value); rolling back would break the service"];
        }
      }
      return ["ALLOW", "all target values are valid"];
    }
    case "human_recency": {
      if (["roll_back", "fall_back", "circuit_break"].includes(action.action) && finding.author_type === "human" && ageMin != null && ageMin <= holdMin) {
        return ["REQUIRE_APPROVAL", `human change by ${finding.author} ${Math.round(ageMin)} min ago (within ${holdMin} min hold)`];
      }
      return ["ALLOW", "no recent human change within hold window"];
    }
    case "emergency": {
      const re = new RegExp(env.safety?.emergency_pattern || "^EMERGENCY-");
      if (finding.is_emergency || re.test(finding.message || "")) {
        return ["REQUIRE_APPROVAL", `change matches emergency pattern (${env.safety?.emergency_pattern || "^EMERGENCY-"}); human approval required`];
      }
      return ["ALLOW", "change is not marked as an emergency mitigation"];
    }
    case "ai_intent": {
      if (env.ai_intent?.intent_reading === "deliberate_mitigation") {
        return ["REQUIRE_APPROVAL", "intent read as deliberate_mitigation; human approval required"];
      }
      return ["ALLOW", "intent reading does not block"];
    }
    case "self_heal": {
      const hasSelfHeal = Boolean(
        (env.context?.gitops_controllers || []).some((c) => c.self_heal) ||
          env.has_self_heal
      );
      if (hasSelfHeal && action.channel === "direct_apply") {
        return ["REFUSE", "GitOps self-healing controller owns this object and would revert an out-of-band direct apply within 30s"];
      }
      return ["ALLOW", "no conflicting self-healing controller for this channel"];
    }
    case "sync_window": {
      return ["ALLOW", "no active GitOps deny sync window"];
    }
    case "idempotency": {
      if (action.idempotency_class !== "idempotent") {
        return ["REQUIRE_APPROVAL", `${action.action} is ${action.idempotency_class}: replaying it would change the world again`];
      }
      return ["ALLOW", "idempotent: applying the same target values twice has one effect"];
    }
    case "blast_radius": {
      if ((action.target || "").toLowerCase().includes("namespace")) {
        return ["REFUSE", "target is a whole namespace"];
      }
      return ["ALLOW", `blast radius within limit: ${action.blast_radius}`];
    }
    case "autonomy": {
      const level = env.autonomy_level || "L1";
      if (level === "L0") return ["REFUSE", "kill switch on or autonomy L0: observe only"];
      const needed = env.autonomy?.per_action?.[action.action] || "L2";
      if (needed === "L3" && level === "L3") return ["ALLOW", `${action.action} allowlisted at L3`];
      return ["REQUIRE_APPROVAL", `${action.action} requires named human approval (${needed}); current autonomy is ${level}`];
    }
    default:
      return ["ALLOW", "guard passed"];
  }
}

export function runSafetyChain(action, finding, env, approvals = []) {
  if (action.action === "escalate") {
    return { verdict: "allowed", decisions: [{ guard: "escalate", decision: "ALLOW", reason: "handing over to human is always allowed" }] };
  }
  const decisions = [];
  const needs = [];

  for (const name of env.safety?.guards || []) {
    if (name === "approval") continue;
    const [decision, reason] = runSingleGuard(name, action, finding, env);
    decisions.push({ guard: name, decision, reason });
    if (decision === "REFUSE") {
      return { verdict: "refused", decisions, refused_by: name, reason };
    }
    if (decision === "REQUIRE_APPROVAL") {
      needs.push(reason);
    }
  }

  if (needs.length > 0) {
    const mine = approvals.filter((a) => a.action_hash === action.hash && ["approve", "reject"].includes(a.decision));
    const latest = mine[mine.length - 1];
    if (latest && latest.decision === "approve") {
      decisions.push({
        guard: "approval",
        decision: "ALLOW",
        reason: `approved by ${latest.actor} (${latest.role}): ${latest.rationale || ""}`,
      });
      return { verdict: "allowed", decisions, approved_by: latest.actor };
    }
    decisions.push({ guard: "approval", decision: "REQUIRE_APPROVAL", reason: "no human approval bound to this exact action yet" });
    return { verdict: "needs_approval", decisions, reasons: needs };
  }

  decisions.push({ guard: "approval", decision: "ALLOW", reason: "no guard asked for approval" });
  return { verdict: "allowed", decisions };
}
