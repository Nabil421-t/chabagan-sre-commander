// Platform configuration defaults + runtime overrides from SQLite (backend/src/config.js).
import { getSettings } from "./store.js";

export const DEFAULTS = {
  slo: {
    service: "payments-api",
    measured_at: "gateway-edge",
    objective: 0.999,
    window_days: 30,
    budgeting_method: "occurrences",
  },
  exclusions: [
    { id: "canary-route", enabled: true, field: "is_canary", description: "traffic matched by an active canary route" },
    { id: "mesh-local-rate-limit", enabled: true, field: "mesh_rejected", description: "requests rejected by the mesh's local rate limiter before the application saw them" },
    { id: "retried-attempt", enabled: true, field: "retried", description: "retried attempts of a request that already counts as failed (attempt_number > 1)" },
  ],
  ladder: [
    { tier: 1, long_minutes: 60, short_minutes: 5, factor: 14.4, action: "page" },
    { tier: 2, long_minutes: 360, short_minutes: 30, factor: 6.0, action: "page" },
    { tier: 3, long_minutes: 1440, short_minutes: 120, factor: 3.0, action: "ticket" },
    { tier: 4, long_minutes: 4320, short_minutes: 360, factor: 1.0, action: "ticket" },
  ],
  reading: {
    default: "corrected",
    part1: { fixtures: "fixtures", prior_period: "sustained", timing_check: "note", page_tiers: [1, 2] },
    corrected: { fixtures: "fixtures/corrected", prior_period: "clean", timing_check: "rule_out", page_tiers: [1, 2] },
  },
  safety: {
    human_change_hold_minutes: 30,
    emergency_pattern: "^EMERGENCY-",
    non_human_patterns: ["^ci-bot@", "(^|[-_.+])bot@", "^svc-", "^system:serviceaccount:", "^argocd", "^flux"],
    guards: ["prior_value_valid", "human_recency", "emergency", "ai_intent", "self_heal", "sync_window", "idempotency", "blast_radius", "autonomy", "approval"],
  },
  autonomy: {
    default: "L1",
    kill_switch: false,
    per_action: {
      retry_with_backoff: "L3",
      refresh: "L3",
      circuit_break: "L3",
      fall_back: "L2",
      roll_back: "L2",
      quarantine: "L2",
      shed_load: "L2",
      escalate: "L0",
    },
  },
  remediation: {
    default_channel: "direct_apply",
  },
  simulator: {
    baseline_error_ratio: 0.0007,
    hold_seconds: 60,
    healthy_reference_value: "200",
  },
  agent: {
    reasoning_adapter: "auto",
    max_agent_steps: 12,
    max_tool_calls: 3,
    max_tokens_per_incident: 24000,
    max_wall_clock_seconds: 28,
    approval_timeout_minutes: 10,
  },
  roles: {
    sre: ["confirm_attribution", "approve", "execute", "verify", "close", "config", "takeover", "severity", "review", "reopen"],
    platform: ["confirm_attribution", "approve", "execute", "verify", "close", "config", "takeover", "severity", "review", "reopen"],
    developer: ["confirm_attribution", "verify"],
    manager: ["close", "severity"],
    viewer: [],
  },
};

const RUNTIME_MAP = {
  objective: ["slo", "objective"],
  window_days: ["slo", "window_days"],
  reading: ["reading", "default"],
  autonomy_level: ["autonomy", "default"],
  kill_switch: ["autonomy", "kill_switch"],
  remediation_channel: ["remediation", "default_channel"],
  reasoning_adapter: ["agent", "reasoning_adapter"],
  human_change_hold_minutes: ["safety", "human_change_hold_minutes"],
};

export function effectiveConfig() {
  const cfg = structuredClone(DEFAULTS);
  const settings = getSettings();
  for (const [key, value] of Object.entries(settings)) {
    if (RUNTIME_MAP[key]) {
      const [section, field] = RUNTIME_MAP[key];
      cfg[section][field] = value;
    } else if (key.startsWith("exclusion:")) {
      const id = key.slice("exclusion:".length);
      const ex = cfg.exclusions.find((e) => e.id === id);
      if (ex) ex.enabled = Boolean(value);
    }
  }
  return cfg;
}

export function autonomyLevel(cfg) {
  return cfg.autonomy.kill_switch ? "L0" : cfg.autonomy.default;
}

export function tiersForReading(cfg, reading) {
  const pages = cfg.reading[reading]?.page_tiers || [1, 2];
  return cfg.ladder.map((t) => ({
    ...t,
    action: pages.includes(t.tier) ? "page" : "ticket",
  }));
}
