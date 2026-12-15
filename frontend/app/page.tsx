"use client";
// The incident console. Left: the incident queue and "Simulate an incident". Right: the selected incident, led by the
// four answers (burning, broken, to do, handled) and the one decision that needs the operator, then the stage cards
// as evidence. Polls every 2 s, so either API instance can serve it. The selected incident is kept in ?incident=.

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowDown, Bell, BellOff, Flame, PanelLeftClose, PanelLeftOpen, Play, Power, ShieldAlert, Sparkles, X } from "lucide-react";
import { CommandPalette, type Command, playChime, useNow } from "@/components/incident/extras";
import { AppHeader } from "@/components/app-header";
import { ConfirmButton } from "@/components/confirm-button";
import { Hint } from "@/components/hint";
import { CardBoundary } from "@/components/incident/card-boundary";
import { ActionPanel, SummaryTiles } from "@/components/incident/action-panel";
import { Tier2DiagnosisPanel } from "@/components/incident/tier2-diagnosis-panel";
import { CandidatesCard } from "@/components/incident/candidates-card";
import { PrecedentsCard } from "@/components/incident/precedents-card";
import { ControlsCard, RemediationCard } from "@/components/incident/controls-card";
import { AgentCard, AttributeCard, DecideCard, HistoryCard, ObserveCard, VerifyCard } from "@/components/incident/cards";
import { ScenarioDialog, SimulateButton } from "@/components/incident/scenario-dialog";
import { Slo72Card } from "@/components/incident/slo72-card";
import { BurnLadder, ladderOf } from "@/components/incident/visuals";
import { DecisionStrip, PostmortemButton } from "@/components/incident/story";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { useSession } from "@/lib/session";
import type { Action, Incident, IncidentRow } from "@/lib/incident";
import { ACTORS, AUTONOMY_LABEL, explainError, NEEDS_HUMAN, REASONING_LABEL, ROLE_LABEL, ROLES, severityChip, STATUS_LABEL, statusTone } from "@/lib/ui";

type Status = { instance: string; state_store: boolean; autonomy_level: string; kill_switch: boolean; reasoning_adapter: string; llm_key_configured: boolean; incidents_open: number };

// The sidebar's open/closed choice is a per-browser convenience; storage can be blocked, so every access is guarded.
const SIDEBAR_KEY = "cb_sidebar_collapsed";
function savedCollapsed(): boolean {
  try { return window.localStorage.getItem(SIDEBAR_KEY) === "1"; } catch { return false; }
}
function saveCollapsed(v: boolean) {
  try { window.localStorage.setItem(SIDEBAR_KEY, v ? "1" : "0"); } catch { /* storage blocked: keep the choice for this visit only */ }
}

function initialIncident(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("incident");
}

export default function Home() {
  // "Acting as" starts from the signed-in demo account; picking another role in the header overrides it for this tab.
  const session = useSession();
  const router = useRouter();
  const [pickedRole, setRole] = useState<string | null>(null);
  const role = pickedRole ?? session?.role ?? "sre";
  const [status, setStatus] = useState<Status | null>(null);
  const [rows, setRows] = useState<IncidentRow[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [inc, setInc] = useState<Incident | null>(null);
  const [missing, setMissing] = useState(false);
  const [scenarios, setScenarios] = useState<{ id: string; title: string }[]>([]);
  const [part2, setPart2] = useState<{ id: string; title: string; variant: boolean }[]>([]);
  const [reading, setReading] = useState("corrected");
  const [commitMessage, setCommitMessage] = useState("");
  const [logMessage, setLogMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [filter, setFilter] = useState<"mine" | "all">("all");
  const [collapsed, setCollapsed] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [present, setPresent] = useState(false);
  const [sound, setSound] = useState(false);
  const now = useNow();
  // Incident ids already seen, so the chime only plays for a SEV-1 that is new since the page loaded.
  const seen = useRef<Set<string> | null>(null);
  const who = { actor: ACTORS[role], role };

  const select = useCallback((id: string | null) => {
    setSelected(id); setMissing(false);
    if (id === null) setInc(null);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("incident", id); else url.searchParams.delete("incident");
    window.history.replaceState(null, "", url);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([api<Status>("/status"), api<{ incidents: IncidentRow[] }>("/incidents")]);
      setStatus(s); setRows(list.incidents); setOffline(false); setUpdatedAt(Date.now());
      if (selected) {
        if (list.incidents.some((r) => r.id === selected)) setInc(await api<Incident>(`/incidents/${selected}`));
        else { setInc(null); setMissing(true); }
      }
    } catch {
      setOffline(true);
    }
  }, [selected]);

  useEffect(() => {
    api<{ scenarios: { id: string; title: string }[]; part2: { id: string; title: string; variant: boolean }[] }>("/scenarios")
      .then((d) => { setScenarios(d.scenarios); setPart2(d.part2 ?? []); })
      .catch(() => setOffline(true));
    // The URL is read after mount (not during render) so the server HTML and the first client render match.
    const fromUrl = setTimeout(() => { setSelected(initialIncident()); setCollapsed(savedCollapsed()); }, 0);
    return () => clearTimeout(fromUrl);
  }, []);
  // After each poll: chime once for a SEV-1 that was not in the previous list (only when the chime is on).
  useEffect(() => {
    if (!rows) return;
    const fresh = seen.current ? rows.filter((r) => !seen.current!.has(r.id) && r.severity === "SEV-1") : [];
    seen.current = new Set(rows.map((r) => r.id));
    if (fresh.length && sound) { playChime(); toast.warning(`New SEV-1: ${fresh[0].title}`, { description: fresh[0].id }); }
  }, [rows, sound]);
  const toggleSidebar = () => setCollapsed((c) => { saveCollapsed(!c); return !c; });
  // Ctrl+K (or Cmd+K) opens the command palette from anywhere on the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const t = setInterval(refresh, 2000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [refresh]);

  async function act(fn: () => Promise<unknown>, ok?: string, doing?: string) {
    setBusy(true); setWorking(doing ?? "Working…");
    try {
      const r = await fn();
      if (ok) toast.success(ok, { action: { label: "View in history", onClick: () => document.getElementById("history")?.scrollIntoView({ behavior: "smooth", block: "start" }) } });
      await refresh();
      return r;
    } catch (e) {
      const { text, code } = explainError(e);
      toast.error(text, { description: code, duration: 9000 });
    } finally {
      setBusy(false); setWorking(null);
    }
  }

  const run = (id: string) => act(async () => {
    const r = await api<Incident>(`/scenarios/${id}/run`, { body: { reading, commit_message: commitMessage || null, log_message: logMessage || null, actor: who.actor } });
    select(r.id); setInc(r);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, `Scenario ${id} replayed`, `Starting scenario ${id}: measuring the errors and finding the cause${status?.reasoning_adapter === "llm" || (status?.reasoning_adapter === "auto" && status?.llm_key_configured) ? ", then asking the Gemini model (usually 10–25 s)" : ""}…`);
  const setConfig = (key: string, value: unknown, ok?: string) => act(() => api("/config", { body: { ...who, key, value } }), ok ?? `${key} set to ${value}`);
  const decide = (d: string, rationale: string, correction?: Record<string, string>) =>
    act(() => api(`/incidents/${inc!.id}/attribution`, { body: { ...who, decision: d, rationale, correction: correction ?? null } }),
      d === "confirm" ? "Cause confirmed" : d === "decline" ? "Cause declined" : "Correction recorded");
  const approve = (a: Action, decision: string, rationale: string, editedSet?: Record<string, string>) =>
    act(() => api(`/incidents/${inc!.id}/approvals`, {
      body: { ...who, action_id: a.id, decision, rationale, edited_args: editedSet ? { set: editedSet } : null },
    }), `${decision === "approve" ? "Approved" : "Rejected"}${editedSet ? " with the edited values" : ""}`);
  const execute = (a: Action, key: string, twice: boolean) => act(async () => {
    const body = { ...who, action_id: a.id, idempotency_key: key };
    const r1 = await api<{ replayed: boolean }>(`/incidents/${inc!.id}/actions`, { body });
    if (twice) {
      const r2 = await api<{ replayed: boolean }>(`/incidents/${inc!.id}/actions`, { body });
      toast.success("Sent twice with one key: applied once, replay recorded", { description: `first replayed=${r1.replayed}, second replayed=${r2.replayed}` });
    }
  }, twice ? undefined : "Fix executed. Next: run the verification.", "Applying the fix…");
  const verify = () => act(() => api(`/incidents/${inc!.id}/verification`, { body: who }), "Verification recorded");
  const close = (note: string) => act(() => api(`/incidents/${inc!.id}/closure`, { body: { ...who, note } }), "Incident closed");
  const command = (path: string, body: Record<string, unknown>, ok: string) =>
    act(() => api(`/incidents/${inc!.id}/${path}`, { body: { ...who, ...body } }), ok);
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  const killOn = !!status?.kill_switch;
  const focus = inc ? FOCUS[inc.status] : undefined;
  const sorted = [...(rows ?? [])].sort((a, b) => Number(a.status === "RESOLVED") - Number(b.status === "RESOLVED") || b.id.localeCompare(a.id));
  const openCount = (rows ?? []).filter((r) => r.status !== "RESOLVED").length;
  const needsYouCount = sorted.filter((r) => NEEDS_HUMAN.has(r.status)).length;
  // The selected incident stays in the list even when the filter would hide it.
  const shown = filter === "all" ? sorted : sorted.filter((r) => NEEDS_HUMAN.has(r.status) || r.id === selected);
  const railed = collapsed || present;
  const ago = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 1000)) : null;
  const commands: Command[] = [
    { id: "act-sim", group: "Actions", label: "Simulate an incident…", hint: "dialog", run: () => setSimOpen(true) },
    { id: "act-sidebar", group: "Actions", label: collapsed ? "Open the sidebar" : "Hide the sidebar", run: toggleSidebar },
    { id: "act-present", group: "Actions", label: present ? "Leave Present mode" : "Start Present mode", run: () => setPresent(!present) },
    { id: "act-sound", group: "Actions", label: sound ? "Turn the SEV-1 chime off" : "Turn the SEV-1 chime on", run: () => setSound(!sound) },
    ...sorted.map((r) => ({ id: `inc-${r.id}`, group: "Incidents", label: `${r.id} · ${r.scenario} · ${r.title}`, hint: `${r.severity} · ${STATUS_LABEL[r.status] ?? r.status}`, run: () => select(r.id) })),
    ...[...scenarios, ...part2].map((s) => ({ id: `sim-${s.id}`, group: "Replay a scenario", label: `${s.id} · ${s.title}`, run: () => run(s.id) })),
    ...([["Observability", "/observability"], ["Proof", "/proof"], ["Guardrails", "/guardrails"]] as const).map(([l, h]) => ({ id: `go-${h}`, group: "Go to", label: l, hint: h, run: () => router.push(h) })),
  ];
  // Present mode walks the hero flow one card at a time.
  const tour = ["next-decision", "observe", "attribute", "decide", "verify", "history"];
  const nextCard = () => {
    const at = tour.findIndex((id) => (document.getElementById(id)?.getBoundingClientRect().top ?? 0) > 80);
    jump(tour[at === -1 ? 0 : at]);
  };
  const section = (id: string, children: React.ReactNode) => (
    <div id={id} className={`scroll-mt-16 rounded-xl ${focus === id ? "ring-2 ring-amber-400 ring-offset-2" : ""}`}>{children}</div>
  );

  return (
    <div className="mx-auto w-full max-w-[1400px] p-4">
      <AppHeader subtitle="Incident commander for Kolapata Pay: the AI investigates, a human decides"
        status={<span className="flex items-center gap-2">
          <span className="flex items-center"><span key={updatedAt} className={`mr-1.5 inline-block size-2 rounded-full ${offline ? "bg-red-500" : "animate-[ping_0.6s_ease-out_1] bg-emerald-500"}`} />
            {offline ? "Backend unreachable: showing last data" : <>Live<span className="text-muted-foreground ml-1">{ago !== null ? `· updated ${ago}s ago` : ""}</span></>}</span>
          <button type="button" onClick={() => setSound(!sound)} aria-pressed={sound} aria-label={sound ? "Chime for new SEV-1 is on" : "Chime for new SEV-1 is off"} title={sound ? "Chime on for new SEV-1" : "Chime off"}
            className={`grid size-8 place-items-center rounded-md border ${sound ? "border-brand/50 text-brand-soft" : "text-muted-foreground"}`}>{sound ? <Bell className="size-3.5" /> : <BellOff className="size-3.5" />}</button>
        </span>}>
        {!present && <div className="flex flex-wrap items-end gap-3 rounded-lg border px-3 py-1.5" role="group" aria-label="Operating mode">
          <Control label="Acting as">
            <select className="mt-0.5 cursor-pointer rounded-md border border-input bg-secondary px-1.5 py-1 text-sm transition-colors hover:border-brand/50 hover:bg-accent focus-visible:border-brand focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50" value={role} onChange={(e) => setRole(e.target.value)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
          </Control>
          <Control label={<>AI may <Hint term="autonomy" /></>}>
            <select className="mt-0.5 cursor-pointer rounded-md border border-input bg-secondary px-1.5 py-1 text-sm transition-colors hover:border-brand/50 hover:bg-accent focus-visible:border-brand focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50" disabled={killOn} value={killOn ? "L0" : status?.autonomy_level ?? "L1"} onChange={(e) => setConfig("autonomy_level", e.target.value, `AI may now: ${AUTONOMY_LABEL[e.target.value]}`)}>
              {Object.entries(AUTONOMY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Control>
          <Control label="AI reasoning">
            <select className="mt-0.5 cursor-pointer rounded-md border border-input bg-secondary px-1.5 py-1 text-sm transition-colors hover:border-brand/50 hover:bg-accent focus-visible:border-brand focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50" value={status?.reasoning_adapter ?? "rules"} onChange={(e) => setConfig("reasoning_adapter", e.target.value, `AI reasoning: ${REASONING_LABEL[e.target.value]}`)}>
              {Object.entries(REASONING_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Control>
          <ConfirmButton variant={killOn ? "destructive" : "outline"} disabled={busy}
            label={<><Power className="size-3.5" />{killOn ? "Kill switch ON" : "Kill switch"}</>}
            title={killOn ? "Turn the kill switch off?" : "Stop the AI now?"}
            description={killOn
              ? <>The AI goes back to the autonomy level set under &quot;AI may&quot;. Nothing runs without the usual safety checks.</>
              : <>Every incident drops to L0: the AI only watches. Queued automatic actions are not applied; they escalate to a human instead.</>}
            confirmLabel={killOn ? "Turn off" : "Stop the AI"}
            onConfirm={() => setConfig("kill_switch", !killOn, killOn ? "Kill switch off" : "Kill switch on: the AI only watches")} />
        </div>}
        {status && !status.llm_key_configured && status.reasoning_adapter === "llm" && <span className="text-xs text-amber-700">No AI key: AI unavailable</span>}
      </AppHeader>

      {killOn && (
        <div role="alert" className="mb-3 flex items-center gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
          <Power className="size-4" /><b>AI paused.</b> The kill switch is on: the AI only watches and every action needs a human. Turn it off in the header.
        </div>
      )}
      {working && (
        <div className="sticky top-2 z-40 mb-3 flex items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 p-2 text-sm shadow-sm">
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-sky-600 border-t-transparent" />{working}
        </div>
      )}

      <div className={`grid gap-4 transition-[grid-template-columns] duration-300 ease-out ${railed ? "lg:grid-cols-[64px_1fr]" : "lg:grid-cols-[290px_1fr]"}`}>
        {/* Sidebar: one full-height panel pinned on the left; the list scrolls inside it. Collapses to an icon rail. */}
        <aside aria-label="Incident queue"
          className={`flex flex-col overflow-hidden border bg-linear-to-b from-[#121315] to-[#0c0d0f] lg:sticky lg:top-4 lg:self-start ${railed ? "w-fit rounded-2xl" : "rounded-3xl lg:h-[calc(100dvh-2rem)]"}`}>
          {railed ? (
            // Collapsed: only the two controls, like a chat app's closed sidebar.
            <div className="flex items-center gap-2 p-2 lg:flex-col">
              <RailButton label="Open the sidebar" onClick={toggleSidebar}><PanelLeftOpen className="size-[18px]" /></RailButton>
              <RailButton label="Simulate an incident" onClick={() => setSimOpen(true)} disabled={busy} primary><Play className="size-4" /></RailButton>
            </div>
          ) : (<>
          <div className="space-y-3 border-b border-white/[0.06] p-3">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1"><SimulateButton disabled={busy} onClick={() => setSimOpen(true)} /></div>
              <RailButton label="Hide the sidebar" onClick={toggleSidebar}><PanelLeftClose className="size-[18px]" /></RailButton>
            </div>
            <div className="flex items-center justify-between px-1">
              <h2 className="text-[13px] font-semibold tracking-wide text-zinc-300">Incidents</h2>
              {rows && <span className="text-muted-foreground font-mono text-[11px]">{openCount} open · {rows.length} total</span>}
            </div>
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-white/[0.04] p-1 text-xs" role="group" aria-label="Filter the queue">
              {([["mine", `Needs you · ${needsYouCount}`], ["all", "All"]] as const).map(([k, label]) => (
                <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}
                  className={`min-h-8 rounded-lg transition-colors ${filter === k ? "bg-[#1f2124] font-medium text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.06)]" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
              ))}
            </div>
          </div>
          {rows === null && !offline && <div className="space-y-1 p-3"><Skeleton className="h-10" /><Skeleton className="h-10" /></div>}
          {rows?.length === 0 && <div className="text-muted-foreground p-4 text-xs">No incidents yet. Click <b>Simulate an incident</b> to replay one.</div>}
          {rows && rows.length > 0 && shown.length === 0 && <div className="text-muted-foreground p-4 text-xs">Nothing needs you right now.</div>}
          <ul className="max-h-[40vh] flex-1 overflow-y-auto py-1.5 lg:max-h-none">
            {shown.map((r) => {
              const tone = statusTone(r.status);
              const active = selected === r.id;
              return (
                <li key={r.id}>
                  <button onClick={() => select(r.id)} aria-current={active ? "true" : undefined}
                    className={`relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${active ? "bg-brand/10" : "hover:bg-white/[0.04]"}`}>
                    <span className={`absolute inset-y-1.5 left-0 w-[3px] rounded-r-full ${active ? "bg-brand" : SEV_STRIP[r.severity] ?? "bg-zinc-600"} ${active ? "" : "opacity-70"}`} aria-hidden />
                    <span className={`grid size-7 shrink-0 place-items-center rounded-lg font-mono text-[12px] font-bold ${active ? "bg-brand text-[#022c1e]" : "bg-white/[0.06]"}`}>{r.scenario}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className={`min-w-0 flex-1 truncate text-sm ${active ? "font-semibold text-white" : "font-medium"}`} title={r.title}>{r.title}</span>
                        <span className={`shrink-0 rounded border px-1 py-px font-mono text-[10px] font-semibold ${severityChip(r.severity)}`}>{/* A brand-new incident has no severity until it is measured (null for a moment). */}{r.severity ? r.severity.replace("SEV-", "S") : "…"}</span>
                      </span>
                      <span className="flex items-center gap-1.5 text-[12px]">
                        <span className={`inline-block size-1.5 rounded-full ${tone.dot}`} aria-hidden />
                        <span className={`truncate ${NEEDS_HUMAN.has(r.status) ? "text-zinc-300" : "text-muted-foreground"}`}>{STATUS_LABEL[r.status] ?? r.status}</span>
                        <span className="text-muted-foreground ml-auto shrink-0 font-mono text-[10px]">{r.id.replace("INC-", "#")}</span>
                      </span>
                      <MiniLifecycle status={r.status} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          </>)}
        </aside>

        <main className={`min-w-0 space-y-4 ${selected ? "order-first lg:order-none" : ""} ${present ? "text-[17px] [&_h2]:text-[1.15em]" : ""}`}>
          {!inc && missing && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm">Incident {selected} is not in this database (it may have been reset). Pick one from the queue or simulate a new one.</div>
          )}
          {!inc && selected && !missing && <div className="space-y-3"><Skeleton className="h-28" /><Skeleton className="h-40" /></div>}
          {!inc && !selected && (
            <EmptyState busy={busy} run={run} onMore={() => setSimOpen(true)} hasRows={(rows?.length ?? 0) > 0} />
          )}
          {inc && (
            <>
              <section className="space-y-5 rounded-3xl border bg-linear-to-b from-[#141518] to-[#0f1012] p-5 shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className={`text-2xl font-semibold tracking-tight ${TITLE_GLOW[inc.severity] ?? ""}`}>{inc.title}</h2>
                  <span className={`rounded border px-1.5 py-0.5 text-xs font-semibold ${severityChip(inc.severity)}`} title={inc.severity_reason}>{inc.severity}</span><Hint term="severity" />
                  <span className={`rounded border px-1.5 py-0.5 text-xs font-medium ${statusTone(inc.status).chip}`}>{STATUS_LABEL[inc.status] ?? inc.status}</span>
                  {inc.edits.map((e) => <span key={e} className="rounded border bg-slate-50 px-1.5 py-0.5 text-xs">{e}</span>)}
                  <span className="text-muted-foreground ml-auto text-xs">{inc.id} · scenario {inc.scenario}</span>
                  <PostmortemButton inc={inc} />
                </div>
                <Progress status={inc.status} onJump={jump} />
                <div className="rounded-2xl border border-white/[0.07] bg-black/20 p-3"><DecisionStrip inc={inc} /></div>
                <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                  <SummaryTiles inc={inc} />
                  <BurnHero key={inc.id} inc={inc} />
                </div>
              </section>
              <CardBoundary key={`${inc.id}-tier2`} name="Tier 2 Diagnosis & Engineer Notification">
                <Tier2DiagnosisPanel inc={inc} onJump={jump} />
              </CardBoundary>
              <div id="next-decision" className="scroll-mt-16">
                <CardBoundary key={`${inc.id}-panel`} name="Next decision">
                  <ActionPanel key={`${inc.id}-${inc.status}`} inc={inc} busy={busy} actingAs={`${ROLE_LABEL[role]} (${ACTORS[role]})`}
                    onDecision={(d, r) => decide(d, r)} onApprove={(a, d, r) => approve(a, d, r)} onExecute={execute} onVerify={verify} onClose={close} onJump={jump} />
                </CardBoundary>
              </div>
              {section("observe", (
                <CardBoundary key={`${inc.id}-observe`} name="Observe">
                  {inc.observe.advanced ? (
                    <Slo72Card key={`${inc.id}-obs`} inc={{ observe: { objective: inc.observe.objective, advanced: inc.observe.advanced } }} onObjective={(v) => setConfig("objective", v, `Objective set to ${(v * 100).toFixed(2)}%`)} />
                  ) : (
                    <ObserveCard key={`${inc.id}-obs`} inc={inc} onObjective={(v) => setConfig("objective", v, `Objective set to ${(v * 100).toFixed(2)}%`)} />
                  )}
                </CardBoundary>
              ))}
              {section("attribute", <CardBoundary key={`${inc.id}-AttributeCard`} name="Attribute"><AttributeCard inc={inc} busy={busy} onDecision={decide} /></CardBoundary>)}
              <CardBoundary key={`${inc.id}-CandidatesCard`} name="Candidates"><CandidatesCard inc={inc} /></CardBoundary>
              <CardBoundary key={`${inc.id}-PrecedentsCard`} name="Similar past incidents">
                <PrecedentsCard inc={inc} busy={busy} onAccept={(reading, rationale) => decide("correct", rationale, { intent_reading: reading })} />
              </CardBoundary>
              {section("decide", <CardBoundary key={`${inc.id}-DecideCard`} name="Decide"><DecideCard inc={inc} busy={busy} onApprove={approve} onExecute={execute} /></CardBoundary>)}
              <CardBoundary key={`${inc.id}-RemediationCard`} name="Remediation"><RemediationCard inc={inc} /></CardBoundary>
              {section("verify", <CardBoundary key={`${inc.id}-VerifyCard`} name="Verify"><VerifyCard inc={inc} busy={busy} onVerify={verify} onClose={close} /></CardBoundary>)}
              {section("controls", <CardBoundary key={`${inc.id}-ControlsCard`} name="Human controls"><ControlsCard key={`${inc.id}-controls`} inc={inc} onCommand={command} /></CardBoundary>)}
              <CardBoundary key={`${inc.id}-AgentCard`} name="Agent"><AgentCard inc={inc} /></CardBoundary>
              {section("history", <CardBoundary key={`${inc.id}-HistoryCard`} name="History"><HistoryCard inc={inc} /></CardBoundary>)}
            </>
          )}
        </main>
      </div>

      {present && (
        <div className="fixed right-6 bottom-6 z-50 flex items-center gap-2 rounded-full border border-brand/40 bg-[#0f1012]/90 p-1.5 shadow-[0_10px_40px_-10px_rgb(16_185_129/0.6)] backdrop-blur">
          <button type="button" onClick={nextCard} disabled={!inc} className="flex min-h-11 items-center gap-2 rounded-full bg-brand px-5 font-medium text-[#022c1e] disabled:opacity-50"><ArrowDown className="size-4" />Next card</button>
          <button type="button" onClick={() => setPresent(false)} aria-label="Leave Present mode" className="grid size-11 place-items-center rounded-full text-zinc-300 hover:bg-white/10"><X className="size-4" /></button>
        </div>
      )}
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />

      <ScenarioDialog open={simOpen} onOpenChange={setSimOpen} busy={busy} run={run} scenarios={scenarios} part2={part2}
        reading={reading} setReading={setReading} commitMessage={commitMessage} setCommitMessage={setCommitMessage} logMessage={logMessage} setLogMessage={setLogMessage} />
    </div>
  );
}

/** Square icon button used by the sidebar toggle and the collapsed rail. */
function RailButton({ label, onClick, disabled, primary, children }: { label: string; onClick: () => void; disabled?: boolean; primary?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-label={label} title={label}
      className={`grid size-11 shrink-0 place-items-center rounded-xl transition-colors disabled:opacity-50 ${primary ? "bg-zinc-100 text-[#0b0b0c] hover:bg-white" : "text-zinc-400 hover:bg-white/[0.08] hover:text-white"}`}>
      {children}
    </button>
  );
}

/** Soft glow behind the incident title, by severity. */
const TITLE_GLOW: Record<string, string> = {
  "SEV-1": "[text-shadow:0_0_28px_rgb(242_84_27/0.55)]",
  "SEV-2": "[text-shadow:0_0_24px_rgb(251_146_60/0.45)]",
  "SEV-3": "[text-shadow:0_0_24px_rgb(250_204_21/0.35)]",
};

/** Five tiny segments under a queue row: how far the incident is through Observe → Closed. */
function MiniLifecycle({ status }: { status: string }) {
  const at = STEP_OF[status] ?? 0;
  const done = status === "RESOLVED";
  const stuck = status === "ESCALATED";
  return (
    <span className="mt-1.5 flex gap-0.5" role="img" aria-label={`stage ${Math.min(at + 1, 5)} of 5`}>
      {STEPS.map((s, i) => (
        <span key={s.label} className={`h-1 flex-1 rounded-full ${i < at || done ? "bg-brand/70" : i === at ? (stuck ? "bg-red-500" : "bg-amber-400") : "bg-white/[0.07]"}`} />
      ))}
    </span>
  );
}

/** Colour strip on the left of each queue row, by severity. */
const SEV_STRIP: Record<string, string> = { "SEV-1": "bg-[#f2541b]", "SEV-2": "bg-orange-400", "SEV-3": "bg-amber-300", "SEV-4": "bg-zinc-500" };

/** The burn ladder as a picture. It turns ember orange when a tier pages on-call, so the urgent case is obvious at a glance. */
function BurnHero({ inc }: { inc: Incident }) {
  // What-if: the operator drags a different objective; every burn is rescaled in the browser (no backend call).
  // burn = error rate ÷ allowed error rate, allowed = 1 − objective, so a new objective multiplies each burn by
  // (1 − real objective) ÷ (1 − what-if objective). At the real objective the platform's own tiers are shown unchanged.
  const realPct = Math.round(inc.observe.objective * 10000) / 100;
  const [whatIf, setWhatIf] = useState(realPct);
  const isReal = Math.abs(whatIf - realPct) < 0.001;
  const allowedReal = 1 - realPct / 100;
  const allowedNew = 1 - whatIf / 100;
  const k = allowedReal / allowedNew;
  const base = ladderOf(inc.observe);
  const tiers = isReal ? base : base.map((t) => {
    const long = t.long === null ? null : t.long * k;
    const short = t.short === null ? null : t.short * k;
    return { ...t, long, short, firing: long !== null && short !== null && long >= t.factor && short >= t.factor };
  });
  const t1 = tiers[0];
  const firing = tiers.filter((t) => t.firing);
  const page = firing.some((t) => t.action === "page");
  const verdict = page ? "Paging on-call" : firing.length ? "Ticket raised" : "Quiet: no tier fired";
  // Same see-through watercolour glass as the start card: warm washes when a tier pages, calm teal when quiet.
  const washes = page
    ? ["bg-[#c2410c]/45", "bg-[#f59e0b]/25", "bg-[#7f1d1d]/40"]
    : firing.length ? ["bg-[#b45309]/30", "bg-[#0f766e]/25", "bg-[#a16207]/20"] : ["bg-[#0f766e]/30", "bg-[#065f46]/30", "bg-[#c2410c]/15"];
  return (
    <section aria-label="Burn rate by alert tier"
      className="relative min-w-0 overflow-hidden rounded-3xl border border-white/10 bg-white/[0.03] p-4 text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.08)] backdrop-blur-md">
      <span className="pointer-events-none absolute inset-0" aria-hidden>
        <span className={`absolute -top-16 -left-12 h-64 w-80 animate-[wash_15s_ease-in-out_infinite_alternate] rounded-[45%_55%_60%_40%] blur-3xl mix-blend-screen ${washes[0]}`} />
        <span className={`absolute top-1/3 left-1/3 h-48 w-72 animate-[wash_19s_ease-in-out_infinite_alternate-reverse] rounded-[60%_40%_45%_55%] blur-3xl mix-blend-screen ${washes[1]}`} />
        <span className={`absolute -right-14 -bottom-20 h-64 w-80 animate-[wash_17s_ease-in-out_infinite_alternate] rounded-[50%_50%_40%_60%] blur-3xl mix-blend-screen ${washes[2]}`} />
      </span>
      <div className="relative mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <div className="text-[13px] text-white/75">Error-budget burn, by alert tier</div>
          <div className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <span className={`size-2.5 rounded-full ${page ? "animate-pulse bg-[#fb923c] shadow-[0_0_12px_#fb923c]" : firing.length ? "bg-amber-400" : "bg-brand"}`} aria-hidden />{verdict}
          </div>
        </div>
        <span className="text-[12px] text-white/65">bars: long and short window · dashed: threshold</span>
      </div>
      <div className="relative"><BurnLadder tiers={tiers} /></div>
      {/* What-if objective slider and the one line of maths behind it. */}
      <div className="relative mt-4 space-y-2 rounded-2xl border border-white/10 bg-black/20 p-3">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor={`whatif-${inc.id}`} className="text-[13px] text-white/80">What if the objective were</label>
          <input id={`whatif-${inc.id}`} type="range" min={99} max={99.99} step={0.01} value={whatIf}
            onChange={(e) => setWhatIf(Number(e.target.value))} className="min-w-32 flex-1 accent-[#10b981]" aria-valuetext={`${whatIf.toFixed(2)} percent`} />
          <span className="font-mono text-sm font-semibold">{whatIf.toFixed(2)}%</span>
          {isReal ? <span className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] text-white/70">real</span>
            : <button type="button" onClick={() => setWhatIf(realPct)} className="min-h-8 rounded-full border border-white/20 px-3 text-[12px] text-white/85 hover:bg-white/10">Reset to {realPct.toFixed(2)}%</button>}
        </div>
        <div className="space-y-0.5 font-mono text-[11.5px] leading-relaxed text-white/75">
          <div>burn = error rate ÷ (1 − objective) · allowed {(allowedReal * 100).toFixed(2)}% → {(allowedNew * 100).toFixed(2)}% · every bar × {k.toFixed(2)}</div>
          {t1 && t1.short !== null && (
            <div>tier 1: short {(base[0].short ?? 0).toFixed(1)}x × {k.toFixed(2)} = <b className="text-white">{t1.short.toFixed(1)}x</b> {t1.short >= t1.factor ? "≥" : "<"} {t1.factor}x → <b className={t1.firing ? "text-[#fdba74]" : "text-emerald-300"}>{t1.firing ? "fires" : "quiet"}</b></div>
          )}
          {!isReal && <div className="text-white/50">what-if only: nothing is changed, and the low-traffic guard is not applied</div>}
        </div>
      </div>
    </section>
  );
}

/** Which stage card holds the control for the decision panel's current question (highlighted with a ring). */
const FOCUS: Record<string, string> = { NEEDS_REVIEW: "attribute", ATTRIBUTED: "attribute", AWAITING_APPROVAL: "decide", PLANNING: "decide", ESCALATED: "decide", VERIFYING: "verify" };
const STEPS = [
  { label: "Observe", id: "observe" }, { label: "Attribute", id: "attribute" }, { label: "Decide", id: "decide" },
  { label: "Verify", id: "verify" }, { label: "Closed", id: "verify" },
];
const STEP_OF: Record<string, number> = {
  DETECTED: 1, ATTRIBUTING: 1, ATTRIBUTED: 1, NEEDS_REVIEW: 1, PLANNING: 2, AWAITING_APPROVAL: 2, ESCALATED: 2, EXECUTING: 3, VERIFYING: 3, RESOLVED: 4,
};

function Progress({ status, onJump }: { status: string; onJump: (id: string) => void }) {
  const at = STEP_OF[status] ?? 0;
  const stuck = status === "ESCALATED";
  const done = status === "RESOLVED";
  return (
    <ol className="flex items-start gap-1 text-xs" aria-label="Incident progress">
      {STEPS.map((s, i) => {
        const current = i === at && !done;
        return (
          <li key={s.label} className="flex flex-1">
            <button onClick={() => onJump(s.id)} className="flex w-full flex-col gap-1 rounded text-left focus-visible:outline-2" aria-current={current ? "step" : undefined}>
              <span className={`h-1.5 w-full rounded-full ${i < at || done ? "bg-brand" : current ? (stuck ? "bg-red-500" : "bg-amber-500") : "bg-slate-200"}`} />
              <span className={current ? "font-semibold" : "text-muted-foreground"}>
                {s.label}{current && <span className={stuck ? "text-red-700" : "text-amber-700"}> · {stuck ? "with a human" : NEEDS_HUMAN.has(status) ? "needs you" : "running"}</span>}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** First screen: one big start card for the hero flow, then three scenarios that each prove one thing. */
function EmptyState({ busy, run, onMore, hasRows }: { busy: boolean; run: (id: string) => void; onMore: () => void; hasRows: boolean }) {
  const next = [
    { id: "K", title: "Two changes at once", proves: "Ranks a flag flip above a ConfigMap edit, with evidence.", icon: Sparkles, tone: "bg-sky-400 text-[#06202e]" },
    { id: "Q", title: "Injected commit message", proves: "Text that tries to steer the AI is flagged and ignored.", icon: ShieldAlert, tone: "bg-[#facc15] text-[#422006]" },
    { id: "R", title: "Faulty model", proves: "Five bad AI outputs, five rejections, handed to a human.", icon: Flame, tone: "bg-rose-400 text-[#2a0510]" },
  ];
  return (
    <section className="space-y-4">
      <button type="button" disabled={busy} onClick={() => run("A")}
        className="group relative w-full overflow-hidden rounded-3xl border border-white/10 bg-white/[0.03] p-7 text-left text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.08),0_30px_60px_-30px_rgb(194_65_12/0.45)] backdrop-blur-md transition-transform hover:-translate-y-0.5 disabled:opacity-60">
        {/* Watercolour washes: soft, see-through blots that bleed into each other and drift slowly. */}
        <span className="pointer-events-none absolute inset-0" aria-hidden>
          <span className="absolute -top-20 -left-10 h-72 w-96 animate-[wash_14s_ease-in-out_infinite_alternate] rounded-[45%_55%_60%_40%] bg-[#c2410c]/35 blur-3xl mix-blend-screen" />
          <span className="absolute top-6 left-1/3 h-56 w-80 animate-[wash_18s_ease-in-out_infinite_alternate-reverse] rounded-[60%_40%_45%_55%] bg-[#f59e0b]/20 blur-3xl mix-blend-screen" />
          <span className="absolute -right-16 -bottom-24 h-72 w-96 animate-[wash_16s_ease-in-out_infinite_alternate] rounded-[50%_50%_40%_60%] bg-[#0f766e]/30 blur-3xl mix-blend-screen" />
          <span className="absolute right-1/4 -top-10 h-40 w-56 rounded-full bg-[#fb923c]/15 blur-2xl transition-transform duration-700 group-hover:scale-125" />
        </span>
        <span className="relative block text-sm text-white/80">{hasRows ? "Pick an incident on the left, or start the demo" : "Start the demo"}</span>
        <span className="relative mt-2 block text-3xl font-semibold tracking-tight sm:text-4xl">Scenario A: connection pool collapsed</span>
        <span className="relative mt-2 block max-w-xl text-white/85">14.20% of payments fail. Watch the platform measure it, find the commit, and hold the fix for your approval.</span>
        <span className="relative mt-6 inline-flex min-h-12 items-center gap-2 rounded-full border border-white/25 bg-white/15 px-6 font-medium text-white backdrop-blur-sm transition-transform hover:bg-white/25 group-hover:translate-x-1"><Play className="size-4" />Replay scenario A</span>
      </button>
      <div className="grid gap-3 md:grid-cols-3">
        {next.map(({ id, title, proves, icon: Icon, tone }) => (
          <button key={id} type="button" disabled={busy} onClick={() => run(id)}
            className="rounded-3xl border border-white/[0.07] bg-linear-to-b from-[#16171a] to-[#101113] p-5 text-left transition-all hover:-translate-y-0.5 hover:border-brand/40 disabled:opacity-60">
            <span className="flex items-center justify-between"><span className={`grid size-10 place-items-center rounded-xl ${tone}`}><Icon className="size-5" /></span><span className="font-mono text-2xl font-bold text-white/20">{id}</span></span>
            <span className="mt-4 block text-lg font-semibold">{title}</span>
            <span className="text-muted-foreground mt-1 block text-sm">{proves}</span>
          </button>
        ))}
      </div>
      <button type="button" onClick={onMore} className="text-muted-foreground hover:text-foreground text-sm underline-offset-4 hover:underline">All 18 scenarios and test inputs →</button>
    </section>
  );
}

function Control({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return <label className="flex flex-col text-[12px] leading-tight"><span className="text-muted-foreground">{label}</span>{children}</label>;
}
