// Database layer: schema and all SQL queries.
// Uses Node's built-in SQLite module (node:sqlite, Node 22.13+), so no native install is needed.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(config.DB_FILE), { recursive: true });
const db = new DatabaseSync(config.DB_FILE);

db.exec(`
  PRAGMA journal_mode = WAL;

  -- Sensor readings (one row per telemetry message, every 2 s)
  CREATE TABLE IF NOT EXISTS readings (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    ts   TEXT NOT NULL,          -- ISO 8601, UTC
    gas  REAL NOT NULL,          -- gas index 0-100 %
    temp REAL,                   -- degrees C
    hum  REAL                    -- % relative humidity
  );
  CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings(ts);

  -- Action / event history
  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL,    -- ISO 8601, UTC
    type       TEXT NOT NULL,    -- e.g. alert_started, manual_fan_on
    source     TEXT NOT NULL,    -- device | backend | user
    outcome    TEXT NOT NULL,    -- success | failed | info (pending while waiting for an ack)
    command_id TEXT,             -- UUID of the MQTT command, if the event is a command
    detail     TEXT              -- JSON text with extra information
  );
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
  CREATE INDEX IF NOT EXISTS idx_events_cmd ON events(command_id);

  -- Persisted settings (threshold, mode) so they survive a restart
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Convert a DB row into the JSON shape the API returns.
function rowToEvent(row) {
  if (!row) return null;
  return { ...row, detail: row.detail ? JSON.parse(row.detail) : {} };
}

const stmt = {
  insertReading: db.prepare('INSERT INTO readings (ts, gas, temp, hum) VALUES (?, ?, ?, ?)'),
  readingsSince: db.prepare('SELECT ts, gas, temp, hum FROM readings WHERE ts >= ? ORDER BY ts'),
  insertEvent: db.prepare(
    'INSERT INTO events (ts, type, source, outcome, command_id, detail) VALUES (?, ?, ?, ?, ?, ?)'
  ),
  updateEventOutcome: db.prepare('UPDATE events SET outcome = ?, detail = ? WHERE id = ?'),
  eventById: db.prepare('SELECT * FROM events WHERE id = ?'),
  getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
  setSetting: db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ),
};

function insertReading({ ts, gas, temp, hum }) {
  stmt.insertReading.run(ts, gas, temp ?? null, hum ?? null);
}

function getReadings(minutes) {
  const since = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  return stmt.readingsSince.all(since);
}

function insertEvent({ type, source, outcome, commandId = null, detail = {} }) {
  const ts = new Date().toISOString();
  const res = stmt.insertEvent.run(ts, type, source, outcome, commandId, JSON.stringify(detail));
  return getEvent(Number(res.lastInsertRowid));
}

function updateEventOutcome(id, outcome, detail) {
  stmt.updateEventOutcome.run(outcome, JSON.stringify(detail), id);
  return getEvent(id);
}

function getEvent(id) {
  return rowToEvent(stmt.eventById.get(id));
}

// History with optional filters, newest first.
function getEvents({ limit = 100, type, outcome } = {}) {
  const where = [];
  const params = [];
  if (type) { where.push('type = ?'); params.push(type); }
  if (outcome) { where.push('outcome = ?'); params.push(outcome); }
  const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY id DESC LIMIT ?`;
  params.push(Math.min(Number(limit) || 100, 1000));
  return db.prepare(sql).all(...params).map(rowToEvent);
}

function getSetting(key, fallback) {
  const row = stmt.getSetting.get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  stmt.setSetting.run(key, String(value));
}

// Aggregates for the statistics panel.
function getStats() {
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 3600 * 1000).toISOString();
  const hourAgo = new Date(now - 3600 * 1000).toISOString();
  const twelveHoursAgo = new Date(now - 12 * 3600 * 1000).toISOString();
  const weekAgo = new Date(now - 7 * 24 * 3600 * 1000).toISOString();

  const totalEvents = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;

  // Commands are the events that carry a command_id (they have a real success/failed outcome).
  const cmdRows = db
    .prepare('SELECT outcome, COUNT(*) AS n FROM events WHERE command_id IS NOT NULL GROUP BY outcome')
    .all();
  const commands = { total: 0, success: 0, failed: 0, pending: 0 };
  for (const r of cmdRows) {
    commands[r.outcome] = r.n;
    commands.total += r.n;
  }
  const finished = commands.success + commands.failed;
  commands.successRate = finished ? Math.round((commands.success / finished) * 100) : null;

  const byType = db
    .prepare('SELECT type, COUNT(*) AS n FROM events GROUP BY type ORDER BY n DESC')
    .all();

  // Alerts per day, last 7 days (UTC dates)
  const alertsPerDay = db
    .prepare(`SELECT substr(ts, 1, 10) AS day, COUNT(*) AS n FROM events
              WHERE type = 'alert_started' AND ts >= ? GROUP BY day ORDER BY day`)
    .all(weekAgo);

  // Events per hour, last 12 hours, split by outcome
  const eventsPerHour = db
    .prepare(`SELECT substr(ts, 1, 13) AS hour, outcome, COUNT(*) AS n FROM events
              WHERE ts >= ? GROUP BY hour, outcome ORDER BY hour`)
    .all(twelveHoursAgo);

  const avgLastHour = db
    .prepare(`SELECT ROUND(AVG(gas), 1) AS gas, ROUND(AVG(temp), 1) AS temp,
                     ROUND(AVG(hum), 1) AS hum, COUNT(*) AS samples
              FROM readings WHERE ts >= ?`)
    .get(hourAgo);

  // Minutes of bad air in the last 24 h = total time between alert_started and alert_cleared.
  const alertEvents = db
    .prepare(`SELECT ts, type FROM events WHERE type IN ('alert_started', 'alert_cleared')
              AND ts >= ? ORDER BY id`)
    .all(dayAgo);
  let badMs = 0;
  let startedAt = null;
  // If the first event in the window is a "cleared", the alert started before the window.
  if (alertEvents.length && alertEvents[0].type === 'alert_cleared') startedAt = Date.parse(dayAgo);
  for (const e of alertEvents) {
    if (e.type === 'alert_started') startedAt = Date.parse(e.ts);
    else if (startedAt !== null) { badMs += Date.parse(e.ts) - startedAt; startedAt = null; }
  }
  if (startedAt !== null) badMs += now - startedAt; // alert still active
  const badAirMinutes24h = Math.round((badMs / 60000) * 10) / 10;

  const alerts24h = db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'alert_started' AND ts >= ?")
    .get(dayAgo).n;

  return {
    totalEvents,
    commands,
    byType,
    alerts24h,
    alertsPerDay,
    eventsPerHour,
    avgLastHour,
    badAirMinutes24h,
  };
}

module.exports = {
  insertReading,
  getReadings,
  insertEvent,
  updateEventOutcome,
  getEvent,
  getEvents,
  getSetting,
  setSetting,
  getStats,
};
