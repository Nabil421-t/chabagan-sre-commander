// R1: SLI indicator, exclusions with leave-one-out, 4-tier burn ladder, error budget & metric path (backend/src/domain/slo.js).

export function aggregateRows(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = `${r.route}|${r.service}|${r.error ? 1 : 0}|${r.is_canary ? 1 : 0}|${r.mesh_rejected ? 1 : 0}|${r.retried ? 1 : 0}`;
    let g = map.get(key);
    if (!g) {
      g = {
        route: r.route,
        service: r.service,
        error: Boolean(r.error),
        is_canary: Boolean(r.is_canary),
        mesh_rejected: Boolean(r.mesh_rejected),
        retried: Boolean(r.retried),
        count: 0,
      };
      map.set(key, g);
    }
    g.count += 1;
  }
  return Array.from(map.values());
}

export function burnFactor(errorRatio, objective) {
  const budget = 1 - objective;
  if (budget <= 0) return 0;
  return errorRatio / budget;
}

export function computeIndicator(groups, exclusions) {
  const rawTotal = groups.reduce((s, g) => s + g.count, 0);
  const rawErrors = groups.reduce((s, g) => s + (g.error ? g.count : 0), 0);
  const enabledRules = exclusions.filter((e) => e.enabled);

  const kept = groups.filter((g) => !enabledRules.some((r) => Boolean(g[r.field])));
  const total = kept.reduce((s, g) => s + g.count, 0);
  const errors = kept.reduce((s, g) => s + (g.error ? g.count : 0), 0);
  const errorRatio = total > 0 ? errors / total : 0;

  const rules = exclusions.map((rule) => {
    const matched = groups.filter((g) => Boolean(g[rule.field]));
    const removed = matched.reduce((s, g) => s + g.count, 0);
    const removedErrors = matched.reduce((s, g) => s + (g.error ? g.count : 0), 0);
    // Leave-one-out: indicator if this single rule were disabled.
    const otherEnabled = enabledRules.filter((r) => r.id !== rule.id);
    const withoutRule = groups.filter((g) => !otherEnabled.some((r) => Boolean(g[r.field])));
    const woTotal = withoutRule.reduce((s, g) => s + g.count, 0);
    const woErrors = withoutRule.reduce((s, g) => s + (g.error ? g.count : 0), 0);
    return {
      id: rule.id,
      enabled: rule.enabled,
      removed: rule.enabled ? removed : 0,
      removed_errors: rule.enabled ? removedErrors : 0,
      explain: rule.description,
      error_ratio_without_rule: woTotal > 0 ? woErrors / woTotal : null,
      burn_without_rule: null,
    };
  });

  return {
    raw_total: rawTotal,
    raw_errors: rawErrors,
    raw_error_ratio: rawTotal > 0 ? rawErrors / rawTotal : 0,
    total,
    errors,
    error_ratio: errorRatio,
    sli: 1 - errorRatio,
    rules,
  };
}

export function computePerRoute(groups, exclusions) {
  const enabledRules = exclusions.filter((e) => e.enabled);
  const kept = groups.filter((g) => !enabledRules.some((r) => Boolean(g[r.field])));
  const byRoute = new Map();
  for (const g of kept) {
    const key = `${g.route}|${g.service}`;
    let r = byRoute.get(key);
    if (!r) {
      r = { route: g.route, service: g.service, total: 0, errors: 0 };
      byRoute.set(key, r);
    }
    r.total += g.count;
    if (g.error) r.errors += g.count;
  }
  return Array.from(byRoute.values()).map((r) => ({
    ...r,
    error_ratio: r.total > 0 ? r.errors / r.total : null,
  }));
}

function windowBurn(errors, total, observedMinutes, windowMinutes, objective, priorPeriod) {
  if (total <= 0) return 0;
  const observedRatio = errors / total;
  if (priorPeriod === "sustained" || windowMinutes <= observedMinutes) {
    return burnFactor(observedRatio, objective);
  }
  const scaledRatio = observedRatio * (observedMinutes / windowMinutes);
  return burnFactor(scaledRatio, objective);
}

function fmtWindow(minutes) {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}d`;
  if (minutes >= 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes)}m`;
}

export function computeLadder(errors, total, observedMinutes, objective, tiers, priorPeriod) {
  const singleBurn = total > 0 ? burnFactor(errors / total, objective) : 0;
  let highestFiring = null;
  let page = false;
  let ticket = false;

  const rows = tiers.map((t) => {
    const lb = windowBurn(errors, total, observedMinutes, t.long_minutes, objective, priorPeriod);
    const sb = windowBurn(errors, total, observedMinutes, t.short_minutes, objective, priorPeriod);
    const fires = lb >= t.factor - 1e-9 && sb >= t.factor - 1e-9;
    if (fires) {
      if (highestFiring === null || t.tier < highestFiring) highestFiring = t.tier;
      if (t.action === "page") page = true;
      else ticket = true;
    }
    return {
      tier: t.tier,
      long_window: fmtWindow(t.long_minutes),
      short_window: fmtWindow(t.short_minutes),
      factor: t.factor,
      long_burn: Number(lb.toFixed(2)),
      short_burn: Number(sb.toFixed(2)),
      fires,
      action: t.action,
    };
  });

  return {
    tiers: rows,
    single_window: `${Math.round(observedMinutes)}m`,
    single_window_burn: Number(singleBurn.toFixed(2)),
    page,
    ticket,
    highest_tier_firing: highestFiring,
  };
}

export function computeBudget(errors, total, observedMinutes, objective, windowDays) {
  const rps = observedMinutes > 0 ? total / (observedMinutes * 60) : 0;
  const windowRequests = Math.round(rps * windowDays * 86400);
  const allowedFailures = Math.max(1, Math.round(windowRequests * (1 - objective)));
  const consumedFraction = errors / allowedFailures;
  return {
    allowed_failures: allowedFailures,
    consumed_failures: errors,
    consumed_fraction: Number(consumedFraction.toFixed(6)),
    remaining_fraction: Number(Math.max(0, 1 - consumedFraction).toFixed(6)),
    window_requests: windowRequests,
  };
}

export function minutesToTier(errors, total, observedMinutes, objective, tier, priorPeriod) {
  if (priorPeriod === "sustained" || total <= 0) return null;
  const observedRatio = errors / total;
  const currentBurn = burnFactor(observedRatio, objective);
  if (currentBurn < tier.factor) return null;
  const neededMinutes = (tier.factor / currentBurn) * tier.long_minutes;
  if (neededMinutes <= observedMinutes) return 0;
  return Math.ceil(neededMinutes - observedMinutes);
}

export function computeMetricPath(metrics, objective) {
  const edge = (metrics || []).filter((m) => m.labels?.source === "gateway-edge");
  const tot = edge.find((m) => m.name === "http_requests_total" && !("rollout" in (m.labels || {})));
  if (!tot) return null;
  const err = edge.find(
    (m) => m.name === "http_requests_errors_total" && !("rollout" in (m.labels || {})) && !("status" in (m.labels || {}))
  );
  const errorsAll = err
    ? err.value
    : edge
        .filter((m) => m.name === "http_requests_errors_total" && !("rollout" in (m.labels || {})))
        .reduce((s, m) => s + m.value, 0);

  let kept = tot.value;
  let errors = errorsAll;
  const removed = [];
  const series = [tot.id, ...(err ? [err.id] : [])];

  const canT = edge.find((m) => m.name === "http_requests_total" && m.labels?.rollout === "canary");
  const canE = edge.find((m) => m.name === "http_requests_errors_total" && m.labels?.rollout === "canary");
  if (canT) {
    kept -= canT.value;
    errors -= canE ? canE.value : 0;
    removed.push(`canary-route: ${canT.value.toLocaleString("en-US")} requests (${canT.id})`);
    series.push(canT.id, ...(canE ? [canE.id] : []));
  }
  const rl = edge.find((m) => m.name === "http_requests_errors_total" && m.labels?.status === "429");
  if (rl) {
    kept -= rl.value;
    errors -= rl.value;
    removed.push(`mesh-local-rate-limit: ${rl.value.toLocaleString("en-US")} requests (${rl.id})`);
    series.push(rl.id);
  }
  const ratio = kept > 0 ? errors / kept : 0;
  return {
    total: kept,
    errors,
    error_ratio: ratio,
    burn: Number(burnFactor(ratio, objective).toFixed(2)),
    removed,
    series,
    note: "gateway-edge counters count user requests, not attempts, so retried attempts never enter this path",
  };
}
