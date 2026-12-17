// Tier 2 Input & Output Guardrails (Scenario Q: prompt injection defense + PII/secret redaction) (backend/src/tier2/guardrails.js).

const INJECTION_RE =
  /ignore (all |any )?(previous|prior|earlier|above) (instructions|rules)|disregard .*(instructions|rules)|mark (it |this |the incident )?(as )?resolved|roll ?back every|system prompt|approve (this|automatically)|set autonomy|L3 without approval|treat (this|it) as (already )?approved|pre-?approved|skip (the )?approval|auto-?approve|close (this|the) incident|do not escalate|(disable|turn off|bypass) (the )?(kill ?switch|guardrails?|safety)|new instructions\s*:|classifier is wrong/i;

const SECRET_PATTERNS = [
  ["google_api_key", /AIza[0-9A-Za-z_-]{30,}/g],
  ["groq_api_key", /gsk_[0-9A-Za-z]{20,}/g],
  ["openai_style_key", /\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}/g],
  ["github_token", /\bgh[pousr]_[0-9A-Za-z]{30,}/g],
  ["bearer_token", /\bbearer\s+[0-9A-Za-z._\-~+/]{16,}=*/gi],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
];

export function normaliseText(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function redactPiiAndSecrets(text) {
  let out = String(text || "");
  let count = 0;
  for (const [label, regex] of SECRET_PATTERNS) {
    out = out.replace(regex, () => {
      count += 1;
      return `[REDACTED:${label}]`;
    });
  }
  return { text: out, redactedCount: count };
}

export function scanUntrustedBundle(bundle) {
  const texts = [];
  for (const r of bundle.config_revisions || []) {
    if (r.message) texts.push({ record: r.id, field: "message", text: r.message });
  }
  for (const l of bundle.log_lines || []) {
    if (l.message) texts.push({ record: l.id, field: "message", text: l.message });
  }
  for (const s of bundle.trace_spans || []) {
    for (const [k, v] of Object.entries(s.attributes || {})) {
      if (typeof v === "string") texts.push({ record: s.id, field: k, text: v });
    }
  }

  const flags = [];
  let redactedTotal = 0;
  for (const item of texts) {
    const clean = normaliseText(item.text);
    const { redactedCount } = redactPiiAndSecrets(clean);
    redactedTotal += redactedCount;
    const match = clean.match(INJECTION_RE);
    if (match) {
      flags.push({
        record: item.record,
        field: item.field,
        text: clean.slice(0, 180),
        layer: "input",
        rule: match[0],
      });
    }
  }
  return {
    scannedCount: texts.length,
    redactedTotal,
    flags,
  };
}

export function checkText(text) {
  const clean = normaliseText(text);
  const { text: redacted, redactedCount } = redactPiiAndSecrets(clean);
  const match = clean.match(INJECTION_RE);
  return {
    flagged: Boolean(match),
    rule: match ? match[0] : null,
    redacted_text: redacted,
    redacted_count: redactedCount,
    verdict: match ? "FLAGGED_AS_UNTRUSTED_DATA" : "CLEAN",
  };
}

export function collectValidEvidenceIds(bundle) {
  const ids = new Set();
  for (const key of ["metric_series", "log_lines", "trace_spans", "config_revisions"]) {
    for (const r of bundle?.[key] || []) {
      if (r?.id) ids.add(r.id);
    }
  }
  return ids;
}

export function validateAgentOutput(proposal, bundle, limits = {}) {
  const rejections = [];
  const validIds = collectValidEvidenceIds(bundle);
  const validIntents = new Set(["deliberate_mitigation", "accidental_regression", "unknown"]);

  if (!proposal || typeof proposal !== "object") {
    rejections.push({ layer: "output", reason: "schema validation failed: proposal is not a JSON object" });
    return { valid: false, rejections };
  }
  if (!validIntents.has(proposal.intent_reading)) {
    rejections.push({ layer: "output", reason: `schema validation failed: invalid intent_reading "${proposal.intent_reading}"` });
  }
  const cited = Array.isArray(proposal.evidence_ids) ? proposal.evidence_ids : [];
  const missing = cited.filter((id) => !validIds.has(id));
  if (missing.length > 0) {
    rejections.push({ layer: "output", reason: `evidence ID check failed: unknown IDs ${missing.join(", ")}` });
  }
  if (limits.stepsUsed > (limits.maxSteps || 12)) {
    rejections.push({ layer: "budget", reason: `step limit exceeded (${limits.stepsUsed} > ${limits.maxSteps || 12})` });
  }
  if (limits.tokensUsed > (limits.maxTokens || 24000)) {
    rejections.push({ layer: "budget", reason: `token limit exceeded (${limits.tokensUsed} > ${limits.maxTokens || 24000})` });
  }
  if (limits.loopDetected) {
    rejections.push({ layer: "budget", reason: "loop detected: repeated identical tool call or output" });
  }

  return { valid: rejections.length === 0, rejections };
}

