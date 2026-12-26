import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
  AppUpdateInfo,
  HostOverlayStyle,
  IslandCalibPreset,
  OfflineFileItem,
  OfflineIpInfo,
  OverlayConfig,
  PartyCapabilities,
  PartyConfig,
  ReceiverOverlayStyle,
} from '../types/jam';

const NativeBridge = NativeModules.WaveJamNative;
const emitter = NativeBridge ? new NativeEventEmitter(NativeBridge) : null;

export interface ParsedQrPayload {
  roomCode: string;
  url: string | null;
  origin: string | null;
}

export function parseScannedQrPayload(rawText: string): ParsedQrPayload | null {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (/^javascript:/i.test(text) || /^data:/i.test(text) || /^vbscript:/i.test(text)) {
    return null;
  }

  const normalizedUrl =
    /^https?:\/\//i.test(text) || /^wavejam:\/\//i.test(text)
      ? text
      : /^[^\s/?#]+\.[^\s/?#]+([/?#]|$)/i.test(text) && /[?&]room=/i.test(text)
        ? `https://${text}`
        : null;

  if (normalizedUrl) {
    const queryMatch = normalizedUrl.match(/[?&#]room=([A-Za-z0-9_-]{2,16})/i);
    if (queryMatch) {
      let origin: string | null = null;
      const httpMatch = normalizedUrl.match(/^(https?:\/\/[^/?#\s]+)/i);
      if (httpMatch) {
        origin = httpMatch[1];
      }
      return {
        roomCode: queryMatch[1].toUpperCase(),
        url: /^https?:\/\//i.test(normalizedUrl) ? normalizedUrl : null,
        origin,
      };
    }
    const deepMatch = normalizedUrl.match(/^wavejam:\/\/(?:room|join)\/([A-Za-z0-9_-]{2,16})/i);
    if (deepMatch) {
      return {
        roomCode: deepMatch[1].toUpperCase(),
        url: null,
        origin: null,
      };
    }
    return null;
  }

  const bare = text.toUpperCase().replace(/^(?:ROOM|CODE)[:=\s]+/, '').trim();
  if (/^[A-Z0-9_-]{2,16}$/.test(bare)) {
    return {
      roomCode: bare,
      url: null,
      origin: null,
    };
  }
  return null;
}

export function normalizeServerUrl(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '');
  if (!clean) return 'https://wavejam.anubhavakhil.workers.dev';
  if (/^https?:\/\//i.test(clean) || /^wss?:\/\//i.test(clean)) return clean;
  if (
    /^(localhost|127\.|10\.|172\.|192\.168\.)/i.test(clean) ||
    /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(clean)
  ) {
    return clean.includes(':') ? `http://${clean}` : `http://${clean}:3000`;
  }
  return `https://${clean}`;
}

export const WaveJamNative = {
  isAvailable: Boolean(NativeBridge && Platform.OS === 'android'),

  addListener(event: string, cb: (payload: any) => void) {
    if (!emitter) return { remove: () => {} };
    return emitter.addListener(event, cb);
  },

  connect(serverUrl: string) {
    NativeBridge?.connect(serverUrl);
  },

  disconnect() {
    NativeBridge?.disconnect();
  },

  createRoom(opts: {
    roomTitle?: string;
    roomCode?: string;
    name: string;
    codec: string;
    targetLatencyMs: number;
    isOnline?: boolean;
  }) {
    NativeBridge?.createRoom(opts);
  },

  joinRoom(opts: { roomCode: string; name: string }) {
    NativeBridge?.joinRoom(opts);
  },

  reclaimRoom(opts: {
    roomCode: string;
    hostToken: string;
    roomTitle?: string;
    name: string;
  }) {
    NativeBridge?.reclaimRoom(opts);
  },

  leaveRoom() {
    NativeBridge?.leaveRoom();
  },

  closeRoom() {
    NativeBridge?.closeRoom();
  },

  async requestSystemAudioCapture(codec: string, isOnline: boolean): Promise<boolean> {
    if (!NativeBridge) throw new Error('Native Android audio engine unavailable');
    return NativeBridge.requestSystemAudioCapture(codec, isOnline);
  },

  async startMicCapture(codec: string, isOnline: boolean): Promise<boolean> {
    if (!NativeBridge) throw new Error('Native Android audio engine unavailable');
    return NativeBridge.startMicCapture(codec, isOnline);
  },

  stopCapture() {
    NativeBridge?.stopCapture();
  },

  setCaptureMuted(muted: boolean) {
    NativeBridge?.setCaptureMuted(muted);
  },

  setInputGain(gain: number) {
    NativeBridge?.setInputGain(gain);
  },

  setCodec(codec: string, isOnline: boolean) {
    NativeBridge?.setCodec(codec, isOnline);
  },

  setHostTargetLatency(ms: number) {
    NativeBridge?.setHostTargetLatency(ms);
  },

  setHostMasterVolume(vol: number) {
    NativeBridge?.setHostMasterVolume(vol);
  },

  setHostMemberSpatialMode(targetId: string, mode: string) {
    NativeBridge?.setHostMemberSpatialMode?.(targetId, mode);
  },

  setHostSpatialBatch(assignments: Record<string, string>, preset = '') {
    NativeBridge?.setHostSpatialBatch?.(assignments, preset);
  },

  setMySpatialMode(mode: string) {
    NativeBridge?.setMySpatialMode?.(mode);
  },

  enableReceiverAudio() {
    NativeBridge?.enableReceiverAudio();
  },

  disableReceiverAudio() {
    NativeBridge?.disableReceiverAudio();
  },

  setReceiverMuted(muted: boolean) {
    NativeBridge?.setReceiverMuted(muted);
  },

  setReceiverVolume(vol: number) {
    NativeBridge?.setReceiverVolume(vol);
  },

  setDeviceTrim(ms: number) {
    NativeBridge?.setDeviceTrim(ms);
  },

  setEq(bass: number, mid: number, treble: number) {
    NativeBridge?.setEq(bass, mid, treble);
  },

  setAutoSync(enabled: boolean, asHost = false) {
    NativeBridge?.setAutoSync?.(enabled, asHost);
  },

  setUiForeground(foreground: boolean) {
    NativeBridge?.setUiForeground?.(foreground);
  },

  resyncNow() {
    NativeBridge?.resyncNow?.();
  },

  sendChat(text: string) {
    NativeBridge?.sendChat(text);
  },

  sendReaction(emoji: string) {
    NativeBridge?.sendReaction(emoji);
  },

  async scanQrCode(): Promise<string> {
    if (!NativeBridge) throw new Error('QR scanner requires Android Play Services');
    return NativeBridge.scanQrCode();
  },

  async getPref(key: string): Promise<string> {
    if (!NativeBridge) return '';
    return NativeBridge.getPref(key);
  },

  setPref(key: string, val: string) {
    NativeBridge?.setPref(key, val);
  },

  copyText(text: string) {
    NativeBridge?.copyText(text);
  },

  async startOfflineServer(preferredPort = 3000): Promise<{ port: number; ips: OfflineIpInfo[] }> {
    if (!NativeBridge) throw new Error('Native Android offline engine unavailable');
    return NativeBridge.startOfflineServer(preferredPort);
  },

  stopOfflineServer() {
    NativeBridge?.stopOfflineServer();
  },

  async getOfflineIps(): Promise<OfflineIpInfo[]> {
    if (!NativeBridge) return [];
    return NativeBridge.getOfflineIps();
  },

  async getSuggestedOfflineIps(): Promise<OfflineIpInfo[]> {
    if (!NativeBridge?.getSuggestedOfflineIps) return [];
    return NativeBridge.getSuggestedOfflineIps();
  },

  startOfflineDiscovery() {
    NativeBridge?.startOfflineDiscovery();
  },

  stopOfflineDiscovery() {
    NativeBridge?.stopOfflineDiscovery();
  },

  async pickOfflineAudioFiles(): Promise<OfflineFileItem[]> {
    if (!NativeBridge) throw new Error('Native Android file picker unavailable');
    return NativeBridge.pickOfflineAudioFiles();
  },

  async pickOfflineAudioFolder(): Promise<OfflineFileItem[]> {
    if (!NativeBridge) throw new Error('Native Android folder picker unavailable');
    return NativeBridge.pickOfflineAudioFolder();
  },

  async loadSavedOfflineFolder(): Promise<{ folderUri: string; tracks: OfflineFileItem[] }> {
    if (!NativeBridge?.loadSavedOfflineFolder) return { folderUri: '', tracks: [] };
    return NativeBridge.loadSavedOfflineFolder();
  },

  async getOfflineTrackDurations(uris: string[]): Promise<Record<string, number>> {
    if (!NativeBridge?.getOfflineTrackDurations || !uris.length) return {};
    return NativeBridge.getOfflineTrackDurations(uris);
  },

  async getOfflineTrackMetadata(
    uris: string[],
  ): Promise<
    Record<
      string,
      { durationSec?: number; title?: string; artist?: string; album?: string; artworkUri?: string }
    >
  > {
    if (NativeBridge?.getOfflineTrackMetadata && uris.length) {
      return NativeBridge.getOfflineTrackMetadata(uris);
    }
    const durs = await this.getOfflineTrackDurations(uris);
    const out: Record<string, { durationSec?: number }> = {};
    for (const [k, v] of Object.entries(durs || {})) {
      if (Number(v) > 0) out[k] = { durationSec: Number(v) };
    }
    return out;
  },

  async isMediaListenerEnabled(): Promise<boolean> {
    if (!NativeBridge?.isMediaListenerEnabled) return false;
    return Boolean(await NativeBridge.isMediaListenerEnabled());
  },

  async openMediaListenerSettings(): Promise<boolean> {
    if (!NativeBridge?.openMediaListenerSettings) return false;
    return Boolean(await NativeBridge.openMediaListenerSettings());
  },

  async openAppInfoSettings(): Promise<boolean> {
    if (!NativeBridge?.openAppInfoSettings) return false;
    return Boolean(await NativeBridge.openAppInfoSettings());
  },

  async canDrawFloatingOverlay(): Promise<boolean> {
    if (!NativeBridge?.canDrawFloatingOverlay) return false;
    return Boolean(await NativeBridge.canDrawFloatingOverlay());
  },

  async openOverlaySettings(): Promise<boolean> {
    if (!NativeBridge?.openOverlaySettings) return false;
    return Boolean(await NativeBridge.openOverlaySettings());
  },

  setFloatingOverlayEnabled(enabled: boolean) {
    NativeBridge?.setFloatingOverlayEnabled?.(enabled);
  },

  setFloatingOverlayTheme(isDark: boolean) {
    NativeBridge?.setFloatingOverlayTheme?.(isDark);
  },

  setHostOverlayStyle(style: HostOverlayStyle) {
    NativeBridge?.setHostOverlayStyle?.(style);
  },

  setReceiverOverlayStyle(style: ReceiverOverlayStyle) {
    NativeBridge?.setReceiverOverlayStyle?.(style);
  },

  setIslandCalibration(preset: IslandCalibPreset, offsetXdp: number, offsetYdp: number, widthDp: number) {
    NativeBridge?.setIslandCalibration?.(preset, offsetXdp, offsetYdp, widthDp);
  },

  async getOverlayConfig(): Promise<OverlayConfig> {
    if (!NativeBridge?.getOverlayConfig) {
      return {
        hostStyle: 'smoked-glass',
        receiverStyle: 'island',
        preset: 'auto',
        offsetXdp: 0,
        offsetYdp: 0,
        widthDp: 0,
        hasPunchHole: true,
        cutoutWidthDp: 28,
        cutoutHeightDp: 28,
        statusBarDp: 32,
      };
    }
    return NativeBridge.getOverlayConfig();
  },

  async startOverlayDemo(roleDemo: 'host' | 'receiver', collapsed: boolean): Promise<boolean> {
    if (!NativeBridge?.startOverlayDemo) return false;
    return Boolean(await NativeBridge.startOverlayDemo(roleDemo, collapsed));
  },

  stopOverlayDemo() {
    NativeBridge?.stopOverlayDemo?.();
  },

  async getPartyCapabilities(): Promise<PartyCapabilities> {
    if (!NativeBridge?.getPartyCapabilities) {
      return { hasFlash: true, hasHaptics: true, hasAmplitudeControl: true };
    }
    return NativeBridge.getPartyCapabilities();
  },

  setPartyConfig(cfg: PartyConfig) {
    NativeBridge?.setPartyConfig?.(cfg);
  },

  async getDetectedMediaMetadata(): Promise<{
    enabled: boolean;
    title: string;
    artist: string;
    album?: string;
    sourceApp: string;
    playing: boolean;
    formatted: string;
    artworkUri?: string;
  }> {
    if (!NativeBridge?.getDetectedMediaMetadata) {
      return { enabled: false, title: '', artist: '', album: '', sourceApp: '', playing: false, formatted: '', artworkUri: '' };
    }
    return NativeBridge.getDetectedMediaMetadata();
  },

  async startOfflineFileStream(
    uri: string,
    title: string,
    codec: string,
    hostSpeaker: boolean,
  ): Promise<boolean> {
    if (!NativeBridge) throw new Error('Native Android audio engine unavailable');
    return NativeBridge.startOfflineFileStream(uri, title, codec, hostSpeaker);
  },

  setOfflineFilePaused(paused: boolean) {
    NativeBridge?.setOfflineFilePaused(paused);
  },

  seekOfflineFile(seconds: number) {
    NativeBridge?.seekOfflineFile(seconds);
  },

  setHostFileMonitor(enabled: boolean) {
    NativeBridge?.setHostFileMonitor(enabled);
  },

  async getAppVersionInfo(): Promise<{
    versionCode: number;
    versionName: string;
    packageName: string;
    canInstall: boolean;
  }> {
    if (!NativeBridge?.getAppVersionInfo) {
      return {
        versionCode: 19,
        versionName: '1.0.19',
        packageName: 'com.wavejammobile',
        canInstall: true,
      };
    }
    return NativeBridge.getAppVersionInfo();
  },

  async checkAppUpdate(serverUrl: string, forceRefresh = false): Promise<AppUpdateInfo | null> {
    if (!NativeBridge?.checkAppUpdate) return null;
    return NativeBridge.checkAppUpdate(serverUrl, forceRefresh);
  },

  async downloadAndInstallUpdate(
    downloadUrl: string,
    versionName: string,
  ): Promise<{ status: string; filePath: string }> {
    if (!NativeBridge?.downloadAndInstallUpdate) {
      throw new Error('In-app APK updater requires native Android build');
    }
    return NativeBridge.downloadAndInstallUpdate(downloadUrl, versionName);
  },

  async installDownloadedUpdate(filePath: string): Promise<{ status: string; filePath: string }> {
    if (!NativeBridge?.installDownloadedUpdate) {
      throw new Error('In-app APK installer requires native Android build');
    }
    return NativeBridge.installDownloadedUpdate(filePath);
  },
};
