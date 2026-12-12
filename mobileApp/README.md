# waveJam Mobile (`mobileApp`)

React Native + native Android Kotlin engine for capturing **whole-device Android system audio** (Spotify, YouTube Music, YouTube, etc. via `MediaProjection` + `AudioPlaybackCapture`) and playing tightly synchronized multi-device streams via native low-latency `AudioTrack`.

## Architecture

- **React Native UI (`App.tsx`, `src/`)**:
  - **Home / Join / Broadcast** lobby with mandatory Host & Receiver names (`<Name>'s Jam` default room title).
  - **Join QR Scanner**: Native Google Play Services Code Scanner (`GmsBarcodeScanning`) with auto-zoom and zero extra camera permissions.
  - **Active Room View**: `react-native-svg` 56-spoke circular radial sunburst spectrum (`Bars` / `Wave`), Host Capture Studio (Whole Device Audio, Live Mic, Mute/Pause broadcast, Capture Boost, Room Buffer, Stream Quality, Master Volume), Receiver Tuning Deck (Volume & Boost, Bluetooth `-140ms` Trim, 3-Band Biquad EQ, Live Telemetry), Jam Squad, Vibes & Notes emoji bursts + note composer, and animated floating mini player dock on scroll.
- **Native Android Kotlin Engine (`android/app/src/main/java/com/wavejammobile/`)**:
  - `JamProtocol.kt`: Wire-compatible 28-byte `JAM1` binary header, FIR downsampler, and IMA-ADPCM codec matching `public/js/dsp-core.js`.
  - `ClockSyncClient.kt`: NTP-style `sync:ping`/`sync:pong` clock lock matching `public/js/clock-sync.js`.
  - `WaveJamCaptureService.kt`: Android 10+ `ForegroundService` (`mediaProjection|microphone`) streaming device playback or mic audio directly over native `OkHttp` binary WebSockets with self-UID exclusion.
  - `WaveJamPlayerEngine.kt`: Hardware `AudioTimestamp`-aligned `AudioTrack` playback with smooth PLL drift lock and 3-band Biquad EQ.
  - `WaveJamCoordinator.kt` & `WaveJamModule.kt`: Native WebSocket lifecycle, adaptive network codec degradation, and React Native JS event bridge.

## Build & Install APK (Zero-Install Cloud Option)

You do **not** need Android Studio on your PC:
1. Open the GitHub repository -> **Actions** -> **Build Android APK** ([.github/workflows/build-android.yml](../.github/workflows/build-android.yml)).
2. Open the latest workflow run -> download the **`WaveJamMobile-APK`** artifact -> unzip **`app-release.apk`** and install it on your Android 10+ phone.

## Build Locally on Windows (Optional)

### Prerequisites (one-time on Windows)
1. Install **JDK 17** (e.g., Eclipse Temurin 17) and set `JAVA_HOME`.
2. Install **Android Studio** (includes Android SDK + Platform Tools `adb`).
   - Add `%LOCALAPPDATA%\Android\Sdk` as `ANDROID_HOME`.
   - Add `%LOCALAPPDATA%\Android\Sdk\platform-tools` to `PATH`.
3. Enable **USB Debugging** on your Android phone (Android 10+ required for Whole Device Audio capture) and connect it via USB (`adb devices`).

### Commands
```bash
cd mobileApp
npx react-native run-android
```

Or to generate an installable release/debug APK:
```bash
cd mobileApp/android
gradlew.bat assembleDebug
```
Then install `mobileApp/android/app/build/outputs/apk/debug/app-debug.apk` on your Android phone.

> **Note:** Tap the top connection pill (`Connecting…` / `Connected`) inside the app at any time to switch between your **Online Render URL** (`https://wavejam.onrender.com` or your Singapore Render service URL) and a **Same Wi-Fi LAN IP** (`http://192.168.x.x:3000`).
