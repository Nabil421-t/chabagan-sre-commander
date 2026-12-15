"use client";
// Tier 2 Intelligent Diagnosis & Engineer Notification UI (frontend/components/incident/tier2-diagnosis-panel.tsx).
// Surfaces the new Tier 2 architecture live for the selected incident:
//   1. Engineer Notification (Operator UI / ChatOps) — severity alert, Main Problem identified, R3 Blast Radius, and handoff to Tier 3.
//   2. Live Tier 2 Diagnosis Architecture Flow — Telemetry & Change Ingestion -> SLI/Burn -> Correlation ->
//      Mandatory Blast Radius & Severity (R3) -> Input Guardrails (Scenario Q) -> Bounded LLM Agent / Rules Fallback ->
//      Output Guardrails -> ATTRIBUTED / NEEDS REVIEW.

import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BellRing,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  GitCommitHorizontal,
  GitMerge,
  Radar,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  UserRound,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { pct } from "@/lib/api";
import type { Incident, Tier2Stage } from "@/lib/incident";
import { severityChip } from "@/lib/ui";

const STAGE_ICON: Record<string, typeof Activity> = {
  telemetry_ingestion: Database,
  change_events_processor: GitCommitHorizontal,
  sli_burn: Activity,
  correlation: GitMerge,
  blast_radius_severity: Radar,
  input_guardrails: ShieldAlert,
  bounded_agent: Bot,
  output_guardrails: ShieldCheck,
};

const STAGE_TONE: Record<Tier2Stage["status"], { border: string; dot: string; badge: string }> = {
  ok: {
    border: "border-emerald-400/25 bg-emerald-500/[0.05]",
    dot: "bg-emerald-400",
    badge: "bg-emerald-400/15 text-emerald-200",
  },
  warn: {
    border: "border-amber-400/35 bg-amber-500/[0.07]",
    dot: "bg-amber-400",
    badge: "bg-amber-400/15 text-amber-200",
  },
  fallback: {
    border: "border-sky-400/35 bg-sky-500/[0.07]",
    dot: "bg-sky-400",
    badge: "bg-sky-400/15 text-sky-200",
  },
  flagged: {
    border: "border-rose-400/40 bg-rose-500/[0.08]",
    dot: "bg-rose-400",
    badge: "bg-rose-400/15 text-rose-200",
  },
};

const NOTIF_TONE: Record<string, { ring: string; pill: string; icon: string }> = {
  PAGE: {
    ring: "border-rose-400/45 bg-linear-to-b from-rose-950/35 to-[#101114]",
    pill: "bg-rose-500/20 text-rose-200 ring-1 ring-rose-400/40",
    icon: "text-rose-400",
  },
  ALERT: {
    ring: "border-amber-400/40 bg-linear-to-b from-amber-950/30 to-[#101114]",
    pill: "bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40",
    icon: "text-amber-400",
  },
  REVIEW: {
    ring: "border-sky-400/40 bg-linear-to-b from-sky-950/30 to-[#101114]",
    pill: "bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/40",
    icon: "text-sky-400",
  },
  TICKET: {
    ring: "border-emerald-400/30 bg-linear-to-b from-emerald-950/25 to-[#101114]",
    pill: "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/35",
    icon: "text-emerald-400",
  },
};

const shortField = (f: string | null | undefined) => (f ?? "field").split(".").pop() ?? "field";

export function Tier2DiagnosisPanel({ inc, onJump }: { inc: Incident; onJump: (section: string) => void }) {
  const [showPipeline, setShowPipeline] = useState(true);
  const [activeStage, setActiveStage] = useState<string | null>("blast_radius_severity");

  const diag = inc.tier2_diagnosis;
  if (!diag) return null;

  const notif = diag.notification;
  const prob = diag.outcome.main_problem;
  const blast = diag.blast_radius_severity;
  const tone = NOTIF_TONE[notif.level] ?? NOTIF_TONE.ALERT;
  const isAttributed = diag.outcome.status === "ATTRIBUTED";

  return (
    <section
      id="tier2-diagnosis"
      aria-label="Tier 2 Intelligent Diagnosis and Engineer Notification"
      className={`space-y-4 rounded-3xl border p-5 shadow-[inset_0_1px_0_rgb(255_255_255/0.05)] ${tone.ring}`}
    >
      {/* Top Bar: Engineer Notification Header (Operator UI / ChatOps) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <span className="mt-0.5 grid size-10 shrink-0 place-items-center rounded-2xl bg-black/35 ring-1 ring-white/10">
            <BellRing className={`size-5 ${tone.icon}`} />
          </span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold tracking-wide ${tone.pill}`}>
                {notif.level}
              </span>
              <span className={`rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold ${severityChip(notif.severity)}`}>
                {notif.severity}
              </span>
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-zinc-300">
                {notif.channel}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ring-1 ${
                  isAttributed
                    ? "bg-emerald-400/15 text-emerald-200 ring-emerald-400/30"
                    : "bg-amber-400/15 text-amber-200 ring-amber-400/30"
                }`}
              >
                {isAttributed ? <CheckCircle2 className="size-3" /> : <AlertTriangle className="size-3" />}
                {isAttributed ? "ATTRIBUTED" : "NEEDS REVIEW"}
              </span>
            </div>
            <h3 className="text-lg font-semibold leading-snug text-white break-words">
              Engineer Notification: {prob.headline}
            </h3>
            <p className="text-sm text-zinc-300">{notif.summary}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button size="sm" variant="outline" onClick={() => onJump("next-decision")}>
            {notif.tier3_ready ? "Proceed to Tier 3" : "Review Decision"}
            <ArrowRight className="ml-1 size-3.5" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setShowPipeline((v) => !v)}>
            {showPipeline ? <ChevronUp className="mr-1 size-3.5" /> : <ChevronDown className="mr-1 size-3.5" />}
            Tier 2 Architecture
          </Button>
        </div>
      </div>

      {/* Main Problem Identified + Mandatory R3 Blast Radius Grid */}
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        {/* Main Problem Card */}
        <div className="space-y-3 rounded-2xl border border-white/10 bg-black/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold tracking-wide text-zinc-400">MAIN PROBLEM IDENTIFIED</span>
            {prob.failure_mode && (
              <span className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                mode: {prob.failure_mode}
              </span>
            )}
          </div>

          <div className="font-mono text-sm font-semibold text-white break-all">
            {prob.object ?? prob.headline}
          </div>

          {prob.fields.length > 0 && (
            <div className="space-y-1.5">
              {prob.fields.map((f, idx) => (
                <div
                  key={`${f.field ?? "field"}-${idx}`}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 font-mono text-xs"
                >
                  <span className="text-zinc-300">{shortField(f.field)}</span>
                  <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-200">{f.previous_value ?? "?"}</span>
                  <ArrowRight className="size-3 text-zinc-500" />
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-200">{f.current_value ?? "?"}</span>
                </div>
              ))}
            </div>
          )}

          {prob.narrative && <p className="text-xs leading-relaxed text-zinc-300">{prob.narrative}</p>}

          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
            {prob.commit && (
              <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 font-mono">
                <GitCommitHorizontal className="size-3.5 text-emerald-400" />
                {prob.commit}
              </span>
            )}
            {prob.author && (
              <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5">
                <UserRound className="size-3.5 text-sky-400" />
                {prob.author}
                {prob.author_type ? ` (${prob.author_type})` : ""}
              </span>
            )}
            {prob.evidence_ids.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-200">
                <ShieldCheck className="size-3.5" />
                {prob.evidence_ids.length} evidence IDs: {prob.evidence_ids.slice(0, 4).join(", ")}
                {prob.evidence_ids.length > 4 ? ` +${prob.evidence_ids.length - 4}` : ""}
              </span>
            )}
          </div>

          {prob.ruled_out.length > 0 && (
            <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-2.5 text-xs text-zinc-400">
              <span className="font-medium text-zinc-300">Ruled out: </span>
              {prob.ruled_out.slice(0, 2).map((r) => `${r.alternative} (${r.reason})`).join(" · ")}
            </div>
          )}

          {prob.question && (
            <div className="rounded-xl border border-sky-400/25 bg-sky-500/[0.07] px-3 py-2 text-xs text-sky-100">
              <b>Operator check:</b> {prob.question}
            </div>
          )}

          {diag.outcome.operator_correction_reused?.reused && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
              <Wrench className="size-3.5 shrink-0 text-amber-300" />
              <span>
                <b>Operator correction feedback reused</b> from {diag.outcome.operator_correction_reused.from_incident} (
                {diag.outcome.operator_correction_reused.by}): intent set to{" "}
                <code className="font-mono">{diag.outcome.operator_correction_reused.intent_reading}</code>.
              </span>
            </div>
          )}
        </div>

        {/* New Mandatory Analysis Layer: Blast Radius & Severity Assessment (R3) */}
        <div className="space-y-3 rounded-2xl border border-cyan-400/30 bg-cyan-950/20 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-cyan-200">
              <Radar className="size-3.5 text-cyan-400" />
              BLAST RADIUS &amp; SEVERITY (R3)
            </span>
            <span className="rounded-full bg-cyan-400/15 px-2 py-0.5 text-[10px] font-medium text-cyan-200 ring-1 ring-cyan-400/30">
              Mandatory Pre-LLM Layer
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-xl border border-white/[0.07] bg-black/30 p-2.5">
              <div className="text-zinc-400">User-visible error</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-white">
                {blast.user_visible_error_rate !== null ? pct(blast.user_visible_error_rate) : "n/a"}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/30 p-2.5">
              <div className="text-zinc-400">Internal attempt error</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-white">
                {blast.internal_error_rate !== null ? pct(blast.internal_error_rate) : "n/a"}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/30 p-2.5">
              <div className="text-zinc-400">Affected routes</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-white">
                {blast.routes.length} ({blast.scope})
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-black/30 p-2.5">
              <div className="text-zinc-400">Retry amplification</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-white">
                {blast.retry_amplification ? `${blast.retry_amplification.toFixed(2)}x` : "1.00x"}
                {blast.load_amplification ? ` (${blast.load_amplification.toFixed(2)}x load)` : ""}
              </div>
            </div>
          </div>

          {blast.call_path.length > 0 && (
            <div className="rounded-xl border border-white/[0.07] bg-black/25 px-3 py-2 text-xs">
              <span className="text-zinc-400">Call path: </span>
              <span className="font-mono text-cyan-100">{blast.call_path.join(" → ")}</span>
            </div>
          )}

          <div className="rounded-xl border border-white/[0.07] bg-black/25 px-3 py-2 text-xs text-zinc-300">
            <b className="text-white">Action required:</b> {notif.action_required}
          </div>
        </div>
      </div>

      {/* Live Tier 2 Intelligent Diagnosis Architecture Pipeline */}
      {showPipeline && (
        <div className="space-y-3 rounded-2xl border border-white/10 bg-black/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cpu className="size-4 text-emerald-400" />
              <span className="text-xs font-semibold tracking-wide text-zinc-200">
                TIER 2: INTELLIGENT DIAGNOSIS ARCHITECTURE (LIVE RUN)
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
              <span>
                Engine: <b className="text-zinc-200">{diag.agent_reasoning.engine}</b>
              </span>
              <span>·</span>
              <span>
                Mode:{" "}
                <b className={diag.agent_reasoning.fallback_used ? "text-sky-300" : "text-emerald-300"}>
                  {diag.agent_reasoning.fallback_used
                    ? "Deterministic Rules Fallback"
                    : diag.agent_reasoning.model || diag.agent_reasoning.adapter}
                </b>
              </span>
              {diag.input_guardrails.injection_flags_count > 0 && (
                <>
                  <span>·</span>
                  <span className="font-medium text-rose-300">
                    {diag.input_guardrails.injection_flags_count} prompt injection(s) blocked
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {diag.stages.map((stage, i) => {
              const Icon = STAGE_ICON[stage.id] ?? Activity;
              const st = STAGE_TONE[stage.status];
              const isSelected = activeStage === stage.id;
              const isHighlight = stage.id === "blast_radius_severity" || stage.id === "input_guardrails";
              const stepTag = stage.id === "telemetry_ingestion" ? "1A" : stage.id === "change_events_processor" ? "1B" : String(i);
              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={() => setActiveStage(isSelected ? null : stage.id)}
                  className={`flex flex-col justify-between rounded-xl border p-2.5 text-left transition-all ${st.border} ${
                    isSelected ? "ring-2 ring-cyan-400/70" : "hover:border-white/25"
                  } ${isHighlight ? "shadow-[0_0_20px_-8px_rgb(34_211_238/0.45)]" : ""}`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-400">
                        <span className={`size-1.5 rounded-full ${st.dot}`} />
                        T2.{stepTag}
                      </span>
                      <Icon className="size-3.5 text-zinc-300" />
                    </div>
                    <div className="text-xs font-semibold leading-snug text-white">{stage.label}</div>
                    <span className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${st.badge}`}>
                      {stage.badge}
                    </span>
                  </div>
                  <div className="mt-2 line-clamp-2 text-[11px] leading-snug text-zinc-300">{stage.summary}</div>
                </button>
              );
            })}
          </div>

          {/* Selected Stage Detail Drawer */}
          {activeStage && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2.5 text-xs text-zinc-300">
              <div className="space-y-1">
                <div className="font-semibold text-white">
                  {diag.stages.find((s) => s.id === activeStage)?.label}
                </div>
                <div>{diag.stages.find((s) => s.id === activeStage)?.summary}</div>
                {activeStage === "change_events_processor" && diag.change_events_processor && (
                  <div className="text-emerald-200">
                    Ingested outside OpenTelemetry (via_otel=false) → passed directly to Correlation Engine. Sources:{" "}
                    {diag.change_events_processor.sources.join(", ")}
                    {diag.change_events_processor.git_commits.length > 0
                      ? ` · Git commits: ${diag.change_events_processor.git_commits.join(", ")}`
                      : ""}
                  </div>
                )}
                {activeStage === "input_guardrails" && diag.input_guardrails.flags.length > 0 && (
                  <div className="text-rose-200">
                    Flagged records: {diag.input_guardrails.flags.map((f) => `${f.record}.${f.field}`).join(", ")}
                  </div>
                )}
                {activeStage === "bounded_agent" && diag.agent_reasoning.fallback_used && (
                  <div className="flex items-center gap-1.5 text-sky-200">
                    <RefreshCw className="size-3" />
                    Fallback reason: {diag.agent_reasoning.fallback_reason}
                  </div>
                )}
                {activeStage === "blast_radius_severity" && blast.severity_reason && (
                  <div className="text-cyan-200">Severity basis: {blast.severity_reason}</div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {activeStage === "sli_burn" && (
                  <Button size="sm" variant="outline" onClick={() => onJump("observe")}>
                    Open Observe (R1)
                  </Button>
                )}
                {(activeStage === "correlation" || activeStage === "output_guardrails") && (
                  <Button size="sm" variant="outline" onClick={() => onJump("attribute")}>
                    Open Attribution
                  </Button>
                )}
                {(activeStage === "bounded_agent" || activeStage === "input_guardrails") && (
                  <Button size="sm" variant="outline" onClick={() => onJump("history")}>
                    View Audit Trail
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
