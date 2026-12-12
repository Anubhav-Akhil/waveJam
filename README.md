# waveJam

**Real-time whole-device audio capture and millisecond-synchronized multi-device playback in the browser.**

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-111111?style=flat-square&logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/Dependencies-Zero-111111?style=flat-square)
![Audio](https://img.shields.io/badge/Audio-Web%20Audio%20%2B%20IMA--ADPCM-111111?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-111111?style=flat-square)

WaveJam turns any desktop/laptop into a wireless synchronized audio hub and connects nearby phones, tablets, and speakers directly through their web browsers—with no mobile app installs required. Capture system audio from Spotify, YouTube Music, YouTube, VLC, browser tabs, local files, or microphone/line-in and play it together tightly locked to the same beat.

---

## Key Features

### Audio Capture Studio (Host)
- **Whole Device Audio**: Captures desktop loopback audio (`getDisplayMedia`) with voice echo cancellation, noise suppression, and auto-gain control disabled for clean music fidelity.
- **Browser Tab (Echo-Free)**: Uses `suppressLocalAudioPlayback` to mute a playing music tab locally and route the host PC through the same synchronized playout buffer as connected phones.
- **Local Song / Playlist**: Queue and control `MP3`, `WAV`, `FLAC`, `OGG`, or `M4A` tracks directly from disk with play/pause/seek transport.
- **Groove Test & Line-In**: Built-in 118 BPM synthesizer pulse for instant sync verification, plus raw stereo microphone/line-in capture.
- **Non-Destructive Broadcast Mute**: Pause/mute live broadcast audio (`gain = 0`) while keeping screen/tab sharing active and receiver clocks locked.

### Synchronization & Signal Processing
- **Shared NTP-Style Monotonic Clock**: Continuously aligns every device to the host server clock using lowest-RTT 25% ping filtering (`ClockSync`) and dynamic ping intervals on slower networks.
- **Pitch-Locked PLL Engine**: Uses smoothed error estimation with a `±7.5–10ms` hysteresis deadband so playback stays locked at `1.0x` native pitch with zero warble under routine LAN jitter.
- **Dual Playout Backends**:
  - `AudioWorklet` (`SyncAudioEngine`) on `localhost` / `HTTPS` contexts.
  - Native-thread `AudioBufferSourceNode` scheduler (`ScheduledAudioEngine`) with 96-sample overlap-add crossfades for plain `HTTP` LAN phone connections without certificate prompts.
- **Bluetooth & Hardware Trim**: Per-device offset trim (`-300ms` to `+300ms`, plus one-tap `Bluetooth -140ms` preset) to align wireless speakers precisely.

### Slow-Connection & Congestion Resilience
- **Selectable & Auto-Adaptive Bitrate Profiles**: Automatically steps down bitrate during upload queueing or high receiver RTT (`room:network-advisory`), or lets hosts pick `Ultra-Slow 70k` / `Low-Data 102k` manually.
- **Receiver Adaptive Jitter Cushion**: Dynamically expands local buffer headroom during high jitter or underruns (`adaptiveBufferMs`) and decays cleanly back to room target latency once stable.
- **Zero-Dependency Gzip Asset Delivery**: Compresses static `.html`, `.css`, `.js`, `.svg`, and `.json` responses on the fly when `Accept-Encoding: gzip` is supported.

### Studio UI, Master Controls & Room Lifecycle
- **Dual Theme Architecture**: Matte obsidian studio UI for Hosts (`theme-host`) and warm alabaster mobile-first player (`theme-receiver`) responsive across phones, tablets, and desktops.
- **Host Master Volume Key**: Scale or mute volume across every connected device together in real time, alongside per-receiver 3-band EQ (`Flat`, `Bass`, `Club`, `Vocal`, custom sliders) and gain boost (`0%–250%`).
- **60fps Radial Sunburst Visualizer**: 108-bar `<canvas>` FFT sunburst spectrum and polar waveform reactive to live beats on both Host and Receiver.
- **Instant QR Invite & Clean Disband**: Built-in ISO 18004 QR code generator (Reed-Solomon ECC), 20-second abrupt-disconnect host reclaim grace window, and Host confirmation modal that cleanly disbands the room and redirects listeners home.

---

## Audio Quality & Bandwidth Tiers

| Profile ID | Bitrate | Format & Rate | Packet Interval | Recommended Network |
| :--- | :--- | :--- | :--- | :--- |
| `pcm16` | ~1.54 Mbps | Stereo PCM 16-bit, `48 kHz` | `20 ms` (50 pps) | Strong local Wi-Fi / wired LAN |
| `adpcm` | ~398 kbps | Stereo IMA-ADPCM, `48 kHz` | `20 ms` (50 pps) | Standard Wi-Fi *(default baseline)* |
| `adpcm-eco` | ~199 kbps | Stereo IMA-ADPCM, `24 kHz` | `40 ms` (25 pps) | Moderate Wi-Fi / multi-device relay |
| `adpcm-low` | ~102 kbps | Mono IMA-ADPCM, `24 kHz` | `40 ms` (25 pps) | Crowded hotspots / mobile data |
| `adpcm-ultra` | ~70 kbps | Mono IMA-ADPCM, `16 kHz` | `40 ms` (25 pps) | Very slow 2G/3G or throttled links |
| `auto` | 70–398 kbps | Adaptive ladder (`adpcm` → `adpcm-ultra`) | Dynamic | General & changing network quality |

*(When Host `AudioContext` runs at `44.1 kHz`, downsampled rates scale proportionally to `22.05 kHz` and `14.7 kHz`.)*

---

## Architecture

```mermaid
flowchart LR
  H["Host Browser (Capture Studio)"] -->|"Web Audio + FIR Downsample + JAM1 Binary (WS)"| S["Node.js HTTP/HTTPS + RFC 6455 WS Relay"]
  S -->|"Sync Ping/Pong + Control JSON"| H
  S -->|"JAM1 Binary + Advisory Events"| R1["Mobile / Tablet Receiver (ScheduledAudioEngine)"]
  S -->|"JAM1 Binary + Master Volume"| R2["Desktop / Laptop Receiver (AudioWorklet)"]
```

### Binary `JAM1` Frame Layout (28-Byte Header)

| Byte Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0..3` | `uint32 LE` | Magic | `0x4a414d31` (`'JAM1'`) |
| `4` | `uint8` | Codec | `1` = `PCM16`, `2` = `IMA-ADPCM` |
| `5` | `uint8` | Channels | `1` (Mono) or `2` (Stereo) |
| `6..7` | `uint16 LE` | Generation | Capture stream / bitrate epoch ID |
| `8..11` | `uint32 LE` | Sequence | Monotonic frame index |
| `12..15` | `uint32 LE` | Sample Rate | Effective sample rate (`48000`, `24000`, `16000`, etc.) |
| `16..19` | `uint32 LE` | Frame Count | Audio frames encoded in packet |
| `20..27` | `float64 LE` | Capture Timestamp | Server-clock capture timestamp (`ms`) |
| `28..N` | payload | Audio Data | Interleaved PCM16 or self-syncing per-channel ADPCM nibbles |

---

## Project Structure

```text
.
├── package.json                 # Node >=20 module manifest (zero external runtime deps)
├── render.yaml                  # Render.com one-click full-stack WebSocket deploy
├── Dockerfile                   # Container image for Railway, Fly.io, Koyeb, VPS
├── vercel.json                  # Optional Vercel static frontend (pairs with Cloud Relay URL)
├── server/
│   ├── index.js                 # HTTP/HTTPS static server with gzip, CORS, & online APIs
│   ├── ws.js                    # Zero-dependency RFC 6455 WebSocket server & heartbeat relay
│   ├── rooms.js                 # Room lifecycle, host token reclaim, disband, congestion advisory
│   ├── tunnel.js                # Public HTTPS tunnel manager (cloudflared, ngrok, OpenSSH)
│   └── network.js               # LAN IPv4 interface discovery for QR sharing
├── public/
│   ├── index.html               # Host Studio, Lobby (Home/Broadcast/Join), Receiver & modals
│   ├── styles.css               # Responsive dual-theme styling (Host Dark / Receiver Light)
│   └── js/
│       ├── app.js               # Client state controller, WebSocket sync, adaptive bitrate UI
│       ├── dsp-core.js          # Shared JAM1 pack/unpack, ADPCM, FIR downsampler, SyncAudioEngine
│       ├── capture-engine.js    # getDisplayMedia / file / mic / synth capture & coalescing
│       ├── capture-worklet.js   # AudioWorklet capture tap (20ms quantum framing)
│       ├── player-engine.js     # SyncPlayerEngine, ScheduledAudioEngine, 3-band EQ & limiter
│       ├── player-worklet.js    # Dedicated audio-thread SyncAudioEngine processor
│       ├── clock-sync.js        # RTT-filtered NTP clock sync & jitter estimation
│       ├── visualizer.js        # 60fps 108-bar radial sunburst & waveform canvas renderer
│       └── qrcode.js            # Dependency-free ISO 18004 QR code & Reed-Solomon generator
└── tests/
    └── run-tests.js             # End-to-end unit & integration suite
```

---

## Quick Start

### Prerequisites
- **Node.js `20.0.0+`** (no `npm install` needed — zero external dependencies)
- **Host browser**: Desktop Chrome or Edge (for `getDisplayMedia` system/tab audio capture)
- **Receiver browsers**: Any modern mobile or desktop browser (Chrome, Safari, Edge, Firefox)

### Run Locally

```bash
git clone https://github.com/Anubhav-Akhil/waveJam.git
cd waveJam
npm start
```

1. Open **`http://localhost:3000`** on your Host PC, go to **Broadcast**, and click **Launch Jam Room**.
2. Choose an audio source:
   - **Whole Device Audio** → pick **Entire Screen** → enable **"Also share system audio"** → click **Share**.
   - **Browser Tab (Echo-Free)** → pick a tab playing YouTube Music / Spotify Web / YouTube for automatic local echo cancellation.
   - **Local Song / Playlist** or **118 BPM Groove Test / Mic**.
3. On phones or other laptops on the same Wi-Fi, scan the **QR Invite** code (or open `http://<LAN-IP>:3000/?room=CODE`) and tap the center Play button to start synced audio.

> **Same-Room Acoustic Echo Tip:** Desktop apps captured via *Whole Device Audio* still output instantaneously on the host speakers (`0ms`) while network receivers play buffered (`120ms` default). To avoid hearing an echo when devices are in the same room, plug headphones into the host PC, mute the host OS speakers while capturing (after setting browser volume), or use **Browser Tab (Echo-Free)** / **Local Song**.

---

## Dual Jamming Modes: Same Wi-Fi + Online Anywhere

WaveJam supports **both** connection styles seamlessly from the Broadcast lobby or QR modal:

1. **Same Wi-Fi:** Zero-internet `http://<LAN-IP>:3000` sharing at `120ms` tight sync and `398 kbps` stereo ADPCM.
2. **Online Anywhere:** Pick **Online Anywhere** in Broadcast Setup or inside the room QR card to share over 4G/5G mobile data (`Smart Auto 77k–398k`, `260ms` sync buffer). When running locally on a PC, WaveJam automatically opens a public HTTPS link (`cloudflared`, `ngrok`, or built-in OpenSSH `localhost.run`); or deploy permanently using [render.yaml](render.yaml) (Render) or [Dockerfile](Dockerfile) (Railway, Fly.io, VPS).

---

## Environment Variables & HTTPS

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP/HTTPS and WebSocket listen port |
| `SSL_CERT` | — | Path to TLS certificate PEM file (enables HTTPS/WSS) |
| `SSL_KEY` | — | Path to TLS private key PEM file |

`getDisplayMedia` requires a secure context (`localhost` or `https://`) on the **Host** browser. Receivers on phones can connect over plain `http://<LAN-IP>:3000` on local Wi-Fi or via `https://` public tunnel / cloud URLs over 4G/5G mobile data:

```bash
SSL_CERT=cert.pem SSL_KEY=key.pem npm start
```

### API Endpoints
- `GET /api/health` — Returns server readiness and active room/client summary JSON.
- `GET /api/network-info` — Returns protocol, port, detected LAN IPv4 origins, and active public/tunnel URL.
- `GET /api/online-status` — Reports tunnel state, available engines (`cloudflared`, `ngrok`, `ssh`), and public invite URL.
- `POST /api/tunnel/start` *(local Host only)* — Launches an HTTPS public tunnel (`auto`, `cloudflared`, `ngrok`, or `ssh`).
- `POST /api/tunnel/stop` *(local Host only)* — Stops the active public tunnel.
- `POST /api/online/custom-url` *(local Host only)* — Sets or clears a custom HTTPS public invite URL for QR generation.

---

## Testing

Run the automated test suite covering packet serialization, ADPCM fidelity, FIR downsampling tiers, PLL pitch locking under jitter, ISO QR generation, HTTP gzip compression, WebSocket resilience, room reclaim/disband, and visualizer rendering:

```bash
npm test
```

---

## License

Released under the [MIT License](package.json).
