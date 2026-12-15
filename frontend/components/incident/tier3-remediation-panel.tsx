"use client";
// Tier 3: Plan, Approve, Remediate & Verify (frontend/components/incident/tier3-remediation-panel.tsx).
// Replaces the legacy DecideCard, RemediationCard, and VerifyCard with the unified Tier 3 architecture:
//   Attributed Incident (from Tier 2) -> Stage 1: Plan Builder (7-Rung Recovery Ladder) ->
//   Safety Chain (8 Guards) -> Human Approval Gate (APPROVE / EDIT / REJECT) ->
//   Saga Remediation Engine + Reliable Dispatch (Outbox + Idempotency) ->
//   Dual Verification Gate (Q1 Cause removed? + Q2 Symptom resolved?) -> Human Closure -> RESOLVED.

import { useState } from "react";
import {
  AlertOctagon,
  ArrowRight,
  Check,
  CheckCheck,
  CheckCircle2,
  Edit3,
  GitBranch,
  History,
  Layers,
  Lock,
  Play,
  Power,
  Repeat,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  UserCheck,
  X,
} from "lucide-react";
import { ConfirmButton } from "@/components/confirm-button";
import { ChangeList, PRIMARY } from "@/components/incident/action-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { pct } from "@/lib/api";
import type { Action, Incident, Tier3Guard } from "@/lib/incident";

type Props = {
  inc: Incident;
  busy: boolean;
  onApprove: (a: Action, decision: "approve" | "reject", rationale: string, editedSet?: Record<string, string>) => void;
  onExecute: (a: Action, key: string, twice: boolean) => void;
  onVerify: () => void;
  onClose: (note: string) => void;
  onJump: (section: string) => void;
};

const GUARD_TONE: Record<Tier3Guard["decision"], { border: string; badge: string; icon: typeof ShieldCheck }> = {
  ALLOW: { border: "border-emerald-400/30 bg-emerald-500/[0.06]", badge: "bg-emerald-500/20 text-emerald-200", icon: ShieldCheck },
  REQUIRE_APPROVAL: { border: "border-amber-400/40 bg-amber-500/[0.08]", badge: "bg-amber-500/20 text-amber-200", icon: ShieldAlert },
  REFUSE: { border: "border-rose-400/50 bg-rose-500/[0.12]", badge: "bg-rose-500/25 text-rose-200", icon: ShieldX },
  PENDING: { border: "border-white/10 bg-white/[0.02]", badge: "bg-white/10 text-zinc-400", icon: Shield },
};

const human = (s: string) => s.replace(/_/g, " ");

export function Tier3RemediationPanel({ inc, busy, onApprove, onExecute, onVerify, onClose, onJump }: Props) {
  const [rationale, setRationale] = useState("");
  const [editing, setEditing] = useState(false);
  const [editedValues, setEditedValues] = useState<Record<string, string>>({});
  const [closeNote, setCloseNote] = useState("");
  const [selectedGuard, setSelectedGuard] = useState<string | null>(null);

  const t3 = inc.tier3_remediation;
  if (!t3) return null;

  const { handoff_from_tier2: handoff, plan_builder: plan, safety_chain: chain, approval_gate: gate, saga_dispatch: saga, dual_verification: verify, escalated, controls, audit_trail } = t3;
  const primary = plan.actions.find((a) => a.id === plan.primary_action_id) ?? null;
  const primarySet = ((primary?.args?.set ?? {}) as Record<string, string>);
  const canExecute = primary !== null && chain.verdict === "allowed" && (inc.status === "AWAITING_APPROVAL" || inc.status === "PLANNING");

  function openEditor() {
    setEditedValues({ ...primarySet });
    setEditing(true);
  }

  function submitApproval(decision: "approve" | "reject") {
    if (!primary || !rationale.trim()) return;
    const edited = editing && Object.keys(editedValues).length > 0 ? editedValues : undefined;
    onApprove(primary, decision, rationale.trim(), decision === "approve" ? edited : undefined);
    setEditing(false);
  }

  const activeGuardObj = chain.guards.find((g) => g.guard === selectedGuard) ?? null;

  return (
    <section
      id="decide"
      aria-label="Tier 3: Plan, Approve, Remediate and Verify"
      className="space-y-4 rounded-3xl border border-cyan-400/25 bg-linear-to-b from-[#11151a] to-[#0c0e11] p-5 shadow-[inset_0_1px_0_rgb(255_255_255/0.05)]"
    >
      {/* Header + Tier 2 Handoff */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.07] pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-cyan-500/15 px-2.5 py-0.5 font-semibold tracking-wide text-cyan-200 ring-1 ring-cyan-400/35">
              TIER 3 ARCHITECTURE
            </span>
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-zinc-300">
              Handoff from Tier 2: <b className={handoff.tier2_outcome === "ATTRIBUTED" ? "text-emerald-300" : "text-amber-300"}>{handoff.tier2_outcome}</b>
            </span>
            {handoff.commit && (
              <span className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-zinc-300">{handoff.commit}</span>
            )}
            <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-200">
              {handoff.evidence_ids.length} evidence ID(s)
            </span>
          </div>
          <h3 className="text-lg font-semibold text-white">
            Tier 3: Plan, Approve, Remediate &amp; Verify
          </h3>
          <p className="text-xs text-zinc-400">
            Guardrailed remediation from attributed cause ({handoff.object ?? handoff.headline}) to verified, human-closed resolution.
          </p>
        </div>

        {/* Color Legend */}
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-cyan-400" />Automated</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-amber-400" />Human / Gate</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-rose-400" />Refusal / Escalation</span>
          <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-emerald-400" />Success</span>
        </div>
      </div>

      {/* Row 1: Stage 1 Plan Builder (Recovery Ladder) + Controls */}
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        {/* Stage 1: Plan Builder (7-Rung Recovery Ladder) */}
        <div className="space-y-3 rounded-2xl border border-cyan-400/25 bg-black/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-cyan-200">
              <Layers className="size-3.5 text-cyan-400" />
              STAGE 1: PLAN BUILDER (7-RUNG RECOVERY LADDER)
            </span>
            <span className="rounded-full bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-200">
              Never starts with restart
            </span>
          </div>

          <div className="grid gap-1.5 sm:grid-cols-7">
            {plan.rungs.map((r) => (
              <div
                key={r.key}
                className={`rounded-xl border px-2 py-2 text-center text-[11px] transition-all ${
                  r.active
                    ? "border-cyan-400 bg-cyan-500/20 font-semibold text-white shadow-[0_0_18px_-6px_rgb(34_211_238/0.6)]"
                    : r.proposed
                      ? "border-cyan-400/35 bg-cyan-500/10 text-cyan-100"
                      : "border-white/[0.06] bg-white/[0.02] text-zinc-500"
                }`}
              >
                <div className="font-mono text-[10px] opacity-75">#{r.position}</div>
                <div className="mt-0.5 leading-tight">{r.label}</div>
              </div>
            ))}
          </div>

          {primary ? (
            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-xs">
              <ChangeList inc={inc} action={primary} />
              <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-zinc-400">
                <span>Channel: <b className="text-zinc-200">{human(primary.channel)}</b></span>
                <span>·</span>
                <span>Idempotency: <b className="text-zinc-200">{human(primary.idempotency_class)}</b></span>
                <span>·</span>
                <span>Blast radius: <b className="text-zinc-200">{primary.blast_radius}</b></span>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-xs text-zinc-400">
              No remediation plan proposed yet ({handoff.tier2_outcome === "NEEDS_REVIEW" ? "confirm the cause in Tier 2 first" : "kill switch or L0 observe-only"}).
            </div>
          )}

          {plan.considered_not_proposed.length > 0 && (
            <div className="space-y-1 text-[11px] text-zinc-400">
              {plan.considered_not_proposed.map((c, idx) => (
                <div key={idx}>
                  <span className="font-medium text-zinc-300">Ruled-out rung ({c.action}):</span> {c.why_not}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Controls Rail: Autonomy Levels + Kill Switch */}
        <div className="space-y-3 rounded-2xl border border-white/10 bg-black/30 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-200">
              <Power className={`size-3.5 ${controls.kill_switch ? "text-rose-400" : "text-emerald-400"}`} />
              CONTROLS &amp; AUTONOMY
            </span>
            <span className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${controls.kill_switch ? "bg-rose-500/20 text-rose-200" : "bg-emerald-500/15 text-emerald-200"}`}>
              {controls.kill_switch ? "KILL SWITCH ON (L0)" : controls.autonomy_level}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-1.5 text-xs">
            {controls.levels.map((lv) => {
              const active = controls.autonomy_level === lv.level;
              return (
                <div
                  key={lv.level}
                  className={`rounded-xl border px-2.5 py-2 ${
                    active
                      ? "border-emerald-400/50 bg-emerald-500/15 text-white"
                      : "border-white/[0.06] bg-white/[0.02] text-zinc-500"
                  }`}
                >
                  <span className="font-mono font-bold">{lv.level}:</span> {lv.label}
                </div>
              );
            })}
          </div>

          <div className="rounded-xl border border-rose-400/20 bg-rose-500/[0.05] px-3 py-2 text-[11px] text-zinc-300">
            <b className="text-rose-200">Hard invariant:</b> {controls.guarantee}.
          </div>
          {controls.taken_over_by && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
              Taken over by <b>{controls.taken_over_by.actor}</b> ({controls.taken_over_by.role}).
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Safety Chain (8-Guard Chain of Responsibility) */}
      <div className="space-y-3 rounded-2xl border border-cyan-400/25 bg-black/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="size-4 text-cyan-400" />
            <span className="text-xs font-semibold tracking-wide text-cyan-100">
              SAFETY CHAIN (CHAIN OF RESPONSIBILITY — 8 GUARDS)
            </span>
          </div>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase ${
              chain.verdict === "allowed"
                ? "bg-emerald-500/20 text-emerald-200"
                : chain.verdict === "refused"
                  ? "bg-rose-500/20 text-rose-200"
                  : chain.verdict === "needs_approval"
                    ? "bg-amber-500/20 text-amber-200"
                    : "bg-white/10 text-zinc-400"
            }`}
          >
            Verdict: {human(chain.verdict)}{chain.refused_by ? ` (${human(chain.refused_by)})` : ""}
          </span>
        </div>

        {/* Any pre-guard refusal (e.g. prior_value_valid on Scenario H or ai_intent) */}
        {chain.extra_decisions.filter((d) => d.decision !== "ALLOW").length > 0 && (
          <div className="space-y-1">
            {chain.extra_decisions
              .filter((d) => d.decision !== "ALLOW")
              .map((d) => (
                <div
                  key={d.guard}
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    d.decision === "REFUSE"
                      ? "border-rose-400/45 bg-rose-500/15 text-rose-100"
                      : "border-amber-400/35 bg-amber-500/10 text-amber-100"
                  }`}
                >
                  <b>{d.decision} by {human(d.guard)}:</b> {d.reason}
                </div>
              ))}
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {chain.guards.map((g) => {
            const tone = GUARD_TONE[g.decision];
            const Icon = tone.icon;
            const isSel = selectedGuard === g.guard;
            return (
              <button
                key={g.guard}
                type="button"
                onClick={() => setSelectedGuard(isSel ? null : g.guard)}
                className={`flex flex-col justify-between rounded-xl border p-2.5 text-left transition-all ${tone.border} ${isSel ? "ring-2 ring-cyan-400/70" : "hover:border-white/25"}`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-mono text-[11px] font-bold text-zinc-300">#{g.order} {g.label}</span>
                  <Icon className="size-3.5 shrink-0 text-zinc-200" />
                </div>
                <div className="mt-1 text-[11px] text-zinc-400">{g.detail}</div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-1">
                  <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${tone.badge}`}>
                    {g.decision}
                  </span>
                  {g.scenario_hint && (
                    <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-amber-200">
                      {g.scenario_hint}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {activeGuardObj && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs text-zinc-200">
            <b>Guard #{activeGuardObj.order} ({activeGuardObj.label}):</b> {activeGuardObj.reason}
          </div>
        )}
      </div>

      {/* Row 3: Human Approval Gate (L2) + Saga Remediation Engine & Reliable Dispatch + Escalated */}
      <div className="grid gap-3 lg:grid-cols-3">
        {/* Human Approval Gate (L2) */}
        <div className="space-y-3 rounded-2xl border border-amber-400/35 bg-amber-950/15 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-amber-200">
              <UserCheck className="size-3.5 text-amber-400" />
              HUMAN APPROVAL GATE (L2)
            </span>
            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-amber-200">
              {human(gate.state)}
            </span>
          </div>

          <ul className="space-y-1 text-[11px] text-zinc-300">
            <li>• <b>APPROVE</b> binds your name &amp; hash to this exact action</li>
            <li>• <b>EDIT</b> is stored as a correction before dispatch</li>
            <li>• <b>REJECT</b> returns to <code className="font-mono">NEEDS_REVIEW</code></li>
            <li>• <b>Timeout</b> escalates — never auto-approves</li>
          </ul>

          {gate.latest_decision && (
            <div className="rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-xs text-zinc-200">
              Latest: <b>{gate.latest_decision.decision}</b> by {gate.latest_decision.actor} ({gate.latest_decision.role}) — {gate.latest_decision.rationale}
            </div>
          )}

          {gate.can_approve && primary && (
            <div className="space-y-2 border-t border-white/10 pt-2">
              <Input
                className="h-9 bg-black/40 text-xs"
                placeholder="Approval / edit / rejection rationale (required)"
                value={rationale}
                onChange={(e) => setRationale(e.target.value)}
              />
              {editing && Object.keys(editedValues).length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-amber-400/30 bg-black/40 p-2.5">
                  <div className="text-[11px] font-medium text-amber-200">Edit target values (stored as correction):</div>
                  {Object.entries(editedValues).map(([k, v]) => (
                    <label key={k} className="flex items-center gap-2 text-xs">
                      <span className="truncate font-mono text-zinc-400">{k.split(".").pop()}</span>
                      <Input
                        className="ml-auto h-7 w-28 bg-black/60 font-mono text-xs"
                        value={v}
                        onChange={(e) => setEditedValues((prev) => ({ ...prev, [k]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy || !rationale.trim()}
                  onClick={() => submitApproval("approve")}
                  className={`${PRIMARY} min-h-9 px-3 text-xs`}
                >
                  <Check className="size-3.5" />
                  {editing ? "Approve edited" : "APPROVE"}
                </button>
                {Object.keys(primarySet).length > 0 && !editing && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={openEditor}>
                    <Edit3 className="mr-1 size-3" />EDIT
                  </Button>
                )}
                <Button size="sm" variant="outline" disabled={busy || !rationale.trim()} onClick={() => submitApproval("reject")}>
                  <X className="mr-1 size-3" />REJECT
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Saga Remediation Engine + Reliable Dispatch */}
        <div className="space-y-3 rounded-2xl border border-cyan-400/30 bg-cyan-950/15 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-cyan-200">
              <GitBranch className="size-3.5 text-cyan-400" />
              SAGA ENGINE &amp; RELIABLE DISPATCH
            </span>
            <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] uppercase text-cyan-200">
              {saga.saga_status}
            </span>
          </div>

          <div className="space-y-1.5">
            {saga.saga_steps.map((s, idx) => (
              <div
                key={`${s.step}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-black/30 px-2.5 py-1.5 text-xs"
              >
                <span className="text-zinc-200">{s.label ?? human(s.step)}</span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                    s.status === "done" || s.status === "ok"
                      ? "bg-emerald-500/20 text-emerald-200"
                      : s.status === "failed"
                        ? "bg-rose-500/20 text-rose-200"
                        : "bg-white/10 text-zinc-400"
                  }`}
                >
                  {s.status}
                </span>
              </div>
            ))}
          </div>

          {saga.compensations.length > 0 && (
            <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-100">
              <b>Compensations (reverse):</b> {saga.compensations.map((c) => `${c.step}: ${c.reason}`).join("; ")}
            </div>
          )}

          <div className="rounded-xl border border-white/10 bg-black/30 p-2.5 text-[11px] text-zinc-300">
            <div className="font-semibold text-white">Transactional Outbox + Idempotency</div>
            <div className="mt-1 flex flex-wrap gap-2 font-mono">
              <span>Dispatched: {saga.reliable_dispatch.outbox_dispatched}</span>
              <span>·</span>
              <span className="text-emerald-300">Applied: {saga.reliable_dispatch.effects_applied}</span>
              <span>·</span>
              <span className="text-cyan-300">Replays suppressed: {saga.reliable_dispatch.replays_suppressed}</span>
            </div>
          </div>

          {canExecute && primary && (
            <div className="flex flex-wrap gap-2 border-t border-white/10 pt-2">
              <ConfirmButton
                size="sm"
                disabled={busy}
                label={<><Play className="mr-1 size-3" />Execute once</>}
                confirmLabel="Execute"
                title={`Execute ${human(primary.ladder_level)}?`}
                description={<ChangeList inc={inc} action={primary} />}
                onConfirm={() => onExecute(primary, `${inc.id}-${primary.id}`, false)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onExecute(primary, `${inc.id}-${primary.id}`, true)}
              >
                <Repeat className="mr-1 size-3" />Test replay (2x)
              </Button>
            </div>
          )}
        </div>

        {/* Escalated Status Box */}
        <div
          className={`space-y-3 rounded-2xl border p-4 ${
            escalated.is_escalated
              ? "border-rose-400/55 bg-rose-950/30 shadow-[0_0_24px_-10px_rgb(244_63_94/0.6)]"
              : "border-white/10 bg-black/25"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={`inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide ${escalated.is_escalated ? "text-rose-200" : "text-zinc-400"}`}>
              <AlertOctagon className={`size-3.5 ${escalated.is_escalated ? "text-rose-400" : "text-zinc-500"}`} />
              ESCALATED PATH
            </span>
            <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${escalated.is_escalated ? "bg-rose-500/25 text-rose-100" : "bg-white/10 text-zinc-400"}`}>
              {escalated.is_escalated ? "ACTIVE" : "CLEAR"}
            </span>
          </div>

          <p className="text-xs text-zinc-300">
            {escalated.is_escalated
              ? escalated.reason || "Safety chain refused, approval timed out, or saga failed after compensation. Human takes over with full reason preserved."
              : "Triggers only on guard refusal (Scenarios G/H), approval timeout, saga failure after compensation, or verification failure."}
          </p>

          <Button size="sm" variant="outline" onClick={() => onJump("controls")}>
            Open Human Controls / Takeover
            <ArrowRight className="ml-1 size-3" />
          </Button>
        </div>
      </div>

      {/* Row 4: Dual Verification Gate (Q1 + Q2) & Human Closure */}
      <div id="verify" className="scroll-mt-16 space-y-3 rounded-2xl border border-emerald-400/25 bg-black/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-emerald-200">
            <CheckCheck className="size-4 text-emerald-400" />
            DUAL VERIFICATION GATE &amp; HUMAN CLOSURE
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-semibold uppercase ${
              verify.outcome === "resolved"
                ? "bg-emerald-500/25 text-emerald-200"
                : verify.outcome === "both_yes_awaiting_closure"
                  ? "bg-amber-500/20 text-amber-200"
                  : verify.outcome === "cause_removed_symptom_persists"
                    ? "bg-amber-500/20 text-amber-100"
                    : verify.outcome === "verification_failed"
                      ? "bg-rose-500/25 text-rose-200"
                      : "bg-white/10 text-zinc-400"
            }`}
          >
            {human(verify.outcome)}
          </span>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-white">Q1: Cause removed?</span>
              <span className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${verify.q1_cause_removed === true ? "bg-emerald-500/20 text-emerald-200" : verify.q1_cause_removed === false ? "bg-rose-500/20 text-rose-200" : "bg-white/10 text-zinc-400"}`}>
                {verify.q1_cause_removed === true ? "YES" : verify.q1_cause_removed === false ? "NO" : "PENDING"}
              </span>
            </div>
            <div className="mt-1 text-[11px] text-zinc-400">Config value restored &amp; GitOps sync confirmed</div>
          </div>

          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-white">Q2: Symptom resolved?</span>
              <span className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${verify.q2_symptom_resolved === true ? "bg-emerald-500/20 text-emerald-200" : verify.q2_symptom_resolved === false ? "bg-rose-500/20 text-rose-200" : "bg-white/10 text-zinc-400"}`}>
                {verify.q2_symptom_resolved === true ? "YES" : verify.q2_symptom_resolved === false ? "NO" : "PENDING"}
              </span>
            </div>
            <div className="mt-1 text-[11px] text-zinc-400">
              {verify.post_error_ratio !== null && verify.post_error_ratio !== undefined
                ? `Post-fix SLI error: ${pct(verify.post_error_ratio, 3)} · burn ${verify.post_burn}x · hold ${verify.hold_seconds}s`
                : "SLI back to target & hold period passed"}
            </div>
          </div>
        </div>

        {verify.scenario_m_note && (
          <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
            <b>Scenario M (Cause removed, symptom persists):</b> {verify.scenario_m_note}
          </div>
        )}

        {verify.can_verify && (
          <Button size="sm" disabled={busy} onClick={onVerify}>
            <CheckCircle2 className="mr-1.5 size-3.5" />Run Dual Verification (Q1 + Q2)
          </Button>
        )}

        {verify.can_close && (
          <div className="flex flex-wrap items-center gap-2 border-t border-white/10 pt-3">
            <Input
              className="h-9 max-w-md bg-black/40 text-xs"
              placeholder="Human closure note (required to close as RESOLVED)"
              value={closeNote}
              onChange={(e) => setCloseNote(e.target.value)}
            />
            <button
              type="button"
              disabled={busy || !closeNote.trim()}
              onClick={() => onClose(closeNote.trim())}
              className={`${PRIMARY} min-h-9 px-3 text-xs`}
            >
              <Lock className="size-3.5" />Human Closure → RESOLVED
            </button>
          </div>
        )}

        {verify.closure && (
          <div className="rounded-xl border border-emerald-400/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100">
            <b>RESOLVED</b> — Closed by <b>{verify.closure.by}</b>: {verify.closure.note} · Error budget consumed:{" "}
            <span className="font-mono">{pct(verify.closure.budget_consumed_fraction)}</span>
          </div>
        )}
      </div>

      {/* Footer: Audit Trail / Event Store */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/10 bg-white/[0.02] px-4 py-2.5 text-xs text-zinc-300">
        <div className="flex items-center gap-2">
          <History className="size-4 text-cyan-400" />
          <span>
            <b>Audit Trail / Event Store:</b> {audit_trail.total_events} logged event(s) · {audit_trail.human_decisions} signed human decision(s). History &amp; dashboards rebuilt from events.
          </span>
        </div>
        <Button size="sm" variant="ghost" onClick={() => onJump("history")}>
          Inspect full Audit Trail <ArrowRight className="ml-1 size-3" />
        </Button>
      </div>
    </section>
  );
}
