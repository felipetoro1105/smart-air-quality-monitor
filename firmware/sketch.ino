// Smart Air Quality Monitor - ESP32 firmware for the Wokwi simulator.
//
// The device only measures, reports and executes. All decisions (alert, fan in auto
// mode, LED colour, buzzer) are made by the Node.js backend.
//
// MQTT contract (must match backend/src/config.js and mqtt.js):
//   {BASE}/telemetry  -> every 2 s  {"gas":37,"temp":23.5,"hum":45.0,"fan":false}
//   {BASE}/cmd        <- {"id":"<uuid>","action":"fan_on|fan_off|buzzer_on|buzzer_off|set_status","value":"green|yellow|red"}
//   {BASE}/ack        -> {"id":"<uuid>","ok":true,"fan":true}
//   {BASE}/event      -> {"type":"button_pressed"}
//   {BASE}/status     -> "online" / "offline" (retained, "offline" is the last will)

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include "DHTesp.h"

// ---------------- Configuration ----------------
const char* WIFI_SSID = "Wokwi-GUEST";        // Wokwi's simulated Wi-Fi, no password
const char* WIFI_PASS = "";
const char* MQTT_HOST = "broker.hivemq.com";  // fallback: "test.mosquitto.org" (change in the backend too)
const int   MQTT_PORT = 1883;

#define BASE "cml-aq-c72191"                    // same base topic as the backend
const char* T_TELEMETRY = BASE "/telemetry";
const char* T_CMD       = BASE "/cmd";
const char* T_ACK       = BASE "/ack";
const char* T_EVENT     = BASE "/event";
const char* T_STATUS    = BASE "/status";

// ---------------- Pins ----------------
const int PIN_GAS    = 34;  // MQ-2 analog out (ADC1 pin: still works while Wi-Fi is on)
const int PIN_DHT    = 15;  // DHT22 data
const int PIN_BUTTON = 4;   // push button to GND, internal pull-up
const int PIN_FAN    = 26;  // "fan" (blue LED)
const int PIN_GREEN  = 18;  // air status LEDs
const int PIN_YELLOW = 19;
const int PIN_RED    = 23;
const int PIN_BUZZER = 25;

// Raw ADC range mapped to the 0-100 % gas index. Adjust after watching the
// "raw" value in the serial monitor while moving the gas sensor slider.
const int GAS_RAW_MIN = 0;
const int GAS_RAW_MAX = 4095;

const unsigned long TELEMETRY_MS = 2000;

// ---------------- State ----------------
WiFiClient net;
PubSubClient mqtt(net);
DHTesp dht;

bool fanOn = false;
bool buzzerOn = false;
unsigned long lastTelemetry = 0;
unsigned long lastMqttAttempt = 0;

int lastButton = HIGH;
unsigned long lastButtonChange = 0;

// ---------------- Outputs ----------------
void setFan(bool on) {
  fanOn = on;
  digitalWrite(PIN_FAN, on ? HIGH : LOW);
}

void setStatusLeds(const char* color) {
  digitalWrite(PIN_GREEN,  strcmp(color, "green")  == 0 ? HIGH : LOW);
  digitalWrite(PIN_YELLOW, strcmp(color, "yellow") == 0 ? HIGH : LOW);
  digitalWrite(PIN_RED,    strcmp(color, "red")    == 0 ? HIGH : LOW);
}

void setBuzzer(bool on) {
  buzzerOn = on;
  if (!on) noTone(PIN_BUZZER);
}

// Alarm sound: beep on/off every 400 ms while the buzzer is enabled.
void updateBuzzer() {
  static bool beeping = false;
  bool phase = buzzerOn && ((millis() / 400) % 2 == 0);
  if (phase != beeping) {
    beeping = phase;
    if (phase) tone(PIN_BUZZER, 1000);
    else noTone(PIN_BUZZER);
  }
}

// ---------------- MQTT ----------------
void publishTelemetry() {
  int raw = analogRead(PIN_GAS);
  int gas = map(constrain(raw, GAS_RAW_MIN, GAS_RAW_MAX), GAS_RAW_MIN, GAS_RAW_MAX, 0, 100);
  TempAndHumidity th = dht.getTempAndHumidity();

  JsonDocument doc;
  doc["gas"] = gas;
  if (!isnan(th.temperature)) doc["temp"] = round(th.temperature * 10) / 10.0;
  if (!isnan(th.humidity))    doc["hum"]  = round(th.humidity * 10) / 10.0;
  doc["fan"] = fanOn;

  char buf[128];
  serializeJson(doc, buf);
  mqtt.publish(T_TELEMETRY, buf);
  Serial.printf("raw %d -> %s\r\n", raw, buf);
}

// A command arrived from the backend: execute it and acknowledge it.
void onMessage(char* topic, byte* payload, unsigned int length) {
  JsonDocument cmd;
  if (deserializeJson(cmd, payload, length)) return;  // ignore invalid JSON

  const char* id = cmd["id"] | "";
  const char* action = cmd["action"] | "";
  bool ok = true;

  if (strcmp(action, "fan_on") == 0)            setFan(true);
  else if (strcmp(action, "fan_off") == 0)      setFan(false);
  else if (strcmp(action, "buzzer_on") == 0)    setBuzzer(true);
  else if (strcmp(action, "buzzer_off") == 0)   setBuzzer(false);
  else if (strcmp(action, "set_status") == 0)   setStatusLeds(cmd["value"] | "");
  else ok = false;

  JsonDocument ack;
  ack["id"] = id;
  ack["ok"] = ok;
  ack["fan"] = fanOn;
  char buf[128];
  serializeJson(ack, buf);
  mqtt.publish(T_ACK, buf);
  Serial.printf("cmd %s -> ack %s\r\n", action, ok ? "ok" : "error");
}

void connectMqtt() {
  String clientId = String(BASE) + "-esp32-" + String((uint32_t)esp_random(), HEX);
  Serial.printf("MQTT connecting to %s ... ", MQTT_HOST);
  // Last will: if the device disappears, the broker publishes "offline" for us.
  if (mqtt.connect(clientId.c_str(), nullptr, nullptr, T_STATUS, 1, true, "offline")) {
    Serial.println("connected");
    mqtt.publish(T_STATUS, "online", true);
    mqtt.subscribe(T_CMD);
  } else {
    Serial.printf("failed (state %d), retrying\r\n", mqtt.state());
  }
}

// ---------------- Button ----------------
// Local override: toggles the fan directly and tells the backend about it.
void checkButton() {
  int now = digitalRead(PIN_BUTTON);
  if (now != lastButton && millis() - lastButtonChange > 50) {
    lastButtonChange = millis();
    lastButton = now;
    if (now == LOW) {  // pressed (pull-up: LOW = pressed)
      setFan(!fanOn);
      mqtt.publish(T_EVENT, "{\"type\":\"button_pressed\"}");
      publishTelemetry();  // report the new fan state right away
      Serial.printf("button -> fan %s\r\n", fanOn ? "ON" : "off");
    }
  }
}

// ---------------- Setup and loop ----------------
void setup() {
  Serial.begin(115200);
  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_FAN, OUTPUT);
  pinMode(PIN_GREEN, OUTPUT);
  pinMode(PIN_YELLOW, OUTPUT);
  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  setFan(false);
  setStatusLeds("off");
  dht.setup(PIN_DHT, DHTesp::DHT22);

  Serial.print("WiFi connecting");
  WiFi.begin(WIFI_SSID, WIFI_PASS, 6);  // channel 6 skips the scan in Wokwi
  while (WiFi.status() != WL_CONNECTED) {
    delay(250);
    Serial.print(".");
  }
  Serial.println(" connected");

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMessage);
  mqtt.setBufferSize(512);
}

void loop() {
  if (!mqtt.connected()) {
    if (millis() - lastMqttAttempt > 3000) {
      lastMqttAttempt = millis();
      connectMqtt();
    }
  } else {
    mqtt.loop();
    if (millis() - lastTelemetry >= TELEMETRY_MS) {
      lastTelemetry = millis();
      publishTelemetry();
    }
  }
  checkButton();  // works even without the broker (local override)
  updateBuzzer();
  delay(10);
}
