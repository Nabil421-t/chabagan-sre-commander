// SQLite WAL event & incident store using Node 22 built-in node:sqlite (backend/src/store.js).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB = path.resolve(__dirname, "..", "data", "platform-node.db");

let cachedDb = null;
let cachedPath = null;

function dbPath() {
  return process.env.CHA_DB_PATH || DEFAULT_DB;
}

export function getDb() {
  const target = dbPath();
  if (cachedDb && cachedPath === target) return cachedDb;
  if (cachedDb) {
    try { cachedDb.close(); } catch { /* ignore */ }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new DatabaseSync(target);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS incidents (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      role TEXT,
      ts TEXT NOT NULL,
      scenario_ts TEXT,
      note TEXT NOT NULL,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      outcome TEXT NOT NULL
    );
  `);
  cachedDb = db;
  cachedPath = target;
  return db;
}

export function initStore() {
  getDb();
}

export function nextIncidentId() {
  const db = getDb();
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM incidents").get();
  const seq = Number(row?.max_seq || 0) + 1;
  return { id: `INC-${String(seq).padStart(3, "0")}`, seq };
}

export function insertIncident(inc, seq) {
  const db = getDb();
  db.prepare("INSERT INTO incidents (id, seq, data) VALUES (?, ?, ?)").run(inc.id, seq, JSON.stringify(inc));
}

export function saveIncident(inc) {
  const db = getDb();
  db.prepare("UPDATE incidents SET data = ? WHERE id = ?").run(JSON.stringify(inc), inc.id);
}

export function readIncident(id) {
  const db = getDb();
  const row = db.prepare("SELECT data FROM incidents WHERE id = ?").get(id);
  return row ? JSON.parse(row.data) : null;
}

export function listIncidents() {
  const db = getDb();
  const rows = db.prepare("SELECT data FROM incidents ORDER BY seq DESC").all();
  return rows.map((r) => {
    const d = JSON.parse(r.data);
    return {
      id: d.id,
      scenario: d.scenario,
      title: d.title,
      reading: d.reading,
      status: d.status,
      severity: d.severity,
    };
  });
}

export function addEvent(entityId, eventType, actor, role, note, data = {}, scenarioTs = null) {
  const db = getDb();
  const ts = new Date().toISOString();
  const info = db
    .prepare(
      "INSERT INTO events (entity_id, event_type, actor, role, ts, scenario_ts, note, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(entityId, eventType, actor, role || null, ts, scenarioTs || null, note, JSON.stringify(data || {}));
  return Number(info.lastInsertRowid);
}

export function getHistory(entityId) {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, entity_id, event_type, actor, role, ts, scenario_ts, note, data FROM events WHERE entity_id = ? ORDER BY id ASC")
    .all(entityId);
  return rows.map((r) => ({
    id: r.id,
    entity_id: r.entity_id,
    event_type: r.event_type,
    actor: r.actor,
    role: r.role,
    ts: r.ts,
    scenario_ts: r.scenario_ts,
    note: r.note,
    data: r.data ? JSON.parse(r.data) : {},
  }));
}

export function getAllEvents(limit = 200) {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, entity_id, event_type, actor, role, ts, scenario_ts, note, data FROM events ORDER BY id DESC LIMIT ?")
    .all(limit);
  return rows.map((r) => ({
    id: r.id,
    entity_id: r.entity_id,
    event_type: r.event_type,
    actor: r.actor,
    role: r.role,
    ts: r.ts,
    scenario_ts: r.scenario_ts,
    note: r.note,
    data: r.data ? JSON.parse(r.data) : {},
  }));
}

export function getEventsByType(eventType) {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, entity_id, event_type, actor, role, ts, scenario_ts, note, data FROM events WHERE event_type = ? ORDER BY id ASC")
    .all(eventType);
  return rows.map((r) => ({
    id: r.id,
    entity_id: r.entity_id,
    event_type: r.event_type,
    actor: r.actor,
    role: r.role,
    ts: r.ts,
    scenario_ts: r.scenario_ts,
    note: r.note,
    data: r.data ? JSON.parse(r.data) : {},
  }));
}

export function getSettings() {
  const db = getDb();
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const out = {};
  for (const r of rows) {
    out[r.key] = JSON.parse(r.value);
  }
  return out;
}

export function setSetting(key, value) {
  const db = getDb();
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    JSON.stringify(value)
  );
}

export function getIdempotencyKey(key) {
  const db = getDb();
  const row = db
    .prepare("SELECT key, incident_id, action_id, request_hash, outcome FROM idempotency_keys WHERE key = ?")
    .get(key);
  return row ? { ...row, outcome: JSON.parse(row.outcome) } : null;
}

export function saveIdempotencyKey(key, incidentId, actionId, requestHash, outcome) {
  const db = getDb();
  db.prepare(
    "INSERT INTO idempotency_keys (key, incident_id, action_id, request_hash, outcome) VALUES (?, ?, ?, ?, ?)"
  ).run(key, incidentId, actionId, requestHash, JSON.stringify(outcome));
}
