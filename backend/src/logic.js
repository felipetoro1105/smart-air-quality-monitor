// Application logic: alert decisions, fan automation, command tracking and event logging.
// The device only measures, reports and executes commands; every decision is made here.
const { randomUUID } = require('crypto');
const { EventEmitter } = require('events');
const config = require('./config');
const db = require('./db');
const mqtt = require('./mqtt');

// Other modules (the SSE stream in server.js) listen on this bus for 'reading', 'state' and 'event'.
const bus = new EventEmitter();

const state = {
  reading: null,                 // latest { ts, gas, temp, hum }
  fan: false,                    // fan state as reported by the device
  mode: db.getSetting('mode', 'auto'),
  threshold: Number(db.getSetting('threshold', config.DEFAULT_THRESHOLD)),
  alertActive: false,
  silenced: false,               // user silenced the buzzer for the current alert
  airStatus: 'unknown',          // good | warning | bad
  deviceOnline: null,            // null = not known yet since backend start
  brokerConnected: false,
  lastSeen: null,                // last time we heard from the device (ms)
};

// Commands waiting for an ack: id -> { action, timer, finish }
const pending = new Map();

// What we last told the device, so we only send changes (null = resend on next chance).
let sentStatusColor = null;
let sentBuzzer = null;
// Set when the device (re)connects: on its first telemetry we know its real fan
// state and bring it in line with auto mode once (a restarted device boots with the fan off).
let resyncFanOnTelemetry = false;

function emitState() {
  bus.emit('state', getState());
}

function logEvent(fields) {
  const ev = db.insertEvent(fields);
  bus.emit('event', ev);
  return ev;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// Sends a command to the device.
// With eventType: the command is tracked. It is logged as "pending" and becomes "success"
// when the device acks it, or "failed" on timeout / offline device. Returns a Promise
// that resolves with the final event.
// Without eventType: an internal sync command (LED colour, buzzer) that is sent but not logged.
function sendCommand({ action, value, eventType, source = 'backend', detail = {} }) {
  const id = randomUUID();
  const cmd = { id, action };
  if (value !== undefined) cmd.value = value;

  if (!eventType) {
    if (state.deviceOnline) mqtt.publishCommand(cmd);
    return Promise.resolve(null);
  }

  const startedAt = Date.now();
  const ev = logEvent({
    type: eventType,
    source,
    outcome: 'pending',
    commandId: id,
    detail: { action, ...(value !== undefined && { value }), ...detail },
  });

  return new Promise((resolve) => {
    const finish = (outcome, extra = {}) => {
      const p = pending.get(id);
      if (p) clearTimeout(p.timer);
      pending.delete(id);
      const updated = db.updateEventOutcome(ev.id, outcome, {
        ...ev.detail,
        ...extra,
        latencyMs: Date.now() - startedAt,
      });
      bus.emit('event', updated);
      emitState();
      resolve(updated);
    };

    if (!state.deviceOnline) return finish('failed', { reason: 'device offline' });
    if (!mqtt.publishCommand(cmd)) return finish('failed', { reason: 'broker not connected' });

    const timer = setTimeout(
      () => finish('failed', { reason: `no ack within ${config.ACK_TIMEOUT_MS / 1000} s` }),
      config.ACK_TIMEOUT_MS
    );
    pending.set(id, { action, timer, finish });
    emitState();
  });
}

function fanCommandPending() {
  return [...pending.values()].some((p) => p.action === 'fan_on' || p.action === 'fan_off');
}

// ---------------------------------------------------------------------------
// Alert logic (with hysteresis) and device outputs
// ---------------------------------------------------------------------------

function airColor(gas) {
  if (state.alertActive) return 'red';
  if (gas >= state.threshold - config.WARNING_MARGIN) return 'yellow';
  return 'green';
}

function syncStatusLeds() {
  if (!state.reading) return;
  const color = airColor(state.reading.gas);
  state.airStatus = { green: 'good', yellow: 'warning', red: 'bad' }[color];
  if (color !== sentStatusColor && state.deviceOnline) {
    sendCommand({ action: 'set_status', value: color });
    sentStatusColor = color;
  }
}

function syncBuzzer() {
  const want = state.alertActive && !state.silenced;
  if (want !== sentBuzzer && state.deviceOnline) {
    sendCommand({ action: want ? 'buzzer_on' : 'buzzer_off' });
    sentBuzzer = want;
  }
}

function evaluateAlert(gas) {
  const t = state.threshold;
  if (!state.alertActive && gas > t) {
    state.alertActive = true;
    state.silenced = false;
    logEvent({ type: 'alert_started', source: 'backend', outcome: 'info', detail: { gas, threshold: t } });
    syncBuzzer();
    if (state.mode === 'auto') {
      sendCommand({ action: 'fan_on', eventType: 'fan_on_auto', detail: { reason: 'gas above threshold', gas } });
    }
  } else if (state.alertActive && gas < t - config.HYSTERESIS) {
    state.alertActive = false;
    logEvent({
      type: 'alert_cleared',
      source: 'backend',
      outcome: 'info',
      detail: { gas, threshold: t, clearsBelow: t - config.HYSTERESIS },
    });
    syncBuzzer();
    if (state.mode === 'auto') {
      sendCommand({ action: 'fan_off', eventType: 'fan_off_auto', detail: { reason: 'air back to normal', gas } });
    }
  }
}

// Bring the fan in line with the current alert state (used when switching to auto mode
// and when the device reconnects). `why` explains the trigger in the event detail.
function applyAutoMode(why = 'auto mode enabled') {
  if (state.mode !== 'auto' || fanCommandPending()) return;
  if (state.alertActive && !state.fan) {
    sendCommand({ action: 'fan_on', eventType: 'fan_on_auto', detail: { reason: `${why}, alert active` } });
  } else if (!state.alertActive && state.fan) {
    sendCommand({ action: 'fan_off', eventType: 'fan_off_auto', detail: { reason: `${why}, air normal` } });
  }
}

// ---------------------------------------------------------------------------
// Device online / offline
// ---------------------------------------------------------------------------

function setDeviceOnline(online, reason) {
  if (online && state.deviceOnline !== true) {
    state.deviceOnline = true;
    state.lastSeen = Date.now();
    sentStatusColor = null; // a freshly started device has its LEDs off: resend everything
    sentBuzzer = null;
    resyncFanOnTelemetry = true;
    logEvent({ type: 'device_online', source: 'device', outcome: 'info', detail: { reason } });
    syncStatusLeds();
    syncBuzzer();
    emitState();
  } else if (!online && state.deviceOnline === true) {
    state.deviceOnline = false;
    logEvent({ type: 'device_offline', source: 'device', outcome: 'info', detail: { reason } });
    emitState();
  } else if (!online && state.deviceOnline === null) {
    state.deviceOnline = false; // first info after backend start: no event, nothing changed
    emitState();
  }
}

// Watchdog: no telemetry for OFFLINE_AFTER_MS -> treat the device as offline.
setInterval(() => {
  if (state.deviceOnline && Date.now() - state.lastSeen > config.OFFLINE_AFTER_MS) {
    setDeviceOnline(false, `no telemetry for ${config.OFFLINE_AFTER_MS / 1000} s`);
  }
}, 1000).unref();

// ---------------------------------------------------------------------------
// MQTT handlers
// ---------------------------------------------------------------------------

function round1(x) {
  return typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10) / 10 : null;
}

function handleTelemetry(msg) {
  const gas = round1(Number(msg.gas));
  if (gas === null) return;
  const reading = {
    ts: new Date().toISOString(),
    gas: Math.max(0, Math.min(100, gas)),
    temp: round1(msg.temp),
    hum: round1(msg.hum),
  };
  db.insertReading(reading);
  state.reading = reading;
  if (typeof msg.fan === 'boolean') state.fan = msg.fan;
  state.lastSeen = Date.now();
  setDeviceOnline(true, 'telemetry received');

  const alertWasActive = state.alertActive;
  evaluateAlert(reading.gas);
  syncStatusLeds();

  // First telemetry after a (re)connect: if the alert state did not change just now
  // (that case already sent a command), make the fan match auto mode.
  if (resyncFanOnTelemetry) {
    resyncFanOnTelemetry = false;
    if (state.alertActive === alertWasActive) applyAutoMode('device reconnected');
  }

  bus.emit('reading', reading);
  emitState();
}

function handleAck(msg) {
  if (typeof msg.fan === 'boolean') state.fan = msg.fan;
  state.lastSeen = Date.now();
  const p = pending.get(msg.id);
  if (p) {
    p.finish(msg.ok === false ? 'failed' : 'success', msg.ok === false ? { reason: 'device reported an error' } : {});
  } else {
    emitState();
  }
}

function handleDeviceEvent(msg) {
  state.lastSeen = Date.now();
  if (msg.type === 'button_pressed') {
    logEvent({
      type: 'button_override',
      source: 'device',
      outcome: 'info',
      detail: { note: 'fan toggled with the button on the device', fanBefore: state.fan },
    });
  }
}

function handleStatus(text) {
  if (text === 'online') setDeviceOnline(true, 'status topic: online');
  else if (text === 'offline') setDeviceOnline(false, 'status topic: offline (last will)');
}

function handleBrokerChange(connected) {
  state.brokerConnected = connected;
  emitState();
}

// ---------------------------------------------------------------------------
// Actions from the frontend (REST API)
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// action: fan_on | fan_off | silence. Resolves with the final event (success or failed).
function userCommand(action) {
  if (action === 'fan_on' || action === 'fan_off') {
    if (state.mode !== 'manual') {
      throw new HttpError(409, 'Switch to manual mode to control the fan yourself.');
    }
    return sendCommand({ action, eventType: `manual_${action}`, source: 'user' });
  }
  if (action === 'silence') {
    state.silenced = true;
    sentBuzzer = false;
    return sendCommand({ action: 'buzzer_off', eventType: 'alarm_silenced', source: 'user' });
  }
  throw new HttpError(400, 'Unknown action. Use fan_on, fan_off or silence.');
}

// body: { threshold?, mode? }. Returns the events that were logged.
function updateSettings({ threshold, mode }) {
  const events = [];

  if (threshold !== undefined) {
    const t = Number(threshold);
    if (!Number.isFinite(t) || t < 10 || t > 95) throw new HttpError(400, 'threshold must be between 10 and 95');
    if (t !== state.threshold) {
      const from = state.threshold;
      state.threshold = t;
      db.setSetting('threshold', t);
      events.push(logEvent({ type: 'threshold_changed', source: 'user', outcome: 'success', detail: { from, to: t } }));
    }
  }

  if (mode !== undefined) {
    if (mode !== 'auto' && mode !== 'manual') throw new HttpError(400, 'mode must be "auto" or "manual"');
    if (mode !== state.mode) {
      const from = state.mode;
      state.mode = mode;
      db.setSetting('mode', mode);
      events.push(logEvent({ type: 'mode_changed', source: 'user', outcome: 'success', detail: { from, to: mode } }));
    }
  }

  // Re-check the latest reading against the new settings right away.
  if (state.reading) {
    evaluateAlert(state.reading.gas);
    syncStatusLeds();
  }
  applyAutoMode();
  emitState();
  return events;
}

function getState() {
  return {
    reading: state.reading,
    fan: state.fan,
    mode: state.mode,
    threshold: state.threshold,
    alertActive: state.alertActive,
    silenced: state.silenced,
    airStatus: state.airStatus,
    deviceOnline: state.deviceOnline === true,
    brokerConnected: state.brokerConnected,
    lastSeen: state.lastSeen ? new Date(state.lastSeen).toISOString() : null,
    pendingCommands: pending.size,
    config: {
      hysteresis: config.HYSTERESIS,
      warningMargin: config.WARNING_MARGIN,
      ackTimeoutMs: config.ACK_TIMEOUT_MS,
      baseTopic: config.BASE_TOPIC,
      broker: config.MQTT_URL,
    },
  };
}

function start() {
  mqtt.connect({
    onTelemetry: handleTelemetry,
    onAck: handleAck,
    onDeviceEvent: handleDeviceEvent,
    onStatus: handleStatus,
    onBrokerChange: handleBrokerChange,
  });
}

module.exports = { start, bus, getState, userCommand, updateSettings, HttpError };
