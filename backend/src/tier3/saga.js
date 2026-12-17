// Tier 3 Saga Remediation Engine with reverse compensations (backend/src/tier3/saga.js).
// Steps: Open revert PR in Git -> CI passes -> GitOps sync confirmed.
// If any step fails, compensations run in reverse order and the incident escalates.

export function runGitOpsSaga(action, options = {}) {
  const failAt = options.fail_at || null; // "open_revert_pr" | "ci_passes" | "gitops_sync_confirmed" | null
  const steps = [];
  const compensations = [];
  const completed = [];

  const definitions = [
    {
      step: "open_revert_pr",
      label: "Open revert PR in Git",
      okReason: `opened revert PR for ${action.target} (${action.args?.revert_of || action.id})`,
      failReason: "git push / PR creation rejected by repository protection rule",
      compensate: { step: "close_revert_pr", reason: "closed revert PR and deleted temporary revert branch" },
    },
    {
      step: "ci_passes",
      label: "CI passes",
      okReason: "schema lint, policy checks, and dry-run diff passed",
      failReason: "CI pipeline failed validation checks on revert PR",
      compensate: { step: "revert_pr_closed", reason: "marked failed revert PR closed so it cannot merge" },
    },
    {
      step: "gitops_sync_confirmed",
      label: "GitOps sync confirmed",
      okReason: "Argo CD / Flux reconciled cluster state to match Git commit",
      failReason: "GitOps controller failed to sync within reconcile window",
      compensate: { step: "rollback_git_merge", reason: "reverted merge commit in Git so repository matches cluster" },
    },
  ];

  for (const def of definitions) {
    if (failAt === def.step) {
      steps.push({ step: def.step, label: def.label, status: "failed", reason: def.failReason });
      // Run compensations in reverse order for all previously completed steps.
      for (const prev of [...completed].reverse()) {
        compensations.push(prev.compensate);
      }
      return {
        status: "failed",
        failed_step: def.step,
        reason: `${def.label} failed: ${def.failReason}; ${compensations.length} compensation(s) executed in reverse`,
        steps,
        compensations,
      };
    }
    steps.push({ step: def.step, label: def.label, status: "done", reason: def.okReason });
    completed.push(def);
  }

  return {
    status: "completed",
    failed_step: null,
    reason: "GitOps revert saga completed and synced",
    steps,
    compensations,
  };
}
