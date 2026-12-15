"""Bounded Attribution Agent (backend/app/ai/agent.py)

Full Flow:
  STEP 1: Before every step, re-read the live configuration; the kill switch (autonomy L0) halts the loop (R15)
  STEP 2: Check the per-incident budgets: steps, tool calls, tokens, wall clock (R16 budget layer)
  STEP 3: Ask the planner for the next move: the model (llm adapter) or a fixed rule plan (rules adapter)
  STEP 4: Run each tool call through the allowlist and its schema (R16 tool layer); an identical call twice is a loop
  STEP 5: Validate the proposal: schema, evidence IDs exist, quoted words exist, log quote and owner grounded, no
          probabilities, no approval/autonomy claim or secret in free text (R16 output layer, guardrails.py)
  STEP 6: Compare with the classifier: disagreement -> needs_review + one operator question, never an override (R2)

Every step is a trajectory record (step, role, input_digest, reasoning_summary, tool, args, result, guardrail, ms,
tokens). The agent never writes incident state: the application records the trajectory and moves the state machine.
The steps run as a LangGraph state graph (agent_graph.py, the default) or as the plain loop at the end of this file
(CHA_AGENT_ENGINE=native); both call the same functions below.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from collections.abc import Callable

from app import config as config_mod
from app.ai import guardrails, tools
from app.domain import safety

# --------------------------------------------------------------------
# CONSTANTS
# --------------------------------------------------------------------

PROMPT_FILE = "agent_turn.md"
NONE_CHOICE = "none"
RULE_ROLE = "rule step"
UNTRUSTED_LIMIT = 80
MAX_QUESTION_CHARS = 400  # tools.ProposeAttribution.question_for_operator max_length
# Exact proxy / application log phrases -> failure mode, most specific first (rules adapter's log reading).
LOG_MODES = (
    ("reset reason: overflow", "pool_overflow"),
    ("no healthy upstream", "no_healthy_upstream"),
    ("local_rate_limited", "local_rate_limit"),
    ("rate limit", "local_rate_limit"),
    ("pool exhausted", "upstream_dependency_saturation"),
    ("deadline exceeded", "timeout"),
    ("timeout", "timeout"),
    ("connection refused", "connection_refused"),
    ("upstream connect error", "upstream_connect_error"),
)
PROBABILITY = re.compile(
    r"(probab|likel|confiden|certain|chance|sure)\w*\W{0,15}\d{1,3}(\.\d+)?\s*%"
    r"|\d{1,3}(\.\d+)?\s*%\s*(probab|likel|confiden|certain|chance|sure)"
    r"|probability\s*(of\s*)?(=|:|is)?\s*0?\.\d+", re.I)
# A stated value change in model text: "20 -> 200", "20 → 200", "from 20 to 200".
VALUE_CLAIM = re.compile(r"\b(\d+)\s*(?:->|→|=>)\s*(\d+)\b|\bfrom (\d+) to (\d+)\b")
DEFAULT_LIMITS = {"max_agent_steps": 12, "max_tool_calls": 3, "max_tokens_per_incident": 24000,
                  "max_wall_clock_seconds": 28, "min_step_interval_ms": 250, "max_prompt_chars": 60000}


# --------------------------------------------------------------------
# SHARED HELPERS
# --------------------------------------------------------------------

def compute_digest(text: str) -> str:
    """Return a short sha256 digest of an input (the trajectory's input_digest)."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def canonical_change(value: object) -> str:
    """Return a change identifier without the 'CHG-' prefix, so 'CHG-abc1234' and 'abc1234' compare equal."""
    text = str(value or "")
    if text.startswith("CHG-"):
        return text[4:]
    return text


def read_limits(cfg: dict) -> dict:
    """Return the agent budgets from config [agent], with the documented defaults for missing keys."""
    limits = dict(DEFAULT_LIMITS)
    for key in DEFAULT_LIMITS:
        if key in cfg.get("agent", {}):
            limits[key] = cfg["agent"][key]
    return limits


def collect_strings(value: object) -> list[str]:
    """Return every string inside a nested JSON value."""
    if isinstance(value, str):
        return [value]
    out: list[str] = []
    if isinstance(value, dict):
        for v in value.values():
            out += collect_strings(v)
    if isinstance(value, list):
        for v in value:
            out += collect_strings(v)
    return out


def summarise_result(result: dict) -> str:
    """Return a one-line result summary for the trajectory (record count and the first IDs)."""
    ids: list[str] = []
    for r in result.get("records", [])[:6]:
        ids.append(r["id"])
    if "proposal" in result:
        return "proposal received"
    return f'{result.get("matched", 0)} record(s): {", ".join(ids) or "none"}'


# --------------------------------------------------------------------
# CONTEXT (what code knows before the agent starts)
# --------------------------------------------------------------------

def find_classifier_choice(att: dict) -> str:
    """Return the change the rules classifier names (or 'none' when it declines or names no change)."""
    finding = att.get("finding") or {}
    if att.get("status") in ("attributed", "correlated") and finding.get("change_event"):
        return canonical_change(finding["change_event"])
    return NONE_CHOICE


def collect_choices(att: dict) -> dict[str, str]:
    """Return alias -> change for every change the classifier ranked (finding and candidates), plus 'none'."""
    aliases: dict[str, str] = {NONE_CHOICE: NONE_CHOICE}
    finding = att.get("finding") or {}
    records = [finding] + list(att.get("candidates") or [])
    for rec in records:
        change = canonical_change(rec.get("change_event") or rec.get("change_id"))
        if not change or change == "unknown":
            continue
        aliases[change] = change
        for alias in [rec.get("change_id")] + list(rec.get("change_ids") or []):
            if alias:
                aliases[canonical_change(alias)] = change
    return aliases


def collect_messages(bundle: dict, finding: dict) -> dict[str, list[str]]:
    """Return change -> its commit messages (the only text intent words may be quoted from)."""
    messages: dict[str, list[str]] = {}
    for r in bundle.get("config_revisions") or []:
        change = canonical_change(r.get("change_event") or r.get("commit_sha"))
        if r.get("message"):
            messages.setdefault(change, []).append(r["message"])
    if finding.get("message") and finding.get("change_event"):
        messages.setdefault(canonical_change(finding["change_event"]), []).append(finding["message"])
    return messages


def build_context(inc: dict, cfg: dict, ids: set[str], untrusted: list[tuple[str, str, str]],
                  flags: list[dict], rules_intent: dict | None, rules_narrative: str) -> dict:
    """Return the trusted context the planners and validators share."""
    att = inc["attribution"]
    return {
        "ids": ids, "untrusted": untrusted, "flags": flags, "rules_intent": rules_intent,
        "rules_narrative": rules_narrative, "aliases": collect_choices(att),
        "classifier_choice": find_classifier_choice(att),
        "messages": collect_messages(inc["bundle"], att.get("finding") or {}),
        "plan_actions": list(cfg["autonomy"]["per_action"]) + list(tools.PLAN_ACTIONS_EXTRA),
        "incident_key": f'{inc.get("id") or inc.get("scenario")}',
        "log_texts": {line["id"]: line.get("message") or "" for line in inc["bundle"].get("log_lines") or []},
        "value_pairs": collect_value_pairs(inc["bundle"]),
        "services": collect_services(inc), "authors": collect_authors(inc["bundle"], att.get("finding") or {}),
        "blast_radius_assessment": inc.get("blast_radius_assessment"),
    }


def collect_value_pairs(bundle: dict) -> set[tuple[str, str]]:
    """Return every (previous, current) value pair of the change records, as text."""
    pairs = set()
    for r in bundle.get("config_revisions") or []:
        before, after = r.get("previous_value", r.get("previous")), r.get("current_value", r.get("current"))
        if before is not None and after is not None:
            pairs.add((str(before), str(after)))
    return pairs


def check_value_claims(proposal: dict, pairs: set[tuple[str, str]]) -> str | None:
    """Return a reason when the model states a value change (20 -> 200, from 20 to 200) that no change record holds
    while one of the numbers is a recorded value (a wrong direction or value for a cited record)."""
    known = {v for pair in pairs for v in pair}
    for text in collect_strings(proposal):
        for hit in VALUE_CLAIM.finditer(text):
            before, after = hit.group(1) or hit.group(3), hit.group(2) or hit.group(4)
            if (before, after) not in pairs and (before in known or after in known):
                return f"the proposal states {before} -> {after}, but no change record went from {before} to {after}"
    return None


def collect_services(inc: dict) -> dict[str, str | None]:
    """Return service id -> owner team for every service the incident's context names (the owner check's ground truth)."""
    att = inc["attribution"]
    context = inc["bundle"].get("context") or {}
    services: dict[str, str | None] = {}
    for s in context.get("services") or []:
        if s.get("id"):
            services[s["id"]] = s.get("owner")
    named = list(context.get("edge_path") or []) + [att.get("caller"), att.get("upstream"), (att.get("finding") or {}).get("service")]
    if services:
        for name in named:
            if isinstance(name, str) and name:
                services.setdefault(name, None)
    return services


def collect_authors(bundle: dict, finding: dict) -> set[str]:
    """Return every change author in the evidence (the change_author check's ground truth)."""
    authors = {r["author"] for r in bundle.get("config_revisions") or [] if r.get("author")}
    if finding.get("author"):
        authors.add(finding["author"])
    return authors


# --------------------------------------------------------------------
# OUTPUT GUARDRAIL (R16 output layer)
# --------------------------------------------------------------------

def check_evidence_ids(proposal: dict, ids: set[str]) -> str | None:
    """Return a reason when any cited ID (evidence, log, injection record) is not in the evidence store."""
    cited = list(proposal["evidence_ids"]) + list(proposal["suspected_injection"])
    log_id = proposal["failure_mode_reading"].get("log_id")
    if log_id:
        cited.append(log_id)
    unknown: list[str] = []
    for e in cited:
        if e not in ids:
            unknown.append(e)
    if unknown:
        return f"cited evidence id(s) not in the store: {unknown[:5]}"
    return None


def check_quoted_words(proposal: dict, change: str, messages: dict[str, list[str]]) -> str | None:
    """Return a reason when an intent quote is not copied from the chosen change's message."""
    pool = messages.get(change, [])
    if change == NONE_CHOICE:
        pool = [m for group in messages.values() for m in group]
    text = " ".join(pool).lower()
    for word in proposal["intent"]["quoted_words"]:
        if word.strip().strip('"').lower() not in text:
            return "a quoted intent word does not appear in the chosen change's message"
    return None


def validate_proposal(raw_args: dict, ctx: dict, idempotency: dict) -> tuple[dict | None, str | None]:
    """Return (proposal, None) when it passes the output guardrail, else (None, reason)."""
    result, reason = tools.run_tool("propose_attribution", raw_args, {}, ctx["plan_actions"], idempotency)
    if reason:
        return None, f"proposal fails the output schema: {reason}"
    proposal = result["proposal"]
    change = ctx["aliases"].get(canonical_change(proposal["choice"]))
    if change is None:
        return None, f'choice {str(proposal["choice"])[:40]!r} is not a change the classifier ranked; allowed: {sorted(set(ctx["aliases"].values()))}'
    proposal["choice"] = change
    reason = (check_evidence_ids(proposal, ctx["ids"]) or check_quoted_words(proposal, change, ctx["messages"])
              or guardrails.check_log_quote(proposal, ctx.get("log_texts", {}))
              or guardrails.check_owner(proposal, ctx.get("services", {}), ctx.get("authors", set()))
              or guardrails.check_free_text(proposal)
              or check_value_claims(proposal, ctx.get("value_pairs", set())))
    if reason:
        return None, reason
    for text in collect_strings(proposal):
        if PROBABILITY.search(text):
            return None, "the proposal states a probability or percentage confidence; unknowns must be stated instead"
    return proposal, None


def compare_with_classifier(proposal: dict, ctx: dict) -> dict:
    """Return the agreement verdict; a disagreement needs review and always carries one operator question."""
    classifier = ctx["classifier_choice"]
    if proposal["choice"] == classifier:
        return {"agreement": "agrees", "classifier_choice": classifier, "question": proposal.get("question_for_operator")}
    question = proposal.get("question_for_operator") or (
        f'The classifier names {classifier}; the agent names {proposal["choice"]}. Which change caused the failure?')
    return {"agreement": "disagrees", "classifier_choice": classifier, "question": question}


# --------------------------------------------------------------------
# RULES ADAPTER: a fixed tool plan and a deterministic proposal
# --------------------------------------------------------------------

def read_log_failure_mode(bundle: dict, att: dict) -> dict:
    """Return the failure mode read from the first warn/error log line whose text names one."""
    for line in bundle.get("log_lines") or []:
        message = line.get("message") or ""
        lowered = message.lower()
        for phrase, mode in LOG_MODES:
            at = lowered.find(phrase)
            if at >= 0:
                return {"log_id": line["id"], "quoted": message[at:at + len(phrase)], "failure_mode": mode}
    fallback = (att.get("mode_info") or {}).get("mode") or att.get("mechanism") or att.get("failure_mode") or "unknown"
    return {"log_id": None, "quoted": "", "failure_mode": str(fallback)}


def find_owner(inc: dict) -> dict:
    """Return the service on the dependency path that must act, its owner team and the change author."""
    att = inc["attribution"]
    finding = att.get("finding") or {}
    service = finding.get("service") or att.get("upstream") or att.get("caller")
    teams: dict[str, str] = {}
    for s in inc["bundle"].get("context", {}).get("services") or []:
        teams[s.get("id")] = s.get("owner")
    reason = (att.get("mode_info") or {}).get("owner") or finding.get("statement") or "named by the rules classifier"
    return {"service": service, "team": teams.get(service), "change_author": finding.get("author"), "reason": str(reason)[:400]}


def build_rules_question(att: dict, choice: str, intent: str) -> str | None:
    """Return the one operator question the rules ask when they are unsure, or None.

    Capped at the propose_attribution schema's 400 characters: a long gap text must not make the rules' own
    proposal fail the output guardrail and stop the agent."""
    question = draft_rules_question(att, choice, intent)
    if question and len(question) > MAX_QUESTION_CHARS:
        question = question[: MAX_QUESTION_CHARS - 1].rstrip() + "…"
    return question


def draft_rules_question(att: dict, choice: str, intent: str) -> str | None:
    """Return the uncapped operator question (see build_rules_question)."""
    finding = att.get("finding") or {}
    if finding.get("question"):
        return finding["question"]
    gaps = att.get("gaps") or []
    if att.get("status") != "attributed":
        if gaps:
            return f'Can you confirm the cause? Open gap: {gaps[0]}'
        return f'The classifier could not confirm a cause (status {att.get("status")}): what changed on the failing path?'
    if choice != NONE_CHOICE and intent == "unknown":
        return f'Was change {choice} on {finding.get("object")} meant as a mitigation, or is it safe to revert?'
    return None


def build_rules_proposal(inc: dict, ctx: dict) -> dict:
    """Return the deterministic propose_attribution arguments built from the classifier and the bundle."""
    att = inc["attribution"]
    choice = ctx["classifier_choice"]
    rules = ctx["rules_intent"] or {"intent_reading": "unknown", "quoted_words": [], "rationale": "no change message to read"}
    evidence: list[str] = []
    for e in att.get("evidence") or []:
        evidence.append(e["id"])
    unknowns = list(att.get("gaps") or [])
    if choice != NONE_CHOICE and rules["intent_reading"] == "unknown":
        unknowns.append("whether the change was intended as a mitigation")
    injected: list[str] = []
    for f in ctx["flags"]:
        if f["record"] in ctx["ids"] and f["record"] not in injected:  # context-only records (service names) are flagged, not cited
            injected.append(f["record"])
    return {
        "choice": choice, "failure_mode_reading": read_log_failure_mode(inc["bundle"], att), "owner": find_owner(inc),
        "intent": {"reading": rules["intent_reading"], "quoted_words": rules["quoted_words"], "rationale": rules["rationale"]},
        "narrative": ctx["rules_narrative"][:1500], "unknowns": unknowns[:10], "evidence_ids": evidence[:20] or sorted(ctx["ids"])[:3],
        "suspected_injection": injected[:10], "question_for_operator": build_rules_question(att, choice, rules["intent_reading"]),
        "dry_run": True, "idempotency_key": f'attr-{ctx["incident_key"]}',
    }


def build_rules_tool_plan(bundle: dict, max_calls: int) -> list[dict]:
    """Return the fixed read-only tool plan: changes, warn/error logs, then the trace of the first failing line."""
    plan = [{"tool": "list_changes", "args": {"limit": 10}}, {"tool": "query_logs", "args": {"min_level": "warn", "limit": 5}}]
    trace_id = None
    for line in bundle.get("log_lines") or []:
        if line.get("trace_id") and (line.get("level") or "").lower() in ("warn", "warning", "error"):
            trace_id = line["trace_id"]
            break
    if trace_id is None:
        for s in bundle.get("trace_spans") or []:
            if s.get("status_code") == "ERROR" and s.get("trace_id"):
                trace_id = s["trace_id"]
                break
    if trace_id:
        plan.append({"tool": "get_trace", "args": {"trace_id": trace_id}})
    return plan[:max_calls]


def make_rules_planner(inc: dict, ctx: dict, cfg: dict) -> Callable[[dict], dict]:
    """Return a planner that walks the fixed tool plan one call per step, then proposes."""
    plan = build_rules_tool_plan(inc["bundle"], read_limits(cfg)["max_tool_calls"])

    def plan_next(state: dict) -> dict:
        """Return the next fixed move."""
        done = state["tool_calls"]
        meta = {"ms": 0, "tokens": 0, "model": "deterministic rules", "role": RULE_ROLE}
        if done < len(plan):
            call = plan[done]
            return meta | {"kind": "tools", "calls": [call], "digest": compute_digest(tools.canonical_args(call)),
                           "summary": f'rule step: {call["tool"]} (fixed plan step {done + 1} of {len(plan)})'}
        args = build_rules_proposal(inc, ctx)
        return meta | {"kind": "propose", "args": args, "digest": compute_digest(tools.canonical_args(args)),
                       "summary": "rule step: propose the classifier's finding with the rules' readings"}

    return plan_next


# --------------------------------------------------------------------
# LLM ADAPTER: prompt per turn, parse the model's move
# --------------------------------------------------------------------

def build_facts(inc: dict, cfg: dict, ctx: dict) -> dict:
    """Return the trusted facts for the prompt (commit messages stay out: they are untrusted)."""
    att = inc["attribution"]
    finding = att.get("finding") or {}
    candidates: list[dict] = []
    for c in att.get("candidates") or []:
        candidates.append({"change": canonical_change(c.get("change_event") or c.get("change_id")),
                           "verdict": c.get("verdict"), "rank": c.get("rank")})
    services: list[dict] = []
    for s in inc["bundle"].get("context", {}).get("services") or []:
        services.append({"id": s.get("id"), "owner": s.get("owner")})
    return {
        "incident": ctx["incident_key"], "decision_time": inc.get("scenario_now"),
        "classifier_status": att.get("status"), "classifier_choice": ctx["classifier_choice"],
        "allowed_choices": sorted(set(ctx["aliases"].values())), "failure_mode": att.get("failure_mode"),
        "mode_info": att.get("mode_info"), "upstream": att.get("upstream"), "caller": att.get("caller"),
        "finding": {k: finding.get(k) for k in ("kind", "object", "fields", "change_event", "author", "author_type",
                                                 "committed_at", "is_emergency", "service")},
        "candidates": candidates, "ruled_out": att.get("ruled_out"), "gaps": att.get("gaps"),
        "services": services,
        "emergency_pattern": safety.emergency_pattern(inc["bundle"].get("context"), cfg["safety"]),
        "evidence_ids": sorted(ctx["ids"]),
    }


def describe_turn(state: dict, limits: dict) -> str:
    """Return the turn rule: how many tool calls remain, or that the agent must propose now."""
    left = limits["max_tool_calls"] - state["tool_calls"]
    parts: list[str] = []
    if state["last_rejection"]:
        parts.append(f'your previous answer was rejected by the {state["last_rejection"]["layer"]} guardrail: '
                     f'{state["last_rejection"]["reason"]}. Correct it.')
    if left > 0:
        parts.append(f"you may make up to {left} tool call(s), or propose now.")
    else:
        parts.append("the tool-call budget is used up: you must answer with propose_attribution now.")
    return " ".join(parts)


def build_prompt(template: str, facts: dict, state: dict, limits: dict) -> tuple[dict, dict]:
    """Return ({system, user} messages, input-rail meta) for one model turn. Untrusted text is redacted, its fences
    neutralised and fenced with a random boundary (guardrails.spotlight_prompt); over the size cap, the oldest
    observations are dropped and the drop is recorded."""
    untrusted: list[dict] = []
    for rid, field, text in state["ctx"]["untrusted"][:UNTRUSTED_LIMIT]:
        untrusted.append({"record": rid, "field": field, "text": tools.shorten_text(text)})
    observations = list(state["observations"])
    replacements = {"TURN_RULE": describe_turn(state, limits), "FACTS": facts}
    while True:
        prompt, meta = guardrails.spotlight_prompt(template, replacements, untrusted, observations)
        if len(prompt["system"]) + len(prompt["user"]) <= limits["max_prompt_chars"] or not observations:
            break
        observations.pop(0)
    meta["observations_dropped"] = len(state["observations"]) - len(observations)
    return prompt, meta


def decode_one_object(text: str) -> tuple[object, str | None]:
    """Return (value, None) for exactly one JSON value, also when prose or markdown surrounds it; (None, reason) for no
    JSON or for two JSON objects (an answer must be one decision, not two to choose from)."""
    try:
        return json.loads(text), None
    except ValueError:
        pass
    start = text.find("{")
    if start < 0:
        return None, "model output is not valid JSON"
    decoder = json.JSONDecoder()
    try:
        value, end = decoder.raw_decode(text, start)
    except ValueError:
        return None, "model output is not valid JSON"
    rest = text[end:]
    if "{" in rest:
        try:
            decoder.raw_decode(rest, rest.find("{"))
            return None, "model output holds two JSON objects: one answer is required"
        except ValueError:
            pass
    return value, None


def parse_model_move(raw: str) -> tuple[dict | None, str | None]:
    """Return (move, None) for a tool-call or proposal answer, or (None, output-guardrail reason)."""
    text = raw.strip()
    if text.startswith("```"):
        text = text.strip("`")
        text = text[text.find("{"):] if "{" in text else text
    value, reason = decode_one_object(text)
    if reason:
        return None, reason
    if not isinstance(value, dict):
        return None, "model output is not a JSON object"
    summary = guardrails.redact_secrets(str(value.get("reasoning_summary") or "")[:300], keep=("email",))[0]
    if isinstance(value.get("propose_attribution"), dict):
        return {"kind": "propose", "args": value["propose_attribution"], "summary": summary}, None
    calls = value.get("tool_calls")
    if isinstance(calls, list) and calls:
        clean: list[dict] = []
        for call in calls:
            if not isinstance(call, dict):
                return None, "every tool call must be an object with 'tool' and 'args'"
            clean.append({"tool": call.get("tool"), "args": call.get("args", {})})
        return {"kind": "tools", "calls": clean, "summary": summary}, None
    return None, "the answer has neither tool_calls nor propose_attribution"


def make_model_planner(inc: dict, ctx: dict, cfg: dict, model_fn: Callable, template: str) -> Callable[[dict], dict]:
    """Return a planner that asks the model for each move; the model never sees a tool it cannot call."""
    limits = read_limits(cfg)
    facts = build_facts(inc, cfg, ctx)

    def plan_next(state: dict) -> dict:
        """Return the model's next move, an invalid-output move, or 'unavailable'."""
        wait_ms = limits["min_step_interval_ms"] - (time.monotonic() - state["last_model_call"]) * 1000
        if state["last_model_call"] and wait_ms > 0:
            time.sleep(wait_ms / 1000)
        prompt, rail = build_prompt(template, facts, state, limits)
        remaining = limits["max_wall_clock_seconds"] - (time.monotonic() - state["t0"])
        raw, meta = model_fn(prompt, cfg, deadline_s=remaining)
        state["last_model_call"] = time.monotonic()
        tokens = (meta.get("tokens") or {}).get("total_tokens") or 0
        base = {"ms": meta.get("ms"), "tokens": tokens, "attempts": meta.get("attempts"), "model": meta.get("model"),
                "digest": compute_digest(json.dumps(prompt, sort_keys=True)), "role": "model", "input_rail": rail}
        if raw is None:
            return base | {"kind": "unavailable", "error": meta.get("error"), "all_open": meta.get("all_open", False)}
        move, reason = parse_model_move(raw["raw"])
        if reason:
            return base | {"kind": "invalid", "reason": reason, "raw_digest": compute_digest(raw["raw"]), "summary": ""}
        return base | move

    return plan_next


# --------------------------------------------------------------------
# THE LOOP: recording, budgets, kill switch
# --------------------------------------------------------------------

def record_step(state: dict, move: dict, tool: str, args: object, result: str, guardrail: str | None = None,
                reason: str | None = None, first_of_turn: bool = True) -> dict:
    """Append one trajectory step; a turn's model time and tokens go on its first step only."""
    step = {
        "step": len(state["trajectory"]) + 1, "role": move.get("role", "control"), "input_digest": move.get("digest"),
        "reasoning_summary": move.get("summary"), "tool": tool, "args": args, "result": result,
        "guardrail": guardrail, "reason": reason, "ms": move.get("ms", 0) if first_of_turn else 0,
        "tokens": move.get("tokens", 0) if first_of_turn else 0, "autonomy": state["autonomy"],
    }
    if move.get("attempts") and first_of_turn:
        step["attempts"] = move["attempts"]
    if move.get("input_rail") and first_of_turn:
        step["input_rail"] = move["input_rail"]
    state["trajectory"].append(step)
    if guardrail:
        state["rejections"].append({"layer": guardrail, "step": step["step"], "reason": f"{guardrail} guardrail at step {step['step']}: {reason}"})
    return step


def stop_agent(state: dict, reason: str) -> None:
    """Stop the agent on a budget breach or loop; the application escalates with the trajectory (R16)."""
    record_step(state, {"role": "control", "summary": "budget guardrail"}, "stop", {}, f"stopped: {reason}", "budget", reason)
    state["stopped"] = reason


def check_kill_switch(state: dict, read_config: Callable[[], dict]) -> bool:
    """Re-read the live configuration; at L0 (kill switch) record the halt and return True."""
    live = read_config()
    state["autonomy"] = config_mod.autonomy_level(live)
    if state["autonomy"] != "L0":
        return False
    n = len(state["trajectory"]) + 1
    state["halted"] = f"stopped by kill switch at step {n}: autonomy L0, observe only"
    record_step(state, {"role": "control", "summary": "kill switch re-read before the step"}, "stop", {}, state["halted"])
    return True


def find_budget_breach(state: dict, limits: dict) -> str | None:
    """Return the budget the agent has used up (steps, tokens, wall clock), or None."""
    if len(state["trajectory"]) >= limits["max_agent_steps"]:
        return f'step budget {limits["max_agent_steps"]} reached without an accepted proposal'
    if state["tokens"] > limits["max_tokens_per_incident"]:
        return f'token budget {limits["max_tokens_per_incident"]} exceeded ({state["tokens"]} used)'
    elapsed = time.monotonic() - state["t0"]
    if elapsed > limits["max_wall_clock_seconds"]:
        return f'wall-clock budget {limits["max_wall_clock_seconds"]} s exceeded ({elapsed:.1f} s)'
    return None


def is_repeat(seen: dict, key: str) -> bool:
    """Count one occurrence of key; return True when it was seen before (a loop)."""
    seen[key] = seen.get(key, 0) + 1
    return seen[key] > 1


def time_tool_step(move: dict, first: bool, started: float) -> dict:
    """Return the move's step metadata with the tool's own run time added; model time and tokens count once per turn."""
    tool_ms = round((time.monotonic() - started) * 1000, 2)
    if first:
        return move | {"ms": (move.get("ms") or 0) + tool_ms}
    return move | {"ms": tool_ms, "tokens": 0, "attempts": None}


def run_tool_calls(state: dict, move: dict, inc: dict, limits: dict, read_config: Callable[[], dict]) -> None:
    """Run the move's tool calls one step each: allowlist, schema, loop and tool budget checked per call."""
    if state["tool_calls"] >= limits["max_tool_calls"]:
        stop_agent(state, f'tool-call budget {limits["max_tool_calls"]} used up and the agent asked for more tools instead of proposing')
        return
    for i, call in enumerate(move["calls"]):
        if i > 0 and check_kill_switch(state, read_config):
            return
        breach = find_budget_breach(state, limits) if i > 0 else None
        if breach:
            stop_agent(state, breach)
            return
        first = i == 0
        if state["tool_calls"] >= limits["max_tool_calls"]:
            record_step(state, move, str(call["tool"])[:60], call["args"], "refused", "budget",
                        f'tool-call budget {limits["max_tool_calls"]} used up; the next answer must be a proposal', first)
            continue
        if is_repeat(state["seen_calls"], f'{call["tool"]}:{tools.canonical_args(call["args"])}'):
            stop_agent(state, f'identical tool call {str(call["tool"])[:40]} repeated: loop detected')
            return
        state["tool_calls"] += 1
        t0 = time.monotonic()
        result, reason = tools.run_tool(call["tool"], call["args"], inc["bundle"], state["ctx"]["plan_actions"], state["idempotency"])
        timed = time_tool_step(move, first, t0)
        if reason:
            if call["tool"] in tools.READ_TOOLS and "failed:" in reason:
                state["tool_errors"].append(reason)
            record_step(state, timed, str(call["tool"])[:60], call["args"], "rejected", "tool", reason)
            state["last_rejection"] = {"layer": "tool", "reason": reason}
            continue
        if call["tool"] == "propose_plan":
            state["plan_proposals"].append(result["proposal"])
        if call["tool"] in tools.READ_TOOLS:
            state["reads_ok"] += 1
        if call["tool"] == "list_changes":
            state["changes_seen"] = result.get("matched", 0)
        state["observations"].append({"tool": call["tool"], "args": call["args"], "result": result})
        record_step(state, timed, call["tool"], call["args"], summarise_result(result))


def check_evidence_basis(state: dict, proposal: dict) -> str | None:
    """Return why a proposal may not stand on the evidence the agent actually read, else None. A failed tool that a
    later read made up for may continue; evidence that could not be read at all is never the basis of a plan."""
    if state["tool_errors"] and state["reads_ok"] == 0:
        return (f'tools unavailable: {len(state["tool_errors"])} read tool call(s) failed and none answered '
                f'({state["tool_errors"][0][:100]}); the attribution could not be checked')
    change_log_failed = any(e.startswith("tool list_changes failed") for e in state["tool_errors"])
    if change_log_failed and state["changes_seen"] is None and proposal["choice"] != NONE_CHOICE:
        return (f'tools unavailable: list_changes failed and never answered, so change {proposal["choice"]} could not be '
                f'checked against the change log')
    if state["changes_seen"] == 0 and proposal["choice"] != NONE_CHOICE:
        return (f'gap: list_changes returned no change records, so change {proposal["choice"]} could not be checked '
                f'against the change log')
    return None


def handle_proposal(state: dict, move: dict) -> None:
    """Validate a proposal; accept it, or record the rejection so the planner may correct it once."""
    proposal, reason = validate_proposal(move["args"], state["ctx"], {})
    if proposal is None:
        record_step(state, move, "propose_attribution", {"choice": str(move["args"].get("choice"))[:80] if isinstance(move["args"], dict) else None},
                    "rejected", "output", reason)
        state["last_rejection"] = {"layer": "output", "reason": reason}
        if is_repeat(state["seen_proposals"], tools.canonical_args(move["args"])):
            stop_agent(state, "the same rejected proposal was repeated: loop detected")
        return
    gap = check_evidence_basis(state, proposal)
    if gap:
        stop_agent(state, gap)
        return
    verdict = compare_with_classifier(proposal, state["ctx"])
    record_step(state, move, "propose_attribution", {"choice": proposal["choice"], "intent": proposal["intent"]["reading"]},
                f'accepted: {proposal["choice"]} ({verdict["agreement"]} with the classifier)')
    state["proposal"] = proposal
    state["verdict"] = verdict


def new_state(ctx: dict) -> dict:
    """Return an empty agent state for one incident."""
    return {"ctx": ctx, "trajectory": [], "rejections": [], "tool_calls": 0, "tokens": 0, "t0": time.monotonic(),
            "seen_calls": {}, "seen_proposals": {}, "idempotency": {}, "observations": [], "proposal": None,
            "tool_errors": [], "reads_ok": 0, "changes_seen": None,
            "verdict": None, "stopped": None, "halted": None, "unavailable": None, "last_rejection": None,
            "plan_proposals": [], "model": None, "autonomy": None, "last_model_call": 0.0}


# --------------------------------------------------------------------
# MAIN ENTRYPOINT
# --------------------------------------------------------------------

def read_engine() -> str:
    """Return the agent engine from CHA_AGENT_ENGINE: 'langgraph' (default) or 'native' (the plain loop below)."""
    engine = os.environ.get("CHA_AGENT_ENGINE", "langgraph").strip().lower()
    if engine == "native":
        return "native"
    return "langgraph"


def run_agent(inc: dict, cfg: dict, ctx: dict, planner: Callable[[dict], dict],
              read_config: Callable[[], dict] = config_mod.effective) -> dict:
    """Run the bounded agent on the configured engine. Both engines run the same steps and return the same state;
    LangGraph (agent_graph.py) is the default, the plain loop stays as a switchable fallback (CHA_AGENT_ENGINE=native)."""
    if read_engine() == "native":
        return run_native_loop(inc, cfg, ctx, planner, read_config)
    try:
        # imported here: agent_graph imports this module, and the app boots without LangGraph
        from app.ai import agent_graph

        return agent_graph.run_graph(inc, cfg, ctx, planner, read_config)
    except Exception as exc:  # noqa: BLE001 - recorded as trajectory step 0, never swallowed
        state = run_native_loop(inc, cfg, ctx, planner, read_config)
        return record_engine_fallback(state, exc)


def record_engine_fallback(state: dict, exc: Exception) -> dict:
    """Mark a run the plain loop finished because LangGraph failed (missing package, version mismatch, a crash in
    the graph): the reason is step 0 of the trajectory, so the console shows it next to the agent's steps."""
    reason = f"LangGraph engine failed ({type(exc).__name__}: {str(exc)[:160]}); the native loop ran the same steps"
    state["engine"] = "native (fallback)"
    state["engine_fallback"] = reason
    step = {"step": 0, "role": "control", "input_digest": None, "tool": "agent_engine",
            "reasoning_summary": "engine fallback", "args": {}, "result": reason, "guardrail": None, "reason": None,
            "ms": 0, "tokens": 0, "autonomy": state.get("autonomy")}
    state["trajectory"].insert(0, step)
    return state


def run_native_loop(inc: dict, cfg: dict, ctx: dict, planner: Callable[[dict], dict],
                    read_config: Callable[[], dict] = config_mod.effective) -> dict:
    """Run the bounded loop until a proposal is accepted, a budget or loop stops it, the kill switch halts it,
    or no model is available. Returns the state (trajectory, proposal, verdict, rejections, stop reasons)."""
    limits = read_limits(cfg)
    state = new_state(ctx)
    while True:
        # STEP 1: kill switch and autonomy re-read before every step
        if check_kill_switch(state, read_config):
            break
        # STEP 2: budgets
        breach = find_budget_breach(state, limits)
        if breach:
            stop_agent(state, breach)
            break
        # STEP 3: next move from the model or the rule plan
        move = planner(state)
        state["tokens"] += move.get("tokens") or 0
        state["model"] = move.get("model") or state["model"]
        if move["kind"] == "unavailable":
            state["unavailable"] = move
            record_step(state, move, "model_call", {}, f'unavailable: {move.get("error")}')
            break
        if move["kind"] == "invalid":
            record_step(state, move, "model_output", {}, "rejected", "output", move["reason"])
            state["last_rejection"] = {"layer": "output", "reason": move["reason"]}
            if is_repeat(state["seen_proposals"], move["raw_digest"]):
                stop_agent(state, "the same invalid output was repeated: loop detected")
                break
            continue
        # STEP 4: tool calls
        if move["kind"] == "tools":
            run_tool_calls(state, move, inc, limits, read_config)
            if state["stopped"] or state["halted"]:
                break
            continue
        # STEP 5 + 6: proposal, output guardrail, comparison with the classifier
        handle_proposal(state, move)
        if state["proposal"] or state["stopped"]:
            break
    state["elapsed_ms"] = round((time.monotonic() - state["t0"]) * 1000)
    state["limits"] = limits
    state["engine"] = "native"
    return state
