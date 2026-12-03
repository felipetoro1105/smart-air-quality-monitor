// Dashboard logic: loads data from the REST API, listens to the live SSE stream,
// sends user commands and renders the live status, charts, statistics and history.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data.error) throw new Error(data.error);
  return data;
}

const EVENT_TYPES = {
  alert_started: 'Alert started',
  alert_cleared: 'Alert cleared',
  fan_on_auto: 'Fan on (auto)',
  fan_off_auto: 'Fan off (auto)',
  manual_fan_on: 'Fan on (manual)',
  manual_fan_off: 'Fan off (manual)',
  button_override: 'Button override',
  threshold_changed: 'Threshold changed',
  mode_changed: 'Mode changed',
  alarm_silenced: 'Alarm silenced',
  device_online: 'Device online',
  device_offline: 'Device offline',
};
const OUTCOME_ICON = { success: '✓', failed: '✕', info: 'i', pending: '…' };

const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });
const fmtDate = (iso) => new Date(iso).toLocaleDateString([], { day: '2-digit', month: '2-digit' });
const fmtNum = (x, digits = 1) => (x === null || x === undefined ? '–' : Number(x).toFixed(digits));

// Human-readable summary of an event's detail JSON
function describe(e) {
  const d = e.detail || {};
  const parts = [];
  if (d.from !== undefined) parts.push(`${d.from} → ${d.to}`);
  if (d.gas !== undefined) parts.push(`gas ${d.gas} %`);
  if (d.threshold !== undefined) parts.push(`threshold ${d.threshold} %`);
  if (d.clearsBelow !== undefined) parts.push(`clears below ${d.clearsBelow} %`);
  if (d.action) parts.push(`command ${d.action}`);
  if (d.reason) parts.push(d.reason);
  if (d.note) parts.push(d.note);
  if (e.outcome === 'success' && d.latencyMs !== undefined) parts.push(`ack in ${d.latencyMs} ms`);
  if (e.outcome === 'pending') parts.push('waiting for ack…');
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// 1. Live status
// ---------------------------------------------------------------------------
let current = null; // latest state from the backend

function setPill(id, ok, text) {
  const el = $(id);
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('bad', ok === false);
  el.querySelector('.txt').textContent = text;
}

function renderState(s) {
  current = s;
  const r = s.reading;
  $('v-gas').textContent = r ? fmtNum(r.gas, 0) : '–';
  $('v-temp').textContent = r ? fmtNum(r.temp) : '–';
  $('v-hum').textContent = r ? fmtNum(r.hum) : '–';
  $('gauge-fill').style.width = r ? `${r.gas}%` : '0';
  $('gauge-mark').style.left = `${s.threshold}%`;
  $('v-gas-foot').textContent = `threshold ${s.threshold} % · last update ${r ? fmtTime(r.ts) : '–'}`;

  const air = { good: ['Good', '✓'], warning: ['Warning', '!'], bad: ['Bad', '✕'] }[s.airStatus] || ['Unknown', '?'];
  $('tile-air').className = `tile ${s.airStatus}`;
  $('v-air').textContent = air[0];
  $('air-icon').textContent = air[1];
  $('v-alert').textContent = s.alertActive ? (s.silenced ? 'alert active · alarm silenced' : 'alert active · alarm on') : 'no alert';

  $('tile-fan').className = `tile ${s.fan ? 'on' : ''}`;
  $('v-fan').textContent = s.fan ? 'ON' : 'OFF';
  $('v-mode').textContent = `mode ${s.mode}`;

  setPill('pill-device', s.deviceOnline, `Device: ${s.deviceOnline ? 'online' : 'offline'}`);
  setPill('pill-broker', s.brokerConnected, `Broker: ${s.brokerConnected ? 'connected' : 'disconnected'}`);

  // Controls reflect the state
  $('btn-auto').classList.toggle('on', s.mode === 'auto');
  $('btn-manual').classList.toggle('on', s.mode === 'manual');
  const manual = s.mode === 'manual';
  $('btn-fan-on').disabled = !manual;
  $('btn-fan-off').disabled = !manual;
  $('fan-hint').textContent = manual
    ? 'Manual mode: you control the fan.'
    : 'Auto mode: the backend switches the fan. Switch to manual to control it.';
  $('btn-silence').disabled = !(s.alertActive && !s.silenced);
  $('hyst').textContent = s.config.hysteresis;
  if (document.activeElement !== $('thr')) {
    $('thr').value = s.threshold;
    $('thr-value').textContent = `${s.threshold} %`;
  }

  if (gasChart) gasChart.update('none'); // threshold line may have moved
}

// ---------------------------------------------------------------------------
// 2. Controls
// ---------------------------------------------------------------------------
function showResult(id, outcome, text) {
  const el = $(id);
  el.className = `result ${outcome || ''}`;
  el.textContent = text;
}

// Sends a command and shows its final outcome (success / failed) next to the control.
async function runCommand(action, resultId, label, button) {
  button.classList.add('busy');
  showResult(resultId, 'pending', `${label}: sent, waiting for the device to confirm…`);
  try {
    const ev = await api('POST', '/api/commands', { action });
    if (ev.outcome === 'success') {
      showResult(resultId, 'success', `✓ ${label}: success (ack in ${ev.detail.latencyMs} ms)`);
    } else {
      showResult(resultId, 'failed', `✕ ${label}: failed (${ev.detail.reason})`);
    }
  } catch (err) {
    showResult(resultId, 'failed', `✕ ${label}: ${err.message}`);
  } finally {
    button.classList.remove('busy');
  }
}

$('btn-fan-on').onclick = (e) => runCommand('fan_on', 'res-fan', 'Fan on', e.currentTarget);
$('btn-fan-off').onclick = (e) => runCommand('fan_off', 'res-fan', 'Fan off', e.currentTarget);
$('btn-silence').onclick = (e) => runCommand('silence', 'res-silence', 'Silence alarm', e.currentTarget);

for (const btn of document.querySelectorAll('[data-mode]')) {
  btn.onclick = async () => {
    try {
      const res = await api('PUT', '/api/settings', { mode: btn.dataset.mode });
      showResult('res-mode', 'success', res.events.length ? `✓ Mode set to ${btn.dataset.mode} (logged)` : `Already in ${btn.dataset.mode} mode`);
    } catch (err) {
      showResult('res-mode', 'failed', `✕ ${err.message}`);
    }
  };
}

$('thr').oninput = () => { $('thr-value').textContent = `${$('thr').value} %`; };
$('thr').onchange = async () => {
  try {
    const res = await api('PUT', '/api/settings', { threshold: Number($('thr').value) });
    showResult('res-thr', 'success', res.events.length ? `✓ Threshold set to ${$('thr').value} % (logged)` : 'No change');
  } catch (err) {
    showResult('res-thr', 'failed', `✕ ${err.message}`);
  }
};

// ---------------------------------------------------------------------------
// Charts (Chart.js)
// ---------------------------------------------------------------------------
Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';
Chart.defaults.color = css('--ink-2');
Chart.defaults.borderColor = css('--grid');
Chart.defaults.animation = false;

// Draws the current threshold as a dashed reference line with a direct label.
const thresholdLine = {
  id: 'thresholdLine',
  afterDatasetsDraw(chart) {
    if (!current) return;
    const { ctx, chartArea: a, scales } = chart;
    const y = scales.y.getPixelForValue(current.threshold);
    ctx.save();
    ctx.strokeStyle = css('--critical');
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(a.left, y);
    ctx.lineTo(a.right, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = css('--ink-2');
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'left'; // left side: the newest data is on the right
    ctx.fillText(`threshold ${current.threshold} %`, a.left + 6, y - 6);
    ctx.restore();
  },
};

let rangeMinutes = 60;
const GAP_MS = 10000; // no reading for 10 s = device was offline: break the line there
const TICK_STEP = { 15: 2 * 60000, 60: 10 * 60000, 360: 60 * 60000 };

const gasChart = new Chart($('chart-gas'), {
  type: 'line',
  data: {
    datasets: [{
      label: 'Gas index (%)',
      data: [],
      borderColor: css('--series-1'),
      backgroundColor: css('--series-1'),
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 5,
      tension: 0,
      spanGaps: false,
    }],
  },
  options: {
    maintainAspectRatio: false,
    parsing: false,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          title: (items) => new Date(items[0].parsed.x).toLocaleTimeString([], { hour12: false }),
          label: (item) => `Gas index ${item.parsed.y} %`,
        },
      },
    },
    scales: {
      x: {
        type: 'linear',
        // ticks on round times (every 2 / 10 / 60 min depending on the range)
        afterBuildTicks: (axis) => {
          const step = TICK_STEP[rangeMinutes];
          axis.ticks = [];
          for (let v = Math.ceil(axis.min / step) * step; v <= axis.max; v += step) axis.ticks.push({ value: v });
        },
        ticks: { callback: (v) => new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) },
        grid: { display: false },
        border: { color: css('--axis') },
      },
      y: { min: 0, max: 100, ticks: { stepSize: 20, callback: (v) => `${v} %` }, border: { display: false } },
    },
  },
  plugins: [thresholdLine],
});

// Keep the x axis on a fixed window ending "now", with round tick steps.
function setWindow() {
  const x = gasChart.options.scales.x;
  x.max = Date.now();
  x.min = x.max - rangeMinutes * 60000;
}

function pushPoint(data, x, y) {
  const last = data[data.length - 1];
  if (last && x - last.x > GAP_MS) data.push({ x: last.x + 1, y: null }); // gap
  data.push({ x, y });
}

async function loadReadings() {
  const rows = await api('GET', `/api/readings?minutes=${rangeMinutes}`);
  const data = [];
  for (const r of rows) pushPoint(data, Date.parse(r.ts), r.gas);
  gasChart.data.datasets[0].data = data;
  setWindow();
  gasChart.update('none');
}

function addReading(r) {
  const data = gasChart.data.datasets[0].data;
  pushPoint(data, Date.parse(r.ts), r.gas);
  const cutoff = Date.now() - rangeMinutes * 60000;
  while (data.length && data[0].x < cutoff) data.shift();
  setWindow();
  gasChart.update('none');
}

for (const btn of document.querySelectorAll('#range button')) {
  btn.onclick = () => {
    rangeMinutes = Number(btn.dataset.min);
    document.querySelectorAll('#range button').forEach((b) => b.classList.toggle('on', b === btn));
    loadReadings();
  };
}

// Events per hour, stacked by outcome (status colours + legend, so colour is never alone)
const OUTCOME_SERIES = [
  ['success', 'Success', '--good'],
  ['failed', 'Failed', '--critical'],
  ['info', 'Info', '--muted'],
  ['pending', 'Pending', '--warning'],
];
const hourlyChart = new Chart($('chart-hourly'), {
  type: 'bar',
  data: {
    labels: [],
    datasets: OUTCOME_SERIES.map(([, label, color]) => ({
      label,
      data: [],
      backgroundColor: css(color),
      borderColor: css('--surface'),
      borderWidth: 1,
      borderRadius: 3,
      maxBarThickness: 28,
    })),
  },
  options: {
    maintainAspectRatio: false,
    plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, boxHeight: 10 } } },
    interaction: { mode: 'index', intersect: false },
    scales: {
      x: { stacked: true, grid: { display: false }, border: { color: css('--axis') } },
      y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, border: { display: false } },
    },
  },
});

const dailyChart = new Chart($('chart-daily'), {
  type: 'bar',
  data: {
    labels: [],
    datasets: [{
      label: 'Alerts',
      data: [],
      backgroundColor: css('--series-1'),
      borderRadius: 4,
      maxBarThickness: 36,
    }],
  },
  options: {
    maintainAspectRatio: false,
    plugins: { legend: { display: false } },
    scales: {
      x: { grid: { display: false }, border: { color: css('--axis') } },
      y: { beginAtZero: true, ticks: { precision: 0 }, border: { display: false } },
    },
  },
});

// ---------------------------------------------------------------------------
// 4. Statistics
// ---------------------------------------------------------------------------
async function loadStats() {
  const s = await api('GET', '/api/stats');
  $('s-total').textContent = s.totalEvents;
  $('s-success').textContent = s.commands.success;
  $('s-failed').textContent = s.commands.failed;
  $('s-rate').textContent = s.commands.successRate === null ? '–' : `${s.commands.successRate} %`;
  $('s-alerts').textContent = s.alerts24h;
  $('s-bad').textContent = fmtNum(s.badAirMinutes24h);
  const a = s.avgLastHour;
  $('s-avg').textContent = a.samples ? `${fmtNum(a.gas, 0)} / ${fmtNum(a.temp)} / ${fmtNum(a.hum, 0)}` : '–';

  // 12 hourly buckets (keys are UTC "YYYY-MM-DDTHH", labels are local time)
  const hours = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.now() - i * 3600000);
    hours.push({ key: d.toISOString().slice(0, 13), label: `${String(d.getHours()).padStart(2, '0')}:00` });
  }
  hourlyChart.data.labels = hours.map((h) => h.label);
  OUTCOME_SERIES.forEach(([outcome], i) => {
    hourlyChart.data.datasets[i].data = hours.map(
      (h) => s.eventsPerHour.find((r) => r.hour === h.key && r.outcome === outcome)?.n || 0
    );
  });
  hourlyChart.update('none');

  // 7 daily buckets
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    days.push({ key: d.toISOString().slice(0, 10), label: d.toLocaleDateString([], { weekday: 'short', day: '2-digit' }) });
  }
  dailyChart.data.labels = days.map((d) => d.label);
  dailyChart.data.datasets[0].data = days.map((d) => s.alertsPerDay.find((r) => r.day === d.key)?.n || 0);
  dailyChart.update('none');
}

let statsTimer = null;
function refreshStatsSoon() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(loadStats, 400);
}
setInterval(loadStats, 30000); // keeps "minutes of bad air" ticking

// ---------------------------------------------------------------------------
// 3. Action history
// ---------------------------------------------------------------------------
const rows = new Map(); // event id -> <tr>

for (const [value, label] of Object.entries(EVENT_TYPES)) {
  $('f-type').add(new Option(label, value));
}

function matchesFilters(e) {
  const t = $('f-type').value;
  const o = $('f-outcome').value;
  return (!t || e.type === t) && (!o || e.outcome === o);
}

function fillRow(tr, e) {
  tr.replaceChildren();
  const cell = (text, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    tr.appendChild(td);
    return td;
  };
  cell(`${fmtDate(e.ts)} ${fmtTime(e.ts)}`, 'time');
  cell(EVENT_TYPES[e.type] || e.type, 'type');
  cell(e.source);
  const td = cell('');
  const badge = document.createElement('span');
  badge.className = `outcome ${e.outcome}`;
  const ic = document.createElement('span');
  ic.className = 'ic';
  ic.textContent = OUTCOME_ICON[e.outcome] || '?';
  badge.append(ic, e.outcome);
  td.appendChild(badge);
  cell(describe(e));
}

function upsertEvent(e, flash) {
  const existing = rows.get(e.id);
  if (!matchesFilters(e)) {
    if (existing) { existing.remove(); rows.delete(e.id); }
  } else if (existing) {
    fillRow(existing, e);
  } else {
    const tr = document.createElement('tr');
    fillRow(tr, e);
    if (flash) tr.classList.add('flash');
    // newest first: insert before the first row with a smaller id
    const after = [...rows.entries()].filter(([id]) => id < e.id).sort((a, b) => b[0] - a[0])[0];
    $('history').insertBefore(tr, after ? after[1] : null);
    rows.set(e.id, tr);
    if (rows.size > 200) {
      const oldest = Math.min(...rows.keys());
      rows.get(oldest).remove();
      rows.delete(oldest);
    }
  }
  $('history-empty').hidden = rows.size > 0;
}

async function loadHistory() {
  const params = new URLSearchParams({ limit: 200 });
  if ($('f-type').value) params.set('type', $('f-type').value);
  if ($('f-outcome').value) params.set('outcome', $('f-outcome').value);
  const events = await api('GET', `/api/events?${params}`);
  $('history').replaceChildren();
  rows.clear();
  events.reverse().forEach((e) => upsertEvent(e, false));
  $('history-empty').hidden = rows.size > 0;
}
$('f-type').onchange = loadHistory;
$('f-outcome').onchange = loadHistory;

// ---------------------------------------------------------------------------
// Live stream (Server-Sent Events)
// ---------------------------------------------------------------------------
function connectStream() {
  const es = new EventSource('/api/stream');
  es.onopen = () => {
    setPill('pill-stream', true, 'Live: connected');
    // (Re)load everything so nothing is missed after a reconnect
    loadReadings();
    loadHistory();
    loadStats();
  };
  es.onerror = () => setPill('pill-stream', false, 'Live: reconnecting…');
  es.addEventListener('state', (m) => renderState(JSON.parse(m.data)));
  es.addEventListener('reading', (m) => addReading(JSON.parse(m.data)));
  es.addEventListener('event', (m) => {
    upsertEvent(JSON.parse(m.data), true);
    refreshStatsSoon();
  });
}

api('GET', '/api/state').then(renderState);
connectStream();
