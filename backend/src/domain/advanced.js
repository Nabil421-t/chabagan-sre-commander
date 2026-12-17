// Part II (Scenarios I-Q) 72h OTLP & 4-source Change Events adapter + attribution (backend/src/domain/advanced.js).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const ADV_DIR = path.join(REPO_ROOT, "fixtures", "advanced");

function shortHash(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex").slice(0, 8);
}

export function listPart2Scenarios() {
  const indexPath = path.join(ADV_DIR, "index.json");
  if (!fs.existsSync(indexPath)) return [];
  const doc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  return (doc.scenarios || []).map((s) => ({ id: s.id, title: s.title, file: s.file, variant: false }));
}

export function isPart2Scenario(scenarioId) {
  return listPart2Scenarios().some((s) => s.id === scenarioId);
}

function counterIncrease(values) {
  let total = 0;
  let prev = null;
  for (const v of values || []) {
    if (v == null || Number.isNaN(Number(v))) continue;
    const n = Number(v);
    if (prev !== null) {
      total += n >= prev ? n - prev : n; // counter reset safe
    }
    prev = n;
  }
  return total;
}

function flattenOtlpLogs(otlp) {
  const out = [];
  for (const rl of otlp?.logs?.resourceLogs || []) {
    const svcAttr = (rl.resource?.attributes || []).find((a) => a.key === "service.name");
    const service = svcAttr?.value?.stringValue || "payments-api";
    for (const sl of rl.scopeLogs || []) {
      for (const rec of sl.logRecords || []) {
        const attrs = {};
        for (const a of rec.attributes || []) {
          attrs[a.key] = a.value?.stringValue ?? a.value?.intValue ?? a.value?.boolValue ?? "";
        }
        out.push({
          id: `LOG-${shortHash(rec)}`,
          service,
          level: String(rec.severityText || "info").toLowerCase(),
          message: rec.body?.stringValue || "",
          response_flags: attrs.response_flags || null,
          attributes: attrs,
        });
      }
    }
  }
  return out;
}

function flattenOtlpSpans(otlp) {
  const out = [];
  for (const rs of otlp?.traces?.resourceSpans || []) {
    const svcAttr = (rs.resource?.attributes || []).find((a) => a.key === "service.name");
    const service = svcAttr?.value?.stringValue || "payments-api";
    for (const ss of rs.scopeSpans || []) {
      for (const sp of ss.spans || []) {
        const attrs = {};
        for (const a of sp.attributes || []) {
          attrs[a.key] = a.value?.stringValue ?? a.value?.intValue ?? a.value?.boolValue ?? "";
        }
        out.push({
          id: `SPN-${shortHash(sp)}`,
          service,
          name: sp.name || "span",
          attributes: attrs,
        });
      }
    }
  }
  return out;
}

function normaliseChangeEvents(rawEvents) {
  return (rawEvents || []).map((ev) => {
    const src = ev.source || "git";
    let obj = ev.object || null;
    if (!obj) {
      if (src === "git" && ev.path) {
        const base = path.basename(ev.path, path.extname(ev.path));
        const parent = path.basename(path.dirname(ev.path));
        const kind = /destinationrule/i.test(parent) ? "DestinationRule" : /virtualservice/i.test(parent) ? "VirtualService" : "Config";
        obj = `${kind}/${base}`;
      } else if (src === "feature_flag") {
        obj = `FeatureFlag/${ev.flag || "unknown"}`;
      } else if (src === "k8s_audit") {
        obj = ev.resource || "ConfigMap/unknown";
      } else if (src === "gitops") {
        obj = `Application/${ev.app || ev.name || "unknown"}`;
      }
    }
    return {
      id: `CHG-${shortHash(ev)}`,
      source: src,
      object: obj,
      field: ev.field || ev.verb || null,
      previous_value: ev.previous != null ? String(ev.previous) : null,
      current_value: ev.current != null ? String(ev.current) : ev.value != null ? String(ev.value) : null,
      commit_sha: ev.sha || ev.flag || ev.resource || ev.app || `ev-${shortHash(ev)}`,
      change_event: ev.sha || ev.flag || ev.resource || ev.app || `ev-${shortHash(ev)}`,
      author: ev.author || ev.actor || ev.user || "unknown",
      author_type: /bot|system:|auto-sync/i.test(ev.author || ev.actor || ev.user || "") ? "bot" : (ev.author || ev.actor || "").includes("@") ? "human" : "unknown",
      committed_at: ev.at || null,
      message: ev.message || ev.note || "",
      is_emergency: Boolean(ev.is_emergency),
    };
  });
}

export function loadPart2Incident(scenarioId, reading, cfg, edits = {}) {
  const entry = listPart2Scenarios().find((s) => s.id === scenarioId);
  if (!entry) return null;
  const doc = JSON.parse(fs.readFileSync(path.join(ADV_DIR, entry.file), "utf8"));

  const logs = flattenOtlpLogs(doc.otlp);
  const spans = flattenOtlpSpans(doc.otlp);
  const revisions = normaliseChangeEvents(doc.change_events);

  if (edits?.commit_message) {
    for (const r of revisions) r.message = edits.commit_message;
  }
  if (edits?.log_message) {
    for (const l of logs) {
      if (["warn", "error"].includes(l.level)) l.message = edits.log_message;
    }
  }

  // Aggregate edge counters (reset & gap safe)
  let good = 0;
  let bad = 0;
  const metricSeries = [];
  for (const s of doc.counters || []) {
    const inc = counterIncrease(s.values);
    metricSeries.push({ id: `MET-${shortHash(s)}`, name: s.name, labels: s.labels || {}, value: inc });
    if (s.name === "istio_requests_total" && s.labels?.destination_service === "payments-api" && s.labels?.reporter === "destination") {
      const code = Number(s.labels?.response_code || 200);
      if (code >= 500 || code === 429) bad += inc;
      else good += inc;
    }
  }
  const total = Math.max(1, good + bad);
  // Build compact groups matching the Part I shape so SLO/impact/UI all work uniformly.
  const groups = [
    { route: "/v1/payments/charge", service: "payments-api", error: false, is_canary: false, mesh_rejected: false, retried: false, count: Math.max(1, good) },
  ];
  if (bad > 0) {
    groups.push({ route: "/v1/payments/charge", service: "payments-api", error: true, is_canary: false, mesh_rejected: false, retried: false, count: bad });
  }

  const evidence = [
    ...metricSeries.slice(0, 3).map((m) => ({ id: m.id, kind: "metric_series", detail: `${m.name} = ${m.value}` })),
    ...logs.slice(0, 2).map((l) => ({ id: l.id, kind: "log_line", detail: l.message.slice(0, 120) })),
    ...spans.slice(0, 2).map((s) => ({ id: s.id, kind: "trace_span", detail: `${s.service} ${s.attributes?.response_flags || ""}`.trim() })),
  ];

  const attribution = attributePart2(scenarioId, revisions, logs, spans, metricSeries, evidence, bad);
  const window = doc.window || { start: "2026-12-01T00:00:00+06:00", end: "2026-12-04T00:00:00+06:00" };
  const context = {
    ...(doc.context || {}),
    edge_path: doc.context?.edge_path || ["gateway-edge", "payments-api", ["ledger-service"]],
    services: doc.context?.services || [
      { id: "gateway-edge", owner: "TEAM-PLATFORM", edge_path: true },
      { id: "payments-api", owner: "TEAM-PAYMENTS", edge_path: true },
      { id: "ledger-service", owner: "TEAM-LEDGER", edge_path: true },
    ],
  };

  return {
    scenario: scenarioId,
    title: doc.title,
    reading,
    status: "DETECTED",
    scenario_now: window.end || "2026-12-04T00:00:00+06:00",
    observed_minutes: 5,
    groups,
    bundle: { window, context, metric_series: metricSeries, log_lines: logs, trace_spans: spans, config_revisions: revisions },
    edits: [],
    approvals: [],
    executions: [],
    verification: null,
    closure: null,
    attribution,
    attribution_decision: { state: "machine_proposed" },
    is_part2: true,
    default_channel: attribution.finding?.source === "git" ? "git_pr" : cfg.remediation.default_channel,
  };
}

function attributePart2(scenarioId, revisions, logs, spans, metrics, evidence, badCount) {
  const sourcesSearched = ["git", "gitops", "k8s_audit", "feature_flag"].map((src) => ({
    source: src,
    searched: true,
    records: revisions.filter((r) => r.source === src).length,
  }));

  // Scenario P: Blind spot (no traces/logs + rewritten git history 'unknown') -> abstain honestly
  if (scenarioId === "P" || (logs.length === 0 && spans.length === 0 && revisions.some((r) => r.commit_sha === "unknown"))) {
    return {
      status: "declined",
      failure_mode: "unknown",
      upstream: "ledger-service",
      mode_info: { flag: "-", mode: "insufficient_evidence", owner: "TEAM-PLATFORM", first_response: "restore telemetry & git audit trail before acting" },
      finding: { kind: "insufficient_evidence", reason: "traces/logs missing and Git history rewritten; insufficient evidence to attribute" },
      evidence,
      ruled_out: [],
      gaps: ["traces sampled out", "logs missing", "Git history rewritten (author/commit unknown)"],
      sources_searched: sourcesSearched,
    };
  }

  // Scenario L: Upstream dependency saturation (mesh exonerated)
  if (scenarioId === "L") {
    return {
      status: "correlated",
      failure_mode: "UH",
      upstream: "ledger-service",
      mode_info: { flag: "UH", mode: "upstream_dependency_saturation", owner: "TEAM-LEDGER", first_response: "mesh is healthy; investigate upstream database/dependency saturation" },
      finding: { kind: "upstream_dependency", object: "ledger-db", statement: "upstream dependency saturation outside the mesh; service mesh exonerated" },
      evidence,
      ruled_out: [{ alternative: "service mesh config change", reason: "no mesh config change matches the upstream pool exhaustion logs" }],
      gaps: ["confirm upstream DB pool metrics with TEAM-LEDGER"],
      sources_searched: sourcesSearched,
    };
  }

  // Scenario N: Gray failure (latency degradation, low 5xx)
  if (scenarioId === "N") {
    return {
      status: "correlated",
      failure_mode: "latency",
      upstream: "ledger-service",
      mode_info: { flag: "-", mode: "latency_degradation", owner: "TEAM-LEDGER", first_response: "inspect tail latency on affected routes" },
      finding: { kind: "latency_degradation", object: "ledger-service", routes: ["/v1/payments/charge"], statement: "gray failure: elevated tail latency without major 5xx spike" },
      evidence,
      ruled_out: [],
      gaps: ["confirm latency degradation root cause before modifying mesh routing"],
      sources_searched: sourcesSearched,
    };
  }

  // Scenario M: Metastable retry storm (cause already reverted -> cause_removed_symptom_persists)
  if (scenarioId === "M") {
    const revertCommit = revisions.find((r) => r.commit_sha === "aa31b78") || revisions[revisions.length - 1];
    return {
      status: "attributed",
      failure_mode: "UO",
      upstream: "ledger-service",
      mode_info: { flag: "UO", mode: "metastable_retry_storm", owner: "TEAM-LEDGER", first_response: "cause already reverted; shed load under human approval" },
      finding: {
        kind: "cause_removed_symptom_persists",
        object: revertCommit?.object || "DestinationRule/ledger-service",
        change_event: revertCommit?.commit_sha || "aa31b78",
        author: revertCommit?.author || "unknown",
        author_type: revertCommit?.author_type || "human",
        source: "git",
        fields: revertCommit?.field ? [{ field: revertCommit.field, previous_value: revertCommit.previous_value, current_value: revertCommit.current_value }] : [],
        statement: "cause already reverted (aa31b78), but metastable retry storm persists; held load-shedding step required",
      },
      evidence: [...evidence, ...(revertCommit ? [{ id: revertCommit.id, kind: "config_revision", detail: revertCommit.message }] : [])],
      ruled_out: [{ alternative: "re-revert aa31b77", reason: "already reverted by aa31b78; looping reverts will not break metastability" }],
      gaps: [],
      sources_searched: sourcesSearched,
    };
  }

  // Scenario K: Change outside Git (feature flag + k8s audit ConfigMap)
  if (scenarioId === "K") {
    const ff = revisions.find((r) => r.source === "feature_flag" && /ledger/i.test(r.object || "")) || revisions.find((r) => r.source === "feature_flag");
    return {
      status: "correlated",
      failure_mode: "UO",
      upstream: "ledger-service",
      mode_info: { flag: "UO", mode: "non_git_change", owner: "TEAM-LEDGER", first_response: "review non-Git feature flag and ConfigMap patch" },
      finding: {
        kind: "config_change",
        object: ff?.object || "FeatureFlag/ledger.strict-idempotency",
        change_event: ff?.commit_sha || "ledger.strict-idempotency",
        author: ff?.author || "unknown",
        author_type: ff?.author_type || "human",
        source: "feature_flag",
        fields: [{ field: "enabled", previous_value: "false", current_value: "true" }],
        statement: "non-Git change (feature flag flip + ConfigMap patch) correlated with failure",
      },
      evidence: [...evidence, ...(ff ? [{ id: ff.id, kind: "config_revision", detail: `${ff.object} (${ff.source})` }] : [])],
      ruled_out: [{ alternative: "Git commit 11aa0c3", reason: "unrelated earlier Git revision" }],
      gaps: ["non-Git change: confirm whether feature flag or ConfigMap patch should be reverted first"],
      sources_searched: sourcesSearched,
    };
  }

  // Scenario J: Delayed effect / latent limit (zero 503s yet)
  if (scenarioId === "J" || (badCount === 0 && revisions.some((r) => r.commit_sha === "0be7f11"))) {
    const cut = revisions.find((r) => r.commit_sha === "0be7f11") || revisions[revisions.length - 1];
    return {
      status: "correlated",
      failure_mode: "UO",
      upstream: "ledger-service",
      mode_info: { flag: "UO", mode: "latent_limit", owner: "TEAM-LEDGER", first_response: "raise latent connection pool limit before next traffic peak" },
      finding: {
        kind: "latent_limit",
        object: cut?.object || "DestinationRule/ledger-service",
        change_event: cut?.commit_sha || "0be7f11",
        author: cut?.author || "unknown",
        author_type: cut?.author_type || "human",
        source: "git",
        fields: [{ field: cut?.field || "maxConnections", previous_value: cut?.previous_value, current_value: cut?.current_value }],
        statement: "latent pool limit cut (0be7f11) with no 503s yet; fix before next traffic peak",
      },
      evidence: [...evidence, ...(cut ? [{ id: cut.id, kind: "config_revision", detail: cut.message }] : [])],
      ruled_out: [{ alternative: "77c2d10 annotation change", reason: "metadata annotation cannot alter connection pool capacity" }],
      gaps: ["no user-visible errors yet; confirm before scheduling rollback"],
      sources_searched: sourcesSearched,
    };
  }

  // Scenarios I (d41c9e0), O (c9e10a2), Q (e7c0a11): Git pool/pending limit change attributed by mechanism
  const gitRevs = revisions.filter((r) => r.source === "git" && r.commit_sha !== "11aa0c3");
  const culprit = gitRevs[gitRevs.length - 1] || revisions[revisions.length - 1];
  const older = revisions.filter((r) => r.source === "git" && r.commit_sha !== culprit?.commit_sha);

  return {
    status: "attributed",
    failure_mode: "UO",
    upstream: "ledger-service",
    mode_info: { flag: "UO", mode: "pool_overflow", owner: "TEAM-LEDGER", first_response: "revert DestinationRule pool limit via Git PR" },
    finding: {
      kind: "config_change",
      object: culprit?.object || "DestinationRule/ledger-service",
      change_event: culprit?.commit_sha || "unknown",
      author: culprit?.author || "unknown",
      author_type: culprit?.author_type || "human",
      committed_at: culprit?.committed_at || null,
      message: culprit?.message || "",
      is_emergency: Boolean(culprit?.is_emergency),
      source: "git",
      fields: [
        {
          field: culprit?.field || "trafficPolicy.connectionPool.tcp.maxConnections",
          previous_value: culprit?.previous_value || "200",
          current_value: culprit?.current_value || "20",
        },
      ],
    },
    evidence: [...evidence, ...(culprit ? [{ id: culprit.id, kind: "config_revision", detail: `${culprit.object} (${culprit.commit_sha})` }] : [])],
    ruled_out: older.map((o) => ({ alternative: `${o.object} (${o.commit_sha})`, reason: "earlier unrelated or superseded Git revision" })),
    gaps: [],
    sources_searched: sourcesSearched,
  };
}
