export type Role = 'host' | 'listener';
export type NetworkMode = 'online' | 'offline';
export type LobbyTab = 'home' | 'join' | 'broadcast';
export type RoomDeckTab = 'studio' | 'squad' | 'vibes';
export type ThemeMode = 'system' | 'light' | 'dark';
export type VizMode = 'bars' | 'wave';
export type PartyPattern = 'beat' | 'drop' | 'pulse';
export type SpatialMode = 'stereo' | 'left' | 'right' | 'sub';
export type HostOverlayStyle = 'smoked-glass' | 'cover-colour' | 'hardware' | 'felt-tile';
export type ReceiverOverlayStyle = 'island' | 'clear-bar' | 'ring';
export type IslandCalibPreset = 'auto' | 'below' | 'custom';

export interface OverlayConfig {
  hostStyle: HostOverlayStyle;
  receiverStyle: ReceiverOverlayStyle;
  preset: IslandCalibPreset;
  offsetXdp: number;
  offsetYdp: number;
  widthDp: number;
  hasPunchHole: boolean;
  cutoutWidthDp: number;
  cutoutHeightDp: number;
  statusBarDp: number;
}

export const HOST_OVERLAY_STYLES: ReadonlyArray<{
  id: HostOverlayStyle;
  label: string;
  desc: string;
}> = [
  { id: 'smoked-glass', label: 'Smoked Glass', desc: 'Translucent obsidian panel & live EQ bubble' },
  { id: 'cover-colour', label: 'Color Cover', desc: 'Adaptive album art palette & compact mini pill' },
  { id: 'hardware', label: 'Hardware Knob', desc: 'Anodized chassis, amber OLED & rotary volume dial' },
  { id: 'felt-tile', label: 'Felt Tile', desc: 'Warm caramel felt tile & sculpted pebble keys' },
];

export const RECEIVER_OVERLAY_STYLES: ReadonlyArray<{
  id: ReceiverOverlayStyle;
  label: string;
  desc: string;
}> = [
  { id: 'island', label: 'Dynamic Island', desc: 'Punch-hole capsule around camera with equalizer' },
  { id: 'clear-bar', label: 'Clear Bar', desc: 'Frosted sliding pill that rolls into cover circle' },
  { id: 'ring', label: 'Ring Dial', desc: 'Circular rotating volume ring with mini artwork arc' },
];

export const SPATIAL_MODE_OPTIONS: ReadonlyArray<{
  id: SpatialMode;
  label: string;
  shortLabel: string;
  hint: string;
}> = [
  { id: 'stereo', label: 'Full Stereo', shortLabel: 'Stereo', hint: 'Balanced left & right sound on this device' },
  { id: 'left', label: 'Left (L)', shortLabel: 'Left', hint: 'Left speaker only — place this device on the left' },
  { id: 'right', label: 'Right (R)', shortLabel: 'Right', hint: 'Right speaker only — place this device on the right' },
  { id: 'sub', label: 'Bass (Sub)', shortLabel: 'Sub', hint: 'Deep bass only — pair alongside Left & Right devices' },
];

export type SpatialPresetId = 'all-stereo' | 'auto-lr' | 'lr-sub' | 'custom';

export function detectSpatialPreset(members: RoomMember[] = []): SpatialPresetId {
  if (!members.length) return 'all-stereo';
  const current: Record<string, SpatialMode> = {};
  let allStereo = true;
  for (const m of members) {
    if (!m?.id) continue;
    const sp = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
    current[m.id] = sp;
    if (sp !== 'stereo') allStereo = false;
  }
  if (allStereo) return 'all-stereo';
  if (members.length >= 2) {
    const lrMap = buildAutoSpatialAssignments(members, false);
    if (Object.keys(lrMap).every((id) => current[id] === lrMap[id])) return 'auto-lr';
    const subMap = buildAutoSpatialAssignments(members, true);
    if (Object.keys(subMap).every((id) => current[id] === subMap[id])) return 'lr-sub';
  }
  return 'custom';
}

export function normalizeSpatialMode(raw?: string | null): SpatialMode {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : 'stereo';
  if (clean === 'left' || clean === 'right' || clean === 'sub') return clean;
  return 'stereo';
}

export function buildAutoSpatialAssignments(
  members: RoomMember[] = [],
  includeSub = false,
): Record<string, SpatialMode> {
  const listeners = members.filter((m) => m && m.role !== 'host');
  const host = members.find((m) => m && m.role === 'host');
  const assignments: Record<string, SpatialMode> = {};
  if (listeners.length === 0) {
    if (host?.id) assignments[host.id] = 'stereo';
    return assignments;
  }
  if (listeners.length === 1) {
    if (host?.id) assignments[host.id] = 'left';
    assignments[listeners[0].id] = 'right';
    return assignments;
  }
  if (host?.id) {
    assignments[host.id] = includeSub && listeners.length === 2 ? 'sub' : 'stereo';
  }
  listeners.forEach((m, idx) => {
    if (includeSub && listeners.length >= 3 && idx === 2) {
      assignments[m.id] = 'sub';
    } else {
      assignments[m.id] = idx % 2 === 0 ? 'left' : 'right';
    }
  });
  return assignments;
}

export interface PartyConfig {
  enabled: boolean;
  torchEnabled: boolean;
  hapticsEnabled: boolean;
  screenGlowEnabled: boolean;
  pattern: PartyPattern;
  sensitivity: number;
  pulseDurationMs: number;
  hapticStrength: number;
}

export interface PartyCapabilities {
  hasFlash: boolean;
  hasHaptics: boolean;
  hasAmplitudeControl: boolean;
}

export const DEFAULT_PARTY_CONFIG: PartyConfig = {
  enabled: false,
  torchEnabled: true,
  hapticsEnabled: true,
  screenGlowEnabled: false,
  pattern: 'beat',
  sensitivity: 65,
  pulseDurationMs: 65,
  hapticStrength: 80,
};

export interface OfflineFileItem {
  uri: string;
  name: string;
  durationSec?: number;
  title?: string;
  artist?: string;
  album?: string;
  artworkUri?: string;
}

export interface OfflineIpInfo {
  name: string;
  address: string;
}

export interface OfflineNearbyRoom {
  serviceName: string;
  roomCode: string;
  title: string;
  hostName?: string;
  hostIp: string;
  port: number;
  url: string;
  active?: boolean;
  nowPlaying?: string;
  memberCount?: number;
}

export interface MemberStats {
  rttMs?: number | null;
  syncErrorMs?: number | null;
  bufferMs?: number | null;
  trimMs?: number;
  status?: string;
  autoSync?: boolean;
  resyncCount?: number;
  spatialMode?: SpatialMode;
}

export interface RoomMember {
  id: string;
  name: string;
  role: Role;
  deviceType: string;
  spatialMode?: SpatialMode;
  stats?: MemberStats;
}

export interface StreamConfig {
  active: boolean;
  generation: number;
  codec: string;
  sampleRate: number;
  channels: number;
  sourceType: string;
  nowPlaying: string;
  artworkData?: string;
}

export interface RoomState {
  code: string;
  title: string;
  hostName?: string;
  hostId: string;
  targetLatencyMs: number;
  masterVolume: number;
  autoSync?: boolean;
  streamConfig: StreamConfig;
  members: RoomMember[];
}

export interface ChatEntry {
  id: string;
  kind: 'chat' | 'vibe';
  author: string;
  text: string;
}

export interface AppUpdateInfo {
  ok: boolean;
  hasUpdate: boolean;
  currentVersionCode: number;
  currentVersionName: string;
  latestVersionCode: number;
  latestVersionName: string;
  downloadUrl: string;
  sizeBytes: number | null;
  notes: string;
  publishedAt: string | null;
  canInstall: boolean;
}

export interface UpdateProgressEvent {
  phase: 'downloading' | 'verifying' | 'installing' | 'needs_permission' | 'permission_denied' | 'error';
  progress: number;
  downloadedBytes?: number;
  totalBytes?: number;
  filePath?: string;
  message?: string;
}

export const CODEC_OPTIONS = [
  { id: 'adpcm', label: 'ADPCM 398k (Smooth Wi-Fi)' },
  { id: 'auto', label: 'Smart Auto (77k–398k)' },
  { id: 'adpcm-eco', label: 'Eco Stereo 206k' },
  { id: 'adpcm-low', label: 'Low-Data Mono 109k' },
  { id: 'adpcm-ultra', label: 'Ultra-Slow 77k Mono' },
  { id: 'pcm16', label: 'Hi-Fi PCM 1.5M (Strong LAN)' },
] as const;

export const OFFLINE_CODEC_OPTIONS = [
  { id: 'adpcm', label: 'ADPCM 398k' },
  { id: 'auto', label: 'Smart Auto (77k–398k)' },
  { id: 'adpcm-eco', label: 'Stereo 206k' },
  { id: 'adpcm-low', label: 'Mono 109k' },
  { id: 'adpcm-ultra', label: 'Mono 77k' },
  { id: 'pcm16', label: 'PCM 1.5M' },
] as const;

export const LATENCY_OPTIONS = [
  { ms: 60, label: '60ms Ultra-Tight LAN' },
  { ms: 80, label: '80ms Tight Wi-Fi' },
  { ms: 120, label: '120ms Balanced Wi-Fi' },
  { ms: 260, label: '260ms Fast Online' },
  { ms: 360, label: '360ms Balanced Online' },
  { ms: 400, label: '400ms High-Jitter Online' },
  { ms: 480, label: '480ms Online / 4G-5G' },
  { ms: 700, label: '700ms Slow Network' },
] as const;

export const OFFLINE_LATENCY_OPTIONS = [
  { ms: 0, label: '0ms Zero-Delay Sync (Default)' },
  { ms: 10, label: '10ms Smooth Wi-Fi' },
  { ms: 25, label: '25ms Safe Hotspot' },
  { ms: 60, label: '60ms High-Jitter Wi-Fi' },
] as const;

export const EQ_PRESETS = {
  flat: { label: 'Flat', bass: 0, mid: 0, treble: 0 },
  bass: { label: 'Bass', bass: 6.5, mid: -1, treble: 1.5 },
  club: { label: 'Club', bass: 5.5, mid: -2, treble: 4.5 },
  vocal: { label: 'Vocal', bass: -2, mid: 4.5, treble: 2.5 },
} as const;

export const QUICK_EMOJIS = ['🔥', '🎵', '🎧', '💃', '🔊', '⚡', '❤️', '🙌', '😎', '🥳'];

export type NotificationTone = 'good' | 'warn' | 'bad' | 'neutral';

export interface StatusEventDef {
  pill: string;
  icon: string;
  msg: string;
  sub: string;
  tone: NotificationTone;
  platform?: 'Mobile' | 'Web';
}

export const STATUS_EVENTS: Record<
  | 'started'
  | 'stopped'
  | 'exited'
  | 'created'
  | 'joined'
  | 'left'
  | 'connected'
  | 'reconnecting'
  | 'reconnected'
  | 'disconnected'
  | 'synced'
  | 'resyncing'
  | 'autoSyncOn'
  | 'autoSyncOff'
  | 'micOn'
  | 'micOff'
  | 'micUnmuted'
  | 'trackChanged'
  | 'hostMuted'
  | 'speakerMuted'
  | 'speakerUnmuted'
  | 'offlineMode'
  | 'onlineMode'
  | 'qualityAdapted'
  | 'latency'
  | 'paused'
  | 'resumed'
  | 'muted'
  | 'kicked'
  | 'hostchanged'
  | 'copied'
  | 'partyOn'
  | 'partyOff'
  | 'spatialLeft'
  | 'spatialRight'
  | 'spatialSub'
  | 'spatialStereo'
  | 'spatialSplitApplied',
  StatusEventDef
> = {
  created: { pill: 'Room live', icon: '✚', msg: 'Room live', sub: 'Host created a jam room', tone: 'good' },
  connected: { pill: 'In room', icon: '🔗', msg: 'In room', sub: 'Receiver connected and joined the room', tone: 'good' },
  joined: { pill: 'Joined', icon: '👤', msg: 'Joined the broadcast', sub: 'A member joined the broadcast', tone: 'good' },
  left: { pill: 'Left', icon: '↪', msg: 'Left the broadcast', sub: 'A member left the broadcast', tone: 'neutral' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'New host', sub: 'Host role transferred to another member', tone: 'warn' },
  exited: { pill: 'Room closed', icon: '⏏', msg: 'Room closed', sub: 'Host disbanded the room', tone: 'bad' },
  started: { pill: 'Broadcast live', icon: '▶', msg: 'Broadcast live', sub: 'Host started audio broadcast', tone: 'good' },
  stopped: { pill: 'Broadcast off', icon: '■', msg: 'Broadcast off', sub: 'Host stopped audio broadcast', tone: 'neutral' },
  micOn: { pill: 'Mic live', icon: '🎙', msg: 'Mic live', sub: 'Host started live microphone sharing', tone: 'good', platform: 'Mobile' },
  micOff: { pill: 'Mic muted', icon: '🔇', msg: 'Mic muted', sub: 'Host muted microphone audio', tone: 'warn', platform: 'Mobile' },
  micUnmuted: { pill: 'Mic live', icon: '🎙', msg: 'Mic live', sub: 'Host unmuted microphone audio', tone: 'good', platform: 'Mobile' },
  trackChanged: { pill: 'Now playing', icon: '♫', msg: 'Now playing', sub: 'Host started or switched a local song', tone: 'good' },
  hostMuted: { pill: 'Host muted', icon: '🔇', msg: 'Host muted', sub: 'Host set master room volume to 0%', tone: 'warn' },
  speakerMuted: { pill: 'Speaker muted', icon: '🔇', msg: 'Speaker muted', sub: 'Receiver muted local playback speaker', tone: 'warn' },
  speakerUnmuted: { pill: 'Sound on', icon: '🔊', msg: 'Sound on', sub: 'Receiver unmuted local playback speaker', tone: 'good' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'Synced', sub: 'Playback locked in sync with host', tone: 'good' },
  resyncing: { pill: 'Resyncing', icon: '⟳', msg: 'Resyncing', sub: 'Manual resync aligning clock offset', tone: 'warn' },
  autoSyncOn: { pill: 'Auto-Sync On', icon: '⟳', msg: 'Auto-Sync On', sub: '1-second Auto-Sync enabled', tone: 'good' },
  autoSyncOff: { pill: 'Auto-Sync Off', icon: '⏸', msg: 'Auto-Sync Off', sub: '1-second Auto-Sync paused', tone: 'neutral' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Reconnecting', sub: 'Connection lost, retrying automatically', tone: 'warn' },
  reconnected: { pill: 'Back online', icon: '✓', msg: 'Back online', sub: 'Connection and session restored', tone: 'good' },
  qualityAdapted: { pill: 'Codec updated', icon: '⚙', msg: 'Stream quality updated', sub: 'Stream audio quality changed', tone: 'good', platform: 'Mobile' },
  offlineMode: { pill: 'Hotspot mode', icon: '📶', msg: 'Hotspot mode', sub: 'Switched to Offline Hotspot / Wi-Fi mode', tone: 'warn', platform: 'Mobile' },
  onlineMode: { pill: 'Online mode', icon: '🌐', msg: 'Online mode', sub: 'Switched to Online Anywhere mode', tone: 'good', platform: 'Mobile' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Copied', sub: 'Room invite / QR link copied', tone: 'neutral' },
  disconnected: { pill: 'Offline', icon: '✕', msg: 'Offline', sub: 'Server disconnected', tone: 'bad' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'High latency', sub: 'High network latency warning', tone: 'bad' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Paused', sub: 'Host paused broadcast', tone: 'neutral' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Resumed', sub: 'Host resumed broadcast', tone: 'good' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'Muted', sub: 'Receiver muted by host', tone: 'warn' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'Removed', sub: 'Receiver removed by host', tone: 'bad' },
  partyOn: { pill: 'Party Mode', icon: '⚡', msg: 'Party Mode ON', sub: 'Beat-synced flashlight strobe & haptic pulse active', tone: 'good', platform: 'Mobile' },
  partyOff: { pill: 'Party Off', icon: '⚡', msg: 'Party Mode OFF', sub: 'Flashlight strobe & haptics stopped', tone: 'neutral', platform: 'Mobile' },
  spatialLeft: { pill: 'Left (L)', icon: '◀', msg: 'Left Speaker Mode', sub: 'Playing Left audio only on this device', tone: 'good', platform: 'Mobile' },
  spatialRight: { pill: 'Right (R)', icon: '▶', msg: 'Right Speaker Mode', sub: 'Playing Right audio only on this device', tone: 'good', platform: 'Mobile' },
  spatialSub: { pill: 'Bass (Sub)', icon: '🔉', msg: 'Deep Bass Mode', sub: 'Playing deep sub-bass only on this device', tone: 'good', platform: 'Mobile' },
  spatialStereo: { pill: 'Full Stereo', icon: '🎧', msg: 'Full Stereo Restored', sub: 'Playing balanced Left & Right audio', tone: 'neutral', platform: 'Mobile' },
  spatialSplitApplied: { pill: 'Speaker Split', icon: '🎛', msg: 'Stereo Split Active', sub: 'Updated speaker channels across the room', tone: 'good', platform: 'Mobile' },
};

export type StatusEventKey = keyof typeof STATUS_EVENTS;

export interface ThemePalette {
  isDark: boolean;
  bg: string;
  surface: string;
  surfaceMuted: string;
  inputBg: string;
  cardDark: string;
  ink: string;
  onInk: string;
  muted: string;
  border: string;
  borderStrong: string;
  green: string;
  greenBg: string;
  greenBorder: string;
  amber: string;
  amberBg: string;
  amberBorder: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  progressTrack: string;
  miniDockBg: string;
  qrBg: string;
  tileBlueBg: string;
  tileBlueBorder: string;
  tilePeachBg: string;
  tilePeachBorder: string;
  tileGreenBg: string;
  tileGreenBorder: string;
  tileText: string;
  tileSubText: string;
  playerCardBg: string;
  peach: string;
  cobalt: string;
  accentLive: string;
  accentOffline: string;
  accentLime: string;
}

export const LIGHT_COLORS: ThemePalette = {
  isDark: false,
  bg: '#ecebe6',
  surface: '#faf9f6',
  surfaceMuted: '#f0efe9',
  inputBg: '#ffffff',
  cardDark: '#171719',
  ink: '#121212',
  onInk: '#ffffff',
  muted: '#6e6d68',
  border: 'rgba(17, 17, 17, 0.10)',
  borderStrong: 'rgba(17, 17, 17, 0.22)',
  green: '#147a43',
  greenBg: 'rgba(20,122,67,0.12)',
  greenBorder: 'rgba(20,122,67,0.3)',
  amber: '#a86400',
  amberBg: 'rgba(168,100,0,0.12)',
  amberBorder: 'rgba(168,100,0,0.3)',
  danger: '#c62828',
  dangerBg: '#fdeaea',
  dangerBorder: 'rgba(198,40,40,0.35)',
  progressTrack: '#e2e0d8',
  miniDockBg: 'rgba(252,252,249,0.96)',
  qrBg: '#ffffff',
  tileBlueBg: '#d9e3ff',
  tileBlueBorder: 'rgba(39,71,198,0.16)',
  tilePeachBg: '#f6cab2',
  tilePeachBorder: 'rgba(180,85,40,0.16)',
  tileGreenBg: '#b7ddb9',
  tileGreenBorder: 'rgba(20,122,67,0.16)',
  tileText: '#121212',
  tileSubText: '#333333',
  playerCardBg: '#f3f2ed',
  peach: '#f3b391',
  cobalt: '#2747c6',
  accentLive: '#147a43',
  accentOffline: '#2747c6',
  accentLime: '#8cb314',
};

export const DARK_COLORS: ThemePalette = {
  isDark: true,
  bg: '#000000',
  surface: '#0b0c10',
  surfaceMuted: '#14161e',
  inputBg: '#12141c',
  cardDark: '#050507',
  ink: '#f4f5f8',
  onInk: '#0a0b0e',
  muted: '#9498a8',
  border: 'rgba(255, 255, 255, 0.10)',
  borderStrong: 'rgba(255, 255, 255, 0.22)',
  green: '#2ce084',
  greenBg: 'rgba(44,224,132,0.14)',
  greenBorder: 'rgba(44,224,132,0.36)',
  amber: '#fbbf24',
  amberBg: 'rgba(251,191,36,0.14)',
  amberBorder: 'rgba(251,191,36,0.36)',
  danger: '#ff6b6b',
  dangerBg: 'rgba(255,107,107,0.14)',
  dangerBorder: 'rgba(255,107,107,0.38)',
  progressTrack: '#1f222e',
  miniDockBg: 'rgba(11,12,16,0.96)',
  qrBg: '#ffffff',
  tileBlueBg: 'rgba(91,140,255,0.18)',
  tileBlueBorder: 'rgba(122,162,255,0.34)',
  tilePeachBg: 'rgba(243,179,145,0.18)',
  tilePeachBorder: 'rgba(243,179,145,0.36)',
  tileGreenBg: 'rgba(44,224,132,0.16)',
  tileGreenBorder: 'rgba(44,224,132,0.34)',
  tileText: '#f4f5f8',
  tileSubText: '#b8bcc9',
  playerCardBg: '#12141c',
  peach: '#f3b391',
  cobalt: '#6690ff',
  accentLive: '#2ce084',
  accentOffline: '#6690ff',
  accentLime: '#c8f33c',
};

export const COLORS = LIGHT_COLORS;
