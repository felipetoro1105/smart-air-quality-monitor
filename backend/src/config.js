// Central configuration. The firmware (firmware/sketch.ino) must use the same
// broker and base topic, otherwise the device and the backend will not hear each other.
const path = require('path');

const BROKERS = {
  hivemq: 'mqtt://broker.hivemq.com:1883',
  mosquitto: 'mqtt://test.mosquitto.org:1883', // fallback if HiveMQ is down
};

module.exports = {
  PORT: Number(process.env.PORT) || 3000,

  // Switch broker in one line: change 'hivemq' to 'mosquitto' (also in the firmware).
  MQTT_URL: process.env.MQTT_URL || BROKERS.hivemq,

  // Unique base topic so our messages do not mix with other users of the public broker.
  BASE_TOPIC: process.env.BASE_TOPIC || 'cml-aq-c72191',

  DEFAULT_THRESHOLD: 60,   // gas index (0-100 %) above which the alert starts
  HYSTERESIS: 10,          // alert clears when gas < threshold - HYSTERESIS
  WARNING_MARGIN: 15,      // "warning" (yellow) when gas >= threshold - WARNING_MARGIN
  ACK_TIMEOUT_MS: 5000,    // a command without ack after this time is "failed"
  OFFLINE_AFTER_MS: 10000, // no telemetry for this long -> device considered offline

  DB_FILE: process.env.DB_FILE || path.join(__dirname, '..', 'data', 'aq.db'),
};
