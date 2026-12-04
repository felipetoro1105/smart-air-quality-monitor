# Smart Air Quality Monitor with Automatic Ventilation

An IoT system that measures air quality with a simulated ESP32 and switches a ventilation fan on and off automatically. A simulated ESP32 in Wokwi reads a gas sensor (MQ-2), temperature and humidity (DHT22). It sends the readings over MQTT to a Node.js backend. The backend decides when the air is bad, sends commands back to the device (fan, buzzer, status LEDs), checks that each command was acknowledged, and records every action in a SQLite database. A web dashboard shows the live status, lets the user control the system, and shows the action history, statistics and trends.

Final project for the Computer and Media Lab course, SRH.

![Dashboard](docs/screenshots/dashboard.png)

## Contents

- [Architecture](#architecture)
- [Technology stack](#technology-stack)
- [Hardware and wiring](#hardware-and-wiring)
- [MQTT contract](#mqtt-contract)
- [Decision logic](#decision-logic)
- [Commands and the event model](#commands-and-the-event-model)
- [REST API and live stream](#rest-api-and-live-stream)
- [Setup and running](#setup-and-running)
- [Demo script](#demo-script)
- [Testing](#testing)
- [Limitations](#limitations)
- [Project structure](#project-structure)

## Architecture

```mermaid
flowchart LR
  subgraph Wokwi["Wokwi simulator"]
    ESP["ESP32<br/>MQ-2 gas, DHT22,<br/>button, fan LED,<br/>status LEDs, buzzer"]
  end
  Broker(("MQTT broker<br/>broker.hivemq.com"))
  subgraph Server["Node.js backend"]
    Logic["Decision logic<br/>+ command tracking"]
    DB[("SQLite<br/>readings, events")]
    API["REST API<br/>+ Server-Sent Events"]
  end
  UI["Web dashboard<br/>(browser)"]

  ESP -- "telemetry, ack, event, status" --> Broker
  Broker -- "cmd" --> ESP
  Broker <--> Logic
  Logic --> DB
  Logic --> API
  API <--> UI
```

**The device measures, reports and executes. The backend decides.** All logic lives in the backend: when an alert starts and ends, whether the fan runs in auto mode, the LED colour and the buzzer. That keeps the firmware small. It also means every decision is made in one place and recorded in the database.

The flow for one reading:

1. Every 2 s the ESP32 publishes `{"gas":72,"temp":23.5,"hum":45,"fan":false}`.
2. The backend stores the reading and evaluates it. Gas above the threshold starts an alert.
3. In auto mode the backend sends `fan_on` with a unique id and logs it as `pending`.
4. The ESP32 switches the fan on and answers on the `ack` topic with the same id.
5. The backend marks the command `success`. Without an ack within 5 s it marks it `failed`, and it fails at once if the device is offline.
6. Every change is pushed to the dashboard over Server-Sent Events. The status tiles, chart and history update without reloading.

## Technology stack

| Part | Technology |
|---|---|
| Device | ESP32 DevKit C v4 in [Wokwi](https://wokwi.com), Arduino framework. Libraries: PubSubClient, ArduinoJson 7, DHT sensor library for ESPx |
| Sensors and actuators | MQ-2 gas sensor (analog), DHT22, push button, blue LED as the fan, green/yellow/red status LEDs, buzzer |
| Messaging | MQTT over the public broker `broker.hivemq.com:1883`, with `test.mosquitto.org` as a fallback |
| Backend | Node.js 24, Express 5, MQTT.js 5, built-in `node:sqlite` |
| Database | SQLite (`backend/data/aq.db`, created automatically) |
| Frontend | Plain HTML, CSS and JavaScript, Chart.js 4, Server-Sent Events for live updates |
| Tooling | arduino-cli and the Wokwi VS Code extension; `tools/fake-device.js` for testing without Wokwi |

## Hardware and wiring

The circuit is defined in [`firmware/diagram.json`](firmware/diagram.json).

![Wokwi circuit](docs/screenshots/wokwi.png)

| Component | Pin | ESP32 pin | Notes |
|---|---|---|---|
| MQ-2 gas sensor | AOUT | GPIO 34 | ADC1, so it still works while Wi-Fi is on. Raw 0–4095 is mapped to a 0–100 % gas index |
| MQ-2 gas sensor | VCC / GND | 5V / GND | |
| DHT22 | SDA | GPIO 15 | VCC to 3V3 |
| Push button "Fan toggle" | one side | GPIO 4 | Other side to GND, internal pull-up (pressed = LOW) |
| Blue LED "Fan" | anode | GPIO 26 | Cathode through 220 Ω to GND |
| Green LED "Good" | anode | GPIO 18 | Cathode through 220 Ω to GND |
| Yellow LED "Warning" | anode | GPIO 19 | Cathode through 220 Ω to GND |
| Red LED "Bad" | anode | GPIO 23 | Cathode through 220 Ω to GND |
| Buzzer | + | GPIO 25 | − to GND. Beeps every 400 ms while the alarm is on |

## MQTT contract

All topics start with the base topic `cml-aq-c72191`. That unique prefix keeps our messages separate from other users of the public broker.

| Topic | Direction | Payload |
|---|---|---|
| `cml-aq-c72191/telemetry` | device → backend, every 2 s | `{"gas":37,"temp":23.5,"hum":45.0,"fan":false}` |
| `cml-aq-c72191/cmd` | backend → device | `{"id":"<uuid>","action":"fan_on"}`; actions: `fan_on`, `fan_off`, `buzzer_on`, `buzzer_off`, `set_status` (with `"value":"green\|yellow\|red"`) |
| `cml-aq-c72191/ack` | device → backend | `{"id":"<uuid>","ok":true,"fan":true}` |
| `cml-aq-c72191/event` | device → backend | `{"type":"button_pressed"}` |
| `cml-aq-c72191/status` | device → backend, retained | `online` when connected; `offline` is the MQTT last will, so the broker publishes it if the device disappears |

To switch to the fallback broker, change `MQTT_URL` in [`backend/src/config.js`](backend/src/config.js) and `MQTT_HOST` in [`firmware/sketch.ino`](firmware/sketch.ino).

## Decision logic

All values are in [`backend/src/config.js`](backend/src/config.js). The threshold can be changed from the dashboard.

| Rule | Default |
|---|---|
| Alert **starts** when gas > threshold | threshold 60 % |
| Alert **clears** when gas < threshold − hysteresis. The gap stops the alert flickering on and off around the threshold | hysteresis 10 → clears below 50 % |
| Air status: **bad** (red) while the alert is active, **warning** (yellow) when gas ≥ threshold − 15, otherwise **good** (green) | warning from 45 % |
| Buzzer on while an alert is active, until the user presses *Silence alarm*. The silence resets with the next alert | |
| **Auto mode:** fan on when an alert starts, fan off when it clears. Switching to auto applies the current state at once | default mode |
| **Manual mode:** the backend never switches the fan itself; the user controls it from the dashboard. Fan buttons are refused in auto mode (HTTP 409) | |
| **Button on the device:** toggles the fan locally, even without a broker connection, and reports `button_pressed`. Logged as `button_override`; the backend does not fight it | |
| **Device offline:** status topic `offline` (last will), or no telemetry for 10 s | watchdog 10 s |
| **Reconnect:** when the device comes back online, its first reading resyncs the fan with the alert state in auto mode | |

## Commands and the event model

Every action is stored in the `events` table with a time, type, source, outcome and JSON details.

A command the backend sends to the device is logged first as `pending`. It then becomes:

- `success` when the matching `ack` arrives within 5 s; the latency is stored;
- `failed`, reason `no ack within 5 s`, when no ack arrives in time;
- `failed`, reason `device offline`, immediately, when the device is offline.

The LED-colour and buzzer sync commands are sent without tracking, so they don't fill the history.

| Event type | Source | Meaning |
|---|---|---|
| `device_online` / `device_offline` | device | Connection status changed |
| `alert_started` / `alert_cleared` | backend | Gas crossed the threshold (with hysteresis) |
| `fan_on_auto` / `fan_off_auto` | backend | Automatic fan command (tracked) |
| `manual_fan_on` / `manual_fan_off` | user | Fan command from the dashboard (tracked) |
| `alarm_silenced` | user | Buzzer switched off (tracked) |
| `button_override` | device | Fan toggled with the button on the device |
| `threshold_changed` | user | Threshold changed, with old and new value |
| `mode_changed` | user | Auto ↔ manual |

The statistics are computed from these tables:

- total events;
- command success rate (succeeded, failed, pending);
- events by type;
- alerts in the last 24 h and per day for the last 7 days;
- events per hour by outcome;
- minutes of bad air in the last 24 h;
- average gas, temperature and humidity over the last hour.

![Statistics](docs/screenshots/stats.png)

![Action history](docs/screenshots/history.png)

## REST API and live stream

| Method | Path | Description |
|---|---|---|
| GET | `/api/state` | Current state: last reading, fan, mode, threshold, alert, air status, device online, broker connected |
| GET | `/api/readings?minutes=60` | Readings for the trend chart |
| GET | `/api/events?limit=100&type=&outcome=` | Action history, newest first, with optional filters |
| GET | `/api/stats` | Statistics for the dashboard |
| POST | `/api/commands` | Body `{"action":"fan_on"\|"fan_off"\|"silence"}`. Waits for the outcome; returns `200` on success and `502` on failure |
| PUT | `/api/settings` | Body `{"threshold":70}` and/or `{"mode":"auto"\|"manual"}` |
| GET | `/api/stream` | Server-Sent Events: `state`, `reading`, `event` |

## Setup and running

### Requirements

- Node.js 22.13 or newer. It was developed on Node 24 and uses the built-in `node:sqlite`.
- To run the firmware: VS Code with the [Wokwi extension](https://marketplace.visualstudio.com/items?itemName=wokwi.wokwi-vscode) (free Community licence) and [arduino-cli](https://arduino.github.io/arduino-cli/). Alternatively, use wokwi.com in the browser.

### 1. Backend and dashboard

```powershell
cd backend
npm install
npm start
```

Open <http://localhost:3000>. The backend connects to the broker and creates `backend/data/aq.db` on first start.

### 2a. Device in VS Code (Wokwi extension)

Build the firmware once, after any change to `sketch.ino`. One-time setup:

```powershell
arduino-cli core install esp32:esp32
arduino-cli lib install PubSubClient ArduinoJson "DHT sensor library for ESPx"
```

To build:

```powershell
.\firmware\build.ps1
```

Then in VS Code:

1. Press F1 and run **Wokwi: Select Config File**, then choose `firmware/wokwi.toml`.
2. Press F1 and run **Wokwi: Start Simulator**.

Keep the simulator tab visible, because Wokwi pauses when it's hidden. To change the gas level, click the gas sensor in the diagram; that opens its ppm slider.

### 2b. Device on wokwi.com (alternative)

Create a new ESP32 project. Paste in `sketch.ino` and `diagram.json`, add the libraries from `libraries.txt`, and press ▶.

### 2c. Without Wokwi: fake device

```powershell
cd backend
npm run fake-device
```

It sends the same MQTT messages as the ESP32 and is controlled by keys:

| Key | What it does |
|---|---|
| `0`–`9` | Gas target |
| `+` / `-` | Adjust the gas target |
| `b` | Press the button |
| `i` | Ignore commands, to test the 5 s timeout |
| `o` | Go offline or online |
| `q` | Quit |

## Demo script

Start the backend and the Wokwi simulation, and open the dashboard. In auto mode:

1. **Bad air:** drag the gas slider to the right. You should see `alert_started` and `fan_on_auto`, the red LED, the fan LED on, and the buzzer.
2. **Clean air:** drag the slider to the left. You should see `alert_cleared` and `fan_off_auto`, and the green LED.
3. **Manual control:** click *Manual*, then *Fan on* / *Fan off*. Each command is logged with its latency.
4. **Threshold:** change the threshold. You should see `threshold_changed`, and the alert is re-evaluated at once.
5. **Silence:** during an alert, click *Silence alarm*. The buzzer stops and `alarm_silenced` is logged.
6. **Failure:** pause Wokwi and click *Fan on*. After 5 s it shows `failed`, reason "no ack within 5 s", and after 10 s the device shows offline. Resume the simulation.
7. **Local override:** press the blue button in the diagram. You should see `button_override`.

## Testing

- **Automated end-to-end check.** A script drives `tools/fake-device.js` through the whole demo script and checks the API after each step. It covers:
  - the alert and auto fan, manual commands, the threshold, silence;
  - the 5 s timeout, the button, clearing the alert;
  - offline handling, invalid input, statistics, filters, the SSE stream;
  - reconnecting during an alert.

  All 22 checks pass.
- **Real simulation.** The full demo script was run in Wokwi in VS Code against the public HiveMQ broker, and all event types were recorded with the expected outcomes. Acks typically arrive in 70–250 ms.
- **Dashboard.** Checked in the browser at different window widths.

## Limitations

- **Public broker without authentication or TLS.** Anyone who knows the topic could read or send messages. A real deployment needs a private broker with user accounts and TLS.
- **Late commands.** If the simulation is paused, the broker can deliver a command after the backend has already marked it `failed`. The device then executes it late. The dashboard still shows the correct fan state, because the next reading reports it. A fix would be an expiry time in each command.
- **Gas index, not ppm.** The gas value is the raw ADC reading mapped to 0–100 %, not a calibrated concentration. The MQ-2's default 400 ppm in Wokwi already reads 88 %, so an alert starts as soon as the simulation starts.
- **Single device and single user.** There's no login, and the system has one device, one fan and one threshold.

## Project structure

```
backend/
  package.json
  src/
    server.js       Express app: REST API, SSE stream, static files
    logic.js        Decision logic, command tracking, device state
    mqtt.js         MQTT connection and topics
    db.js           SQLite tables, queries and statistics
    config.js       Broker, topic, threshold and timing settings
  public/           Dashboard (index.html, styles.css, app.js)
  data/             SQLite database (created at runtime, not in git)
firmware/
  sketch.ino        ESP32 firmware
  diagram.json      Wokwi circuit
  libraries.txt     Arduino libraries for wokwi.com
  wokwi.toml        Config for the Wokwi VS Code extension
  build.ps1         Builds the firmware with arduino-cli into firmware/build/
tools/
  fake-device.js    Simulated device for testing without Wokwi
docs/screenshots/   Screenshots used in this README
```

## Repository

GitHub: <https://github.com/felipetoro1105/smart-air-quality-monitor>
