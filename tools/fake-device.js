// Fake ESP32: speaks exactly the same MQTT contract as firmware/sketch.ino, so the
// backend and the dashboard can be tested end to end without Wokwi.
//
// Run from the backend folder:   npm run fake-device
// or from the repo root:         node tools/fake-device.js
//
// Keys:
//   0-9   set the gas level target (0 = 5 %, 1 = 10 %, ... 9 = 90 %)
//   + -   raise / lower the gas target by 5
//   b     press the device button (toggles the fan locally, sends button_pressed)
//   i     ignore commands on/off (no acks -> the backend logs "failed" after 5 s)
//   o     go offline / online (disconnects from the broker)
//   q     quit
// Keys can also be piped in on stdin (one character per key), which is how the
// automated check drives it.
const path = require('path');
const { createRequire } = require('module');

// Reuse the backend's dependencies and configuration (broker, base topic).
const backendRequire = createRequire(path.join(__dirname, '..', 'backend', 'package.json'));
const mqtt = backendRequire('mqtt');
const config = backendRequire('./src/config.js');

const base = config.BASE_TOPIC;
const T = {
  telemetry: `${base}/telemetry`,
  cmd: `${base}/cmd`,
  ack: `${base}/ack`,
  event: `${base}/event`,
  status: `${base}/status`,
};

// Simulated device state
const dev = {
  gas: 20,           // current gas index (0-100 %)
  gasTarget: 20,     // where the gas level is heading
  temp: 23.5,
  hum: 45,
  fan: false,
  buzzer: false,
  status: 'off',     // LED colour set by the backend
  ignoreCommands: false,
  online: false,
};

let client = null;

function log(msg) {
  console.log(`[fake-device] ${msg}`);
}

function connect() {
  client = mqtt.connect(config.MQTT_URL, {
    clientId: `${base}-fakedev-${Math.random().toString(16).slice(2, 8)}`,
    // Last will: the broker publishes "offline" for us if we disappear.
    will: { topic: T.status, payload: 'offline', retain: true, qos: 1 },
    reconnectPeriod: 0, // reconnection is manual (key "o") so "offline" stays offline
  });

  client.on('connect', () => {
    dev.online = true;
    log(`connected to ${config.MQTT_URL}, base topic "${base}"`);
    client.publish(T.status, 'online', { retain: true, qos: 1 });
    client.subscribe(T.cmd);
  });

  client.on('message', (topic, buf) => {
    if (topic !== T.cmd) return;
    let cmd;
    try { cmd = JSON.parse(buf.toString()); } catch { return; }
    if (dev.ignoreCommands) {
      log(`command ${cmd.action} IGNORED (no ack)`);
      return;
    }
    switch (cmd.action) {
      case 'fan_on': dev.fan = true; break;
      case 'fan_off': dev.fan = false; break;
      case 'buzzer_on': dev.buzzer = true; break;
      case 'buzzer_off': dev.buzzer = false; break;
      case 'set_status': dev.status = cmd.value; break;
      default:
        client.publish(T.ack, JSON.stringify({ id: cmd.id, ok: false, fan: dev.fan }));
        return;
    }
    log(`command ${cmd.action}${cmd.value ? ' ' + cmd.value : ''} -> ack`);
    client.publish(T.ack, JSON.stringify({ id: cmd.id, ok: true, fan: dev.fan }));
  });

  client.on('error', (err) => log(`error: ${err.message}`));
}

function goOffline() {
  dev.online = false;
  // Publish "offline" ourselves (a clean disconnect does not trigger the last will).
  client.publish(T.status, 'offline', { retain: true, qos: 1 }, () => client.end());
  log('went OFFLINE');
}

// Telemetry every 2 s. The gas level moves smoothly towards the target with a bit of noise.
setInterval(() => {
  dev.gas += (dev.gasTarget - dev.gas) * 0.5 + (Math.random() - 0.5) * 2;
  dev.gas = Math.max(0, Math.min(100, dev.gas));
  dev.temp += (Math.random() - 0.5) * 0.2;
  dev.hum += (Math.random() - 0.5) * 0.5;
  if (!dev.online) return;
  const msg = {
    gas: Math.round(dev.gas),
    temp: Math.round(dev.temp * 10) / 10,
    hum: Math.round(dev.hum * 10) / 10,
    fan: dev.fan,
  };
  client.publish(T.telemetry, JSON.stringify(msg));
  log(
    `gas ${msg.gas}% (target ${dev.gasTarget})  temp ${msg.temp}C  hum ${msg.hum}%  ` +
      `fan ${dev.fan ? 'ON' : 'off'}  led ${dev.status}  buzzer ${dev.buzzer ? 'ON' : 'off'}` +
      (dev.ignoreCommands ? '  [ignoring commands]' : '')
  );
}, 2000);

function handleKey(k) {
  if (k >= '0' && k <= '9') {
    dev.gasTarget = k === '0' ? 5 : Number(k) * 10;
    log(`gas target -> ${dev.gasTarget}%`);
  } else if (k === '+') {
    dev.gasTarget = Math.min(100, dev.gasTarget + 5);
    log(`gas target -> ${dev.gasTarget}%`);
  } else if (k === '-') {
    dev.gasTarget = Math.max(0, dev.gasTarget - 5);
    log(`gas target -> ${dev.gasTarget}%`);
  } else if (k === 'b') {
    if (!dev.online) return log('offline, button ignored');
    dev.fan = !dev.fan;
    client.publish(T.event, JSON.stringify({ type: 'button_pressed' }));
    log(`button pressed -> fan ${dev.fan ? 'ON' : 'off'}`);
  } else if (k === 'i') {
    dev.ignoreCommands = !dev.ignoreCommands;
    log(dev.ignoreCommands ? 'now IGNORING commands' : 'answering commands again');
  } else if (k === 'o') {
    if (dev.online) goOffline();
    else connect();
  } else if (k === 'q' || k === '\u0003') {
    log('bye');
    if (dev.online) client.publish(T.status, 'offline', { retain: true, qos: 1 }, () => process.exit(0));
    else process.exit(0);
  }
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const k of chunk) handleKey(k);
});

log('keys: 0-9 gas level, +/- adjust, b button, i ignore commands, o offline/online, q quit');
connect();
