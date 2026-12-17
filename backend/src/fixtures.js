// Fixture loader for Scenarios A-H (backend/src/fixtures.js).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export function listScenarios(fixturesRel = "fixtures/corrected") {
  const indexPath = path.join(REPO_ROOT, fixturesRel, "index.json");
  if (!fs.existsSync(indexPath)) return [];
  const doc = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  return (doc.scenarios || []).map((s) => ({ id: s.id, title: s.title, file: s.file }));
}

export function loadScenario(fixturesRel, scenarioId) {
  const scenarios = listScenarios(fixturesRel);
  const entry = scenarios.find((s) => s.id === scenarioId);
  if (!entry) return null;
  const fullPath = path.join(REPO_ROOT, fixturesRel, entry.file);
  const raw = JSON.parse(fs.readFileSync(fullPath, "utf8"));

  // Expand compact request_observations [columns, rows] into plain objects.
  const obs = raw.request_observations || {};
  const cols = obs.columns || [];
  const rows = (obs.rows || []).map((arr) => {
    const obj = {};
    for (let i = 0; i < cols.length; i++) obj[cols[i]] = arr[i];
    obj.retried = Number(obj.attempt_number || 1) > 1;
    obj.error = obj.outcome === "error";
    return obj;
  });

  return {
    ...raw,
    request_rows: rows,
  };
}
