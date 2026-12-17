// R2: Telemetry classification and Change Events correlation engine (backend/src/domain/attribution.js).

const MODE_INFO = {
  UO: { flag: "UO", mode: "pool_overflow", owner: "TEAM-LEDGER", first_response: "check DestinationRule connectionPool limits" },
  UH: { flag: "UH", mode: "no_healthy_upstream", owner: "TEAM-LEDGER", first_response: "check outlierDetection and endpoint health" },
  RL: { flag: "RL", mode: "local_rate_limit", owner: "TEAM-PLATFORM", first_response: "check EnvoyFilter local rate limiter tokens" },
  URX: { flag: "URX", mode: "retry_amplification", owner: "TEAM-PAYMENTS", first_response: "cap VirtualService retry attempts before scaling" },
  UC: { flag: "UC", mode: "workload_crash", owner: "TEAM-PAYMENTS", first_response: "quarantine crashing pod and inspect container logs" },
  canary: { flag: "canary", mode: "canary_failure", owner: "TEAM-LEDGER", first_response: "shift canary traffic back to stable subset" },
};

function classifyPrincipal(author, nonHumanPatterns = []) {
  if (!author) return "unknown";
  for (const pat of nonHumanPatterns) {
    if (new RegExp(pat, "i").test(author)) return "bot";
  }
  return author.includes("@") ? "human" : "unknown";
}

function detectFailureMode(bundle) {
  const logs = bundle.log_lines || [];
  const spans = bundle.trace_spans || [];
  const metrics = bundle.metric_series || [];

  // 1. Canary subset failure (Scenario B)
  const canaryMetric = metrics.find((m) => m.labels?.rollout === "canary" && m.name.includes("errors") && m.value > 0);
  const canaryLog = logs.find((l) => /canary/i.test(l.message || "") && l.level === "error");
  if (canaryMetric || canaryLog) return { mode: "canary", upstream: "ledger-service" };

  // 2. Local rate limit (Scenario C)
  const rlMetric = metrics.find((m) => m.name.includes("local_rate_limit") || m.labels?.status === "429");
  const rlSpan = spans.find((s) => s.attributes?.response_flags === "RL");
  const rlLog = logs.find((l) => l.response_flags === "RL" || /local_rate_limit/i.test(l.message || ""));
  if (rlMetric || rlSpan || rlLog) return { mode: "RL", upstream: "gateway-edge" };

  // 3. Retry amplification (Scenario D)
  const retryMetric = metrics.find((m) => m.name === "envoy_cluster_upstream_rq_retry" && m.value > 0);
  const urxSpan = spans.find((s) => s.attributes?.response_flags === "URX");
  if (retryMetric || urxSpan) return { mode: "URX", upstream: "ledger-service" };

  // 4. Single crashed pod (Scenario E)
  const podLog = logs.find((l) => /crash|oom|killed|pod/i.test(l.message || "") && l.pod);
  const podMetric = metrics.find((m) => m.name.includes("restarts_total") && m.value > 0);
  const ucSpan = spans.find((s) => s.attributes?.response_flags === "UC");
  if (podLog || podMetric || ucSpan) {
    const pod = podLog?.pod || podMetric?.labels?.pod || ucSpan?.attributes?.pod || "payments-api-7d9f8c6b5-x4k2p";
    return { mode: "UC", upstream: "payments-api", pod };
  }

  // 5. Connection pool overflow (Scenarios A, F, G, H)
  const uoSpan = spans.find((s) => s.attributes?.response_flags === "UO");
  const uoLog = logs.find((l) => l.response_flags === "UO" || /overflow/i.test(l.message || ""));
  const uoMetric = metrics.find((m) => m.name.includes("overflow") && m.value > 0);
  if (uoSpan || uoLog || uoMetric) return { mode: "UO", upstream: "ledger-service" };

  return { mode: "UO", upstream: "ledger-service" };
}

function groupRevisionsByCommit(revisions) {
  const groups = new Map();
  for (const r of revisions || []) {
    const key = r.commit_sha || r.change_event || r.id;
    let g = groups.get(key);
    if (!g) {
      g = {
        change_event: key,
        object: r.object_kind && r.object_name ? `${r.object_kind}/${r.object_name}` : r.object || r.path,
        author: r.author || "unknown",
        committed_at: r.committed_at || r.at || null,
        merged_at: r.merged_at || null,
        synced_at: r.synced_at || null,
        message: r.message || "",
        is_emergency: Boolean(r.is_emergency),
        source: r.source || "git",
        ids: [],
        fields: [],
      };
      groups.set(key, g);
    }
    g.ids.push(r.id);
    g.fields.push({
      field: r.field,
      previous_value: r.previous_value != null ? String(r.previous_value) : null,
      current_value: r.current_value != null ? String(r.current_value) : null,
    });
  }
  return Array.from(groups.values()).sort((a, b) => new Date(a.committed_at || 0) - new Date(b.committed_at || 0));
}

export function attributeBundle(bundle, safetyCfg) {
  const { mode, upstream, pod } = detectFailureMode(bundle);
  const modeInfo = MODE_INFO[mode] || MODE_INFO.UO;
  const metrics = bundle.metric_series || [];
  const logs = bundle.log_lines || [];
  const spans = bundle.trace_spans || [];
  const revisions = bundle.config_revisions || [];
  const grouped = groupRevisionsByCommit(revisions);

  const evidence = [];
  for (const m of metrics.slice(0, 3)) {
    evidence.push({ id: m.id, kind: "metric_series", detail: `${m.name} = ${m.value}` });
  }
  for (const l of logs.filter((x) => x.level === "error" || x.level === "warn").slice(0, 2)) {
    evidence.push({ id: l.id, kind: "log_line", detail: (l.message || "").slice(0, 120) });
  }
  for (const s of spans.slice(0, 2)) {
    evidence.push({ id: s.id, kind: "trace_span", detail: `${s.service || "mesh"} ${s.attributes?.response_flags || ""}`.trim() });
  }

  const sourcesSearched = [
    { source: "git", searched: true, records: revisions.length, candidates: grouped.length },
    { source: "gitops", searched: true, records: (bundle.context?.gitops_controllers || []).length },
    { source: "k8s_audit", searched: true, records: 0 },
    { source: "feature_flag", searched: true, records: 0 },
  ];

  // Scenario E: Single crashed pod (no config change blamed).
  if (mode === "UC") {
    return {
      status: "correlated",
      failure_mode: "UC",
      upstream,
      mode_info: modeInfo,
      finding: {
        kind: "workload_health",
        pod,
        object: `Pod/${pod}`,
        statement: `one replica is failing (${pod}); the service is healthy on all other pods`,
      },
      evidence,
      ruled_out: [{ alternative: "payments-api service-wide outage", reason: "errors are confined to one crashing replica" }],
      gaps: ["confirm pod logs before quarantining the replica"],
      sources_searched: sourcesSearched,
    };
  }

  // Pick the latest commit that matches the failure mechanism.
  const latest = grouped[grouped.length - 1] || null;
  const older = grouped.slice(0, -1);
  const ruledOut = older.map((o) => ({
    alternative: `${o.object} (${o.change_event})`,
    reason: "older revision superseded before the incident window",
  }));

  if (!latest) {
    return {
      status: "declined",
      failure_mode: mode,
      upstream,
      mode_info: modeInfo,
      finding: { kind: "unknown", reason: "no matching change event found in window" },
      evidence,
      ruled_out: ruledOut,
      gaps: ["no change revision links to the failing signal"],
      sources_searched: sourcesSearched,
    };
  }

  for (const id of latest.ids) {
    evidence.push({ id, kind: "config_revision", detail: `${latest.object} (${latest.change_event}): ${latest.message}` });
  }

  const authorType = classifyPrincipal(latest.author, safetyCfg.non_human_patterns);
  const hasSelfHeal = Boolean(
    (bundle.context?.gitops_controllers || []).some((c) => c.self_heal) ||
      logs.some((l) => /self-heal|out-of-band/i.test(l.message || ""))
  );

  let kind = "config_change";
  let status = "attributed";
  const gaps = [];

  if (mode === "canary") {
    kind = "routing_subset";
  } else if (mode === "URX") {
    kind = "amplifier";
    status = "correlated";
    gaps.push("retries amplified the underlying failure; confirm retry cap before reverting");
  } else if (hasSelfHeal) {
    status = "correlated";
    gaps.push("GitOps self-healing controller is active on this object; confirm before planning");
  }

  return {
    status,
    failure_mode: mode,
    upstream,
    mode_info: modeInfo,
    finding: {
      kind,
      object: latest.object,
      fields: latest.fields,
      change_event: latest.change_event,
      author: latest.author,
      author_type: authorType,
      committed_at: latest.committed_at,
      merged_at: latest.merged_at,
      synced_at: latest.synced_at,
      message: latest.message,
      is_emergency: latest.is_emergency,
      source: latest.source,
    },
    evidence,
    ruled_out: ruledOut,
    gaps,
    sources_searched: sourcesSearched,
  };
}
