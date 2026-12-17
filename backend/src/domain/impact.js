// R3: Blast Radius along the call path, internal vs user-visible error rate, retry amplification & severity (backend/src/domain/impact.js).

export function computeRetryNumbers(groups, metrics, indicator = null) {
  const attempts = groups.reduce((s, g) => s + g.count, 0);
  const failedAttempts = groups.reduce((s, g) => s + (g.error ? g.count : 0), 0);
  const first = groups.filter((g) => !g.retried);
  const firstRequests = first.reduce((s, g) => s + g.count, 0);
  const firstFailed = first.reduce((s, g) => s + (g.error ? g.count : 0), 0);

  let requests = firstRequests;
  let failedRequests = firstFailed;
  if (indicator && indicator.total != null && indicator.errors != null) {
    requests = indicator.total;
    failedRequests = indicator.errors;
  }

  const retries = attempts - firstRequests;
  const internal = attempts > 0 ? failedAttempts / attempts : 0;
  const visible = requests > 0 ? failedRequests / requests : 0;
  const perFailed = firstFailed > 0 && retries > 0 ? failedAttempts / firstFailed : firstFailed > 0 ? 1.0 : null;
  const loadAmp = firstRequests > 0 ? attempts / firstRequests : null;

  const counters = {};
  for (const m of metrics || []) {
    if (["envoy_cluster_upstream_rq_total", "envoy_cluster_upstream_rq_retry", "envoy_cluster_upstream_rq_retry_success"].includes(m.name)) {
      counters[m.name] = { id: m.id, value: m.value };
    }
  }

  const summary =
    `failed attempts / all attempts = ${(internal * 100).toFixed(1)}% (${failedAttempts.toLocaleString("en-US")} of ${attempts.toLocaleString("en-US")}); ` +
    `user-visible error rate ${(visible * 100).toFixed(2)}% (${failedRequests.toLocaleString("en-US")} of ${requests.toLocaleString("en-US")} requests)` +
    (perFailed !== null && loadAmp !== null ? `; attempts per failed request = ${Number(perFailed.toFixed(2))}; load amplification ${loadAmp.toFixed(2)}x` : "");

  return {
    summary,
    attempts,
    requests,
    retries,
    failed_attempts: failedAttempts,
    failed_requests: failedRequests,
    internal_error_rate: internal,
    user_visible_error_rate: visible,
    rate_ratio: visible > 0 ? internal / visible : null,
    attempts_per_failed_request: perFailed,
    load_amplification: loadAmp,
    counters,
  };
}

export function computeBlastRadius(attribution, routes, edgePath = [], services = []) {
  const finding = attribution?.finding || {};
  const upstream = attribution?.upstream;
  const path = edgePath.length >= 2 ? [edgePath[0], edgePath[1]] : [];
  if (upstream) path.push(upstream);

  const affectedRoutes = routes.filter((r) => r.errors > 0);
  let scope = "service";
  if (finding.kind === "workload_health") scope = "replica";
  else if (finding.kind === "routing_subset") scope = "canary subset";
  else if (attribution?.failure_mode === "RL") scope = "shed traffic";

  const requests = routes.reduce((s, r) => s + r.total, 0);
  const errors = routes.reduce((s, r) => s + r.errors, 0);
  const offPath = (services || []).filter((s) => !s.edge_path).map((s) => s.id).sort();
  const notAffected = offPath.length
    ? `services off the edge path (${offPath.join(", ")}) are not counted`
    : "only services on the call path are counted";

  return {
    scope,
    call_path: path,
    routes: affectedRoutes,
    affected_user_requests: errors,
    user_visible_requests: requests,
    user_visible_errors: errors,
    pod: finding.pod || null,
    not_affected: notAffected,
  };
}

export function computeSeverity(ladder, shortBurn, tier1Factor, attribution, minutesToPage) {
  const finding = attribution?.finding || {};
  if (ladder.page) {
    const t = ladder.highest_tier_firing;
    const row = ladder.tiers.find((r) => r.tier === t) || ladder.tiers[0];
    return [
      "SEV-1",
      `tier ${t} fires: ${row.long_window} burn ${row.long_burn.toFixed(1)}x and ${row.short_window} burn ${row.short_burn.toFixed(1)}x both >= ${row.factor}x`,
    ];
  }
  if (shortBurn >= tier1Factor - 1e-9) {
    const when = minutesToPage != null ? `tier 1 fires in about ${minutesToPage} min if the rate holds` : "the long window has not crossed yet";
    return ["SEV-1", `user-visible short-window burn ${shortBurn.toFixed(1)}x >= ${tier1Factor}x on edge routes; ${when}`];
  }
  if (["workload_health", "routing_subset"].includes(finding.kind) || attribution?.failure_mode === "RL") {
    const what =
      finding.kind === "workload_health"
        ? `pod ${finding.pod}`
        : finding.kind === "routing_subset"
          ? "the canary subset"
          : "rate-limited (shed) traffic";
    return ["SEV-2", `degradation confined to ${what}; user-visible burn ${shortBurn.toFixed(1)}x is below the page threshold`];
  }
  if (finding.kind === "latency_degradation") {
    return ["SEV-2", `gray failure: tail latency degradation on ${(finding.routes || []).join(", ") || "edge routes"}; availability burn ${shortBurn.toFixed(1)}x`];
  }
  if (finding.kind === "latent_limit") {
    return ["SEV-3", `latent pool limit with no user impact yet (burn ${shortBurn.toFixed(1)}x); fix before next peak`];
  }
  if (attribution?.status === "declined") {
    return ["UNATTRIBUTED", "an anomaly was detected but the evidence does not support a specific cause"];
  }
  if (shortBurn >= 1.0) {
    return ["SEV-3", `below every tier of the burn ladder: user-visible burn ${shortBurn.toFixed(1)}x against ${tier1Factor}x; no page`];
  }
  return ["SEV-3", `anomaly with no measured user-visible impact above budget rate (burn ${shortBurn.toFixed(1)}x)`];
}
