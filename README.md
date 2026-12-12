# WaveJam — Whole-Device Audio Capture & Multi-Device Sync

Capture audio from your device (Spotify, YouTube Music, YouTube, VLC, games, local files, or mic) and play it tightly synchronized across all connected phones, laptops, and Bluetooth speakers.

## Quick Start

1. Start the server (requires Node.js 20+):
   ```bash
   npm start
   ```
2. On the **Host PC** (where music is playing), open **http://localhost:3000** in Chrome or Edge and click **Launch Jam Room**.
3. On **other devices** (phones, tablets, laptops on the same Wi-Fi), scan the **QR Invite** code or open the LAN URL printed in the terminal (e.g. `http://192.168.1.x:3000/?room=CODE`).
4. On each listener device, click **Tap to Start Synced Audio**.

## Audio Capture Modes

- **Whole Device Audio (Windows Chrome / Edge)**:
  - Click **Whole Device Audio** → Select **Entire Screen** → Turn ON **"Also share system audio"** → Click **Share**.
  - Captures all system audio going to speakers (Spotify desktop app, YT Music, YouTube, media players, etc.) in stereo 48kHz.
- **Browser Tab (Echo-Free Room Sync)**:
  - Ideal when playing from YouTube, YouTube Music, or Spotify Web Player in a browser tab in the **same room** as connected phones.
  - Uses `suppressLocalAudioPlayback: true` to mute the source tab locally while playing the host's own speakers through the exact same synchronized buffer as every phone.
- **Local Song / Playlist**:
  - Pick or queue MP3, WAV, FLAC, OGG, or M4A files directly from your device with play/pause/seek transport.
- **Groove Test / Mic**:
  - Built-in 118 BPM synth groove for instant sync testing, or capture a microphone / USB audio interface.

## Synchronization & Key Features

- **Shared Monotonic Clock**: Every device continuously synchronizes its clock against the server via RTT-filtered NTP ping/pong (`±1–5ms` on Wi-Fi) with adaptive ping intervals on high-latency mobile links.
- **Pitch-Locked PLL Sync**: Uses a hysteresis pitch lock (`±7.5–10ms` deadband keeping playback locked at `1.0x` native pitch) across both `AudioWorklet` (Host/HTTPS) and `AudioBufferSourceNode` scheduling (HTTP LAN phones), eliminating pitch warble while keeping speakers tight.
- **Slow-Connection Adaptive Streaming**: Supports `Smart Auto (70–398 kbps)` plus selectable **`Ultra-Slow 70k (16kHz Mono)`**, **`Low-Data 102k (24kHz Mono)`**, **`Eco Stereo 199k`**, **`ADPCM 398k`**, and **`Hi-Fi PCM 1.5M`** profiles with server backpressure advisories, gzip asset delivery, and automatic receiver jitter cushioning.
- **Host Master Volume, Mute & Room Disband**: Control volume for every connected device at once, mute/pause capture without interrupting screen share, and cleanly close & disband rooms with confirmation and automatic listener redirect.
- **Bluetooth Speaker Trim & 3-Band EQ**: Tune individual device sync (`-300ms` to `+300ms`, including one-tap `Bluetooth -140ms`) and shape Bass/Mid/Treble EQ with a 60fps 108-bar radial `<canvas>` audio visualizer.
- **Same-Room Acoustic Echo**: In *Whole Device Audio* mode, desktop players output immediately (`0ms`) while listeners buffer at the room sync latency (`120ms` default). Use headphones or **Browser Tab (Echo-Free)** / **Local Song** so the host laptop syncs through the exact same buffer.

## Tests

```bash
npm test
```

## Optional HTTPS

`getDisplayMedia` requires `localhost` or `https://` on the **Host** device (listeners on phones work directly over plain `http://<LAN-IP>:3000` with zero certificate prompts). To host capture from another machine over LAN or the internet, provide TLS certs or run behind a tunnel (e.g. Cloudflare Tunnel / ngrok):

```bash
SSL_CERT=cert.pem SSL_KEY=key.pem npm start
```
