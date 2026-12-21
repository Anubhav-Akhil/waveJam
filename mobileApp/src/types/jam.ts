export type Role = 'host' | 'listener';
export type NetworkMode = 'online' | 'offline';
export type LobbyTab = 'home' | 'join' | 'broadcast';
export type RoomDeckTab = 'studio' | 'squad' | 'vibes';
export type ThemeMode = 'system' | 'light' | 'dark';
export type VizMode = 'bars' | 'wave';

export interface OfflineFileItem {
  uri: string;
  name: string;
  durationSec?: number;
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
}

export interface RoomMember {
  id: string;
  name: string;
  role: Role;
  deviceType: string;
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
  { ms: 260, label: '260ms Online / 4G-5G' },
  { ms: 400, label: '400ms High-Jitter Online' },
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

export const STATUS_EVENTS = {
  started: { pill: 'Broadcast live', icon: '▶', msg: 'Broadcast started', sub: 'Streaming live audio to room' },
  stopped: { pill: 'Broadcast off', icon: '■', msg: 'Broadcast stopped', sub: 'Audio sharing has ended' },
  exited: { pill: 'Room closed', icon: '⏏', msg: 'Room has been disbanded', sub: 'The host closed the jam' },
  created: { pill: 'Room live', icon: '✚', msg: 'Jam room created', sub: 'Share the code to invite friends' },
  joined: { pill: 'Joined', icon: '👤', msg: 'Joined the broadcast', sub: 'Syncing audio now' },
  left: { pill: 'Left', icon: '↪', msg: 'Left the broadcast', sub: 'Playback continues for others' },
  connected: { pill: 'In room', icon: '🔗', msg: 'Connected to the room', sub: 'Synced and ready to listen' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Connection lost, reconnecting', sub: 'Hang tight, retrying now' },
  reconnected: { pill: 'Back online', icon: '⚡', msg: 'Connection restored', sub: 'Session & clock sync resumed' },
  disconnected: { pill: 'Offline', icon: '📡', msg: 'Server disconnected', sub: 'Check your network connection' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'All devices in sync', sub: 'Playing tightly together' },
  resyncing: { pill: 'Resyncing', icon: '↻', msg: 'Aligning playback clock', sub: 'Locking audio beat with host' },
  autoSyncOn: { pill: 'Auto-Sync On', icon: '⚡', msg: 'Auto-Sync enabled', sub: 'Correcting drift every second' },
  autoSyncOff: { pill: 'Auto-Sync Off', icon: '❚❚', msg: 'Auto-Sync paused', sub: 'Manual resync stays available' },
  micOn: { pill: 'Mic live', icon: '🎙', msg: 'Live mic is broadcasting', sub: 'Your microphone audio is live' },
  micOff: { pill: 'Mic muted', icon: '🔇', msg: 'Broadcast audio muted', sub: 'Room stays connected while muted' },
  micUnmuted: { pill: 'Audio live', icon: '🔊', msg: 'Broadcast audio resumed', sub: 'Listeners can hear you again' },
  trackChanged: { pill: 'Now playing', icon: '🎵', msg: 'Track switched', sub: 'Streaming audio to room' },
  hostMuted: { pill: 'Host muted', icon: '🔇', msg: 'Master volume muted', sub: 'Host set room volume to 0%' },
  speakerMuted: { pill: 'Speaker muted', icon: '🔕', msg: 'Local speaker muted', sub: 'Tap Unmute to listen' },
  speakerUnmuted: { pill: 'Sound on', icon: '🔊', msg: 'Local speaker unmuted', sub: 'Playing room audio stream' },
  offlineMode: { pill: 'Hotspot mode', icon: '📶', msg: 'Offline Wi-Fi / Hotspot active', sub: 'Zero-internet LAN sharing ready' },
  onlineMode: { pill: 'Online mode', icon: '🌐', msg: 'Online Anywhere active', sub: 'Global relay & room codes ready' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'Latency is higher than usual', sub: 'Move closer to your Wi-Fi router' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Broadcast has been paused', sub: 'The host paused the audio' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Broadcast has resumed', sub: 'Audio is live again' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'You have been muted', sub: 'The host muted your device' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'You were removed from the room', sub: 'The host removed your device' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'The host has changed', sub: 'A new host took over the room' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Room invite copied', sub: 'Paste it anywhere to invite friends' },
} as const;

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
