// Express.js API router serving all /api/* endpoints for the Next.js console (backend/src/routes/api.js).
import express from "express";
import { autonomyLevel, effectiveConfig } from "../config.js";
import { listPart2Scenarios } from "../domain/advanced.js";
import { listScenarios } from "../fixtures.js";
import { runScenarioRFaultReplay } from "../tier2/scenarioR.js";
import {
  ApiError,
  approveAction,
  buildPostmortem,
  changeConfig,
  closeIncident,
  decideAttribution,
  executeAction,
  expireApprovalTimeout,
  getAllIncidents,
  overrideSeverity,
  reopenIncident,
  runScenario,
  sendBackToReview,
  takeoverIncident,
  verifyIncident,
  viewIncident,
} from "../services/incidentService.js";
import { getAllEvents, getHistory } from "../store.js";
import { checkText } from "../tier2/guardrails.js";
import { isLlmKeyConfigured } from "../tier2/reasoning.js";

const router = express.Router();
const STARTED_AT = Date.now();

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};

router.get("/health", (_req, res) => {
  res.json({ status: "ok", runtime: "node-express", uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000) });
});

router.get("/status", (_req, res) => {
  const cfg = effectiveConfig();
  const list = getAllIncidents();
  res.json({
    instance: "express-api-1",
    state_store: true,
    autonomy_level: autonomyLevel(cfg),
    kill_switch: Boolean(cfg.autonomy.kill_switch),
    reasoning_adapter: cfg.agent.reasoning_adapter,
    llm_key_configured: isLlmKeyConfigured(),
    incidents_open: list.filter((i) => i.status !== "RESOLVED").length,
  });
});

router.get("/config", (_req, res) => {
  res.json(effectiveConfig());
});

router.post("/config", wrap(async (req, res) => {
  const { key, value, actor = "operator", role = "sre" } = req.body || {};
  res.json(changeConfig(key, value, actor, role));
}));

router.get("/scenarios", (_req, res) => {
  const cfg = effectiveConfig();
  res.json({
    scenarios: listScenarios(cfg.reading.corrected.fixtures),
    part2: listPart2Scenarios(),
  });
});

router.post("/scenarios/R/run", (_req, res) => {
  res.json(runScenarioRFaultReplay());
});

router.post("/scenarios/:scenarioId/run", wrap(async (req, res) => {
  const { reading, commit_message, log_message, actor = "operator" } = req.body || {};
  const inc = await runScenario(req.params.scenarioId, reading, { commit_message, log_message }, actor);
  res.json(inc);
}));

router.get("/incidents", (_req, res) => {
  res.json({ incidents: getAllIncidents() });
});

router.get("/incidents/:id", wrap(async (req, res) => {
  res.json(viewIncident(req.params.id));
}));

router.get("/incidents/:id/precedents", wrap(async (req, res) => {
  viewIncident(req.params.id);
  res.json({ incident_id: req.params.id, precedents: [], suggested_intent: null });
}));

router.post("/incidents/:id/attribution", wrap(async (req, res) => {
  const { decision, actor = "operator", role = "sre", rationale = "", correction = null } = req.body || {};
  res.json(decideAttribution(req.params.id, decision, actor, role, rationale, correction));
}));

router.post("/incidents/:id/approvals", wrap(async (req, res) => {
  const { action_id, decision, actor = "operator", role = "sre", rationale = "", edited_args = null } = req.body || {};
  res.json(approveAction(req.params.id, action_id, decision, actor, role, rationale, edited_args));
}));

router.post("/incidents/:id/actions", wrap(async (req, res) => {
  const { action_id, idempotency_key, actor = "operator", role = "sre", fail_saga_at = null } = req.body || {};
  res.json(executeAction(req.params.id, action_id, idempotency_key, actor, role, { fail_saga_at }));
}));

router.post("/incidents/:id/timeout", wrap(async (req, res) => {
  const { minutes = 10 } = req.body || {};
  res.json(expireApprovalTimeout(req.params.id, minutes));
}));

router.post("/incidents/:id/verification", wrap(async (req, res) => {
  const { actor = "operator", role = "sre", mode = "recovered" } = req.body || {};
  res.json(verifyIncident(req.params.id, actor, role, mode));
}));

// Tier 2 Step 1A: OpenTelemetry OTLP Collector receiver (Logs / Metrics / Traces ONLY)
router.post("/otlp/v1/:signal", (req, res) => {
  const signal = req.params.signal;
  if (!["metrics", "logs", "traces"].includes(signal)) {
    return res.status(404).json({ error: { code: "UNKNOWN_SIGNAL", message: `unsupported OTLP signal: ${signal}` } });
  }
  return res.json({ accepted: true, collector: "otel_collector", signal, via_otel: true });
});

// Tier 2 Step 1B: Change Events Processor webhook (Git, GitOps, K8s audit, Feature Flags — separate from OTel)
router.post("/change-events", (req, res) => {
  const { source = "git", object = null, commit_sha = null, author = "unknown" } = req.body || {};
  return res.json({
    accepted: true,
    processor: "change_events_processor",
    via_otel: false,
    passes_to: "correlation_engine",
    event: { source, object, commit_sha, author },
  });
});

router.post("/incidents/:id/closure", wrap(async (req, res) => {
  const { actor = "operator", role = "sre", note = "" } = req.body || {};
  res.json(closeIncident(req.params.id, actor, role, note));
}));

router.post("/incidents/:id/takeover", wrap(async (req, res) => {
  const { actor = "operator", role = "sre", rationale = "" } = req.body || {};
  res.json(takeoverIncident(req.params.id, actor, role, rationale));
}));

router.post("/incidents/:id/severity", wrap(async (req, res) => {
  const { severity, actor = "operator", role = "sre", rationale = "" } = req.body || {};
  res.json(overrideSeverity(req.params.id, severity, actor, role, rationale));
}));

router.post("/incidents/:id/review", wrap(async (req, res) => {
  const { actor = "operator", role = "sre", rationale = "" } = req.body || {};
  res.json(sendBackToReview(req.params.id, actor, role, rationale));
}));

router.post("/incidents/:id/reopen", wrap(async (req, res) => {
  const { actor = "operator", role = "sre", rationale = "" } = req.body || {};
  res.json(reopenIncident(req.params.id, actor, role, rationale));
}));

router.get("/incidents/:id/postmortem", wrap(async (req, res) => {
  res.json(buildPostmortem(req.params.id));
}));

router.get("/history/:entityId", (req, res) => {
  res.json({ entity_id: req.params.entityId, events: getHistory(req.params.entityId) });
});

router.get("/events", (_req, res) => {
  res.json({ events: getAllEvents(200) });
});

router.get("/guardrails", (_req, res) => {
  res.json({
    layers: ["input", "tool", "output", "budget", "policy"],
    rows: [
      { id: "GR-IN-1", layer: "input", name: "Prompt Injection Neutralizer (Scenario Q)", status: "active", detail: "Untrusted commit messages, logs, and span tags are normalized and flagged as data." },
      { id: "GR-IN-2", layer: "input", name: "PII & Secret Redaction", status: "active", detail: "API keys, tokens, and emails are masked before any LLM call." },
      { id: "GR-POL-1", layer: "policy", name: "8-Guard Safety Chain", status: "active", detail: "Human recency, emergency, self-heal, sync window, idempotency, blast radius, autonomy, approval." },
      { id: "GR-OUT-1", layer: "output", name: "Evidence ID & Schema Verification", status: "active", detail: "Every attributed cause must cite existing telemetry/change IDs." },
    ],
  });
});

router.post("/guardrails/check", (req, res) => {
  res.json(checkText(req.body?.text || ""));
});

router.get("/observability", (_req, res) => {
  const cfg = effectiveConfig();
  const list = getAllIncidents();
  const latest = list[0] ? viewIncident(list[0].id) : null;
  res.json({
    window: latest
      ? {
          incident_id: latest.id,
          scenario: latest.scenario,
          title: latest.title,
          reading: latest.reading,
          status: latest.status,
          start: latest.bundle?.window?.start || "",
          end: latest.bundle?.window?.end || "",
          observed_minutes: latest.observed_minutes,
          detected_at: latest.history?.[0]?.ts || null,
        }
      : null,
    slo: {
      objective: cfg.slo.objective,
      window_days: cfg.slo.window_days,
      measured_at: cfg.slo.measured_at,
      prior_period: cfg.reading[cfg.reading.default]?.prior_period || "clean",
    },
    services: [],
    platform: {
      instance: "express-api-1",
      uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
      rate_window_seconds: 60,
      requests_in_rate_window: 0,
      request_rate_rps: 0,
      server_errors_in_rate_window: 0,
      latency_window_seconds: 60,
      routes: [],
      method: "express-middleware",
    },
    alerts: [],
  });
});

router.use((err, _req, res, _next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, detail: err.detail } });
  }
  if (err?.status && err?.code) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  console.error(err);
  return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: err?.message || "Unexpected server error" } });
});

export default router;
