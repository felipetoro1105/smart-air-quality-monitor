// HTTP layer: REST API, Server-Sent Events stream and the static frontend.
const path = require('path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const logic = require('./logic');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Latest reading, fan state, mode, threshold, alert active, device online
app.get('/api/state', (req, res) => {
  res.json(logic.getState());
});

// Readings for the trend chart, e.g. /api/readings?minutes=60
app.get('/api/readings', (req, res) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 1), 24 * 60);
  res.json(db.getReadings(minutes));
});

// Action history, newest first, e.g. /api/events?limit=50&type=manual_fan_on&outcome=failed
app.get('/api/events', (req, res) => {
  const { limit, type, outcome } = req.query;
  res.json(db.getEvents({ limit, type, outcome }));
});

// Totals and aggregates for the statistics panel
app.get('/api/stats', (req, res) => {
  res.json({ ...db.getStats(), threshold: logic.getState().threshold });
});

// User command: { "action": "fan_on" | "fan_off" | "silence" }. Answers with the final outcome.
app.post('/api/commands', async (req, res, next) => {
  try {
    const event = await logic.userCommand(req.body?.action);
    res.status(event.outcome === 'success' ? 200 : 502).json(event);
  } catch (err) {
    next(err);
  }
});

// Settings: { "threshold": 60, "mode": "auto" | "manual" }
app.put('/api/settings', (req, res, next) => {
  try {
    const events = logic.updateSettings(req.body || {});
    res.json({ state: logic.getState(), events });
  } catch (err) {
    next(err);
  }
});

// Live stream (Server-Sent Events): new readings, state changes, new or updated events
const clients = new Set();

app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  res.write(`event: state\ndata: ${JSON.stringify(logic.getState())}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

logic.bus.on('reading', (r) => broadcast('reading', r));
logic.bus.on('state', (s) => broadcast('state', s));
logic.bus.on('event', (e) => broadcast('event', e));

// Keep proxies and browsers from closing idle streams
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 15000).unref();

// Errors: known HttpErrors keep their status code, everything else is a 500
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message });
});

logic.start();
app.listen(config.PORT, () => {
  console.log(`[http] dashboard on http://localhost:${config.PORT}`);
});
