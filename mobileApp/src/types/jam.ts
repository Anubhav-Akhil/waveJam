export type Role = 'host' | 'listener';
export type NetworkMode = 'online' | 'offline';
export type LobbyTab = 'home' | 'join' | 'broadcast';
export type VizMode = 'bars' | 'wave';

export interface OfflineFileItem {
  uri: string;
  name: string;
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
  started: { pill: 'Started', icon: '▶', msg: 'Started the broadcast', sub: 'Your audio is live' },
  stopped: { pill: 'Stopped', icon: '■', msg: 'Stopped the broadcast', sub: 'Audio sharing has ended' },
  exited: { pill: 'Exited', icon: '⏏', msg: 'Room has been disbanded', sub: 'The host left the room' },
  created: { pill: 'Room ready', icon: '✚', msg: 'Room has been created', sub: 'Share the code to invite others' },
  joined: { pill: 'Joined', icon: '👤', msg: 'A new device joined the room', sub: 'Syncing audio now' },
  left: { pill: 'Left', icon: '↪', msg: 'A device left the room', sub: 'Playback continues for others' },
  connected: { pill: 'Connected', icon: '🔗', msg: 'Connected to the room', sub: 'You are ready to listen' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Connection lost, reconnecting', sub: 'Hang tight, retrying now' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'All devices are in sync', sub: 'Playing together' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'Latency is higher than usual', sub: 'Move closer to your Wi-Fi router' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Broadcast has been paused', sub: 'The host paused the audio' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Broadcast has resumed', sub: 'Audio is live again' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'You have been muted', sub: 'The host muted your device' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'You were removed from the room', sub: 'The host removed your device' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'The host has changed', sub: 'A new host took over the room' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Room code copied', sub: 'Paste it to invite friends' },
} as const;

export type StatusEventKey = keyof typeof STATUS_EVENTS;

export const COLORS = {
  bg: '#ecebe6',
  surface: '#faf9f6',
  surfaceMuted: '#f0efe9',
  cardDark: '#171719',
  ink: '#121212',
  muted: '#6e6d68',
  border: 'rgba(17, 17, 17, 0.10)',
  borderStrong: 'rgba(17, 17, 17, 0.22)',
  green: '#147a43',
  amber: '#a86400',
  danger: '#c62828',
  peach: '#f3b391',
  cobalt: '#2747c6',
};
