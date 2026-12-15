# Architecture diagrams

All diagrams are [Mermaid](https://mermaid.js.org/) and render directly on GitHub.

## 1. System architecture

```mermaid
flowchart LR
  subgraph Device["Device layer"]
    ESP["ESP32-S3 firmware<br/>(Wokwi simulation)"]
    SIM["Built-in web simulator<br/>(browser)"]
    MOT["Browser Motion API<br/>(optional fall detection)"]
  end
  subgraph Net["Network layer"]
    BROKER[("HiveMQ public MQTT broker<br/>wss://broker.hivemq.com:8884/mqtt")]
  end
  subgraph App["Application layer - browser (PWA)"]
    MQTTJS["mqtt.js client"]
    LOGIC["Vitals handling<br/>+ alert rules"]
    UI["Dashboard · anatomy overlay<br/>Live Monitoring · Alerts"]
    LS[("localStorage<br/>history, reminders, settings")]
    SW["Service worker<br/>offline app shell"]
  end
  subgraph Cloud["Cloud layer - Vercel"]
    STATIC["Static hosting<br/>+ security headers"]
    FN["/api/gemini<br/>serverless proxy"]
  end
  GEM["Google Gemini API"]

  ESP -- "publish vitals / events" --> BROKER
  SIM -- "publish vitals / events" --> BROKER
  MOT --> LOGIC
  BROKER -- "subscribe savonia/healthband/+/vitals" --> MQTTJS
  MQTTJS --> LOGIC --> UI
  LOGIC --> LS
  UI -- "POST feature + prompt (same origin)" --> FN
  FN -- "x-goog-api-key (server only)" --> GEM
  STATIC --> SW
  STATIC --> UI
```

## 2. Component diagram

```mermaid
flowchart TB
  subgraph Browser["index.html (single page app)"]
    NAV["Navigation / tabs<br/>switchTab()"]
    SIMC["Device Simulator<br/>SCENARIOS, sendOnce(), startSimulator()"]
    MQC["MQTT module<br/>mqttConnect / mqttPublish / message handler"]
    DIAL["updateLiveDials()<br/>vital state + alert rules"]
    ALERT["Notification Center<br/>pushAlert(), renderAlerts()"]
    MON["Live Monitoring<br/>Chart.js charts"]
    AI["AI modules<br/>Doctor · floating chat · Symptom Checker · Skin AI"]
    UTIL["Utilities<br/>escHtml(), i18n tl(), theme, °C/°F"]
    STORE["Storage<br/>shv6, shReminders, shLang, shDark"]
  end
  ANAT["dashboard-anatomy.js/.css<br/>hotspots, SVG overlay, info panel"]
  API["api/gemini.js<br/>validation + proxy"]

  SIMC --> MQC
  MQC --> DIAL
  DIAL --> ALERT
  DIAL --> MON
  DIAL --> ANAT
  AI -- "requestGemini()" --> API
  UTIL --- MQC
  AI --- STORE
```

## 3. Deployment diagram

```mermaid
flowchart LR
  DEV["Developer machine<br/>git push"] --> GH["GitHub repository<br/>rafymehrab2000-sketch/savonia-healthband"]
  GH -- "auto-deploy on push<br/>(branch = preview, main = production)" --> VER
  subgraph VER["Vercel project"]
    CDN["Static assets (CDN)<br/>index.html, JS, CSS, webp, sw.js"]
    FNX["Serverless function<br/>api/gemini.js"]
    ENV[["Environment variables<br/>GEMINI_API_KEY · GEMINI_MODEL<br/>HEALTHBAND_ORIGIN (optional)"]]
  end
  ENV -.-> FNX
  USER["User browser"] -- "HTTPS" --> CDN
  USER -- "WSS" --> HIVE[("HiveMQ broker")]
  USER -- "HTTPS POST /api/gemini" --> FNX
  FNX -- "HTTPS" --> GOOGLE["generativelanguage.googleapis.com"]
  WOKWI["Wokwi ESP32-S3 simulation"] -- "MQTT" --> HIVE
```

## 4. Data flow - sensor reading to alert

```mermaid
sequenceDiagram
  participant D as ESP32-S3 / web simulator
  participant B as MQTT broker
  participant A as Web app (mqtt.js)
  participant R as Alert rules
  participant U as UI (dashboard, charts, anatomy)
  D->>B: PUBLISH savonia/healthband/SIM001/vitals (JSON, QoS 1)
  B->>A: message on subscribed topic
  A->>A: JSON.parse, normalise format A/B, ignore malformed
  A->>U: updateLiveDials(hr, spo2, temp, acc)
  A->>R: evaluate thresholds
  R-->>U: pushAlert(warning / critical) + highlight anatomy region
  Note over D,B: Fall / fever / tachycardia / hypoxia also PUBLISH to .../SIM001/events
```

## 5. Data flow - AI request

```mermaid
sequenceDiagram
  participant U as User
  participant F as Frontend
  participant P as /api/gemini
  participant G as Google Gemini
  U->>F: ask question / upload skin photo
  F->>U: consent prompt (data is sent to Google Gemini)
  F->>P: POST {feature, contents} (JSON, same origin)
  P->>P: check method, Origin, content type, feature allow-list, size limits, image type
  P->>G: generateContent (key in header, per-feature token limit, 20 s timeout)
  G-->>P: candidates
  P-->>F: only the final text (thought parts removed)
  F-->>U: render answer (escaped)
```

## 6. Alert state logic

```mermaid
flowchart TD
  V["New reading (hr, spo2, temp, acc)"] --> H{"hr below 60 or above 100?"}
  H -- yes --> HW["warning - heart region"]
  V --> S{"spo2 below 95?"}
  S -- yes --> SC["critical - lungs"]
  S -- no --> S2{"spo2 below 97?"}
  S2 -- yes --> SW["warning - lungs"]
  V --> T{"temp 38.5 or higher?"}
  T -- yes --> TC["critical - temperature"]
  T -- no --> T2{"temp 37.5 or higher?"}
  T2 -- yes --> TW["warning - temperature"]
  V --> M{"acc above 25 m/s²?"}
  M -- yes --> MC["critical - possible fall"]
```
