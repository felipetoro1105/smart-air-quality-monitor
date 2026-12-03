// MQTT layer: connects to the public broker, subscribes to the device topics
// and hands parsed messages to the logic module. Contract (HANDOFF section 4.4):
//   {base}/telemetry  device -> backend  {"gas":37,"temp":23.5,"hum":45.0,"fan":false}
//   {base}/cmd        backend -> device  {"id":"<uuid>","action":"fan_on",...}
//   {base}/ack        device -> backend  {"id":"<uuid>","ok":true,"fan":true}
//   {base}/event      device -> backend  {"type":"button_pressed"}
//   {base}/status     device -> backend  "online" / "offline" (retained, last will)
const mqtt = require('mqtt');
const config = require('./config');

const base = config.BASE_TOPIC;
const topics = {
  telemetry: `${base}/telemetry`,
  cmd: `${base}/cmd`,
  ack: `${base}/ack`,
  event: `${base}/event`,
  status: `${base}/status`,
};

let client = null;
let brokerConnected = false;

// handlers = { onTelemetry, onAck, onDeviceEvent, onStatus, onBrokerChange }
function connect(handlers) {
  client = mqtt.connect(config.MQTT_URL, {
    clientId: `${base}-backend-${Math.random().toString(16).slice(2, 8)}`,
    reconnectPeriod: 3000,
  });

  client.on('connect', () => {
    brokerConnected = true;
    console.log(`[mqtt] connected to ${config.MQTT_URL}, base topic "${base}"`);
    client.subscribe([topics.telemetry, topics.ack, topics.event, topics.status]);
    handlers.onBrokerChange?.(true);
  });

  client.on('close', () => {
    if (brokerConnected) console.log('[mqtt] connection closed, retrying...');
    brokerConnected = false;
    handlers.onBrokerChange?.(false);
  });

  client.on('error', (err) => console.error('[mqtt] error:', err.message));

  client.on('message', (topic, buf) => {
    const text = buf.toString();
    try {
      if (topic === topics.status) {
        // Status is a plain string; accept it with or without JSON quotes.
        handlers.onStatus?.(text.replace(/"/g, '').trim());
        return;
      }
      const msg = JSON.parse(text);
      if (topic === topics.telemetry) handlers.onTelemetry?.(msg);
      else if (topic === topics.ack) handlers.onAck?.(msg);
      else if (topic === topics.event) handlers.onDeviceEvent?.(msg);
    } catch (err) {
      console.warn(`[mqtt] ignoring bad message on ${topic}: ${text}`);
    }
  });
}

function publishCommand(cmd) {
  if (!client || !brokerConnected) return false;
  client.publish(topics.cmd, JSON.stringify(cmd), { qos: 0 });
  return true;
}

function isBrokerConnected() {
  return brokerConnected;
}

module.exports = { connect, publishCommand, isBrokerConnected, topics };
