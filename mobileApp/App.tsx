import React, { ComponentRef, useEffect, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  BackHandler,
  Easing,
  Image,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { CircularSpectrum } from './src/components/CircularSpectrum';
import { EqCurveCard } from './src/components/EqCurveCard';
import { OfflinePlaylistDrawer } from './src/components/OfflinePlaylistDrawer';
import { PartyModeCard } from './src/components/PartyModeCard';
import { PlayingBars } from './src/components/PlayingBars';
import {
  BackIcon,
  DownloadIcon,
  FolderMusicIcon,
  MicIcon,
  MoonIcon,
  MusicNoteIcon,
  PauseIcon,
  PhoneAudioIcon,
  PlayIcon,
  PrismLogoIcon,
  QrIcon,
  RepeatIcon,
  ShuffleIcon,
  SkipNextIcon,
  SkipPrevIcon,
  SpeakerIcon,
  SunIcon,
  TrashIcon,
  UpdateArrowIcon,
} from './src/components/Icons';
import { QrCodeSvg } from './src/components/QrCodeSvg';
import { SyncHealthMeter } from './src/components/SyncHealthMeter';
import { TouchSlider } from './src/components/TouchSlider';
import {
  normalizeServerUrl,
  parseScannedQrPayload,
  WaveJamNative,
} from './src/native/WaveJamNative';
import {
  AppUpdateInfo,
  buildAutoSpatialAssignments,
  ChatEntry,
  CODEC_OPTIONS,
  DARK_COLORS,
  DEFAULT_PARTY_CONFIG,
  detectSpatialPreset,
  EQ_PRESETS,
  HOST_OVERLAY_STYLES,
  HostOverlayStyle,
  IslandCalibPreset,
  LATENCY_OPTIONS,
  LIGHT_COLORS,
  LobbyTab,
  NetworkMode,
  normalizeSpatialMode,
  NotificationTone,
  OFFLINE_CODEC_OPTIONS,
  OFFLINE_LATENCY_OPTIONS,
  OfflineFileItem,
  OfflineIpInfo,
  OfflineNearbyRoom,
  PartyCapabilities,
  PartyConfig,
  QUICK_EMOJIS,
  RECEIVER_OVERLAY_STYLES,
  ReceiverOverlayStyle,
  RoomDeckTab,
  RoomState,
  SPATIAL_MODE_OPTIONS,
  SpatialMode,
  STATUS_EVENTS,
  StatusEventKey,
  ThemeMode,
  ThemePalette,
  UpdateProgressEvent,
  VizMode,
} from './src/types/jam';

interface EmojiBurst {
  id: number;
  emoji: string;
  leftPct: number;
  global: boolean;
}

function FloatingEmojiBurst({ burst }: { burst: EmojiBurst }) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(progress, {
      toValue: 1,
      duration: burst.global ? 2100 : 1900,
      useNativeDriver: true,
    }).start();
  }, [progress, burst.global]);

  const translateY = progress.interpolate({
    inputRange: [0, 0.16, 1],
    outputRange: [0, burst.global ? -28 : -16, burst.global ? -260 : -180],
  });
  const scale = progress.interpolate({
    inputRange: [0, 0.16, 1],
    outputRange: [burst.global ? 0.65 : 0.7, burst.global ? 1.18 : 1.1, 0.95],
  });
  const opacity = progress.interpolate({
    inputRange: [0, 0.15, 0.8, 1],
    outputRange: [0, 1, 0.85, 0],
  });

  return (
    <Animated.Text
      pointerEvents="none"
      style={[
        burst.global ? LIGHT_STYLES.globalFloatingEmoji : LIGHT_STYLES.floatingEmoji,
        {
          left: `${burst.leftPct}%`,
          opacity,
          transform: [{ translateY }, { scale }],
        },
      ]}
    >
      {burst.emoji}
    </Animated.Text>
  );
}

interface LevelsSnapshot {
  peak: number;
  bins: number[];
}

type LevelsSubscriber = (next: LevelsSnapshot) => void;

const LiveCircularSpectrum = React.memo(function LiveCircularSpectrum({
  subscribe,
  initialLevels,
  size,
  active,
  mode,
  mini = false,
  paused = false,
  inkColor,
  accentColor,
}: {
  subscribe: (fn: LevelsSubscriber) => () => void;
  initialLevels: LevelsSnapshot;
  size: number;
  active: boolean;
  mode: VizMode;
  mini?: boolean;
  paused?: boolean;
  inkColor?: string;
  accentColor?: string;
}) {
  const [levels, setLevels] = useState<LevelsSnapshot>(initialLevels);

  useEffect(() => {
    if (paused) return;
    return subscribe(setLevels);
  }, [paused, subscribe]);

  return (
    <CircularSpectrum
      size={size}
      bins={levels.bins}
      peak={levels.peak}
      active={active}
      mode={mode}
      mini={mini}
      paused={paused}
      inkColor={inkColor}
      accentColor={accentColor}
    />
  );
});

const DEFAULT_SERVER_URL = 'https://wavejam.anubhavakhil.workers.dev';
const LEGACY_SERVER_URLS = new Set([
  'https://wavejam.onrender.com',
  'https://wavejam.meanubhavakhil.workers.dev',
]);

function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatBytesMb(bytes: number | null | undefined): string {
  if (!Number.isFinite(bytes as number) || !bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type RepeatMode = 'all' | 'one' | 'off';

export function pickNextOfflineIndex(
  listLen: number,
  curIdx: number,
  shuffle: boolean,
  repeat: RepeatMode,
  fromAutoEnd: boolean,
): number | null {
  if (listLen <= 0) return null;
  const safeCur = Math.max(0, Math.min(curIdx, listLen - 1));
  if (fromAutoEnd && repeat === 'one') return safeCur;
  if (shuffle && listLen > 1) {
    let randIdx = Math.floor(Math.random() * listLen);
    if (randIdx === safeCur) randIdx = (safeCur + 1) % listLen;
    return randIdx;
  }
  if (safeCur + 1 < listLen) return safeCur + 1;
  if (repeat === 'all' || !fromAutoEnd) return 0;
  return null;
}

type AppProps = {
  notificationTimeoutMs?: number;
  updateNotificationTimeoutMs?: number;
};

export default function App(props: AppProps = {}) {
  return (
    <SafeAreaProvider>
      <WaveJamApp {...props} />
    </SafeAreaProvider>
  );
}

function WaveJamApp({
  notificationTimeoutMs = 4000,
  updateNotificationTimeoutMs = 5500,
}: AppProps) {
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const systemColorScheme = useColorScheme();
  const [themeMode, setThemeMode] = useState<ThemeMode>('system');
  const isDarkTheme = themeMode === 'dark' || (themeMode === 'system' && systemColorScheme === 'dark');
  const theme = isDarkTheme ? DARK_COLORS : LIGHT_COLORS;
  const styles = isDarkTheme ? DARK_STYLES : LIGHT_STYLES;
  const isCompactScreen = windowWidth < 400;
  const isTabletScreen = windowWidth >= 680;
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const chatScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);

  // Server & Socket connection
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [serverDraft, setServerDraft] = useState(DEFAULT_SERVER_URL);
  const [showServerConfig, setShowServerConfig] = useState(false);
  const [connStatus, setConnStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [connText, setConnText] = useState('Connecting…');
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [clientId, setClientId] = useState('');
  const clientIdRef = useRef('');

  // Lobby state
  const [lobbyTab, setLobbyTab] = useState<LobbyTab>('join');
  const [netMode, setNetMode] = useState<NetworkMode>('online');
  const [hostName, setHostName] = useState('');
  const [hostRoomTitle, setHostRoomTitle] = useState('');
  const [hostCustomCode, setHostCustomCode] = useState('');
  const [hostCodec, setHostCodec] = useState('auto');
  const [hostLatency, setHostLatency] = useState(480);

  const [joinCode, setJoinCode] = useState('');
  const [listenerName, setListenerName] = useState('');
  const listenerNameRef = useRef('');

  // Room & Playback state
  const [room, setRoom] = useState<RoomState | null>(null);
  const [role, setRole] = useState<'host' | 'listener'>('listener');
  const [roomDeckTab, setRoomDeckTab] = useState<RoomDeckTab>('studio');
  const roomDeckTabRef = useRef<RoomDeckTab>('studio');
  const [unreadVibes, setUnreadVibes] = useState(false);
  const [banner, setBanner] = useState<{
    pill: string;
    icon: string;
    text: string;
    sub: string;
    tone: NotificationTone;
    platform?: 'Mobile' | 'Web';
  } | null>(null);

  // Capture state (Host)
  const [capturing, setCapturing] = useState(false);
  const [captureMuted, setCaptureMuted] = useState(false);
  const [captureSource, setCaptureSource] = useState('none');
  const [mediaListenerEnabled, setMediaListenerEnabled] = useState(false);
  const [mediaAccessModalOpen, setMediaAccessModalOpen] = useState(false);
  const [floatingOverlayEnabled, setFloatingOverlayEnabled] = useState(false);
  const [canDrawOverlay, setCanDrawOverlay] = useState(false);
  const [hostOverlayStyle, setHostOverlayStyle] = useState<HostOverlayStyle>('smoked-glass');
  const [receiverOverlayStyle, setReceiverOverlayStyle] = useState<ReceiverOverlayStyle>('island');
  const [islandCalibPreset, setIslandCalibPreset] = useState<IslandCalibPreset>('auto');
  const [islandCalibX, setIslandCalibX] = useState(0);
  const [islandCalibY, setIslandCalibY] = useState(0);
  const [islandCalibWidth, setIslandCalibWidth] = useState(148);
  const [overlayHasPunchHole, setOverlayHasPunchHole] = useState(true);
  const [overlayCustomizerOpen, setOverlayCustomizerOpen] = useState(false);
  const [overlayCustomizerTab, setOverlayCustomizerTab] = useState<'receiver' | 'host'>('receiver');
  const [overlayDemoMode, setOverlayDemoMode] = useState<'none' | 'mini' | 'expanded'>('none');
  const [partyConfig, setPartyConfig] = useState<PartyConfig>(DEFAULT_PARTY_CONFIG);
  const partyConfigRef = useRef<PartyConfig>(DEFAULT_PARTY_CONFIG);
  const [partyCaps, setPartyCaps] = useState<PartyCapabilities>({
    hasFlash: true,
    hasHaptics: true,
    hasAmplitudeControl: true,
  });
  const [partyDropdownOpen, setPartyDropdownOpen] = useState(false);
  const partyBeatAnim = useRef(new Animated.Value(0)).current;
  const [detectedMedia, setDetectedMedia] = useState<{
    title: string;
    artist: string;
    album?: string;
    sourceApp: string;
    playing: boolean;
    formatted: string;
    artworkUri?: string;
  } | null>(null);
  const prevOfflineHandlerRef = useRef<() => void>(() => {});
  const nextOfflineHandlerRef = useRef<() => void>(() => {});
  const prevCaptureMetaRef = useRef<{ active: boolean; muted: boolean; source: string }>({
    active: false,
    muted: false,
    source: 'none',
  });
  const lastCaptureNoticeRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const [inputGain, setInputGain] = useState(0.5);
  const [roomLatency, setRoomLatency] = useState(480);
  const [masterVol, setMasterVol] = useState(1.0);
  const lastNonZeroMaster = useRef(1.0);

  // Offline Wi-Fi / Hotspot state
  const [offlineIps, setOfflineIps] = useState<OfflineIpInfo[]>([]);
  const [offlineSuggestedIps, setOfflineSuggestedIps] = useState<OfflineIpInfo[]>([]);
  const [offlineServerPort, setOfflineServerPort] = useState(3000);
  const [offlineHostIp, setOfflineHostIp] = useState('');
  const [offlineManualHost, setOfflineManualHost] = useState('');
  const offlineHostManualEditedRef = useRef(false);
  const [nearbyRooms, setNearbyRooms] = useState<OfflineNearbyRoom[]>([]);
  const [offlinePlaylist, setOfflinePlaylist] = useState<OfflineFileItem[]>([]);
  const [offlineTrackIdx, setOfflineTrackIdx] = useState(0);
  const [shuffleEnabled, setShuffleEnabled] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('all');
  const [songPickerModalOpen, setSongPickerModalOpen] = useState(false);
  const [playlistDrawerOpen, setPlaylistDrawerOpen] = useState(false);
  const [offlineSongsSelected, setOfflineSongsSelected] = useState(false);
  const hydratedDurationUrisRef = useRef<Set<string>>(new Set());
  const [fileProgress, setFileProgress] = useState({
    title: '',
    positionSec: 0,
    durationSec: 0,
    playing: false,
  });
  const [hostFileSpeaker, setHostFileSpeaker] = useState(true);

  // Playout state (Receiver)
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [playerMuted, setPlayerMuted] = useState(false);
  const [vol, setVol] = useState(1.4);
  const [trimMs, setTrimMs] = useState(0);
  const [eqPreset, setEqPreset] = useState<keyof typeof EQ_PRESETS | 'custom'>('flat');
  const [eqBass, setEqBass] = useState(0);
  const [eqMid, setEqMid] = useState(0);
  const [eqTreble, setEqTreble] = useState(0);
  const [spatialMode, setSpatialMode] = useState<SpatialMode>('stereo');
  const mySpatialModeRef = useRef<SpatialMode>('stereo');
  const [telemetry, setTelemetry] = useState({
    status: 'waiting',
    syncErrorMs: 0,
    bufferMs: 0,
    engine: 'AAudio',
    resyncCount: 0,
    autoSync: true,
  });
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);

  // App Self-Update state
  const [appVersionInfo, setAppVersionInfo] = useState({ versionCode: 19, versionName: '1.0.19' });
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updatePopupVisible, setUpdatePopupVisible] = useState(false);
  const [notifExpanded, setNotifExpanded] = useState<'update' | 'toast' | null>(null);
  const bannerAnim = useRef(new Animated.Value(0)).current;
  const updatePopupAnim = useRef(new Animated.Value(0)).current;
  const detailCardAnim = useRef(new Animated.Value(0)).current;
  const cardTitleAnim = useRef(new Animated.Value(0)).current;
  const cardSubAnim = useRef(new Animated.Value(0)).current;
  const pillTextAnim = useRef(new Animated.Value(1)).current;
  const pillSwipeY = useRef(new Animated.Value(0)).current;
  const cardSwipeY = useRef(new Animated.Value(0)).current;
  const pillPulseAnim = useRef(new Animated.Value(0)).current;
  const prevMasterVolRef = useRef(1.0);
  const prevTelemetryStatusRef = useRef('waiting');
  const wasDisconnectedInRoomRef = useRef(false);
  const dismissActiveNotifRef = useRef<(source: 'pill' | 'card') => void>(() => {});
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateProgressEvent | null>(null);
  const [downloadedApkPath, setDownloadedApkPath] = useState('');
  const [updateError, setUpdateError] = useState<string | null>(null);

  // Visualizer & Vibes
  const [vizMode, setVizMode] = useState<VizMode>('bars');
  const [appActive, setAppActive] = useState(() => AppState?.currentState !== 'background');
  const appActiveRef = useRef(appActive);
  const latestLevelsRef = useRef<LevelsSnapshot>({ peak: 0, bins: new Array(32).fill(0) });
  const levelsSubscribersRef = useRef<Set<LevelsSubscriber>>(new Set());
  const subscribeLevels = useRef((fn: LevelsSubscriber) => {
    levelsSubscribersRef.current.add(fn);
    fn(latestLevelsRef.current);
    return () => {
      levelsSubscribersRef.current.delete(fn);
    };
  }).current;
  const [chatLog, setChatLog] = useState<ChatEntry[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [stageBursts, setStageBursts] = useState<EmojiBurst[]>([]);
  const [globalBursts, setGlobalBursts] = useState<EmojiBurst[]>([]);
  const [vibeBadge, setVibeBadge] = useState('');
  const vibeBadgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reactionTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  // Modals & Scroll Mini Dock
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [exitModalOpen, setExitModalOpen] = useState(false);
  const [disbandedMsg, setDisbandedMsg] = useState<string | null>(null);
  const [miniDockVisible, setMiniDockVisible] = useState(false);
  const miniDockAnim = useRef(new Animated.Value(0)).current;
  const heroBottomY = useRef(320);
  const lastMasterEmitRef = useRef(0);
  const lastLatencyEmitRef = useRef(0);
  const desiredRef = useRef<{
    role: 'host' | 'listener';
    code: string;
    title: string;
    name: string;
    hostToken?: string;
  } | null>(null);
  const roomRef = useRef<RoomState | null>(null);
  const netModeRef = useRef<NetworkMode>('online');
  const offlinePlaylistRef = useRef<OfflineFileItem[]>([]);
  const offlineTrackIdxRef = useRef(0);
  const shuffleRef = useRef(false);
  const repeatModeRef = useRef<RepeatMode>('all');
  const hostCodecRef = useRef('auto');
  const hostFileSpeakerRef = useRef(true);
  const serverUrlRef = useRef(DEFAULT_SERVER_URL);
  const updateInfoRef = useRef<AppUpdateInfo | null>(null);
  const updateCheckInFlightRef = useRef(false);
  const lastUpdateAttemptRef = useRef(0);
  const autoPromptedVersionRef = useRef(0);
  const restoredFromCrashRef = useRef(false);
  const pendingConnectActionRef = useRef<
    | {
        kind: 'create';
        roomTitle: string;
        roomCode?: string;
        name: string;
        codec: string;
        targetLatencyMs: number;
        isOnline: boolean;
      }
    | { kind: 'join'; roomCode: string; name: string }
    | null
  >(null);

  useEffect(() => {
    roomRef.current = room;
  }, [room]);
  useEffect(() => {
    WaveJamNative.setFloatingOverlayTheme(isDarkTheme);
  }, [isDarkTheme]);
  useEffect(() => {
    roomDeckTabRef.current = roomDeckTab;
  }, [roomDeckTab]);
  useEffect(() => {
    serverUrlRef.current = serverUrl;
  }, [serverUrl]);
  useEffect(() => {
    netModeRef.current = netMode;
  }, [netMode]);
  useEffect(() => {
    offlinePlaylistRef.current = offlinePlaylist;
  }, [offlinePlaylist]);
  useEffect(() => {
    offlineTrackIdxRef.current = offlineTrackIdx;
  }, [offlineTrackIdx]);
  useEffect(() => {
    shuffleRef.current = shuffleEnabled;
  }, [shuffleEnabled]);
  useEffect(() => {
    repeatModeRef.current = repeatMode;
  }, [repeatMode]);
  useEffect(() => {
    hostCodecRef.current = hostCodec;
  }, [hostCodec]);
  useEffect(() => {
    hostFileSpeakerRef.current = hostFileSpeaker;
  }, [hostFileSpeaker]);
  useEffect(() => {
    updateInfoRef.current = updateInfo;
  }, [updateInfo]);

  const showToast = (
    text: string,
    kindOrTone: 'error' | 'info' | NotificationTone = 'bad',
    opts?: Partial<{ pill: string; icon: string; sub: string; platform: 'Mobile' | 'Web' }>,
  ) => {
    const low = text.toLowerCase();
    let tone: NotificationTone =
      kindOrTone === 'error'
        ? 'bad'
        : kindOrTone === 'info'
          ? 'good'
          : kindOrTone;
    if (kindOrTone === 'error' && (low.includes('waiting') || low.includes('scanned'))) {
      tone = 'warn';
    } else if (kindOrTone === 'info') {
      if (low.includes('already playing') || low.includes('finished playing')) {
        tone = 'neutral';
      } else if (low.includes('waiting') || low.includes('slow') || low.includes('scanned')) {
        tone = 'warn';
      }
    }
    const inferredPill =
      opts?.pill ??
      (low.includes('enter your name')
        ? 'Enter name'
        : low.includes('room code')
          ? 'Enter code'
          : low.includes('host hotspot')
            ? 'Enter IP'
            : low.includes('waiting for wavejam')
              ? 'Connecting…'
              : low.includes('loaded ')
                ? 'Playlist loaded'
                : low.includes('already playing')
                  ? 'Now playing'
                  : low.includes('queued ')
                    ? 'Queued next'
                    : low.includes('finished playing')
                      ? 'Queue done'
                      : low.includes('copied host ip')
                        ? 'IP copied'
                        : low.includes('scanned')
                          ? 'QR scanned'
                          : low.includes('slow')
                            ? 'Slow network'
                            : tone === 'bad'
                              ? 'Alert'
                              : tone === 'warn'
                                ? 'Notice'
                                : 'Status');
    const inferredIcon =
      opts?.icon ??
      (low.includes('loaded ')
        ? '📂'
        : low.includes('queued ')
          ? '➕'
          : low.includes('already playing')
            ? '♫'
            : low.includes('finished playing')
              ? '✓'
              : low.includes('copied')
                ? '⧉'
                : low.includes('scanned')
                  ? '📷'
                  : low.includes('waiting')
                    ? '⏳'
                    : low.includes('slow')
                      ? '📶'
                      : tone === 'bad'
                        ? '⚠'
                        : tone === 'warn'
                          ? '⏳'
                          : '✓');
    setNotifExpanded((cur) => (cur === 'toast' ? null : cur));
    setBanner({
      pill: inferredPill,
      icon: inferredIcon,
      text,
      sub:
        opts?.sub ??
        (roomRef.current
          ? `Room ${roomRef.current.code}`
          : tone === 'bad'
            ? 'Check details'
            : 'WaveJam Mobile'),
      tone,
      platform: opts?.platform ?? 'Mobile',
    });
  };

  const showStatusEvent = (
    key: StatusEventKey,
    override?: Partial<{
      pill: string;
      icon: string;
      text: string;
      sub: string;
      tone: NotificationTone;
      platform: 'Mobile' | 'Web';
    }>,
  ) => {
    const ev = STATUS_EVENTS[key] || STATUS_EVENTS.connected;
    setNotifExpanded((cur) => (cur === 'toast' ? null : cur));
    setBanner({
      pill: override?.pill ?? ev.pill,
      icon: override?.icon ?? ev.icon,
      text: override?.text ?? ev.msg,
      sub: override?.sub ?? ev.sub,
      tone: override?.tone ?? ev.tone,
      platform: override?.platform ?? ev.platform,
    });
  };

  const notifyMemberDelta = (prevRoom: RoomState | null, nextRoom: RoomState) => {
    if (!prevRoom?.members || !nextRoom?.members) return;
    if (prevRoom.code && nextRoom.code && prevRoom.code !== nextRoom.code) return;
    if (prevRoom.hostId && nextRoom.hostId && prevRoom.hostId !== nextRoom.hostId) {
      const nextHost = (nextRoom.hostName || 'New host').trim() || 'New host';
      showStatusEvent('hostchanged', {
        pill: `${nextHost} hosting`,
        text: `${nextHost} took over as Host`,
        sub: `Hosting ${nextRoom.title || 'the jam'}`,
      });
      return;
    }
    const selfId = clientIdRef.current;
    const prevById = new Map(prevRoom.members.filter((m) => m?.id).map((m) => [m.id, m]));
    const nextById = new Map(nextRoom.members.filter((m) => m?.id).map((m) => [m.id, m]));
    const joined = nextRoom.members.filter((m) => m?.id && m.id !== selfId && !prevById.has(m.id));
    const left = prevRoom.members.filter((m) => m?.id && m.id !== selfId && !nextById.has(m.id));
    const roomLabel = nextRoom.title || 'the jam';
    if (joined.length === 1) {
      const name = String(joined[0].name || 'Guest').trim() || 'Guest';
      showStatusEvent('joined', {
        pill: `${name} joined`,
        text: `${name} joined the broadcast`,
        sub: `${nextRoom.members.length} ${nextRoom.members.length === 1 ? 'person' : 'people'} in ${roomLabel}`,
      });
    } else if (joined.length > 1) {
      const names = joined.slice(0, 2).map((m) => String(m.name || 'Guest').trim() || 'Guest').join(', ');
      showStatusEvent('joined', {
        pill: `${joined.length} joined`,
        text: `${names}${joined.length > 2 ? ` +${joined.length - 2}` : ''} joined`,
        sub: `${nextRoom.members.length} active in ${roomLabel}`,
      });
    } else if (left.length === 1) {
      const name = String(left[0].name || 'Guest').trim() || 'Guest';
      showStatusEvent('left', {
        pill: `${name} left`,
        text: `${name} left the broadcast`,
        sub: `${nextRoom.members.length} ${nextRoom.members.length === 1 ? 'person' : 'people'} remaining`,
      });
    } else if (left.length > 1) {
      const names = left.slice(0, 2).map((m) => String(m.name || 'Guest').trim() || 'Guest').join(', ');
      showStatusEvent('left', {
        pill: `${left.length} left`,
        text: `${names}${left.length > 2 ? ` +${left.length - 2}` : ''} left`,
        sub: `${nextRoom.members.length} remaining in ${roomLabel}`,
      });
    }
  };

  const runSilentUpdateCheck = async (targetUrl: string, force = false) => {
    if (!WaveJamNative.isAvailable || updateCheckInFlightRef.current) return;
    updateCheckInFlightRef.current = true;
    lastUpdateAttemptRef.current = Date.now();
    if (!updateInfoRef.current) setUpdateChecking(true);
    try {
      const info = await WaveJamNative.checkAppUpdate(targetUrl, force);
      if (!info) return;
      setUpdateInfo(info);
      updateInfoRef.current = info;
      setUpdateError(null);
      if (
        info.hasUpdate &&
        !roomRef.current &&
        autoPromptedVersionRef.current < info.latestVersionCode
      ) {
        autoPromptedVersionRef.current = info.latestVersionCode;
        setUpdatePopupVisible(true);
      }
    } catch {
      // Transient launch network failure is retried automatically when online or returning to foreground
    } finally {
      updateCheckInFlightRef.current = false;
      setUpdateChecking(false);
    }
  };

  useEffect(() => {
    Animated.spring(miniDockAnim, {
      toValue: miniDockVisible ? 1 : 0,
      useNativeDriver: true,
      damping: 18,
      stiffness: 180,
    }).start();
  }, [miniDockVisible, miniDockAnim]);

  useEffect(() => {
    if (!banner) return;
    let cancelled = false;
    const activeBanner = banner;
    pillSwipeY.setValue(0);
    bannerAnim.setValue(0);
    Animated.spring(bannerAnim, {
      toValue: 1,
      useNativeDriver: true,
      damping: 12,
      stiffness: 295,
      mass: 0.58,
    }).start();

    if (notifExpanded === 'toast') {
      return () => {
        cancelled = true;
        bannerAnim.stopAnimation();
      };
    }

    const timer = setTimeout(() => {
      if (cancelled) return;
      Animated.timing(bannerAnim, {
        toValue: 0,
        duration: 240,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!cancelled && finished) {
          setBanner((cur) => (cur === activeBanner ? null : cur));
          setNotifExpanded((cur) => (cur === 'toast' ? null : cur));
        }
      });
    }, notificationTimeoutMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      bannerAnim.stopAnimation();
    };
  }, [banner, bannerAnim, pillSwipeY, notificationTimeoutMs, notifExpanded]);

  useEffect(() => {
    if (!(updatePopupVisible && updateInfo?.hasUpdate && !updateModalOpen)) return;
    let cancelled = false;
    pillSwipeY.setValue(0);
    updatePopupAnim.setValue(0);
    Animated.spring(updatePopupAnim, {
      toValue: 1,
      useNativeDriver: true,
      damping: 12,
      stiffness: 290,
      mass: 0.6,
    }).start();

    if (notifExpanded === 'update') {
      return () => {
        cancelled = true;
        updatePopupAnim.stopAnimation();
      };
    }

    const timer = setTimeout(() => {
      if (cancelled) return;
      Animated.timing(updatePopupAnim, {
        toValue: 0,
        duration: 240,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!cancelled && finished) {
          setUpdatePopupVisible(false);
          setNotifExpanded((cur) => (cur === 'update' ? null : cur));
        }
      });
    }, updateNotificationTimeoutMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      updatePopupAnim.stopAnimation();
    };
  }, [updatePopupVisible, updateInfo, updateModalOpen, updatePopupAnim, pillSwipeY, updateNotificationTimeoutMs, notifExpanded]);

  useEffect(() => {
    if (!notifExpanded) {
      return;
    }
    cardSwipeY.setValue(0);
    detailCardAnim.setValue(0);
    cardTitleAnim.setValue(0);
    cardSubAnim.setValue(0);
    Animated.parallel([
      Animated.spring(detailCardAnim, {
        toValue: 1,
        useNativeDriver: true,
        damping: 16,
        stiffness: 260,
        mass: 0.65,
      }),
      Animated.sequence([
        Animated.delay(55),
        Animated.timing(cardTitleAnim, {
          toValue: 1,
          duration: 210,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]),
      Animated.sequence([
        Animated.delay(105),
        Animated.timing(cardSubAnim, {
          toValue: 1,
          duration: 210,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]),
    ]).start();
  }, [notifExpanded, detailCardAnim, cardTitleAnim, cardSubAnim, cardSwipeY]);

  useEffect(() => {
    if (!banner && !updatePopupVisible) return;
    pillTextAnim.setValue(0);
    Animated.timing(pillTextAnim, {
      toValue: 1,
      duration: 220,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [banner, updatePopupVisible, pillTextAnim]);

  const activePillKind: 'toast' | 'update' | null =
    banner && notifExpanded !== 'toast'
      ? 'toast'
      : updatePopupVisible && updateInfo?.hasUpdate && !updateModalOpen && notifExpanded !== 'update'
        ? 'update'
        : null;

  useEffect(() => {
    if (!activePillKind) {
      pillPulseAnim.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pillPulseAnim, { toValue: 1, duration: 950, useNativeDriver: true }),
        Animated.timing(pillPulseAnim, { toValue: 0, duration: 950, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [activePillKind, pillPulseAnim]);

  dismissActiveNotifRef.current = (source: 'pill' | 'card') => {
    if (source === 'card') {
      const target = notifExpanded;
      setNotifExpanded(null);
      if (target === 'update') setUpdatePopupVisible(false);
      else if (target === 'toast') setBanner(null);
      return;
    }
    if (activePillKind === 'toast') {
      setNotifExpanded((cur) => (cur === 'toast' ? null : cur));
      setBanner(null);
    } else if (activePillKind === 'update') {
      setNotifExpanded((cur) => (cur === 'update' ? null : cur));
      setUpdatePopupVisible(false);
    }
  };

  const pillPanResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, g) =>
        g.dy < -5 && Math.abs(g.dy) >= Math.abs(g.dx),
      onPanResponderMove: (_, g) => {
        if (g.dy < 0) {
          const resisted = g.dy < -54 ? -54 + (g.dy + 54) * 0.35 : g.dy;
          pillSwipeY.setValue(Math.max(resisted, -96));
        } else {
          pillSwipeY.setValue(Math.min(14, g.dy * 0.22));
        }
      },
      onPanResponderRelease: (_, g) => {
        if (g.dy <= -16 || g.vy <= -0.28) {
          const flingMs = Math.max(115, Math.min(185, Math.round(175 - Math.abs(g.vy) * 35)));
          Animated.timing(pillSwipeY, {
            toValue: -108,
            duration: flingMs,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }).start(() => {
            pillSwipeY.setValue(0);
            dismissActiveNotifRef.current('pill');
          });
        } else {
          Animated.spring(pillSwipeY, {
            toValue: 0,
            useNativeDriver: true,
            damping: 14,
            stiffness: 280,
          }).start();
        }
      },
      onPanResponderTerminate: () => {
        Animated.spring(pillSwipeY, {
          toValue: 0,
          useNativeDriver: true,
          damping: 14,
          stiffness: 280,
        }).start();
      },
    }),
  ).current;

  const cardPanResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, g) =>
        g.dy < -6 && Math.abs(g.dy) >= Math.abs(g.dx),
      onPanResponderMove: (_, g) => {
        const dy = Math.min(0, g.dy);
        cardSwipeY.setValue(Math.max(dy, -140));
      },
      onPanResponderRelease: (_, g) => {
        if (g.dy <= -45 || g.vy <= -0.28) {
          const flingMs = Math.max(130, Math.min(200, Math.round(190 - Math.abs(g.vy) * 30)));
          Animated.timing(cardSwipeY, {
            toValue: -120,
            duration: flingMs,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }).start(() => {
            cardSwipeY.setValue(0);
            dismissActiveNotifRef.current('card');
          });
        } else {
          Animated.spring(cardSwipeY, {
            toValue: 0,
            useNativeDriver: true,
            damping: 15,
            stiffness: 270,
          }).start();
        }
      },
      onPanResponderTerminate: () => {
        Animated.spring(cardSwipeY, {
          toValue: 0,
          useNativeDriver: true,
          damping: 15,
          stiffness: 270,
        }).start();
      },
    }),
  ).current;

  useEffect(() => {
    let mounted = true;
    (async () => {
      const [savedUrl, savedHost, savedListener, savedSessionRaw, savedTheme, savedOverlay, savedPartyRaw] = await Promise.all([
        WaveJamNative.getPref('wavejam_server_url'),
        WaveJamNative.getPref('wavejam_host_name'),
        WaveJamNative.getPref('wavejam_listener_name'),
        WaveJamNative.getPref('wavejam_active_session'),
        WaveJamNative.getPref('wavejam_theme_mode'),
        WaveJamNative.getPref('wavejam_floating_overlay'),
        WaveJamNative.getPref('wavejam_party_config'),
      ]);
      if (!mounted) return;
      if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system') {
        setThemeMode(savedTheme);
      }
      if (savedOverlay === '1') {
        setFloatingOverlayEnabled(true);
        WaveJamNative.setFloatingOverlayEnabled(true);
      }
      if (savedPartyRaw) {
        try {
          const parsedParty = JSON.parse(savedPartyRaw);
          if (parsedParty && typeof parsedParty === 'object') {
            const hydrated: PartyConfig = {
              ...DEFAULT_PARTY_CONFIG,
              ...parsedParty,
              enabled: false,
            };
            partyConfigRef.current = hydrated;
            setPartyConfig(hydrated);
            WaveJamNative.setPartyConfig(hydrated);
          }
        } catch {
        }
      }
      WaveJamNative.setFloatingOverlayTheme(isDarkTheme);
      WaveJamNative.setInputGain(0.5);
      WaveJamNative.getPartyCapabilities()
        .then((caps) => {
          if (mounted && caps) setPartyCaps(caps);
        })
        .catch(() => {});
      WaveJamNative.canDrawFloatingOverlay()
        .then((ok) => {
          if (mounted) setCanDrawOverlay(Boolean(ok));
        })
        .catch(() => {});
      WaveJamNative.getOverlayConfig()
        .then((cfg) => {
          if (!mounted || !cfg) return;
          if (cfg.hostStyle) setHostOverlayStyle(cfg.hostStyle);
          if (cfg.receiverStyle) setReceiverOverlayStyle(cfg.receiverStyle);
          if (cfg.preset) setIslandCalibPreset(cfg.preset);
          if (Number.isFinite(cfg.offsetXdp)) setIslandCalibX(Math.round(cfg.offsetXdp));
          if (Number.isFinite(cfg.offsetYdp)) setIslandCalibY(Math.round(cfg.offsetYdp));
          if (Number.isFinite(cfg.widthDp) && cfg.widthDp > 0) setIslandCalibWidth(Math.round(cfg.widthDp));
          if (typeof cfg.hasPunchHole === 'boolean') setOverlayHasPunchHole(cfg.hasPunchHole);
        })
        .catch(() => {});
      const rawClean = savedUrl ? normalizeServerUrl(savedUrl) : '';
      const isLegacyUrl = LEGACY_SERVER_URLS.has(rawClean);
      const cleanUrl = !rawClean || isLegacyUrl ? DEFAULT_SERVER_URL : rawClean;
      if (isLegacyUrl) {
        WaveJamNative.setPref('wavejam_server_url', DEFAULT_SERVER_URL);
      }
      if (savedSessionRaw) {
        try {
          const parsed = JSON.parse(savedSessionRaw);
          if (
            parsed &&
            typeof parsed.code === 'string' &&
            parsed.code &&
            Date.now() - Number(parsed.savedAt || 0) < 45 * 60_000
          ) {
            restoredFromCrashRef.current = true;
            desiredRef.current = {
              role: parsed.role === 'host' ? 'host' : 'listener',
              code: parsed.code,
              title: String(parsed.title || 'Jam Room'),
              name: String(parsed.name || 'User'),
              hostToken: parsed.hostToken ? String(parsed.hostToken) : undefined,
            };
          } else {
            WaveJamNative.setPref('wavejam_active_session', '');
          }
        } catch {
          // ignore malformed saved session
        }
      }
      setServerUrl(cleanUrl);
      setServerDraft(cleanUrl);
      if (savedHost && savedHost.trim().toLowerCase() !== 'dj host') {
        setHostName(savedHost);
      }
      if (savedListener) {
        setListenerName(savedListener);
        listenerNameRef.current = savedListener;
      }
      if (WaveJamNative.isAvailable) {
        WaveJamNative.connect(cleanUrl);
        WaveJamNative.getAppVersionInfo()
          .then((ver) => {
            if (!mounted) return;
            setAppVersionInfo({ versionCode: ver.versionCode, versionName: ver.versionName });
          })
          .catch(() => {});
        runSilentUpdateCheck(cleanUrl, false);
      } else {
        setConnStatus('disconnected');
        setConnText('Android Native Required');
      }
    })();

    const subs = [
      WaveJamNative.addListener('wj:connection', (p) => {
        setConnStatus(p.status);
        setConnText(p.text || p.status);
        if (p.status === 'disconnected' && (roomRef.current || desiredRef.current) && netModeRef.current === 'online') {
          wasDisconnectedInRoomRef.current = true;
          showStatusEvent('reconnecting');
        }
      }),
      WaveJamNative.addListener('wj:hello', (p) => {
        const cid = p.clientId || '';
        setClientId(cid);
        clientIdRef.current = cid;
        const pending = pendingConnectActionRef.current;
        if (pending) {
          pendingConnectActionRef.current = null;
          if (pending.kind === 'create') {
            WaveJamNative.createRoom({
              roomTitle: pending.roomTitle,
              roomCode: pending.roomCode,
              name: pending.name,
              codec: pending.codec,
              targetLatencyMs: pending.targetLatencyMs,
              isOnline: pending.isOnline,
            });
          } else {
            WaveJamNative.joinRoom({ roomCode: pending.roomCode, name: pending.name });
          }
          return;
        }
        const d = desiredRef.current;
        if (d) {
          if (d.role === 'host' && d.hostToken) {
            WaveJamNative.reclaimRoom({
              roomCode: d.code,
              hostToken: d.hostToken,
              roomTitle: d.title,
              name: d.name,
            });
          } else {
            WaveJamNative.joinRoom({ roomCode: d.code, name: d.name });
          }
        }
      }),
      WaveJamNative.addListener('wj:clock', (p) => {
        if (Number.isFinite(p.rttMs)) setRttMs(Math.round(p.rttMs));
      }),
      WaveJamNative.addListener('wj:room', (p) => {
        try {
          const msg = JSON.parse(p.json);
          if (msg.type === 'room:joined') {
            restoredFromCrashRef.current = false;
            const joinedRole = msg.role === 'host' ? 'host' : 'listener';
            setRole(joinedRole);
            if (wasDisconnectedInRoomRef.current) {
              wasDisconnectedInRoomRef.current = false;
              showStatusEvent('reconnected', {
                sub: msg.room?.code ? `Session restored in ${msg.room.code}` : 'Session & sync restored',
              });
            } else if (joinedRole === 'host') {
              showStatusEvent('created', {
                pill: msg.room?.offline ? 'Hotspot live' : msg.room?.code ? `Live • ${msg.room.code}` : 'Room live',
                text: `${msg.room?.title || 'Jam Room'} is ready`,
                sub: msg.room?.offline
                  ? 'Listeners on your Wi-Fi / Hotspot can join'
                  : `Share code ${msg.room?.code || ''} to invite friends`,
              });
            } else {
              const hostName = String(msg.room?.hostName || 'Host').trim() || 'Host';
              const roomName = String(msg.room?.title || 'Jam Room').trim() || 'Jam Room';
              showStatusEvent('connected', {
                pill: roomName,
                text: `Connected to ${hostName}`,
                sub: `Listening in ${roomName}`,
              });
            }
            if (msg.room) {
              setRoom(msg.room);
              setRoomDeckTab('studio');
              setUnreadVibes(false);
              setRoomLatency(msg.room.targetLatencyMs ?? (msg.room.offline || netModeRef.current === 'offline' ? 0 : 480));
              setMasterVol(msg.room.masterVolume ?? 1.0);
              prevMasterVolRef.current = msg.room.masterVolume ?? 1.0;
              if (typeof msg.room.autoSync === 'boolean') {
                setAutoSyncEnabled(msg.room.autoSync);
              }
              const joinedMe = msg.room.members?.find((m: any) => m.id === clientIdRef.current);
              const joinedSpatial = normalizeSpatialMode(joinedMe?.spatialMode || joinedMe?.stats?.spatialMode);
              mySpatialModeRef.current = joinedSpatial;
              setSpatialMode(joinedSpatial);
              desiredRef.current = {
                role: joinedRole,
                code: msg.room.code,
                title: msg.room.title,
                name: joinedRole === 'host' ? (msg.room.hostName || 'Host') : (listenerNameRef.current || 'Listener'),
                hostToken: msg.hostToken || desiredRef.current?.hostToken,
              };
              if (!(msg.room.offline || netModeRef.current === 'offline')) {
                WaveJamNative.setPref(
                  'wavejam_active_session',
                  JSON.stringify({ ...desiredRef.current, savedAt: Date.now() }),
                );
              }
            }
          } else if (msg.type === 'room:state' && msg.room) {
            notifyMemberDelta(roomRef.current, msg.room);
            setRoom(msg.room);
            setRoomLatency(msg.room.targetLatencyMs ?? (msg.room.offline || netModeRef.current === 'offline' ? 0 : 120));
            setMasterVol(msg.room.masterVolume ?? 1.0);
            prevMasterVolRef.current = msg.room.masterVolume ?? 1.0;
            const stateMe = msg.room.members?.find((m: any) => m.id === clientIdRef.current);
            if (stateMe) {
              const nextSpatial = normalizeSpatialMode(stateMe.spatialMode || stateMe.stats?.spatialMode);
              mySpatialModeRef.current = nextSpatial;
              setSpatialMode(nextSpatial);
            }
          } else if (msg.type === 'room:left') {
            WaveJamNative.setPref('wavejam_active_session', '');
            cleanupRoomLocal();
          } else if (msg.type === 'host:stream-config') {
            const wasActive = Boolean(roomRef.current?.streamConfig?.active);
            const nextCfg = msg.streamConfig ?? {
              ...roomRef.current?.streamConfig,
              active: true,
              codec: msg.codec ?? roomRef.current?.streamConfig?.codec,
              sourceType: msg.sourceType ?? roomRef.current?.streamConfig?.sourceType,
              nowPlaying: msg.nowPlaying ?? roomRef.current?.streamConfig?.nowPlaying,
            };
            const nextActive = Boolean(nextCfg?.active ?? true);
            const prevTrack = roomRef.current?.streamConfig?.nowPlaying || '';
            const nextTrack = nextCfg?.nowPlaying || '';
            if (!wasActive && nextActive) {
              if (nextCfg?.sourceType === 'mic') {
                showStatusEvent('micOn');
              } else if (nextCfg?.sourceType === 'file' && nextTrack) {
                showStatusEvent('trackChanged', {
                  pill: nextTrack,
                  text: nextTrack,
                  sub: 'Now playing',
                });
              } else {
                showStatusEvent('started');
              }
            } else if (
              nextActive &&
              (nextCfg?.sourceType === 'file' || nextCfg?.sourceType === 'system') &&
              nextTrack &&
              nextTrack !== prevTrack &&
              nextTrack !== 'Phone Device Audio'
            ) {
              showStatusEvent('trackChanged', {
                pill: nextTrack,
                text: nextTrack,
                sub: 'Now playing',
              });
            }
            setRoom((prev) =>
              prev
                ? {
                    ...prev,
                    targetLatencyMs: msg.targetLatencyMs ?? prev.targetLatencyMs,
                    streamConfig: msg.streamConfig ?? {
                      ...prev.streamConfig,
                      active: true,
                      codec: msg.codec ?? prev.streamConfig.codec,
                      sourceType: msg.sourceType ?? prev.streamConfig.sourceType,
                      nowPlaying: msg.nowPlaying ?? prev.streamConfig.nowPlaying,
                    },
                  }
                : prev
            );
          } else if (msg.type === 'host:stream-stop') {
            showStatusEvent('stopped');
            setRoom((prev) =>
              prev
                ? {
                    ...prev,
                    streamConfig: { ...prev.streamConfig, active: false, nowPlaying: '' },
                  }
                : prev
            );
          } else if (msg.type === 'room:target-latency') {
            setRoomLatency(msg.targetLatencyMs ?? (netModeRef.current === 'offline' ? 0 : 480));
          } else if (msg.type === 'room:master-volume') {
            const nextMv = msg.masterVolume ?? 1.0;
            if (prevMasterVolRef.current > 0 && nextMv === 0) {
              showStatusEvent('hostMuted');
            }
            prevMasterVolRef.current = nextMv;
            setMasterVol(nextMv);
          } else if (msg.type === 'room:auto-sync') {
            const nextAuto = msg.autoSync !== false;
            setAutoSyncEnabled(nextAuto);
          }
        } catch {
          // ignore malformed payload
        }
      }),
      WaveJamNative.addListener('wj:spatial', (p) => {
        try {
          const parsed = p?.json ? JSON.parse(p.json) : null;
          const assignments: Record<string, string> | null =
            parsed?.assignments && typeof parsed.assignments === 'object' ? parsed.assignments : null;
          if (assignments) {
            setRoom((prev) =>
              prev
                ? {
                    ...prev,
                    members: prev.members.map((m) =>
                      assignments[m.id]
                        ? { ...m, spatialMode: normalizeSpatialMode(assignments[m.id]) }
                        : m
                    ),
                  }
                : prev
            );
          }
          if (p?.updatedMe) {
            const nextSp = normalizeSpatialMode(p.mySpatialMode);
            const prevSp = mySpatialModeRef.current;
            mySpatialModeRef.current = nextSp;
            setSpatialMode(nextSp);
            const isHostCur = roomRef.current?.hostId === clientIdRef.current;
            if (prevSp !== nextSp && (!isHostCur || p?.byHost === false || hostFileSpeakerRef.current)) {
              const evtKey: StatusEventKey =
                nextSp === 'left'
                  ? 'spatialLeft'
                  : nextSp === 'right'
                    ? 'spatialRight'
                    : nextSp === 'sub'
                      ? 'spatialSub'
                      : 'spatialStereo';
              showStatusEvent(evtKey);
            }
          }
          if (roomRef.current?.hostId === clientIdRef.current && p?.byHost && p?.preset && p.preset !== 'reset') {
            showStatusEvent('spatialSplitApplied');
          }
        } catch {
          // ignore malformed spatial event
        }
      }),
      WaveJamNative.addListener('wj:disbanded', (p) => {
        WaveJamNative.setPref('wavejam_active_session', '');
        cleanupRoomLocal();
        setLobbyTab('home');
        setDisbandedMsg(p.message || 'This room has been disbanded by the host.');
        showStatusEvent('exited');
      }),
      WaveJamNative.addListener('wj:error', (p) => {
        if (p.code === 'ROOM_NOT_FOUND' && !roomRef.current) {
          desiredRef.current = null;
          WaveJamNative.setPref('wavejam_active_session', '');
          if (restoredFromCrashRef.current) {
            restoredFromCrashRef.current = false;
            return;
          }
        }
        showToast(p.message || 'Room error', 'error');
      }),
      WaveJamNative.addListener('wj:advisory', (p) => {
        if (p.message) showToast(p.message, 'info');
      }),
      WaveJamNative.addListener('wj:capture', (p) => {
        const active = Boolean(p.active);
        const mutedFlag = Boolean(p.muted);
        const source = p.sourceType || 'none';
        const prev = prevCaptureMetaRef.current;
        prevCaptureMetaRef.current = { active, muted: mutedFlag, source };

        const nowMs = Date.now();
        const noticeKey = `${active ? 1 : 0}:${mutedFlag ? 1 : 0}:${source}`;
        const recentlyNotified =
          lastCaptureNoticeRef.current.key === noticeKey && nowMs - lastCaptureNoticeRef.current.at < 350;
        if (!recentlyNotified) {
          if (!prev.active && active) {
            lastCaptureNoticeRef.current = { key: noticeKey, at: nowMs };
            if (source === 'mic') {
              showStatusEvent('micOn');
            } else if (source === 'file') {
              showStatusEvent('trackChanged', {
                pill: String(p.nowPlaying || 'Offline Song').slice(0, 22),
                text: String(p.nowPlaying || 'Offline Song'),
                sub: 'Now playing',
              });
            } else {
              showStatusEvent('started');
            }
          } else if (prev.active && !active) {
            lastCaptureNoticeRef.current = { key: noticeKey, at: nowMs };
            if (prev.source === 'mic') {
              showStatusEvent('micOff', {
                pill: 'Mic off',
                text: 'Microphone turned off',
                sub: 'Live microphone broadcast stopped',
              });
            } else {
              showStatusEvent('stopped');
            }
          } else if (prev.active && active && prev.muted !== mutedFlag) {
            lastCaptureNoticeRef.current = { key: noticeKey, at: nowMs };
            if (source === 'mic') {
              showStatusEvent(mutedFlag ? 'micOff' : 'micUnmuted');
            } else {
              showStatusEvent(
                mutedFlag ? 'muted' : 'resumed',
                mutedFlag
                  ? {
                      pill: 'Broadcast muted',
                      text: 'Broadcast muted',
                      sub: 'Host muted outbound audio stream',
                    }
                  : {
                      pill: 'Audio live',
                      text: 'Broadcast resumed',
                      sub: 'Host resumed outbound audio stream',
                    },
              );
            }
          }
        }

        setCapturing(active);
        setCaptureMuted(mutedFlag);
        setCaptureSource(source);
        if (source === 'file') {
          setOfflineSongsSelected(true);
        } else if (source === 'system' || source === 'mic') {
          setOfflineSongsSelected(false);
        }
        if (active && typeof p.nowPlaying === 'string' && p.nowPlaying) {
          const np = p.nowPlaying;
          const art = typeof p.artworkData === 'string' ? p.artworkData : undefined;
          setRoom((prev) =>
            prev
              ? {
                  ...prev,
                  streamConfig: {
                    ...prev.streamConfig,
                    active: true,
                    sourceType: source,
                    nowPlaying: np,
                    ...(art !== undefined ? { artworkData: art } : {}),
                  },
                }
              : prev,
          );
        }
        if (!active || source !== 'file') {
          setFileProgress((prev) => (prev.playing ? { ...prev, playing: false } : prev));
        }
        if (p.reason) showToast(p.reason, 'info');
      }),
      WaveJamNative.addListener('wj:media-metadata', (p) => {
        const nextEnabled = Boolean(p?.enabled ?? true);
        setMediaListenerEnabled(nextEnabled);
        if (nextEnabled) setMediaAccessModalOpen(false);
        if (p?.title) {
          setDetectedMedia({
            title: String(p.title),
            artist: String(p.artist || ''),
            album: String(p.album || ''),
            sourceApp: String(p.sourceApp || ''),
            playing: Boolean(p.playing),
            formatted: String(p.formatted || p.title),
            artworkUri: String(p.artworkUri || ''),
          });
        } else {
          setDetectedMedia(null);
        }
      }),
      WaveJamNative.addListener('wj:media-action', (p) => {
        const act = String(p?.action || '');
        if (act === 'prev') {
          prevOfflineHandlerRef.current();
        } else if (act === 'next') {
          nextOfflineHandlerRef.current();
        } else if (act === 'toggle-file-pause') {
          const pausedFlag = Boolean(p?.paused);
          setFileProgress((prev) => ({ ...prev, playing: !pausedFlag }));
          showStatusEvent(pausedFlag ? 'paused' : 'resumed');
        } else if (act === 'toggle-capture-mute') {
          const mutedFlag = Boolean(p?.muted);
          setCaptureMuted(mutedFlag);
        } else if (act === 'enable-receiver-audio') {
          setAudioUnlocked(true);
          setPlayerMuted(false);
        } else if (act === 'toggle-receiver-mute') {
          setPlayerMuted(Boolean(p?.muted));
        } else if (act === 'resync') {
          showStatusEvent('resyncing');
        }
      }),
      WaveJamNative.addListener('wj:receiver-volume', (p) => {
        const nextVol = Number(p?.volume);
        if (Number.isFinite(nextVol)) {
          setVol(Math.max(0, Math.min(2.5, nextVol)));
        }
        if (typeof p?.muted === 'boolean') {
          setPlayerMuted(p.muted);
        }
      }),
      WaveJamNative.addListener('wj:overlay-calibrated', (p) => {
        if (p?.preset === 'auto' || p?.preset === 'below' || p?.preset === 'custom') {
          setIslandCalibPreset(p.preset);
        }
        if (Number.isFinite(Number(p?.offsetXdp))) setIslandCalibX(Math.round(Number(p.offsetXdp)));
        if (Number.isFinite(Number(p?.offsetYdp))) setIslandCalibY(Math.round(Number(p.offsetYdp)));
        if (Number.isFinite(Number(p?.widthDp)) && Number(p.widthDp) > 0) {
          setIslandCalibWidth(Math.round(Number(p.widthDp)));
        }
      }),
      WaveJamNative.addListener('wj:demo-state', (p) => {
        if (!p?.active) {
          setOverlayDemoMode('none');
        } else {
          setOverlayDemoMode(p.collapsed ? 'mini' : 'expanded');
        }
      }),
      WaveJamNative.addListener('wj:telemetry', (p) => {
        const nextStatus = p.status || 'waiting';
        if (nextStatus === 'synced' && prevTelemetryStatusRef.current !== 'synced') {
          showStatusEvent('synced');
        }
        prevTelemetryStatusRef.current = nextStatus;
        setTelemetry({
          status: nextStatus,
          syncErrorMs: Number(p.syncErrorMs || 0),
          bufferMs: Number(p.bufferMs || 0),
          engine: String(p.engine || 'AAudio'),
          resyncCount: Number(p.resyncCount || 0),
          autoSync: p.autoSync !== false,
        });
        if (Number.isFinite(p.rttMs) && p.rttMs >= 0) {
          setRttMs(Math.round(p.rttMs));
        }
      }),
      WaveJamNative.addListener('wj:levels', (p) => {
        const next: LevelsSnapshot = {
          peak: Number(p.peak || 0),
          bins: Array.isArray(p.bins) ? p.bins : new Array(32).fill(0),
        };
        latestLevelsRef.current = next;
        if (!appActiveRef.current) return;
        levelsSubscribersRef.current.forEach((fn) => fn(next));
      }),
      WaveJamNative.addListener('wj:party-beat', (p) => {
        if (!appActiveRef.current) return;
        const pulseVal = p?.isDrop ? 1 : Math.max(0.45, Math.min(1, Number(p?.intensity || 0.7)));
        partyBeatAnim.stopAnimation();
        partyBeatAnim.setValue(pulseVal);
        Animated.timing(partyBeatAnim, {
          toValue: 0,
          duration: 210,
          useNativeDriver: true,
        }).start();
      }),
      WaveJamNative.addListener('wj:master-volume', (p) => {
        const nextMv = Number(p?.masterVolume);
        if (Number.isFinite(nextMv)) {
          prevMasterVolRef.current = nextMv;
          if (nextMv > 0) lastNonZeroMaster.current = nextMv;
          setMasterVol(nextMv);
        }
      }),
      WaveJamNative.addListener('wj:chat', (p) => {
        if (roomDeckTabRef.current !== 'vibes') {
          setUnreadVibes(true);
        }
        setChatLog((prev) => [
          ...prev.slice(-59),
          { id: `${Date.now()}_${Math.random()}`, kind: 'chat', author: p.fromName || 'User', text: p.text || '' },
        ]);
      }),
      WaveJamNative.addListener('wj:offline-server', (p) => {
        if (p.error) {
          showToast(String(p.error));
        }
        if (Number.isFinite(p.port) && p.port > 0) {
          setOfflineServerPort(p.port);
        }
        if (Array.isArray(p.ips)) {
          const mapped: OfflineIpInfo[] = p.ips.map((item: any) => ({
            name: String(item.name || 'Hotspot'),
            address: String(item.address || ''),
          })).filter((item: OfflineIpInfo) => item.address);
          setOfflineIps(mapped);
          if (mapped.length > 0) {
            setOfflineHostIp((cur) => (mapped.some((m) => m.address === cur) ? cur : mapped[0].address));
          }
        }
      }),
      WaveJamNative.addListener('wj:offline-nearby', (p) => {
        if (Array.isArray(p.rooms)) {
          setNearbyRooms(p.rooms as OfflineNearbyRoom[]);
        }
      }),
      WaveJamNative.addListener('wj:file-progress', (p) => {
        const liveDur = Number(p.durationSec || 0);
        setFileProgress({
          title: String(p.title || ''),
          positionSec: Number(p.positionSec || 0),
          durationSec: liveDur,
          playing: Boolean(p.playing),
        });
        if (liveDur > 0) {
          const curIdx = offlineTrackIdxRef.current;
          const curItem = offlinePlaylistRef.current[curIdx];
          if (curItem && (!curItem.durationSec || Math.abs(curItem.durationSec - liveDur) >= 2)) {
            setOfflinePlaylist((prev) =>
              prev.map((item, idx) => (idx === curIdx ? { ...item, durationSec: liveDur } : item)),
            );
          }
        }
        if (p.ended) {
          const list = offlinePlaylistRef.current;
          const nextIdx = pickNextOfflineIndex(
            list.length,
            offlineTrackIdxRef.current,
            shuffleRef.current,
            repeatModeRef.current,
            true,
          );
          if (nextIdx !== null && list[nextIdx]) {
            const nextTrack = list[nextIdx];
            setOfflineTrackIdx(nextIdx);
            setFileProgress((prev) => ({ ...prev, title: nextTrack.name, positionSec: 0, playing: true }));
            WaveJamNative.startOfflineFileStream(
              nextTrack.uri,
              nextTrack.name,
              hostCodecRef.current,
              hostFileSpeakerRef.current,
            ).catch(() => {});
          } else {
            WaveJamNative.stopCapture();
            showToast('Finished playing playlist', 'info');
          }
        }
      }),
      WaveJamNative.addListener('wj:reaction', (p) => {
        const emoji = p.emoji || '🔥';
        const author = p.fromName || '';
        const stageId = Date.now() + Math.random();
        const globalId1 = Date.now() + Math.random() + 1;

        setStageBursts((prev) => [
          ...prev.slice(-10),
          { id: stageId, emoji, leftPct: 16 + Math.random() * 68, global: false },
        ]);
        setGlobalBursts((prev) => [
          ...prev.slice(-14),
          { id: globalId1, emoji, leftPct: 14 + Math.random() * 72, global: true },
        ]);

        const scheduleBurstTimer = (fn: () => void, ms: number) => {
          let tid: ReturnType<typeof setTimeout>;
          tid = setTimeout(() => {
            reactionTimersRef.current = reactionTimersRef.current.filter((x) => x !== tid);
            fn();
          }, ms);
          reactionTimersRef.current.push(tid);
        };

        scheduleBurstTimer(() => {
          setStageBursts((prev) => prev.filter((b) => b.id !== stageId));
        }, 2000);
        scheduleBurstTimer(() => {
          setGlobalBursts((prev) => prev.filter((b) => b.id !== globalId1));
        }, 2200);
        scheduleBurstTimer(() => {
          if (!mounted) return;
          const globalId2 = Date.now() + Math.random() + 2;
          setGlobalBursts((prev) => [
            ...prev.slice(-14),
            { id: globalId2, emoji, leftPct: 18 + Math.random() * 64, global: true },
          ]);
          scheduleBurstTimer(() => {
            setGlobalBursts((prev) => prev.filter((b) => b.id !== globalId2));
          }, 2200);
        }, 140);

        if (author) {
          if (roomDeckTabRef.current !== 'vibes') {
            setUnreadVibes(true);
          }
          setVibeBadge(`${emoji} ${author}`);
          if (vibeBadgeTimer.current) clearTimeout(vibeBadgeTimer.current);
          vibeBadgeTimer.current = setTimeout(() => {
            setVibeBadge('');
          }, 3200);
          setChatLog((prev) => [
            ...prev.slice(-59),
            { id: `${Date.now()}_${Math.random()}`, kind: 'vibe', author, text: emoji },
          ]);
        }
      }),
      WaveJamNative.addListener('wj:update-progress', (p: UpdateProgressEvent) => {
        setUpdateState(p);
        if (p.filePath) {
          setDownloadedApkPath(p.filePath);
        }
        if (p.phase === 'error' && p.message) {
          setUpdateError(p.message);
        }
      }),
    ];

    return () => {
      mounted = false;
      subs.forEach((s) => s.remove());
      if (vibeBadgeTimer.current) clearTimeout(vibeBadgeTimer.current);
      reactionTimersRef.current.forEach((t) => clearTimeout(t));
      reactionTimersRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (!WaveJamNative.isAvailable) return;
    if (
      !updateInfoRef.current &&
      Date.now() - lastUpdateAttemptRef.current > 4000 &&
      ((netMode === 'online' && connStatus === 'connected') || lobbyTab === 'home')
    ) {
      runSilentUpdateCheck(serverUrlRef.current, false);
    }
  }, [connStatus, netMode, lobbyTab]);

  useEffect(() => {
    const initialActive = AppState?.currentState !== 'background';
    appActiveRef.current = initialActive;
    setAppActive(initialActive);
    WaveJamNative.setUiForeground?.(initialActive);
    WaveJamNative.getDetectedMediaMetadata()
      .then((m) => {
        const nextEnabled = Boolean(m?.enabled);
        setMediaListenerEnabled(nextEnabled);
        if (nextEnabled) setMediaAccessModalOpen(false);
        setDetectedMedia(m?.title ? m : null);
      })
      .catch(() => {});
    WaveJamNative.canDrawFloatingOverlay()
      .then((ok) => setCanDrawOverlay(Boolean(ok)))
      .catch(() => {});
    if (!WaveJamNative.isAvailable || !AppState?.addEventListener) return;
    const sub = AppState.addEventListener('change', (nextState) => {
      const activeNow = nextState === 'active';
      appActiveRef.current = activeNow;
      setAppActive(activeNow);
      WaveJamNative.setUiForeground?.(activeNow);
      if (!activeNow) return;
      WaveJamNative.getDetectedMediaMetadata()
        .then((m) => {
          const nextEnabled = Boolean(m?.enabled);
          setMediaListenerEnabled(nextEnabled);
          if (nextEnabled) setMediaAccessModalOpen(false);
          setDetectedMedia(m?.title ? m : null);
        })
        .catch(() => {});
      WaveJamNative.canDrawFloatingOverlay()
        .then((ok) => setCanDrawOverlay(Boolean(ok)))
        .catch(() => {});
      if (!updateInfoRef.current || Date.now() - lastUpdateAttemptRef.current > 5 * 60_000) {
        runSilentUpdateCheck(serverUrlRef.current, false);
      }
    });
    return () => sub?.remove?.();
  }, []);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (qrModalOpen) {
        setQrModalOpen(false);
        return true;
      }
      if (exitModalOpen) {
        setExitModalOpen(false);
        return true;
      }
      if (room) {
        setExitModalOpen(true);
        return true;
      }
      return false;
    });
    return () => sub?.remove?.();
  }, [room, qrModalOpen, exitModalOpen]);

  const cleanupRoomLocal = () => {
    desiredRef.current = null;
    pendingConnectActionRef.current = null;
    latestLevelsRef.current = { peak: 0, bins: new Array(32).fill(0) };
    levelsSubscribersRef.current.forEach((fn) => fn(latestLevelsRef.current));
    setRoom(null);
    setRole('listener');
    setRoomDeckTab('studio');
    setUnreadVibes(false);
    setCapturing(false);
    setCaptureMuted(false);
    setCaptureSource('none');
    prevCaptureMetaRef.current = { active: false, muted: false, source: 'none' };
    setInputGain(0.5);
    WaveJamNative.setInputGain(0.5);
    setOfflineSongsSelected(false);
    setPlaylistDrawerOpen(false);
    setFileProgress({ title: '', positionSec: 0, durationSec: 0, playing: false });
    setAudioUnlocked(false);
    setPlayerMuted(false);
    setMiniDockVisible(false);
    setExitModalOpen(false);
    setQrModalOpen(false);
    setChatLog([]);
    setStageBursts([]);
    setGlobalBursts([]);
    setVibeBadge('');
    setAutoSyncEnabled(true);
    setTrimMs(0);
    WaveJamNative.setDeviceTrim(0);
    mySpatialModeRef.current = 'stereo';
    setSpatialMode('stereo');
    const offParty: PartyConfig = { ...partyConfigRef.current, enabled: false };
    partyConfigRef.current = offParty;
    setPartyConfig(offParty);
    setPartyDropdownOpen(false);
    WaveJamNative.setPartyConfig(offParty);
    const defaultLat = netModeRef.current === 'offline' ? 0 : 480;
    setHostLatency(defaultLat);
    setRoomLatency(defaultLat);
    setTelemetry({
      status: 'waiting',
      syncErrorMs: 0,
      bufferMs: 0,
      engine: 'AAudio',
      resyncCount: 0,
      autoSync: true,
    });
  };

  const refreshOfflineIps = async () => {
    try {
      const [ips, suggested] = await Promise.all([
        WaveJamNative.getOfflineIps(),
        WaveJamNative.getSuggestedOfflineIps(),
      ]);
      setOfflineIps(ips);
      if (ips.length > 0) {
        if (!ips.some((i) => i.address === offlineHostIp)) {
          setOfflineHostIp(ips[0].address);
        }
      } else if (offlineHostIp) {
        setOfflineHostIp('');
      }
      setOfflineSuggestedIps(suggested);
      if (!offlineHostManualEditedRef.current) {
        setOfflineManualHost(suggested.length > 0 ? suggested[0].address : '');
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (netMode !== 'offline') return;
    if (room && role !== 'host') return;
    const timer = setInterval(() => {
      refreshOfflineIps();
    }, 2500);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [netMode, room, role, offlineHostIp]);

  useEffect(() => {
    if (netMode !== 'offline' || !room || role !== 'host' || offlinePlaylist.length > 0) return;
    let active = true;
    WaveJamNative.loadSavedOfflineFolder()
      .then((res) => {
        if (!active || !res?.tracks?.length || offlinePlaylistRef.current.length > 0) return;
        setOfflinePlaylist(res.tracks);
        setOfflineTrackIdx(0);
        setFileProgress((prev) => ({ ...prev, title: res.tracks[0].name }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [netMode, room, role, offlinePlaylist.length]);

  const switchAppMode = async (mode: NetworkMode) => {
    if (mode === netMode) return;
    setBanner(null);
    desiredRef.current = null;
    restoredFromCrashRef.current = false;
    WaveJamNative.setPref('wavejam_active_session', '');
    pendingConnectActionRef.current = null;
    netModeRef.current = mode;
    setNetMode(mode);
    setShowServerConfig(false);
    showStatusEvent(mode === 'offline' ? 'offlineMode' : 'onlineMode');

    if (mode === 'offline') {
      WaveJamNative.disconnect();
      setConnStatus('disconnected');
      setConnText('Offline Ready');
      setRttMs(null);
      setHostCodec('adpcm');
      setHostLatency(0);
      await refreshOfflineIps();
      WaveJamNative.startOfflineDiscovery();
    } else {
      WaveJamNative.stopOfflineDiscovery();
      WaveJamNative.stopOfflineServer();
      WaveJamNative.disconnect();
      setHostCodec('auto');
      setHostLatency(480);
      WaveJamNative.connect(serverUrl);
    }
  };

  const handleCheckForUpdates = async (openModal = true) => {
    if (openModal) {
      setShowServerConfig(false);
      setUpdatePopupVisible(false);
      setUpdateModalOpen(true);
    }
    setUpdateChecking(true);
    setUpdateError(null);
    try {
      const ver = await WaveJamNative.getAppVersionInfo();
      setAppVersionInfo({ versionCode: ver.versionCode, versionName: ver.versionName });
      const info = await WaveJamNative.checkAppUpdate(serverUrlRef.current, true);
      if (info) {
        setUpdateInfo(info);
        updateInfoRef.current = info;
        if (info.hasUpdate) {
          autoPromptedVersionRef.current = Math.max(
            autoPromptedVersionRef.current,
            info.latestVersionCode,
          );
        }
      } else {
        setUpdateError('Update check is only available in the installed Android app.');
      }
    } catch (err: any) {
      setUpdateError(err?.message || 'Unable to check for updates right now.');
    } finally {
      setUpdateChecking(false);
    }
  };

  const handleDownloadAndInstallUpdate = async () => {
    if (!updateInfo) return;
    setUpdateError(null);
    setUpdateState({ phase: 'downloading', progress: 0, downloadedBytes: 0, totalBytes: updateInfo.sizeBytes || 0 });
    try {
      const res = await WaveJamNative.downloadAndInstallUpdate(
        updateInfo.downloadUrl,
        updateInfo.latestVersionName,
      );
      if (res?.filePath) {
        setDownloadedApkPath(res.filePath);
      }
    } catch (err: any) {
      setUpdateError(err?.message || 'Unable to download app update.');
    }
  };

  const handleInstallDownloadedApk = async () => {
    if (!downloadedApkPath) return;
    setUpdateError(null);
    try {
      await WaveJamNative.installDownloadedUpdate(downloadedApkPath);
    } catch (err: any) {
      setUpdateError(err?.message || 'Unable to launch Android installer.');
    }
  };

  const handleSaveServerUrl = () => {
    const clean = normalizeServerUrl(serverDraft);
    setServerUrl(clean);
    setServerDraft(clean);
    WaveJamNative.setPref('wavejam_server_url', clean);
    WaveJamNative.connect(clean);
    setShowServerConfig(false);
    setNetMode('online');
    setHostLatency(480);
    setHostCodec('auto');
  };

  const handleLaunchRoom = async () => {
    setBanner(null);
    const cleanName = hostName.trim();
    if (!cleanName) {
      showToast('Please enter your name before starting a jam room.');
      return;
    }
    WaveJamNative.setPref('wavejam_host_name', cleanName);
    const title = hostRoomTitle.trim() || `${cleanName}'s Jam`;
    const customCode = hostCustomCode.trim().toUpperCase() || undefined;

    const effectiveCodec = hostCodec;
    if (netMode === 'offline') {
      try {
        WaveJamNative.stopOfflineDiscovery();
        const srv = await WaveJamNative.startOfflineServer(3000);
        setOfflineServerPort(srv.port);
        if (srv.ips?.length) {
          setOfflineIps(srv.ips);
          setOfflineHostIp(srv.ips[0].address);
        }
        pendingConnectActionRef.current = {
          kind: 'create',
          roomTitle: title,
          name: cleanName,
          codec: effectiveCodec,
          targetLatencyMs: hostLatency,
          isOnline: false,
        };
        WaveJamNative.connect(`http://127.0.0.1:${srv.port}`);
      } catch (err: any) {
        showToast(err?.message || 'Unable to start local Hotspot/Wi-Fi server.');
      }
      return;
    }

    if (connStatus !== 'connected') {
      showToast('Waiting for WaveJam server connection…');
      return;
    }
    WaveJamNative.createRoom({
      roomTitle: title,
      roomCode: customCode,
      name: cleanName,
      codec: effectiveCodec,
      targetLatencyMs: hostLatency,
      isOnline: true,
    });
  };

  const handleJoinRoom = (overrideCode?: string, overrideHostUrl?: string) => {
    setBanner(null);
    const cleanName = listenerName.trim();
    if (!cleanName) {
      showToast('Please enter your name before joining.');
      return;
    }

    if (netMode === 'offline') {
      const hostRaw = (overrideHostUrl ?? offlineManualHost).trim();
      if (!hostRaw) {
        showToast('Please enter Host Hotspot / Wi-Fi IP or tap a broadcasted jam above.');
        return;
      }
      WaveJamNative.setPref('wavejam_listener_name', cleanName);
      const targetUrl = normalizeServerUrl(hostRaw);
      const pickedIp = targetUrl.replace(/^https?:\/\//i, '').split(':')[0];
      if (pickedIp) {
        setOfflineHostIp(pickedIp);
      }
      WaveJamNative.stopOfflineDiscovery();
      pendingConnectActionRef.current = {
        kind: 'join',
        roomCode: (overrideCode ?? '').trim().toUpperCase(),
        name: cleanName,
      };
      WaveJamNative.connect(targetUrl);
      return;
    }

    const code = (overrideCode ?? joinCode).trim().toUpperCase();
    if (!code) {
      showToast('Please enter or scan a valid Room Code.');
      return;
    }
    WaveJamNative.setPref('wavejam_listener_name', cleanName);
    if (connStatus !== 'connected') {
      showToast('Waiting for WaveJam server connection…');
      return;
    }
    WaveJamNative.joinRoom({ roomCode: code, name: cleanName });
  };

  const handleScanQr = async () => {
    setBanner(null);
    try {
      const raw = await WaveJamNative.scanQrCode();
      const parsed = parseScannedQrPayload(raw);
      if (!parsed) {
        showToast('Scanned QR code does not contain a WaveJam room.');
        return;
      }
      setJoinCode(parsed.roomCode);
      if (netMode === 'offline') {
        const originUrl = parsed.origin ? normalizeServerUrl(parsed.origin) : normalizeServerUrl(offlineManualHost);
        if (parsed.origin) {
          setOfflineManualHost(parsed.origin);
        }
        if (listenerName.trim()) {
          handleJoinRoom(parsed.roomCode, originUrl);
        } else {
          showToast(`Scanned offline room ${parsed.roomCode}! Enter your name below and tap Join.`, 'info');
        }
        return;
      }

      const currentNorm = normalizeServerUrl(serverUrl);
      const scannedNorm = parsed.origin ? normalizeServerUrl(parsed.origin) : '';
      const cleanName = listenerName.trim();
      if (scannedNorm && scannedNorm.toLowerCase() !== currentNorm.toLowerCase()) {
        setServerUrl(scannedNorm);
        setServerDraft(scannedNorm);
        WaveJamNative.setPref('wavejam_server_url', scannedNorm);
        if (cleanName) {
          WaveJamNative.setPref('wavejam_listener_name', cleanName);
          pendingConnectActionRef.current = {
            kind: 'join',
            roomCode: parsed.roomCode,
            name: cleanName,
          };
          showToast(`Connecting & joining room ${parsed.roomCode}…`, 'info');
        } else {
          showToast(`Switched server & loaded room ${parsed.roomCode}. Enter your name & tap Join!`, 'info');
        }
        WaveJamNative.connect(scannedNorm);
        return;
      }
      if (cleanName) {
        if (connStatus !== 'connected') {
          WaveJamNative.setPref('wavejam_listener_name', cleanName);
          pendingConnectActionRef.current = {
            kind: 'join',
            roomCode: parsed.roomCode,
            name: cleanName,
          };
          WaveJamNative.connect(currentNorm);
          showToast(`Scanned room ${parsed.roomCode} — joining once connected…`, 'info');
        } else {
          handleJoinRoom(parsed.roomCode);
        }
      } else {
        showToast(`Scanned room ${parsed.roomCode}! Enter your name below and tap Join.`, 'info');
      }
    } catch (err: any) {
      if (err?.code !== 'CANCELLED') {
        showToast(err?.message || 'Unable to scan QR code.');
      }
    }
  };

  useEffect(() => {
    if (!WaveJamNative.isAvailable || offlinePlaylist.length === 0) return;
    const missing = offlinePlaylist
      .filter(
        (t) =>
          (!t.durationSec || t.durationSec <= 0 || (!t.title && !t.artist && !t.artworkUri)) &&
          !hydratedDurationUrisRef.current.has(t.uri),
      )
      .slice(0, 60)
      .map((t) => t.uri);
    if (missing.length === 0) return;
    missing.forEach((u) => hydratedDurationUrisRef.current.add(u));
    let cancelled = false;
    WaveJamNative.getOfflineTrackMetadata(missing)
      .then((map) => {
        if (cancelled || !map) return;
        const entries = Object.values(map);
        if (!entries.some((m) => m && (Number(m.durationSec) > 0 || m.title || m.artist || m.artworkUri))) return;
        setOfflinePlaylist((prev) => {
          let changed = false;
          const next = prev.map((item) => {
            const m = map[item.uri];
            if (!m) return item;
            const d = Number(m.durationSec || 0);
            const nextDur = d > 0 ? d : item.durationSec;
            const nextTitle = m.title || item.title;
            const nextArtist = m.artist || item.artist;
            const nextAlbum = m.album || item.album;
            const nextArt = m.artworkUri || item.artworkUri;
            if (
              nextDur !== item.durationSec ||
              nextTitle !== item.title ||
              nextArtist !== item.artist ||
              nextAlbum !== item.album ||
              nextArt !== item.artworkUri
            ) {
              changed = true;
              return {
                ...item,
                durationSec: nextDur,
                title: nextTitle,
                artist: nextArtist,
                album: nextAlbum,
                artworkUri: nextArt,
              };
            }
            return item;
          });
          return changed ? next : prev;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [offlinePlaylist]);

  const playOfflineTrackAt = async (idx: number, explicitList?: OfflineFileItem[]) => {
    const list = explicitList || offlinePlaylist;
    const item = list[idx];
    if (!item) return;
    setOfflineSongsSelected(true);
    setOfflineTrackIdx(idx);
    try {
      await WaveJamNative.startOfflineFileStream(item.uri, item.name, hostCodec, hostFileSpeaker);
      setFileProgress((prev) => ({ ...prev, title: item.name, playing: true }));
    } catch (err: any) {
      showToast(err?.message || 'Unable to play offline song.');
    }
  };

  const handleQueueOfflineNext = (fromIdx: number) => {
    if (fromIdx < 0 || fromIdx >= offlinePlaylist.length) return;
    const cur = offlineTrackIdx;
    if (fromIdx === cur) {
      showToast('Already playing now', 'info');
      return;
    }
    const nextList = [...offlinePlaylist];
    const [moved] = nextList.splice(fromIdx, 1);
    const adjustedCur = fromIdx < cur ? Math.max(0, cur - 1) : cur;
    const insertAt = Math.min(adjustedCur + 1, nextList.length);
    nextList.splice(insertAt, 0, moved);
    setOfflinePlaylist(nextList);
    setOfflineTrackIdx(adjustedCur);
    showToast(`Queued "${moved.name}" to play next`, 'info');
  };

  const handleRemoveOfflineTrack = (idx: number) => {
    if (idx < 0 || idx >= offlinePlaylist.length) return;
    const nextList = offlinePlaylist.filter((_, i) => i !== idx);
    setOfflinePlaylist(nextList);
    if (nextList.length === 0) {
      setOfflineTrackIdx(0);
      if (capturing && captureSource === 'file') {
        WaveJamNative.stopCapture();
      }
      setFileProgress({ title: '', positionSec: 0, durationSec: 0, playing: false });
      return;
    }
    if (idx < offlineTrackIdx) {
      setOfflineTrackIdx(offlineTrackIdx - 1);
    } else if (idx === offlineTrackIdx) {
      const nextPlayIdx = Math.min(idx, nextList.length - 1);
      setOfflineTrackIdx(nextPlayIdx);
      if (capturing && captureSource === 'file') {
        playOfflineTrackAt(nextPlayIdx, nextList);
      }
    }
  };

  const handlePickOfflineSongs = async () => {
    setBanner(null);
    try {
      const picked = await WaveJamNative.pickOfflineAudioFiles();
      if (!picked.length) return;
      setOfflineSongsSelected(true);
      setOfflinePlaylist(picked);
      await playOfflineTrackAt(0, picked);
    } catch (err: any) {
      if (err?.code !== 'CANCELLED') {
        showToast(err?.message || 'Unable to pick audio files.');
      }
    }
  };

  const handlePickOfflineFolder = async () => {
    setBanner(null);
    try {
      const picked = await WaveJamNative.pickOfflineAudioFolder();
      if (!picked.length) return;
      setOfflineSongsSelected(true);
      setOfflinePlaylist(picked);
      showToast(`Loaded ${picked.length} song${picked.length === 1 ? '' : 's'} from folder`, 'info');
      await playOfflineTrackAt(0, picked);
    } catch (err: any) {
      if (err?.code !== 'CANCELLED') {
        showToast(err?.message || 'Unable to open audio folder.');
      }
    }
  };

  const handleToggleOfflinePlay = () => {
    if (!capturing || captureSource !== 'file') {
      const safeIdx = offlineTrackIdx < offlinePlaylist.length ? offlineTrackIdx : 0;
      playOfflineTrackAt(safeIdx);
      return;
    }
    const nextPaused = fileProgress.playing;
    WaveJamNative.setOfflineFilePaused(nextPaused);
    setFileProgress((p) => ({ ...p, playing: !nextPaused }));
  };

  const handleNextOfflineTrack = () => {
    const list = offlinePlaylistRef.current;
    if (!list.length) return;
    const nextIdx = pickNextOfflineIndex(
      list.length,
      offlineTrackIdxRef.current,
      shuffleRef.current,
      repeatModeRef.current,
      false,
    );
    if (nextIdx !== null) {
      playOfflineTrackAt(nextIdx, list);
    }
  };

  const handlePrevOfflineTrack = () => {
    const list = offlinePlaylistRef.current;
    if (!list.length) return;
    const curIdx = Math.min(offlineTrackIdxRef.current, list.length - 1);
    if (shuffleRef.current && list.length > 1) {
      let randIdx = Math.floor(Math.random() * list.length);
      if (randIdx === curIdx) randIdx = (curIdx - 1 + list.length) % list.length;
      playOfflineTrackAt(randIdx, list);
      return;
    }
    playOfflineTrackAt((curIdx - 1 + list.length) % list.length, list);
  };

  prevOfflineHandlerRef.current = handlePrevOfflineTrack;
  nextOfflineHandlerRef.current = handleNextOfflineTrack;

  const handleCycleRepeatMode = () => {
    setRepeatMode((cur) => {
      const next: RepeatMode = cur === 'all' ? 'one' : cur === 'one' ? 'off' : 'all';
      return next;
    });
  };

  const renderAudioPlayerTransport = (compact: boolean) => {
    const isFilePlaying = capturing && captureSource === 'file' && fileProgress.playing;
    const iconSize = compact ? 15 : 18;
    const btnStyle = compact ? styles.miniTransportBtn : styles.playerCtrlBtn;
    const activeBtnStyle = compact ? styles.miniTransportBtnActive : styles.playerCtrlBtnActive;
    const playStyle = compact ? styles.miniPlayBtn : styles.playerPlayBtn;
    const repeatActive = repeatMode !== 'off';

    return (
      <View style={compact ? styles.miniTransportRow : styles.playerTransportRow}>
        <Pressable
          style={[btnStyle, shuffleEnabled && activeBtnStyle]}
          onPress={() => setShuffleEnabled((s) => !s)}
          accessibilityLabel="Shuffle"
        >
          <ShuffleIcon size={iconSize} color={shuffleEnabled ? theme.onInk : theme.ink} />
        </Pressable>

        <Pressable
          style={[btnStyle, offlinePlaylist.length === 0 && { opacity: 0.4 }]}
          disabled={offlinePlaylist.length === 0}
          onPress={handlePrevOfflineTrack}
          accessibilityLabel="Previous Song"
        >
          <SkipPrevIcon size={compact ? 17 : 20} color={theme.ink} />
        </Pressable>

        <Pressable
          style={playStyle}
          onPress={handleToggleOfflinePlay}
          accessibilityLabel={isFilePlaying ? 'Pause' : 'Play'}
        >
          {isFilePlaying ? (
            <PauseIcon size={compact ? 16 : 20} color={theme.onInk} />
          ) : (
            <PlayIcon size={compact ? 16 : 20} color={theme.onInk} />
          )}
        </Pressable>

        <Pressable
          style={[btnStyle, offlinePlaylist.length === 0 && { opacity: 0.4 }]}
          disabled={offlinePlaylist.length === 0}
          onPress={handleNextOfflineTrack}
          accessibilityLabel="Next Song"
        >
          <SkipNextIcon size={compact ? 17 : 20} color={theme.ink} />
        </Pressable>

        <Pressable
          style={[btnStyle, repeatActive && activeBtnStyle]}
          onPress={handleCycleRepeatMode}
          accessibilityLabel="Repeat Mode"
        >
          <RepeatIcon
            size={iconSize}
            color={repeatActive ? theme.onInk : theme.muted}
            one={repeatMode === 'one'}
          />
        </Pressable>
      </View>
    );
  };

  const handleStartSystemAudio = async () => {
    setBanner(null);
    try {
      await WaveJamNative.requestSystemAudioCapture(hostCodec, netMode === 'online');
      setOfflineSongsSelected(false);
    } catch (err: any) {
      if (err?.code !== 'CANCELLED') {
        showToast(err?.message || 'Failed to capture device audio.');
      }
    }
  };

  const handleStartMic = async () => {
    setBanner(null);
    try {
      await WaveJamNative.startMicCapture(hostCodec, netMode === 'online');
      setOfflineSongsSelected(false);
      showStatusEvent('micOn');
    } catch (err: any) {
      showToast(err?.message || 'Failed to start microphone capture.');
    }
  };

  const handleSelectHostOverlayStyle = (nextStyle: HostOverlayStyle) => {
    setHostOverlayStyle(nextStyle);
    WaveJamNative.setHostOverlayStyle(nextStyle);
    WaveJamNative.setPref('wavejam_host_overlay_style', nextStyle);
  };

  const handleSelectReceiverOverlayStyle = (nextStyle: ReceiverOverlayStyle) => {
    setReceiverOverlayStyle(nextStyle);
    WaveJamNative.setReceiverOverlayStyle(nextStyle);
    WaveJamNative.setPref('wavejam_receiver_overlay_style', nextStyle);
  };

  const applyIslandCalibrationUpdate = (
    preset: IslandCalibPreset,
    xDp: number,
    yDp: number,
    widthDp: number,
  ) => {
    const cx = Math.max(-120, Math.min(120, Math.round(xDp)));
    const cy = Math.max(-16, Math.min(180, Math.round(yDp)));
    const cw = widthDp <= 0 ? 0 : Math.max(114, Math.min(230, Math.round(widthDp)));
    setIslandCalibPreset(preset);
    setIslandCalibX(cx);
    setIslandCalibY(cy);
    if (cw > 0) setIslandCalibWidth(cw);
    WaveJamNative.setIslandCalibration(preset, cx, cy, cw);
  };

  const openOverlayCustomizer = (defaultTab: 'receiver' | 'host') => {
    setOverlayCustomizerTab(defaultTab);
    setOverlayCustomizerOpen(true);
    WaveJamNative.canDrawFloatingOverlay()
      .then((ok) => setCanDrawOverlay(Boolean(ok)))
      .catch(() => {});
    WaveJamNative.getOverlayConfig()
      .then((cfg) => {
        if (!cfg) return;
        if (cfg.hostStyle) setHostOverlayStyle(cfg.hostStyle);
        if (cfg.receiverStyle) setReceiverOverlayStyle(cfg.receiverStyle);
        if (cfg.preset) setIslandCalibPreset(cfg.preset);
        if (Number.isFinite(cfg.offsetXdp)) setIslandCalibX(Math.round(cfg.offsetXdp));
        if (Number.isFinite(cfg.offsetYdp)) setIslandCalibY(Math.round(cfg.offsetYdp));
        if (Number.isFinite(cfg.widthDp) && cfg.widthDp > 0) setIslandCalibWidth(Math.round(cfg.widthDp));
        if (typeof cfg.hasPunchHole === 'boolean') setOverlayHasPunchHole(cfg.hasPunchHole);
      })
      .catch(() => {});
  };

  const closeOverlayCustomizer = () => {
    if (overlayDemoMode !== 'none') {
      setOverlayDemoMode('none');
      WaveJamNative.stopOverlayDemo();
    }
    setOverlayCustomizerOpen(false);
  };

  const handleToggleFloatingOverlay = () => {
    if (!canDrawOverlay) {
      WaveJamNative.openOverlaySettings();
      return;
    }
    const next = !floatingOverlayEnabled;
    setFloatingOverlayEnabled(next);
    WaveJamNative.setPref('wavejam_floating_overlay', next ? '1' : '0');
    WaveJamNative.setFloatingOverlayEnabled(next);
  };

  const renderFloatingOverlayStrip = (opts: {
    testID: string;
    roleKind: 'host' | 'receiver';
    title: string;
    activeSub: string;
    offSub: string;
    permSub: string;
    icon: React.ReactNode;
    marginTop?: number;
  }) => {
    const isHost = opts.roleKind === 'host';
    const activeStyleLabel = isHost
      ? HOST_OVERLAY_STYLES.find((s) => s.id === hostOverlayStyle)?.label || 'Smoked Glass'
      : RECEIVER_OVERLAY_STYLES.find((s) => s.id === receiverOverlayStyle)?.label || 'Dynamic Island';

    return (
      <View style={opts.marginTop ? { marginTop: opts.marginTop } : undefined}>
        <Pressable
          testID={opts.testID}
          style={styles.mediaListenerStrip}
          onPress={handleToggleFloatingOverlay}
        >
          <View style={styles.mediaListenerIconCircle}>{opts.icon}</View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.mediaListenerTitle} numberOfLines={1}>
              {opts.title}
            </Text>
            <Text style={styles.mutedXs} numberOfLines={2}>
              {canDrawOverlay
                ? floatingOverlayEnabled
                  ? `${activeStyleLabel} • ${opts.activeSub}`
                  : `${activeStyleLabel} • ${opts.offSub}`
                : opts.permSub}
            </Text>
          </View>
          <View
            style={[
              styles.chipBtn,
              canDrawOverlay && floatingOverlayEnabled && styles.chipBtnActive,
              { marginRight: 0, flexShrink: 0 },
            ]}
          >
            <Text
              style={[
                styles.chipText,
                canDrawOverlay && floatingOverlayEnabled && styles.chipTextActive,
              ]}
            >
              {!canDrawOverlay ? 'Allow' : floatingOverlayEnabled ? 'ON' : 'OFF'}
            </Text>
          </View>
        </Pressable>

        <View style={styles.overlayStyleBar}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }}>
            {isHost
              ? HOST_OVERLAY_STYLES.map((st) => {
                  const selected = hostOverlayStyle === st.id;
                  return (
                    <Pressable
                      key={st.id}
                      testID={`host-overlay-style-${st.id}`}
                      style={[styles.chipBtn, selected && styles.chipBtnActive]}
                      onPress={() => handleSelectHostOverlayStyle(st.id)}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextActive]}>{st.label}</Text>
                    </Pressable>
                  );
                })
              : RECEIVER_OVERLAY_STYLES.map((st) => {
                  const selected = receiverOverlayStyle === st.id;
                  return (
                    <Pressable
                      key={st.id}
                      testID={`receiver-overlay-style-${st.id}`}
                      style={[styles.chipBtn, selected && styles.chipBtnActive]}
                      onPress={() => handleSelectReceiverOverlayStyle(st.id)}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextActive]}>{st.label}</Text>
                    </Pressable>
                  );
                })}
          </ScrollView>
          <Pressable
            testID={`open-${opts.roleKind}-overlay-customizer`}
            style={[styles.chipBtn, { marginRight: 0, flexShrink: 0 }]}
            onPress={() => openOverlayCustomizer(opts.roleKind)}
          >
            <Text style={styles.chipText}>{isHost ? 'Preview' : 'Calibrate'}</Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const togglePlayPause = () => {
    if (!audioUnlocked) {
      WaveJamNative.enableReceiverAudio();
      WaveJamNative.setReceiverVolume(vol);
      WaveJamNative.setDeviceTrim(trimMs);
      WaveJamNative.setEq(eqBass, eqMid, eqTreble);
      WaveJamNative.setReceiverMuted(false);
      setAudioUnlocked(true);
      setPlayerMuted(false);
      showStatusEvent('speakerUnmuted');
      return;
    }
    const nextMuted = !playerMuted;
    setPlayerMuted(nextMuted);
    WaveJamNative.setReceiverMuted(nextMuted);
    showStatusEvent(nextMuted ? 'speakerMuted' : 'speakerUnmuted');
  };

  const handleToggleCaptureMute = () => {
    const next = !captureMuted;
    const noticeKey = `${capturing ? 1 : 0}:${next ? 1 : 0}:${captureSource}`;
    lastCaptureNoticeRef.current = { key: noticeKey, at: Date.now() };
    prevCaptureMetaRef.current = { active: capturing, muted: next, source: captureSource };
    setCaptureMuted(next);
    WaveJamNative.setCaptureMuted(next);
    if (captureSource === 'mic') {
      showStatusEvent(next ? 'micOff' : 'micUnmuted');
    } else {
      showStatusEvent(
        next ? 'muted' : 'resumed',
        next
          ? {
              pill: 'Broadcast muted',
              text: 'Broadcast muted',
              sub: 'Host muted outbound audio stream',
            }
          : {
              pill: 'Audio live',
              text: 'Broadcast resumed',
              sub: 'Host resumed outbound audio stream',
            },
      );
    }
  };

  const applyTrim = (next: number) => {
    const clamped = Math.max(-300, Math.min(300, Math.round(next)));
    setTrimMs(clamped);
    WaveJamNative.setDeviceTrim(clamped);
  };

  const applyEqPreset = (presetKey: keyof typeof EQ_PRESETS) => {
    const p = EQ_PRESETS[presetKey];
    setEqPreset(presetKey);
    setEqBass(p.bass);
    setEqMid(p.mid);
    setEqTreble(p.treble);
    WaveJamNative.setEq(p.bass, p.mid, p.treble);
  };

  const applyEqBands = (bass: number, mid: number, treble: number) => {
    setEqBass(bass);
    setEqMid(mid);
    setEqTreble(treble);
    const matched = (Object.keys(EQ_PRESETS) as Array<keyof typeof EQ_PRESETS>).find((k) => {
      const p = EQ_PRESETS[k];
      return Math.abs(p.bass - bass) < 0.05 && Math.abs(p.mid - mid) < 0.05 && Math.abs(p.treble - treble) < 0.05;
    });
    setEqPreset(matched ?? 'custom');
    WaveJamNative.setEq(bass, mid, treble);
  };

  const applyMySpatialMode = (nextMode: SpatialMode) => {
    const clean = normalizeSpatialMode(nextMode);
    const changed = mySpatialModeRef.current !== clean;
    mySpatialModeRef.current = clean;
    setSpatialMode(clean);
    WaveJamNative.setMySpatialMode(clean);
    setRoom((prev) =>
      prev
        ? {
            ...prev,
            members: prev.members.map((m) => (m.id === clientId ? { ...m, spatialMode: clean } : m)),
          }
        : prev
    );
    if (changed) {
      const evtKey: StatusEventKey =
        clean === 'left'
          ? 'spatialLeft'
          : clean === 'right'
            ? 'spatialRight'
            : clean === 'sub'
              ? 'spatialSub'
              : 'spatialStereo';
      showStatusEvent(evtKey);
    }
  };

  const assignMemberSpatialMode = (targetId: string, nextMode: SpatialMode) => {
    const clean = normalizeSpatialMode(nextMode);
    WaveJamNative.setHostMemberSpatialMode(targetId, clean);
    setRoom((prev) =>
      prev
        ? {
            ...prev,
            members: prev.members.map((m) => (m.id === targetId ? { ...m, spatialMode: clean } : m)),
          }
        : prev
    );
    if (targetId === clientId) {
      const changed = mySpatialModeRef.current !== clean;
      mySpatialModeRef.current = clean;
      setSpatialMode(clean);
      if (changed && hostFileSpeaker) {
        const evtKey: StatusEventKey =
          clean === 'left'
            ? 'spatialLeft'
            : clean === 'right'
              ? 'spatialRight'
              : clean === 'sub'
                ? 'spatialSub'
                : 'spatialStereo';
        showStatusEvent(evtKey);
      }
    }
  };

  const applyHostSpatialPreset = (includeSub: boolean) => {
    if (!room || role !== 'host') return;
    if (room.members.length < 2) {
      showToast('Connect at least 2 devices to split Left & Right speakers.', 'info');
      return;
    }
    const assignments = buildAutoSpatialAssignments(room.members, includeSub);
    WaveJamNative.setHostSpatialBatch(assignments, includeSub ? 'lr-sub' : 'auto-lr');
    setRoom((prev) =>
      prev
        ? {
            ...prev,
            members: prev.members.map((m) =>
              assignments[m.id] ? { ...m, spatialMode: assignments[m.id] } : m
            ),
          }
        : prev
    );
    if (assignments[clientId]) {
      mySpatialModeRef.current = assignments[clientId];
      setSpatialMode(assignments[clientId]);
    }
    showStatusEvent('spatialSplitApplied');
  };

  const resetHostSpatialSplit = () => {
    if (!room || role !== 'host') return;
    const assignments: Record<string, SpatialMode> = {};
    for (const m of room.members) {
      assignments[m.id] = 'stereo';
    }
    WaveJamNative.setHostSpatialBatch(assignments, 'reset');
    setRoom((prev) =>
      prev
        ? {
            ...prev,
            members: prev.members.map((m) => ({ ...m, spatialMode: 'stereo' })),
          }
        : prev
    );
    mySpatialModeRef.current = 'stereo';
    setSpatialMode('stereo');
    showStatusEvent('spatialStereo');
  };

  const applyThemeMode = (nextMode: ThemeMode) => {
    setThemeMode(nextMode);
    WaveJamNative.setPref('wavejam_theme_mode', nextMode);
  };

  const cycleThemeMode = () => {
    const nextMode: ThemeMode = isDarkTheme ? 'light' : 'dark';
    applyThemeMode(nextMode);
  };

  const confirmExitRoom = () => {
    setExitModalOpen(false);
    WaveJamNative.setPref('wavejam_active_session', '');
    if (role === 'host') {
      WaveJamNative.closeRoom();
      if (netMode === 'offline') {
        WaveJamNative.stopOfflineServer();
        WaveJamNative.disconnect();
        setConnStatus('disconnected');
        setConnText('Offline Ready');
      }
      cleanupRoomLocal();
      setLobbyTab('home');
    } else {
      WaveJamNative.leaveRoom();
      cleanupRoomLocal();
      if (netMode === 'offline') {
        WaveJamNative.disconnect();
        setConnStatus('disconnected');
        setConnText('Offline Ready');
        WaveJamNative.startOfflineDiscovery();
      }
    }
  };

  const inviteUrl =
    netMode === 'offline' && room
      ? `http://${offlineHostIp}:${offlineServerPort}/?room=${room.code}`
      : room
        ? `${serverUrl}/?room=${room.code}`
        : serverUrl;
  const streamActive = Boolean(room?.streamConfig?.active);
  const showOfflineSongPlayer =
    netMode === 'offline' &&
    role === 'host' &&
    (captureSource === 'file' ||
      (offlineSongsSelected && captureSource !== 'system' && captureSource !== 'mic'));
  const absSyncErr = Math.abs(telemetry.syncErrorMs || 0);
  const readoutText =
    role === 'host'
      ? capturing
        ? captureMuted
          ? `MUTED | ${roomLatency}ms`
          : `LIVE | ${roomLatency}ms`
        : `WAITING | ${roomLatency}ms`
      : telemetry.status === 'synced'
        ? `SYNC ±${absSyncErr.toFixed(1)}ms | ${Math.round(telemetry.bufferMs)}ms`
        : streamActive
          ? `${telemetry.status.toUpperCase()} | ${Math.round(telemetry.bufferMs)}ms`
          : `WAITING | ${roomLatency}ms`;

  const miniDockTranslateY = miniDockAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [110, 0],
  });
  const pillDragScale = pillSwipeY.interpolate({
    inputRange: [-96, 0, 14],
    outputRange: [0.8, 1, 1.03],
    extrapolate: 'clamp',
  });
  const pillDragOpacity = pillSwipeY.interpolate({
    inputRange: [-96, -16, 0, 14],
    outputRange: [0.12, 0.88, 1, 1],
    extrapolate: 'clamp',
  });
  const cardDragScale = cardSwipeY.interpolate({
    inputRange: [-140, 0],
    outputRange: [0.92, 1],
    extrapolate: 'clamp',
  });
  const cardDragOpacity = cardSwipeY.interpolate({
    inputRange: [-140, -60, 0],
    outputRange: [0.2, 0.7, 1],
    extrapolate: 'clamp',
  });
  const cardTitleTranslateY = cardTitleAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [8, 0],
  });
  const cardSubTranslateY = cardSubAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [6, 0],
  });
  const pillTextTranslateY = pillTextAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [4, 0],
  });
  const dotPulseScale = pillPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.38],
  });
  const dotPulseOpacity = pillPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.95, 0.45],
  });

  const bannerTranslateX = bannerAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-14, 0],
  });
  const bannerTranslateY = bannerAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-10, 0],
  });
  const bannerScale = bannerAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.74, 1],
  });
  const updatePopupTranslateX = updatePopupAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-14, 0],
  });
  const updatePopupTranslateY = updatePopupAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-10, 0],
  });
  const updatePopupScale = updatePopupAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.74, 1],
  });
  const detailTranslateY = detailCardAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [-14, 0],
  });
  const detailScale = detailCardAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.86, 1],
  });
  const isAudioLive =
    role === 'host'
      ? capturing && !captureMuted
      : streamActive && audioUnlocked && !playerMuted;
  const isMutedInRoom =
    (role === 'host' && capturing && captureMuted) ||
    (role !== 'host' && audioUnlocked && playerMuted);
  const adaptiveAccent = !room
    ? theme.ink
    : isMutedInRoom || connStatus === 'disconnected'
      ? theme.danger
      : role !== 'host' && streamActive && audioUnlocked && (telemetry.status === 'buffering' || telemetry.status === 'syncing')
        ? theme.amber
        : isAudioLive
          ? netMode === 'offline' || captureSource === 'file' || room?.streamConfig?.sourceType === 'file'
            ? theme.accentOffline
            : isDarkTheme
              ? theme.accentLime
              : theme.accentLive
          : isDarkTheme
            ? theme.accentLime
            : theme.ink;
  const hasActiveStageGlow = Boolean(room && (isAudioLive || isMutedInRoom));
  const sliderTrackTint = isDarkTheme ? 'rgba(255,255,255,0.16)' : 'rgba(17,17,17,0.12)';
  const sliderFillTint = room && isAudioLive ? adaptiveAccent : theme.ink;
  const sliderThumbTint = theme.ink;

  const pillDynamicStyle = {
    minWidth: isTabletScreen ? 156 : isCompactScreen ? 108 : 132,
    maxWidth: isTabletScreen ? 320 : ('100%' as const),
    paddingHorizontal: isTabletScreen ? 18 : isCompactScreen ? 12 : 15,
    paddingVertical: isTabletScreen ? 9 : isCompactScreen ? 7 : 8,
  };
  const hideRttForPill = windowWidth < 460 && Boolean(activePillKind);

  const getTonePalette = (tone: NotificationTone) => {
    if (isDarkTheme) {
      switch (tone) {
        case 'good':
          return { bg: 'rgba(200,243,60,0.13)', bd: 'rgba(200,243,60,0.4)', dot: '#c8f33c', text: '#f2f2f2' };
        case 'warn':
          return { bg: 'rgba(255,184,77,0.13)', bd: 'rgba(255,184,77,0.4)', dot: '#ffb84d', text: '#f2f2f2' };
        case 'bad':
          return { bg: 'rgba(255,107,91,0.14)', bd: 'rgba(255,107,91,0.42)', dot: '#ff6b5b', text: '#f2f2f2' };
        default:
          return { bg: '#171717', bd: 'rgba(255,255,255,0.1)', dot: '#f2f2f2', text: '#f2f2f2' };
      }
    }
    switch (tone) {
      case 'good':
        return { bg: '#d6e9db', bd: '#a8cdb3', dot: '#1e8a4c', text: '#18181a' };
      case 'warn':
        return { bg: '#f1e7d3', bd: '#e0cfae', dot: '#a8741a', text: '#18181a' };
      case 'bad':
        return { bg: '#f3dcd8', bd: '#e2b4ad', dot: '#b3402f', text: '#18181a' };
      default:
        return { bg: '#f9f8f5', bd: '#d9d6cf', dot: '#18181a', text: '#18181a' };
    }
  };

  const notifSurfaceColors = isDarkTheme
    ? {
        cardBg: '#1c1c1c',
        cardBorder: 'rgba(255,255,255,0.10)',
        cardShadow: '#c8f33c',
        tagBg: '#2c2c2c',
        tagText: '#9a9a9a',
        ink: '#f2f2f2',
        muted: '#9a9a9a',
        solidBtnBg: '#c8f33c',
        solidBtnInk: '#1c1c1c',
        secondaryBtnBg: '#2c2c2c',
        swipeBar: 'rgba(255,255,255,0.16)',
      }
    : {
        cardBg: '#f9f8f5',
        cardBorder: '#d9d6cf',
        cardShadow: '#18181a',
        tagBg: '#efede8',
        tagText: '#6f6e6a',
        ink: '#18181a',
        muted: '#6f6e6a',
        solidBtnBg: '#18181a',
        solidBtnInk: '#ffffff',
        secondaryBtnBg: '#efede8',
        swipeBar: '#d9d6cf',
      };

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <StatusBar barStyle={isDarkTheme ? 'light-content' : 'dark-content'} />
      {/* Top Header */}
      <View style={[styles.topbar, activePillKind ? { paddingHorizontal: 10, gap: 4 } : null]}>
        <View style={styles.brand}>
          <View style={styles.brandBadge}>
            <PrismLogoIcon size={17} color="#ffffff" />
          </View>
          <Text style={[styles.brandText, activePillKind && isCompactScreen && { fontSize: 16.5 }]} numberOfLines={1}>
            <Text style={styles.fwLight}>wave</Text>
            <Text style={styles.fwBold}>Jam</Text>
          </Text>
        </View>

        <View
          testID="topbar-center-pill-slot"
          style={[
            styles.topbarCenterSlot,
            activePillKind && { minWidth: isCompactScreen ? 122 : 148 },
          ]}
        >
          {activePillKind === 'toast' && banner ? (
            (() => {
              const tp = getTonePalette(banner.tone);
              return (
                <Animated.View
                  testID="toast-pill-gesture"
                  {...pillPanResponder.panHandlers}
                  style={{
                    maxWidth: '100%',
                    opacity: Animated.multiply(bannerAnim, pillDragOpacity),
                    transform: [
                      { translateX: bannerTranslateX },
                      { translateY: Animated.add(bannerTranslateY, pillSwipeY) },
                      { scale: Animated.multiply(bannerScale, pillDragScale) },
                    ],
                  }}
                >
                  <Pressable
                    testID="toast-pill-popup"
                    style={[
                      styles.islandPill,
                      pillDynamicStyle,
                      {
                        backgroundColor: tp.bg,
                        borderColor: tp.bd,
                        shadowColor: isDarkTheme ? tp.dot : '#18181a',
                        shadowOpacity: isDarkTheme ? 0.24 : 0.08,
                      },
                    ]}
                    onPress={() => {
                      cardSwipeY.setValue(0);
                      setNotifExpanded('toast');
                    }}
                    accessibilityLabel={`Open details: ${banner.pill}`}
                  >
                    <Animated.View
                      pointerEvents="none"
                      style={[
                        styles.islandLiveDot,
                        {
                          backgroundColor: tp.dot,
                          opacity: dotPulseOpacity,
                          transform: [{ scale: dotPulseScale }],
                        },
                      ]}
                    />
                    <Animated.Text
                      style={[
                        styles.islandPillText,
                        {
                          color: tp.text,
                          opacity: pillTextAnim,
                          transform: [{ translateY: pillTextTranslateY }],
                        },
                      ]}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                    >
                      {banner.pill}
                    </Animated.Text>
                  </Pressable>
                </Animated.View>
              );
            })()
          ) : activePillKind === 'update' && updateInfo?.hasUpdate ? (
            (() => {
              const tp = getTonePalette('good');
              return (
                <Animated.View
                  testID="update-pill-gesture"
                  {...pillPanResponder.panHandlers}
                  style={{
                    maxWidth: '100%',
                    opacity: Animated.multiply(updatePopupAnim, pillDragOpacity),
                    transform: [
                      { translateX: updatePopupTranslateX },
                      { translateY: Animated.add(updatePopupTranslateY, pillSwipeY) },
                      { scale: Animated.multiply(updatePopupScale, pillDragScale) },
                    ],
                  }}
                >
                  <Pressable
                    testID="update-pill-popup"
                    style={[
                      styles.islandPill,
                      pillDynamicStyle,
                      {
                        backgroundColor: tp.bg,
                        borderColor: tp.bd,
                        shadowColor: isDarkTheme ? tp.dot : '#18181a',
                        shadowOpacity: isDarkTheme ? 0.24 : 0.08,
                      },
                    ]}
                    onPress={() => {
                      cardSwipeY.setValue(0);
                      setNotifExpanded('update');
                    }}
                    accessibilityLabel={`Open details: v${updateInfo.latestVersionName} Update`}
                  >
                    <Animated.View
                      pointerEvents="none"
                      style={[
                        styles.islandLiveDot,
                        {
                          backgroundColor: tp.dot,
                          opacity: dotPulseOpacity,
                          transform: [{ scale: dotPulseScale }],
                        },
                      ]}
                    />
                    <Animated.Text
                      style={[
                        styles.islandPillText,
                        {
                          color: tp.text,
                          opacity: pillTextAnim,
                          transform: [{ translateY: pillTextTranslateY }],
                        },
                      ]}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                    >
                      v{updateInfo.latestVersionName} Update
                    </Animated.Text>
                  </Pressable>
                </Animated.View>
              );
            })()
          ) : null}
        </View>

        <View style={styles.topPills}>
          <Pressable
            testID="topbar-theme-toggle"
            onPress={cycleThemeMode}
            style={[styles.themeIconPill, isDarkTheme && { borderColor: 'rgba(200,243,60,0.34)' }]}
            accessibilityLabel={isDarkTheme ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          >
            {isDarkTheme ? (
              <SunIcon size={14} color={theme.accentLime} />
            ) : (
              <MoonIcon size={14} color={theme.ink} />
            )}
          </Pressable>

          <Pressable
            testID="topbar-connection-pill"
            onPress={() => setShowServerConfig((v) => !v)}
            style={[
              styles.pill,
              styles.pillHeaderCompact,
              { maxWidth: activePillKind ? (isCompactScreen ? 72 : 90) : 124, flexShrink: 1 },
              connStatus === 'connected'
                ? styles.pillGreen
                : connStatus === 'connecting'
                  ? styles.pillAmber
                  : styles.pillMuted,
            ]}
          >
            <View
              style={[
                styles.dot,
                {
                  backgroundColor:
                    connStatus === 'connected'
                      ? theme.green
                      : connStatus === 'connecting'
                        ? theme.amber
                        : theme.muted,
                },
              ]}
            />
            <Text style={[styles.pillText, { flexShrink: 1 }]} numberOfLines={1} ellipsizeMode="tail">
              {connText}
            </Text>
          </Pressable>

          {rttMs !== null && !hideRttForPill && (
            <View style={[styles.pill, styles.pillHeaderCompact, styles.pillMuted, { flexShrink: 0 }]}>
              <Text style={styles.monoXs} numberOfLines={1}>
                {rttMs}ms
              </Text>
            </View>
          )}

          {updateInfo?.hasUpdate && activePillKind !== 'update' && (
            <Pressable
              testID="topbar-update-pill"
              style={styles.updateHeaderPill}
              onPress={() => {
                setUpdatePopupVisible(false);
                setUpdateModalOpen(true);
              }}
              accessibilityLabel="App update available"
            >
              <UpdateArrowIcon size={13} color={theme.onInk} />
              <Text style={styles.updateHeaderPillText} numberOfLines={1}>
                v{updateInfo.latestVersionName}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* Collapsible Server URL / Offline Status Switcher */}
      {showServerConfig && (
        <View style={styles.serverBar} testID="topbar-server-bar">
          {netMode === 'offline' ? (
            <>
              <View style={styles.sectionHead}>
                <Text style={[styles.fieldLabel, { flex: 1, flexShrink: 1 }]}>
                  Offline Wi-Fi / Hotspot IPs (No Internet Needed)
                </Text>
                <Pressable style={[styles.chipBtn, { flexShrink: 0, marginRight: 0 }]} onPress={refreshOfflineIps}>
                  <Text style={styles.chipText}>Refresh IPs</Text>
                </Pressable>
              </View>
              {offlineIps.length > 0 ? (
                <Text style={styles.monoSm}>
                  {offlineIps.map((i) => `${i.name}: ${i.address}`).join('  •  ')}
                </Text>
              ) : (
                <Text style={styles.mutedSm}>
                  Turn on Android Mobile Hotspot or connect devices to the same Wi-Fi network.
                </Text>
              )}
              <Pressable style={[styles.chipBtn, { alignSelf: 'flex-start' }]} onPress={() => switchAppMode('online')}>
                <Text style={styles.chipText}>Switch to Online Anywhere</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={styles.fieldLabel}>Online Anywhere Server URL</Text>
              <View style={styles.serverInputRow}>
                <TextInput
                  style={[styles.input, { flex: 1 }]}
                  value={serverDraft}
                  onChangeText={setServerDraft}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="https://wavejam.anubhavakhil.workers.dev"
                  placeholderTextColor={theme.muted}
                />
                <Pressable style={styles.btnDarkSm} onPress={handleSaveServerUrl}>
                  <Text style={styles.btnDarkText}>Connect</Text>
                </Pressable>
              </View>
              <View style={styles.quickUrlRow}>
                <Pressable
                  style={styles.chipBtn}
                  onPress={() => setServerDraft(DEFAULT_SERVER_URL)}
                >
                  <Text style={styles.chipText}>Online (Cloudflare)</Text>
                </Pressable>
                <Pressable
                  style={styles.chipBtn}
                  onPress={() => switchAppMode('offline')}
                >
                  <Text style={styles.chipText}>Go Offline (Hotspot)</Text>
                </Pressable>
              </View>
            </>
          )}

          <View style={styles.serverUpdateRow}>
            <Text style={[styles.mutedXs, { flexShrink: 0 }]}>Theme</Text>
            <View style={styles.themeChipRow}>
              {(
                [
                  { id: 'system', label: 'Auto' },
                  { id: 'light', label: 'Light' },
                  { id: 'dark', label: 'Dark' },
                ] as const
              ).map((opt) => (
                <Pressable
                  key={opt.id}
                  testID={`theme-mode-${opt.id}`}
                  style={[styles.chipBtn, themeMode === opt.id && styles.chipBtnActive, { marginRight: 0 }]}
                  onPress={() => applyThemeMode(opt.id)}
                >
                  <Text style={[styles.chipText, themeMode === opt.id && styles.chipTextActive]}>
                    {opt.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>

          <View style={styles.serverUpdateRow}>
            <Text style={[styles.mutedXs, { flex: 1, minWidth: 135, flexShrink: 1 }]}>
              App v{appVersionInfo.versionName} •{' '}
              {updateInfo?.hasUpdate ? `Update v${updateInfo.latestVersionName} ready` : 'Up to date'}
            </Text>
            <Pressable
              style={[
                styles.chipBtn,
                updateInfo?.hasUpdate && styles.chipBtnActive,
                { flexShrink: 0, marginRight: 0 },
              ]}
              onPress={() => handleCheckForUpdates(true)}
            >
              <Text style={[styles.chipText, updateInfo?.hasUpdate && styles.chipTextActive]}>
                {updateInfo?.hasUpdate ? 'Update Available' : 'Check Updates'}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* LOBBY vs ACTIVE ROOM */}
      {!room ? (
        <ScrollView
          contentContainerStyle={[styles.scrollPad, { paddingBottom: insets.bottom + 28 }]}
          keyboardShouldPersistTaps="handled"
        >
          {/* Mobile Tab Switcher */}
          <View style={styles.switcher}>
            {(['home', 'join', 'broadcast'] as LobbyTab[]).map((tab) => (
              <Pressable
                key={tab}
                onPress={() => {
                  setLobbyTab(tab);
                  if (netMode === 'offline') {
                    refreshOfflineIps();
                    if (tab === 'join') WaveJamNative.startOfflineDiscovery();
                  }
                }}
                style={[styles.switchPill, lobbyTab === tab && styles.switchPillActive]}
              >
                <Text style={[styles.switchText, lobbyTab === tab && styles.switchTextActive]}>
                  {tab === 'home' ? 'Home' : tab === 'join' ? 'Join Room' : 'Broadcast'}
                </Text>
              </Pressable>
            ))}
          </View>

          {lobbyTab === 'home' && (() => {
            const appUpdatesCard = (
              <View style={[styles.card, updateInfo?.hasUpdate && styles.updateReadyCard]}>
                <View style={styles.sectionHead}>
                  <View style={{ flex: 1, minWidth: 0, flexShrink: 1, gap: 3 }}>
                    <View style={styles.updateCardTitleRow}>
                      <Text style={[styles.cardSubTitle, { flexShrink: 1 }]} numberOfLines={1}>
                        App Updates
                      </Text>
                      <View
                        style={[
                          styles.pill,
                          styles.pillHeaderCompact,
                          { flexShrink: 0 },
                          updateInfo?.hasUpdate ? styles.pillGreen : styles.pillMuted,
                        ]}
                      >
                        <Text style={styles.pillText} numberOfLines={1}>
                          {updateInfo?.hasUpdate ? `v${updateInfo.latestVersionName} New` : `v${appVersionInfo.versionName}`}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.mutedXs}>
                      {updateChecking
                        ? 'Checking for the latest waveJam release…'
                        : updateInfo?.hasUpdate
                          ? 'A new waveJam version is ready to download and install inside the app.'
                          : updateInfo
                            ? 'You are running the latest installed version.'
                            : 'Download & install future waveJam updates directly inside the app.'}
                    </Text>
                  </View>
                  <Pressable
                    style={[updateInfo?.hasUpdate ? styles.btnDarkSm : styles.chipBtn, { flexShrink: 0, marginRight: 0 }]}
                    onPress={() => handleCheckForUpdates(true)}
                  >
                    <Text style={updateInfo?.hasUpdate ? styles.btnDarkText : styles.chipText} numberOfLines={1}>
                      {updateChecking ? 'Checking…' : updateInfo?.hasUpdate ? 'Update' : 'Check'}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );

            return (
              <View style={styles.stack}>
                <View style={styles.heroBlock}>
                  <Text style={styles.heroTitle}>
                    <Text style={styles.fwBold}>Elevate </Text>Every{'\n'}Moment With{' '}
                    <Text style={styles.fwBold}>Music</Text>
                  </Text>
                  <Text style={styles.heroSub}>
                    Capture JioSaavn, YT Music, offline songs, or mic on Android and play tightly synced Online Anywhere or Offline on Hotspot.
                  </Text>
                </View>

                {updateInfo?.hasUpdate && appUpdatesCard}

                <View style={styles.card}>
                  <View style={styles.badgeOutline}>
                    <Text style={styles.badgeOutlineText}>MOBILE ANDROID STUDIO</Text>
                  </View>
                  <Text style={styles.cardTitle}>Stream online anywhere or offline via Hotspot</Text>
                  <Text style={styles.mutedText}>
                    Built with native AudioTrack sub-millisecond clock lock. Choose Online Anywhere or Offline Hotspot / Wi-Fi inside Broadcast and Join Room.
                  </Text>
                  <View style={styles.rowGap}>
                    <Pressable
                      style={[styles.btnPrimary, { flex: 1 }]}
                      onPress={() => {
                        setLobbyTab('broadcast');
                        if (netMode === 'offline') refreshOfflineIps();
                      }}
                    >
                      <Text style={styles.btnPrimaryText}>Broadcast</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={() => {
                        setLobbyTab('join');
                        if (netMode === 'offline') {
                          refreshOfflineIps();
                          WaveJamNative.startOfflineDiscovery();
                        }
                      }}
                    >
                      <Text style={styles.btnSecondaryText}>Join Room</Text>
                    </Pressable>
                  </View>
                </View>

                {!updateInfo?.hasUpdate && appUpdatesCard}

                <View style={styles.card}>
                  <View style={styles.sectionHead}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardSubTitle}>Appearance</Text>
                      <Text style={styles.mutedXs}>
                        {isDarkTheme ? 'Dark Mode • Pure black surface & adaptive glow' : 'Warm Studio • High contrast daylight palette'}
                      </Text>
                    </View>
                    <View style={[styles.adaptiveDotPill, { borderColor: theme.borderStrong }]}>
                      <View style={[styles.dot, { backgroundColor: isDarkTheme ? theme.accentLime : theme.cobalt }]} />
                      <Text style={styles.monoXs}>{themeMode.toUpperCase()}</Text>
                    </View>
                  </View>
                  <View style={styles.themeChipRow}>
                    {(
                      [
                        { id: 'system', label: 'System Auto' },
                        { id: 'light', label: 'Light' },
                        { id: 'dark', label: 'Dark' },
                      ] as const
                    ).map((opt) => (
                      <Pressable
                        key={opt.id}
                        testID={`home-theme-${opt.id}`}
                        style={[styles.chipBtn, themeMode === opt.id && styles.chipBtnActive, { flex: 1, alignItems: 'center', marginRight: 0 }]}
                        onPress={() => applyThemeMode(opt.id)}
                      >
                        <Text style={[styles.chipText, themeMode === opt.id && styles.chipTextActive]}>
                          {opt.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>

                <View style={styles.card}>
                  <View style={styles.sectionHead}>
                    <View style={{ flex: 1, paddingRight: 8 }}>
                      <Text style={styles.cardSubTitle}>Floating Players &amp; Island Calibration</Text>
                      <Text style={styles.mutedXs}>
                        Choose Smoked Glass, Color Cover, Hardware Knob, Dynamic Island or Clear Bar &amp; test position live.
                      </Text>
                    </View>
                    <Pressable
                      testID="home-open-overlay-customizer"
                      style={[styles.btnDarkSm, { flexShrink: 0 }]}
                      onPress={() => openOverlayCustomizer('receiver')}
                    >
                      <Text style={styles.btnDarkText}>Customize</Text>
                    </Pressable>
                  </View>
                  <View style={styles.quickUrlRow}>
                    <View style={[styles.pill, styles.pillMuted]}>
                      <Text style={styles.monoXs}>
                        Host: {HOST_OVERLAY_STYLES.find((s) => s.id === hostOverlayStyle)?.label || 'Smoked Glass'}
                      </Text>
                    </View>
                    <View style={[styles.pill, styles.pillMuted]}>
                      <Text style={styles.monoXs}>
                        Receiver: {RECEIVER_OVERLAY_STYLES.find((s) => s.id === receiverOverlayStyle)?.label || 'Dynamic Island'}
                      </Text>
                    </View>
                  </View>
                </View>
              </View>
            );
          })()}

          {lobbyTab === 'join' && (
            <View style={styles.stack}>
              <View style={styles.card}>
                <View style={styles.badgeDark}>
                  <Text style={styles.badgeDarkText}>
                    {netMode === 'offline' ? 'OFFLINE HOTSPOT RECEIVER' : 'RECEIVER / SPEAKER'}
                  </Text>
                </View>
                <Text style={styles.cardTitle}>
                  {netMode === 'offline' ? 'Join Offline Wi-Fi / Hotspot Jam' : 'Join a Jam Session'}
                </Text>

                {/* Online Anywhere vs Offline Hotspot Switch inside Join section */}
                <View style={styles.netModeRow}>
                  <Pressable
                    onPress={() => switchAppMode('online')}
                    style={[styles.netBtn, netMode === 'online' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Online Anywhere</Text>
                    <Text style={styles.netSub}>Room Code &amp; QR • Cloud</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => switchAppMode('offline')}
                    style={[styles.netBtn, netMode === 'offline' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Offline Hotspot / Wi-Fi</Text>
                    <Text style={styles.netSub}>No Internet • Auto &amp; IP Join</Text>
                  </Pressable>
                </View>

                {netMode === 'offline' ? (
                  <>
                    {/* Broadcasted Offline Jams Discovery List */}
                    <View style={styles.subBox}>
                      <View style={styles.sectionHead}>
                        <Text style={[styles.sliderLabel, { flex: 1, flexShrink: 1 }]}>Nearby Jams</Text>
                        <Pressable
                          style={[styles.chipBtn, { flexShrink: 0, marginRight: 0 }]}
                          onPress={() => {
                            WaveJamNative.startOfflineDiscovery();
                            refreshOfflineIps();
                          }}
                        >
                          <Text style={styles.chipText}>Scan</Text>
                        </Pressable>
                      </View>

                      {nearbyRooms.length === 0 ? (
                        <Text style={styles.mutedXs}>Scanning Hotspot / Wi-Fi…</Text>
                      ) : (
                        <View style={styles.stackSm}>
                          {nearbyRooms.map((nr) => (
                            <Pressable
                              key={nr.serviceName || `${nr.hostIp}:${nr.port}`}
                              style={styles.nearbyRow}
                              onPress={() => {
                                offlineHostManualEditedRef.current = true;
                                setOfflineManualHost(nr.hostIp);
                                if (listenerName.trim()) {
                                  handleJoinRoom(nr.roomCode, nr.url);
                                } else {
                                  showToast(`Selected "${nr.title}" (${nr.hostIp}). Enter your name below and tap Join!`, 'info');
                                }
                              }}
                            >
                              <View style={{ flex: 1, flexShrink: 1 }}>
                                <Text style={styles.sliderLabel}>{nr.title}</Text>
                                <Text style={styles.monoXs}>
                                  {nr.hostIp} • {nr.active ? `LIVE${nr.nowPlaying ? ` • ${nr.nowPlaying}` : ''}` : 'Ready'}
                                </Text>
                              </View>
                              <View style={[styles.btnDarkSm, { flexShrink: 0 }]}>
                                <Text style={styles.btnDarkText}>Join</Text>
                              </View>
                            </Pressable>
                          ))}
                        </View>
                      )}
                    </View>

                    <Text style={styles.fieldLabel}>Your Name *</Text>
                    <TextInput
                      style={styles.input}
                      value={listenerName}
                      onChangeText={(v) => {
                        setListenerName(v);
                        listenerNameRef.current = v;
                      }}
                      maxLength={24}
                      placeholder="Enter your name (e.g. Anubhav)"
                      placeholderTextColor={theme.muted}
                    />

                    <Text style={styles.fieldLabel}>Host IP (Manual Join)</Text>
                    <TextInput
                      style={styles.input}
                      value={offlineManualHost}
                      onChangeText={(t) => {
                        offlineHostManualEditedRef.current = true;
                        setOfflineManualHost(t);
                      }}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="Enter Host IP"
                      placeholderTextColor={theme.muted}
                    />
                    {offlineSuggestedIps.length > 0 ? (
                      <View style={styles.ipPillWrap}>
                        {offlineSuggestedIps.map((sug) => (
                          <Pressable
                            key={sug.address}
                            style={[styles.ipCardBtn, offlineManualHost === sug.address && styles.ipCardBtnActive]}
                            onPress={() => {
                              offlineHostManualEditedRef.current = true;
                              setOfflineManualHost(sug.address);
                            }}
                          >
                            <Text style={[styles.monoSm, offlineManualHost === sug.address && { color: theme.onInk, fontWeight: '700' }]}>
                              {sug.address}
                            </Text>
                            <Text style={[styles.mutedXs, offlineManualHost === sug.address && { color: theme.onInk, opacity: 0.78 }]}>
                              {sug.name}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : (
                      <Text style={styles.mutedXs}>Connect to Host's Hotspot or Wi-Fi to detect IP</Text>
                    )}

                    <Pressable style={styles.btnPrimary} onPress={() => handleJoinRoom('')}>
                      <Text style={styles.btnPrimaryText}>Join Offline Jam on IP</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <Text style={styles.mutedText}>
                      Enter the room code or scan the host QR code directly.
                    </Text>

                    <Text style={styles.fieldLabel}>Room Code</Text>
                    <View style={styles.codeScanRow}>
                      <TextInput
                        style={[styles.input, styles.codeInput, { flex: 1 }]}
                        value={joinCode}
                        onChangeText={(t) => setJoinCode(t.toUpperCase())}
                        autoCapitalize="characters"
                        maxLength={16}
                        placeholder="ABC123"
                        placeholderTextColor={theme.muted}
                      />
                      <Pressable style={styles.scanQrBtn} onPress={handleScanQr}>
                        <QrIcon size={17} color={theme.ink} />
                        <Text style={styles.scanQrText}>Scan QR</Text>
                      </Pressable>
                    </View>

                    <Text style={styles.fieldLabel}>Your Name *</Text>
                    <TextInput
                      style={styles.input}
                      value={listenerName}
                      onChangeText={(v) => {
                        setListenerName(v);
                        listenerNameRef.current = v;
                      }}
                      maxLength={24}
                      placeholder="Enter your name (e.g. Anubhav)"
                      placeholderTextColor={theme.muted}
                    />

                    <Pressable style={styles.btnPrimary} onPress={() => handleJoinRoom()}>
                      <Text style={styles.btnPrimaryText}>Join &amp; Sync Audio</Text>
                    </Pressable>
                  </>
                )}
              </View>

              <View style={styles.card}>
                <View style={styles.badgeOutline}>
                  <Text style={styles.badgeOutlineText}>RECEIVER INFO</Text>
                </View>
                <Text style={styles.cardSubTitle}>Connect in seconds</Text>
                {netMode === 'offline' ? (
                  <>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Zero Internet Needed:</Text> Join the Host phone&apos;s Mobile Hotspot or same Wi-Fi router.</Text>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Direct Broadcast List &amp; IP:</Text> Live broadcasts appear automatically above — or enter the Host IP shown on the Host phone.</Text>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Tight 80ms Sync:</Text> Plays offline downloaded songs and open mic in lockstep across all devices.</Text>
                  </>
                ) : (
                  <>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Scan QR or Enter Code:</Text> Tap Scan QR to point your camera at the Host screen.</Text>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Online Anywhere:</Text> Syncs over 4G/5G mobile data or any Wi-Fi using WaveJam cloud relays.</Text>
                    <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Bluetooth Offset:</Text> Adjust -140ms Bluetooth trim inside tuning if using wireless speakers.</Text>
                  </>
                )}
              </View>
            </View>
          )}

          {lobbyTab === 'broadcast' && (
            <View style={styles.stack}>
              <View style={styles.card}>
                <View style={styles.badgeOutline}>
                  <Text style={styles.badgeOutlineText}>
                    {netMode === 'offline' ? 'OFFLINE HOST / HOTSPOT' : 'HOST / BROADCASTER'}
                  </Text>
                </View>
                <Text style={styles.cardTitle}>
                  {netMode === 'offline' ? 'Start Offline Wi-Fi / Hotspot Jam' : 'Start Online Jam Room'}
                </Text>

                {/* Online Anywhere vs Offline Hotspot Switch inside Broadcast section */}
                <View style={styles.netModeRow}>
                  <Pressable
                    onPress={() => switchAppMode('online')}
                    style={[styles.netBtn, netMode === 'online' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Online Anywhere</Text>
                    <Text style={styles.netSub}>JioSaavn, YT Music • 4G/5G</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => switchAppMode('offline')}
                    style={[styles.netBtn, netMode === 'offline' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Offline Hotspot / Wi-Fi</Text>
                    <Text style={styles.netSub}>No Internet • Songs &amp; Mic</Text>
                  </Pressable>
                </View>

                {netMode === 'offline' ? (
                  <View style={styles.subBox}>
                    <View style={styles.sectionHead}>
                      <Text style={[styles.sliderLabel, { flex: 1, flexShrink: 1 }]}>
                        Host IP
                      </Text>
                      <Pressable
                        style={[styles.chipBtn, { flexShrink: 0, marginRight: 0 }]}
                        onPress={refreshOfflineIps}
                      >
                        <Text style={styles.chipText}>Refresh</Text>
                      </Pressable>
                    </View>
                    {offlineIps.length > 0 ? (
                      <View style={styles.ipPillWrap}>
                        {offlineIps.map((i) => (
                          <Pressable
                            key={i.address}
                            style={styles.ipCardBtn}
                            onPress={() => {
                              WaveJamNative.copyText(i.address);
                              showToast(`Copied Host IP ${i.address}`, 'info');
                            }}
                          >
                            <Text style={[styles.monoSm, { fontWeight: '700' }]}>{i.address}</Text>
                            <Text style={styles.mutedXs}>{i.name} • Copy</Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : (
                      <Text style={styles.mutedXs}>Turn on Hotspot or Wi-Fi and tap Refresh</Text>
                    )}
                  </View>
                ) : (
                  <View style={styles.subBox}>
                    <Text style={styles.sliderLabel}>Online Anywhere • Works on 4G/5G &amp; Any Wi-Fi</Text>
                    <Text style={styles.mutedXs}>
                      Share JioSaavn, YT Music, or Live Mic with anyone remotely via WaveJam Cloud.
                    </Text>
                  </View>
                )}

                <Text style={styles.fieldLabel}>Your Name *</Text>
                <TextInput
                  style={styles.input}
                  value={hostName}
                  onChangeText={setHostName}
                  maxLength={24}
                  placeholder="Enter your name (e.g. Anubhav)"
                  placeholderTextColor={theme.muted}
                />

                <Text style={styles.fieldLabel}>Jam Room Name (Optional)</Text>
                <TextInput
                  style={styles.input}
                  value={hostRoomTitle}
                  onChangeText={setHostRoomTitle}
                  maxLength={40}
                  placeholder="Auto: YourName's Jam"
                  placeholderTextColor={theme.muted}
                />

                {netMode === 'online' && (
                  <>
                    <Text style={styles.fieldLabel}>Custom Code (Optional)</Text>
                    <TextInput
                      style={styles.input}
                      value={hostCustomCode}
                      onChangeText={(t) => setHostCustomCode(t.toUpperCase())}
                      maxLength={12}
                      placeholder="Auto"
                      placeholderTextColor={theme.muted}
                    />
                  </>
                )}

                <Text style={styles.fieldLabel}>Audio Quality</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll}>
                  {(netMode === 'offline' ? OFFLINE_CODEC_OPTIONS : CODEC_OPTIONS).map((c) => (
                    <Pressable
                      key={c.id}
                      onPress={() => setHostCodec(c.id)}
                      style={[styles.chipBtn, hostCodec === c.id && styles.chipBtnActive]}
                    >
                      <Text style={[styles.chipText, hostCodec === c.id && styles.chipTextActive]}>
                        {c.label}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>

                <Text style={styles.fieldLabel}>Sync Buffer</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll}>
                  {(netMode === 'offline' ? OFFLINE_LATENCY_OPTIONS : LATENCY_OPTIONS).map((l) => (
                    <Pressable
                      key={l.ms}
                      onPress={() => setHostLatency(l.ms)}
                      style={[styles.chipBtn, hostLatency === l.ms && styles.chipBtnActive]}
                    >
                      <Text style={[styles.chipText, hostLatency === l.ms && styles.chipTextActive]}>
                        {l.label}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>

                <Pressable style={styles.btnPrimary} onPress={handleLaunchRoom}>
                  <Text style={styles.btnPrimaryText}>
                    {netMode === 'offline' ? 'Start Offline Broadcast' : 'Launch Jam Room'}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}
        </ScrollView>
      ) : (
        <View style={{ flex: 1 }}>
          <ScrollView
            ref={scrollRef}
            onScroll={(e) => {
              const y = e.nativeEvent.contentOffset.y;
              const triggerY = Math.max(90, heroBottomY.current - 220);
              const nextVisible = y > triggerY;
              if (nextVisible !== miniDockVisible) {
                setMiniDockVisible(nextVisible);
              }
            }}
            scrollEventThrottle={16}
            contentContainerStyle={[styles.scrollPad, { paddingBottom: insets.bottom + 98 }]}
            keyboardShouldPersistTaps="handled"
          >
            {/* Room Header Bar (Symmetric 3-Column) */}
            <View style={styles.roomBar}>
              <Pressable style={styles.circleIconBtn} onPress={() => setExitModalOpen(true)}>
                <BackIcon size={18} color={theme.ink} />
              </Pressable>

              <View style={styles.roomCenterMeta}>
                <View style={styles.roomTitleRow}>
                  <Text style={styles.roomTitle} numberOfLines={1}>
                    {room.title}
                  </Text>
                  {role === 'host' && (
                    <View style={styles.badgeDark}>
                      <Text style={styles.badgeDarkText}>HOST</Text>
                    </View>
                  )}
                </View>
                {netMode === 'offline' ? (
                  <Pressable
                    style={styles.roomCodeRow}
                    onPress={() => {
                      WaveJamNative.copyText(offlineHostIp);
                      showToast(`Copied Host IP ${offlineHostIp}`, 'info');
                    }}
                  >
                    <Text style={styles.mutedSm}>Hotspot IP</Text>
                    <Text style={styles.monoSm}>{offlineHostIp}</Text>
                  </Pressable>
                ) : (
                  <View style={styles.roomCodeRow}>
                    <Text style={styles.mutedSm}>Room</Text>
                    <Text style={styles.monoCode}>{room.code}</Text>
                  </View>
                )}
              </View>

              {netMode === 'online' ? (
                <Pressable style={styles.circleIconBtn} onPress={() => setQrModalOpen(true)}>
                  <QrIcon size={17} color={theme.ink} />
                </Pressable>
              ) : (
                <View style={{ width: 40 }} />
              )}
            </View>

            {/* Pinned Circular Spectrum Visualizer Stage */}
            <View
              style={[
                styles.card,
                styles.stageCard,
                hasActiveStageGlow && { borderColor: adaptiveAccent, borderWidth: 1.4 },
              ]}
              onLayout={(e) => {
                heroBottomY.current = e.nativeEvent.layout.y + e.nativeEvent.layout.height;
              }}
            >
              <View style={styles.stageReadout}>
                <View style={styles.stageReadoutMeta}>
                  {role !== 'host' && (
                    <View style={styles.badgeOutline}>
                      <Text style={styles.badgeOutlineText}>RECEIVER</Text>
                    </View>
                  )}
                  <View style={styles.adaptiveReadoutRow}>
                    {hasActiveStageGlow && (
                      <View style={[styles.dot, { backgroundColor: adaptiveAccent }]} />
                    )}
                    <Text style={[styles.monoSm, hasActiveStageGlow && { color: adaptiveAccent, fontWeight: '700' }]}>
                      {readoutText}
                    </Text>
                  </View>
                </View>
                <View style={styles.vizToggle}>
                  <Pressable
                    style={[styles.chipBtn, vizMode === 'bars' && styles.chipBtnActive]}
                    onPress={() => setVizMode('bars')}
                  >
                    <Text style={[styles.chipText, vizMode === 'bars' && styles.chipTextActive]}>Bars</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.chipBtn, vizMode === 'wave' && styles.chipBtnActive, { marginRight: 0 }]}
                    onPress={() => setVizMode('wave')}
                  >
                    <Text style={[styles.chipText, vizMode === 'wave' && styles.chipTextActive]}>Wave</Text>
                  </Pressable>
                </View>
              </View>

              <View style={styles.spectrumWrap}>
                <LiveCircularSpectrum
                  subscribe={subscribeLevels}
                  initialLevels={latestLevelsRef.current}
                  size={208}
                  active={isAudioLive}
                  mode={vizMode}
                  paused={!appActive}
                  inkColor={theme.ink}
                  accentColor={isDarkTheme ? '#ffffff' : undefined}
                />
                <View pointerEvents="none" style={styles.stageReactionOverlay}>
                  {stageBursts.map((b) => (
                    <FloatingEmojiBurst key={b.id} burst={b} />
                  ))}
                </View>
              </View>

              {(() => {
                const activeStageArtUri = streamActive
                  ? room.streamConfig.artworkData ||
                    (capturing && captureSource === 'file' ? offlinePlaylist[offlineTrackIdx]?.artworkUri : '') ||
                    (capturing && captureSource === 'system' ? detectedMedia?.artworkUri : '') ||
                    ''
                  : '';
                const stageSrcLabel =
                  room.streamConfig.sourceType === 'file'
                    ? 'OFFLINE SONG'
                    : room.streamConfig.sourceType === 'mic'
                      ? 'LIVE MIC'
                      : 'DEVICE AUDIO';
                return (
                  <View style={styles.stageTrackRow}>
                    {Boolean(activeStageArtUri) && (
                      <Image
                        testID="stage-album-art"
                        source={{ uri: activeStageArtUri }}
                        style={styles.stageAlbumArt}
                        resizeMode="cover"
                      />
                    )}
                    <View
                      style={{
                        flex: activeStageArtUri ? 1 : undefined,
                        flexShrink: 1,
                        maxWidth: '100%',
                        minWidth: 0,
                        alignItems: activeStageArtUri ? 'flex-start' : 'center',
                      }}
                    >
                      <Text style={styles.trackTitle} numberOfLines={1}>
                        {streamActive ? (room.streamConfig.nowPlaying || 'LIVE DEVICE AUDIO').toUpperCase() : 'NO AUDIO CAPTURING YET'}
                      </Text>
                      <Text style={styles.mutedSm} numberOfLines={1}>
                        {streamActive
                          ? `${room.streamConfig.codec.toUpperCase()} • ${stageSrcLabel}`
                          : 'Waiting for host stream'}
                      </Text>
                    </View>
                  </View>
                );
              })()}

              {role !== 'host' && (
                <View style={styles.transportRow}>
                  <Pressable style={styles.transportBtn} onPress={() => applyTrim(trimMs - 10)}>
                    <Text style={styles.monoXs}>-10ms</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.transportBtn, playerMuted && styles.mutedIconBg]}
                    onPress={togglePlayPause}
                  >
                    <SpeakerIcon size={20} color={playerMuted ? theme.danger : theme.ink} muted={playerMuted} />
                  </Pressable>
                  <Pressable style={styles.playCircleBtn} onPress={togglePlayPause}>
                    <Text style={styles.playCircleGlyph}>
                      {audioUnlocked && !playerMuted ? '❚❚' : '▶'}
                    </Text>
                  </Pressable>
                  <Pressable style={styles.transportBtn} onPress={() => WaveJamNative.sendReaction('🔥')}>
                    <Text style={{ fontSize: 18 }}>🔥</Text>
                  </Pressable>
                  <Pressable style={styles.transportBtn} onPress={() => applyTrim(trimMs + 10)}>
                    <Text style={styles.monoXs}>+10ms</Text>
                  </Pressable>
                </View>
              )}
            </View>

            {/* Segmented Room Deck Bar */}
            <View style={styles.switcher} testID="room-deck-tabs">
              {(
                [
                  { id: 'studio', label: role === 'host' ? 'Studio' : 'Sound & Sync' },
                  { id: 'squad', label: `Squad (${room.members.length})` },
                  { id: 'vibes', label: 'Vibes & Notes' },
                ] as Array<{ id: RoomDeckTab; label: string }>
              ).map((tab) => {
                const active = roomDeckTab === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    testID={`room-tab-${tab.id}`}
                    onPress={() => {
                      setRoomDeckTab(tab.id);
                      if (tab.id === 'vibes') setUnreadVibes(false);
                    }}
                    style={[
                      styles.switchPill,
                      active && styles.switchPillActive,
                      active && hasActiveStageGlow ? { borderWidth: 1, borderColor: adaptiveAccent } : null,
                    ]}
                  >
                    <View style={styles.deckTabInner}>
                      <Text style={[styles.switchText, active && styles.switchTextActive]} numberOfLines={1}>
                        {tab.label}
                      </Text>
                      {tab.id === 'vibes' && unreadVibes && !active && (
                        <View style={[styles.unreadDot, { backgroundColor: isDarkTheme ? theme.accentLime : theme.cobalt }]} />
                      )}
                    </View>
                  </Pressable>
                );
              })}
            </View>

            {/* DECK TAB 1: Host Capture Studio OR Receiver Sound & Sync Tuning */}
            {roomDeckTab === 'studio' && role === 'host' && (
              <View style={styles.card}>
                <View style={styles.sectionHead}>
                  <View style={{ flex: 1, flexShrink: 1 }}>
                    <Text style={styles.cardSubTitle}>
                      {netMode === 'offline' ? 'Offline Hotspot Studio' : 'Audio Capture Studio'}
                    </Text>
                    <Text style={styles.mutedSm}>
                      {netMode === 'offline'
                        ? 'Share offline downloaded songs, open mic, or device audio without internet'
                        : 'Stream JioSaavn, YT Music, or live mic from your phone'}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.pill,
                      { flexShrink: 0 },
                      capturing ? (captureMuted ? styles.pillAmber : styles.pillGreen) : styles.pillMuted,
                    ]}
                  >
                    <Text style={styles.pillText}>
                      {!capturing
                        ? 'Ready to Share'
                        : captureMuted
                          ? 'Broadcast Muted'
                          : captureSource === 'system'
                            ? 'Device Audio Live'
                            : captureSource === 'file'
                              ? 'Offline Song Live'
                              : 'Live Mic On'}
                    </Text>
                  </View>
                </View>

                {netMode === 'offline' ? (
                  <View style={styles.subBox}>
                    <View style={styles.sectionHead}>
                      <Text style={[styles.sliderLabel, { flex: 1, flexShrink: 1 }]}>Host IP</Text>
                      <Pressable
                        style={[styles.chipBtn, { flexShrink: 0, marginRight: 0 }]}
                        onPress={refreshOfflineIps}
                      >
                        <Text style={styles.chipText}>Refresh</Text>
                      </Pressable>
                    </View>
                    {offlineIps.length > 0 || offlineHostIp ? (
                      <View style={styles.ipPillWrap}>
                        {(offlineIps.length > 0 ? offlineIps : [{ name: 'Connected', address: offlineHostIp }]).map((i) => (
                          <Pressable
                            key={i.address}
                            style={[styles.ipCardBtn, { width: '100%' }, offlineHostIp === i.address && styles.ipCardBtnActive]}
                            onPress={() => {
                              setOfflineHostIp(i.address);
                              WaveJamNative.copyText(i.address);
                              showStatusEvent('copied', {
                                pill: 'IP copied',
                                text: `Copied ${i.address}`,
                                sub: 'Share this Host IP with listeners',
                              });
                            }}
                          >
                            <Text style={[styles.monoSm, offlineHostIp === i.address && { color: theme.onInk, fontWeight: '700' }]}>
                              {i.address}
                            </Text>
                            <Text style={[styles.mutedXs, offlineHostIp === i.address && { color: theme.onInk, opacity: 0.78 }]}>
                              {i.name} • Copy
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : (
                      <Text style={styles.mutedXs}>Connect Hotspot or Wi-Fi</Text>
                    )}
                  </View>
                ) : (
                  <View style={styles.subBox} testID="online-share-copy-card">
                    <View style={styles.sectionHead}>
                      <Text style={[styles.sliderLabel, { flex: 1, flexShrink: 1 }]}>Room Share &amp; Copy</Text>
                      <Pressable
                        style={[styles.chipBtn, { flexShrink: 0, marginRight: 0 }]}
                        onPress={() => setQrModalOpen(true)}
                      >
                        <Text style={styles.chipText}>QR Code</Text>
                      </Pressable>
                    </View>
                    <View style={styles.ipPillWrap}>
                      <Pressable
                        testID="online-copy-code-btn"
                        style={[styles.ipCardBtn, styles.ipCardBtnActive, { width: '100%' }]}
                        onPress={() => {
                          WaveJamNative.copyText(room.code);
                          showStatusEvent('copied', {
                            pill: `Copied ${room.code}`,
                            text: `Room code ${room.code} copied`,
                            sub: 'Share this code with friends to join',
                          });
                        }}
                      >
                        <Text style={[styles.monoSm, { color: theme.onInk, fontWeight: '700' }]}>
                          {room.code}
                        </Text>
                        <Text style={[styles.mutedXs, { color: theme.onInk, opacity: 0.78 }]}>
                          Room Code • Copy
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="online-copy-link-btn"
                        style={[styles.ipCardBtn, { width: '100%' }]}
                        onPress={() => {
                          WaveJamNative.copyText(inviteUrl);
                          showStatusEvent('copied');
                        }}
                      >
                        <Text style={[styles.monoSm, { flex: 1 }]} numberOfLines={1}>
                          {inviteUrl}
                        </Text>
                        <Text style={styles.mutedXs}>
                          Invite Link • Copy
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                <View style={styles.rowGap}>
                  {netMode === 'offline' && (
                    <Pressable
                      style={[
                        styles.captureTile,
                        styles.tileBlue,
                        capturing && captureSource === 'file' && styles.captureTileActive,
                      ]}
                      onPress={() => setSongPickerModalOpen(true)}
                    >
                      <MusicNoteIcon size={22} color={theme.tileText} />
                      <Text style={styles.tileTitle}>Offline Songs</Text>
                      <Text style={styles.tileSub}>Folder • Playlist • Auto-Play</Text>
                    </Pressable>
                  )}

                  {netMode === 'online' && (
                    <Pressable
                      style={[
                        styles.captureTile,
                        styles.tilePeach,
                        capturing && captureSource === 'system' && styles.captureTileActive,
                      ]}
                      onPress={() => {
                        if (capturing && captureSource === 'system') {
                          handleToggleCaptureMute();
                        } else {
                          handleStartSystemAudio();
                        }
                      }}
                    >
                      <PhoneAudioIcon size={22} color={theme.tileText} />
                      <Text style={styles.tileTitle}>Whole Device</Text>
                      <Text style={styles.tileSub}>JioSaavn • YT Music • System</Text>
                    </Pressable>
                  )}

                  <Pressable
                    style={[
                      styles.captureTile,
                      styles.tileGreen,
                      capturing && captureSource === 'mic' && styles.captureTileActive,
                    ]}
                    onPress={() => {
                      if (capturing && captureSource === 'mic') {
                        handleToggleCaptureMute();
                      } else {
                        handleStartMic();
                      }
                    }}
                  >
                    <MicIcon size={22} color={theme.tileText} />
                    <Text style={styles.tileTitle}>{netMode === 'offline' ? 'Open Mic' : 'Live Mic'}</Text>
                    <Text style={styles.tileSub}>{netMode === 'offline' ? 'Talk / Sing Offline' : 'Vocals • Line-In'}</Text>
                  </Pressable>
                </View>

                {netMode === 'offline' && (
                  <View style={[styles.rowGap, { marginTop: 8 }]}>
                    <Pressable
                      style={[
                        styles.captureTile,
                        styles.tilePeach,
                        { paddingVertical: 11 },
                        capturing && captureSource === 'system' && styles.captureTileActive,
                      ]}
                      onPress={() => {
                        if (capturing && captureSource === 'system') {
                          handleToggleCaptureMute();
                        } else {
                          handleStartSystemAudio();
                        }
                      }}
                    >
                      <PhoneAudioIcon size={19} color={theme.tileText} />
                      <Text style={styles.tileTitle}>Whole Device Audio</Text>
                      <Text style={styles.tileSub}>JioSaavn • YT Music • System</Text>
                    </Pressable>
                  </View>
                )}

                {!showOfflineSongPlayer && !mediaListenerEnabled && (
                  <Pressable
                    testID="media-listener-card"
                    style={styles.mediaListenerStrip}
                    onPress={() => setMediaAccessModalOpen(true)}
                  >
                    <View style={styles.mediaListenerIconCircle}>
                      <MusicNoteIcon size={16} color={theme.onInk} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.mediaListenerTitle} numberOfLines={1}>
                        Display Real Song &amp; Artist
                      </Text>
                      <Text style={styles.mutedXs} numberOfLines={2}>
                        Allow metadata access to show playing song titles and artists from JioSaavn or YT Music.
                      </Text>
                    </View>
                    <View style={[styles.chipBtn, styles.chipBtnActive, { marginRight: 0, flexShrink: 0 }]}>
                      <Text style={[styles.chipText, styles.chipTextActive]}>Set Up</Text>
                    </View>
                  </Pressable>
                )}

                {renderFloatingOverlayStrip({
                  testID: 'floating-overlay-toggle',
                  roleKind: 'host',
                  title: 'Floating Mini Controller',
                  activeSub: 'Floats controls over JioSaavn or YT Music while hosting',
                  offSub: 'Float live Mute, Song & Listener controls over other apps',
                  permSub: 'Grant Display Over Other Apps to float host controls over JioSaavn / YT Music',
                  icon: <PhoneAudioIcon size={16} color={theme.onInk} />,
                })}

                {showOfflineSongPlayer && (
                  <View style={styles.playerCard}>
                    <View style={styles.playerHeader}>
                      <View style={styles.playerArtBadge}>
                        {offlinePlaylist[offlineTrackIdx]?.artworkUri ? (
                          <Image
                            testID="player-album-art"
                            source={{ uri: offlinePlaylist[offlineTrackIdx].artworkUri }}
                            style={styles.playerArtImg}
                            resizeMode="cover"
                          />
                        ) : null}
                        {capturing && captureSource === 'file' ? (
                          <View style={offlinePlaylist[offlineTrackIdx]?.artworkUri ? styles.playerArtBarsOverlay : undefined}>
                            <PlayingBars
                              active={fileProgress.playing && !captureMuted}
                              color={offlinePlaylist[offlineTrackIdx]?.artworkUri ? '#ffffff' : adaptiveAccent}
                              size={18}
                            />
                          </View>
                        ) : !offlinePlaylist[offlineTrackIdx]?.artworkUri ? (
                          <MusicNoteIcon size={20} color="#ffffff" />
                        ) : null}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.playerTrackTitle} numberOfLines={1}>
                          {offlinePlaylist[offlineTrackIdx]?.title ||
                            fileProgress.title ||
                            offlinePlaylist[offlineTrackIdx]?.name ||
                            'Offline Song'}
                        </Text>
                        <Text style={styles.mutedXs} numberOfLines={1}>
                          {offlinePlaylist[offlineTrackIdx]?.artist
                            ? `${offlinePlaylist[offlineTrackIdx].artist} • `
                            : ''}
                          Track {offlinePlaylist.length > 0 ? Math.min(offlineTrackIdx + 1, offlinePlaylist.length) : 1} of{' '}
                          {Math.max(1, offlinePlaylist.length)} •{' '}
                          {repeatMode === 'one' ? 'Repeat 1' : repeatMode === 'all' ? 'Repeat All' : 'No Repeat'}
                          {shuffleEnabled ? ' • Shuffle' : ''}
                        </Text>
                      </View>
                      <Text style={styles.monoXs}>
                        {fmtDuration(fileProgress.positionSec)} / {fmtDuration(fileProgress.durationSec)}
                      </Text>
                    </View>

                    <TouchSlider
                      value={fileProgress.positionSec}
                      min={0}
                      max={Math.max(1, fileProgress.durationSec)}
                      step={1}
                      trackColor={sliderTrackTint}
                      fillColor={sliderFillTint}
                      thumbColor={sliderThumbTint}
                      onChange={(sec) => setFileProgress((p) => ({ ...p, positionSec: sec }))}
                      onChangeComplete={(sec) => WaveJamNative.seekOfflineFile(sec)}
                    />

                    {renderAudioPlayerTransport(false)}

                    <View style={styles.playerUtilRow}>
                      <Pressable
                        style={[styles.chipBtn, hostFileSpeaker && styles.chipBtnActive, { marginRight: 0 }]}
                        onPress={() => {
                          const next = !hostFileSpeaker;
                          setHostFileSpeaker(next);
                          WaveJamNative.setHostFileMonitor(next);
                        }}
                      >
                        <Text style={[styles.chipText, hostFileSpeaker && styles.chipTextActive]}>
                          {hostFileSpeaker ? 'Host Speaker: ON' : 'Host Speaker: Muted'}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="open-playlist-drawer-btn"
                        style={[styles.chipBtn, styles.playerFolderPill, { marginRight: 0 }]}
                        onPress={() => setPlaylistDrawerOpen(true)}
                      >
                        <FolderMusicIcon size={14} color={theme.ink} />
                        <Text style={styles.chipText}>Queue ({offlinePlaylist.length})</Text>
                      </Pressable>
                      <Pressable
                        style={[styles.chipBtn, { marginRight: 0 }]}
                        onPress={handlePickOfflineSongs}
                      >
                        <Text style={styles.chipText}>+ Files</Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                {capturing && (
                  <View style={[styles.rowGap, { marginTop: 10 }]}>
                    <Pressable
                      testID="host-mute-broadcast-btn"
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={handleToggleCaptureMute}
                    >
                      <Text style={styles.btnSecondaryText}>{captureMuted ? '▶ Resume Audio' : '❚❚ Mute Broadcast'}</Text>
                    </Pressable>
                    <Pressable
                      testID="host-stop-capture-btn"
                      style={[styles.btnDanger, { flex: 1 }]}
                      onPress={() => WaveJamNative.stopCapture()}
                    >
                      <Text style={styles.btnDangerText}>{captureSource === 'mic' ? 'Turn Off Mic' : 'Stop Capture'}</Text>
                    </Pressable>
                  </View>
                )}

                <View style={styles.subBox}>
                  <View style={styles.sliderHead}>
                    <Text style={styles.sliderLabel}>Host Master Volume (All Devices)</Text>
                    <Text style={styles.monoSm}>{Math.round(masterVol * 100)}%</Text>
                  </View>
                  <TouchSlider
                    value={masterVol}
                    min={0}
                    max={2.0}
                    step={0.05}
                    trackColor={sliderTrackTint}
                    fillColor={sliderFillTint}
                    thumbColor={sliderThumbTint}
                    onChange={(v) => {
                      if (v > 0) lastNonZeroMaster.current = v;
                      setMasterVol(v);
                      const now = Date.now();
                      if (now - lastMasterEmitRef.current >= 70) {
                        lastMasterEmitRef.current = now;
                        WaveJamNative.setHostMasterVolume(v);
                      }
                    }}
                    onChangeComplete={(v) => {
                      if (v > 0) lastNonZeroMaster.current = v;
                      setMasterVol(v);
                      lastMasterEmitRef.current = Date.now();
                      WaveJamNative.setHostMasterVolume(v);
                    }}
                  />
                  <View style={styles.rowGap}>
                    <Pressable
                      style={styles.chipBtn}
                      onPress={() => {
                        const next = masterVol === 0 ? lastNonZeroMaster.current : 0;
                        setMasterVol(next);
                        WaveJamNative.setHostMasterVolume(next);
                      }}
                    >
                      <Text style={styles.chipText}>{masterVol === 0 ? 'Unmute All' : 'Mute All'}</Text>
                    </Pressable>
                  </View>
                </View>

                <View style={styles.subBox}>
                  <View style={styles.sliderHead}>
                    <Text style={styles.sliderLabel}>Stream Quality</Text>
                  </View>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll}>
                    {(netMode === 'offline' ? OFFLINE_CODEC_OPTIONS : CODEC_OPTIONS).map((c) => (
                      <Pressable
                        key={c.id}
                        testID={`codec-chip-${c.id}`}
                        onPress={() => {
                          const prevCodec = hostCodec;
                          setHostCodec(c.id);
                          WaveJamNative.setCodec(c.id, netMode === 'online');
                          if (prevCodec !== c.id) {
                            const shortName = c.label.split(' (')[0];
                            showStatusEvent('qualityAdapted', {
                              pill: shortName,
                              text: `Codec: ${shortName}`,
                              sub: `Stream quality switched to ${c.label}`,
                            });
                          }
                        }}
                        style={[styles.chipBtn, hostCodec === c.id && styles.chipBtnActive]}
                      >
                        <Text style={[styles.chipText, hostCodec === c.id && styles.chipTextActive]}>
                          {c.label}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>

                  <View style={styles.sliderHead}>
                    <Text style={styles.sliderLabel}>Room Sync Buffer</Text>
                    <Text style={styles.monoSm}>{roomLatency}ms</Text>
                  </View>
                  <TouchSlider
                    value={roomLatency}
                    min={netMode === 'offline' ? 0 : 60}
                    max={1000}
                    step={netMode === 'offline' ? 1 : 20}
                    trackColor={sliderTrackTint}
                    fillColor={sliderFillTint}
                    thumbColor={sliderThumbTint}
                    onChange={(v) => {
                      const ms = Math.round(v);
                      setRoomLatency(ms);
                      const now = Date.now();
                      if (now - lastLatencyEmitRef.current >= 80) {
                        lastLatencyEmitRef.current = now;
                        WaveJamNative.setHostTargetLatency(ms);
                      }
                    }}
                    onChangeComplete={(v) => {
                      const ms = Math.round(v);
                      setRoomLatency(ms);
                      lastLatencyEmitRef.current = Date.now();
                      WaveJamNative.setHostTargetLatency(ms);
                    }}
                  />
                  <View style={styles.sliderHead}>
                    <Text style={styles.sliderLabel}>Capture Boost</Text>
                    <View style={[styles.pill, styles.pillMuted, { marginRight: 0 }]}>
                      <Text style={styles.monoSm}>0.5x</Text>
                    </View>
                  </View>
                </View>

                <View style={styles.subBox}>
                  <View style={styles.sliderHead}>
                    <View style={{ flex: 1, paddingRight: 8 }}>
                      <Text style={styles.sliderLabel}>Auto Sync (Every 1s)</Text>
                      <Text style={styles.mutedXs}>
                        {autoSyncEnabled
                          ? `Tracking every 1s${telemetry.resyncCount > 0 ? ` • ${telemetry.resyncCount} auto-fixed` : ''}`
                          : 'Paused • Manual sync control'}
                      </Text>
                    </View>
                    <Pressable
                      testID="host-auto-sync-toggle"
                      style={[styles.chipBtn, autoSyncEnabled && styles.chipBtnActive, { marginRight: 0 }]}
                      onPress={() => {
                        const next = !autoSyncEnabled;
                        setAutoSyncEnabled(next);
                        WaveJamNative.setAutoSync(next, true);
                        showStatusEvent(next ? 'autoSyncOn' : 'autoSyncOff');
                      }}
                    >
                      <Text style={[styles.chipText, autoSyncEnabled && styles.chipTextActive]}>
                        {autoSyncEnabled ? 'ON • 1s' : 'OFF'}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            )}

            {/* DECK TAB 1 (Receiver): Sound & Sync Tuning */}
            {roomDeckTab === 'studio' && role !== 'host' && (
              <View style={styles.card}>
                <View style={styles.sectionHead}>
                  <Text style={styles.cardSubTitle}>Sound & Sync Tuning</Text>
                  <View
                    style={[
                      styles.pill,
                      !streamActive || telemetry.status === 'waiting'
                        ? styles.pillMuted
                        : telemetry.status === 'synced' && absSyncErr <= 4.5
                          ? styles.pillGreen
                          : styles.pillAmber,
                    ]}
                  >
                    <Text style={styles.pillText}>
                      {!streamActive || telemetry.status === 'waiting'
                        ? 'Waiting'
                        : telemetry.status === 'synced' && absSyncErr <= 4.5
                          ? `In Lock • ±${absSyncErr.toFixed(1)}ms`
                          : telemetry.status === 'buffering'
                            ? 'Buffering'
                            : `Catching Up • ±${absSyncErr.toFixed(1)}ms`}
                    </Text>
                  </View>
                </View>

                {!audioUnlocked ? (
                  <Pressable style={styles.btnPrimary} onPress={togglePlayPause}>
                    <Text style={styles.btnPrimaryText}>Tap to Start Synced Audio</Text>
                  </Pressable>
                ) : (
                  <View style={styles.stackSm}>
                    <SyncHealthMeter
                      status={telemetry.status}
                      syncErrorMs={telemetry.syncErrorMs}
                      bufferMs={telemetry.bufferMs}
                      rttMs={rttMs}
                      engine={telemetry.engine}
                      resyncCount={telemetry.resyncCount}
                      streamActive={streamActive}
                      theme={theme}
                      accentColor={adaptiveAccent}
                      onResync={() => {
                        WaveJamNative.resyncNow();
                        showStatusEvent('resyncing');
                      }}
                    />

                    <View style={styles.sliderHead}>
                      <Text style={styles.sliderLabel}>Volume & Boost</Text>
                      <Text style={styles.monoSm}>{Math.round(vol * 100)}%</Text>
                    </View>
                    <TouchSlider
                      value={vol}
                      min={0}
                      max={2.5}
                      step={0.05}
                      trackColor={sliderTrackTint}
                      fillColor={sliderFillTint}
                      thumbColor={sliderThumbTint}
                      onChange={(v) => {
                        setVol(v);
                        WaveJamNative.setReceiverVolume(v);
                      }}
                    />

                    <View style={styles.subBox}>
                      <View style={styles.sliderHead}>
                        <View style={{ flex: 1, paddingRight: 8 }}>
                          <Text style={styles.sliderLabel}>Auto Sync (Every 1s)</Text>
                          <Text style={styles.mutedXs}>
                            {autoSyncEnabled
                              ? `Checking drift every 1s • Auto-fixed ${telemetry.resyncCount}x`
                              : 'Paused • Manual sync'}
                          </Text>
                        </View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Pressable
                            testID="receiver-auto-sync-toggle"
                            style={[styles.chipBtn, autoSyncEnabled && styles.chipBtnActive, { marginRight: 0 }]}
                            onPress={() => {
                              const next = !autoSyncEnabled;
                              setAutoSyncEnabled(next);
                              WaveJamNative.setAutoSync(next, false);
                              showStatusEvent(next ? 'autoSyncOn' : 'autoSyncOff');
                            }}
                          >
                            <Text style={[styles.chipText, autoSyncEnabled && styles.chipTextActive]}>
                              {autoSyncEnabled ? 'ON • 1s' : 'OFF'}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="receiver-resync-now"
                            style={[styles.chipBtn, { marginRight: 0 }]}
                            onPress={() => {
                              WaveJamNative.resyncNow();
                              showStatusEvent('resyncing');
                            }}
                          >
                            <Text style={styles.chipText}>Resync</Text>
                          </Pressable>
                        </View>
                      </View>
                    </View>

                    <View style={styles.subBox}>
                      <View style={styles.sliderHead}>
                        <Text style={styles.sliderLabel}>
                          {netMode === 'offline' ? 'Speaker Sync Trim' : 'Bluetooth / Speaker Trim'}
                        </Text>
                        <Text style={styles.monoSm}>{trimMs > 0 ? `+${trimMs}ms` : `${trimMs}ms`}</Text>
                      </View>
                      <TouchSlider
                        value={trimMs}
                        min={-300}
                        max={300}
                        step={netMode === 'offline' ? 1 : 5}
                        trackColor={sliderTrackTint}
                        fillColor={sliderFillTint}
                        thumbColor={sliderThumbTint}
                        onChange={(v) => applyTrim(v)}
                      />
                      <View style={styles.quickUrlRow}>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(trimMs - (netMode === 'offline' ? 2 : 10))}>
                          <Text style={styles.chipText}>{netMode === 'offline' ? '-2ms' : '-10ms'}</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(-140)}>
                          <Text style={styles.chipText}>Bluetooth (-140ms)</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(0)}>
                          <Text style={styles.chipText}>Reset 0ms</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(trimMs + (netMode === 'offline' ? 2 : 10))}>
                          <Text style={styles.chipText}>{netMode === 'offline' ? '+2ms' : '+10ms'}</Text>
                        </Pressable>
                      </View>
                    </View>

                    <EqCurveCard
                      bass={eqBass}
                      mid={eqMid}
                      treble={eqTreble}
                      preset={eqPreset}
                      onSelectPreset={applyEqPreset}
                      onChangeBands={applyEqBands}
                      accentColor={sliderFillTint}
                      theme={theme}
                      trackColor={sliderTrackTint}
                    />

                    <View style={styles.subBox} testID="receiver-spatial-box">
                      <View style={styles.sliderHead}>
                        <Text style={styles.sliderLabel}>Speaker Role</Text>
                        <Text style={styles.monoSm} testID="receiver-spatial-value">
                          {SPATIAL_MODE_OPTIONS.find((o) => o.id === spatialMode)?.label || 'Full Stereo'}
                        </Text>
                      </View>
                      <View style={styles.spatialSegTrack}>
                        {SPATIAL_MODE_OPTIONS.map((opt) => {
                          const active = spatialMode === opt.id;
                          return (
                            <Pressable
                              key={opt.id}
                              testID={`receiver-spatial-btn-${opt.id}`}
                              style={[styles.spatialSegBtn, active && styles.spatialSegBtnActive]}
                              onPress={() => applyMySpatialMode(opt.id)}
                            >
                              {opt.id !== 'stereo' && (
                                <View
                                  style={[
                                    styles.spatialDot,
                                    opt.id === 'left' && { backgroundColor: '#3b82f6' },
                                    opt.id === 'right' && { backgroundColor: '#f59e0b' },
                                    opt.id === 'sub' && { backgroundColor: active ? theme.onInk : theme.muted },
                                  ]}
                                />
                              )}
                              <Text style={[styles.spatialSegText, active && styles.spatialSegTextActive]} numberOfLines={1}>
                                {opt.shortLabel}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                      <Text style={styles.mutedXs}>
                        {SPATIAL_MODE_OPTIONS.find((o) => o.id === spatialMode)?.hint}
                      </Text>
                    </View>
                  </View>
                )}

                {renderFloatingOverlayStrip({
                  testID: 'receiver-floating-island-toggle',
                  roleKind: 'receiver',
                  title: 'Floating Receiver Player',
                  activeSub: 'Floats compact player over other apps while listening',
                  offSub: 'Float live Song, Pause & Volume controls when app is minimized',
                  permSub: 'Grant Display Over Other Apps to float the player over other apps',
                  icon: <MusicNoteIcon size={16} color={theme.onInk} />,
                  marginTop: 10,
                })}
              </View>
            )}

            {/* DECK TAB 2: Jam Squad */}
            {roomDeckTab === 'squad' && (() => {
              const listeners = room.members.filter((m) => m.role !== 'host');
              const driftingCount = listeners.filter(
                (m) =>
                  (m.stats?.status === 'buffering' || m.stats?.status === 'syncing') ||
                  (typeof m.stats?.syncErrorMs === 'number' && Math.abs(m.stats.syncErrorMs) > 6.0),
              ).length;
              const syncedCount = listeners.filter(
                (m) =>
                  m.stats?.status === 'synced' &&
                  (typeof m.stats?.syncErrorMs !== 'number' || Math.abs(m.stats.syncErrorMs) <= 6.0),
              ).length;
              return (
                <View style={styles.card}>
                  <View style={styles.sectionHead}>
                    <Text style={styles.cardSubTitle}>Jam Squad</Text>
                    <View style={styles.adaptiveReadoutRow}>
                      {listeners.length > 0 && (
                        <View
                          style={[
                            styles.pill,
                            driftingCount > 0 ? styles.pillAmber : syncedCount === listeners.length ? styles.pillGreen : styles.pillMuted,
                          ]}
                        >
                          <Text style={styles.pillText}>
                            {driftingCount > 0
                              ? `${driftingCount} adjusting`
                              : syncedCount === listeners.length
                                ? 'All In Lock'
                                : `${room.members.length} online`}
                          </Text>
                        </View>
                      )}
                      {listeners.length === 0 && (
                        <View style={[styles.pill, styles.pillMuted]}>
                          <Text style={styles.pillText}>{room.members.length} online</Text>
                        </View>
                      )}
                    </View>
                  </View>
                  <View style={styles.squadGrid}>
                    {room.members.map((m) => {
                      const initials =
                        m.name
                          .split(/\s+/)
                          .filter(Boolean)
                          .slice(0, 2)
                          .map((w) => w[0].toUpperCase())
                          .join('') || 'J';
                      const isMHost = m.role === 'host';
                      const errVal = m.stats?.syncErrorMs;
                      const isMemberDrifting =
                        !isMHost &&
                        ((m.stats?.status === 'buffering' || m.stats?.status === 'syncing') ||
                          (typeof errVal === 'number' && Math.abs(errVal) > 6.0));
                      const isMemberLocked =
                        !isMHost &&
                        m.stats?.status === 'synced' &&
                        (typeof errVal !== 'number' || Math.abs(errVal) <= 6.0);
                      const mSpatial = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
                      const spatialBadgeLabel =
                        mSpatial === 'left' ? 'L' : mSpatial === 'right' ? 'R' : mSpatial === 'sub' ? 'SUB' : '';
                      return (
                        <View key={m.id} style={styles.squadItem}>
                          <View style={styles.squadAvatarContainer}>
                            <View
                              style={[
                                styles.squadAvatar,
                                isMHost && styles.squadAvatarHost,
                                isMemberLocked && { borderColor: theme.green, borderWidth: 1.6 },
                                isMemberDrifting && { borderColor: theme.amber, borderWidth: 1.6 },
                              ]}
                            >
                              <Text style={[styles.squadInitials, isMHost && { color: theme.onInk }]}>{initials}</Text>
                            </View>
                            {spatialBadgeLabel !== '' && (
                              <View style={styles.squadSpatialBadge}>
                                {(mSpatial === 'left' || mSpatial === 'right') && (
                                  <View
                                    style={[
                                      styles.squadSpatialDot,
                                      { backgroundColor: mSpatial === 'left' ? '#60a5fa' : '#fbbf24' },
                                    ]}
                                  />
                                )}
                                <Text style={styles.squadSpatialBadgeText}>{spatialBadgeLabel}</Text>
                              </View>
                            )}
                          </View>
                          <Text style={styles.squadName} numberOfLines={1}>
                            {m.name}
                            {m.id === clientId ? ' •' : ''}
                          </Text>
                          <View style={styles.adaptiveReadoutRow}>
                            {!isMHost && (
                              <View
                                style={[
                                  styles.dot,
                                  {
                                    width: 6,
                                    height: 6,
                                    backgroundColor: isMemberLocked
                                      ? theme.green
                                      : isMemberDrifting
                                        ? theme.amber
                                        : theme.muted,
                                  },
                                ]}
                              />
                            )}
                            <Text style={styles.monoXs}>
                              {isMHost
                                ? 'HOST'
                                : errVal !== null && errVal !== undefined
                                  ? `±${Math.abs(errVal).toFixed(1)}ms`
                                  : m.stats?.status || 'waiting'}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </View>

                  {role === 'host' && (() => {
                    const activePreset = detectSpatialPreset(room.members);
                    const canSplit = room.members.length >= 2;
                    const splitMembers = room.members.filter(
                      (m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) !== 'stereo',
                    );
                    const lCount = room.members.filter(
                      (m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'left',
                    ).length;
                    const rCount = room.members.filter(
                      (m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'right',
                    ).length;
                    const sCount = room.members.filter(
                      (m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'sub',
                    ).length;
                    const summaryParts: string[] = [];
                    if (lCount) summaryParts.push(`${lCount} Left`);
                    if (rCount) summaryParts.push(`${rCount} Right`);
                    if (sCount) summaryParts.push(`${sCount} Sub`);

                    const subtitleText =
                      room.streamConfig?.channels === 1 && (lCount > 0 || rCount > 0)
                        ? 'Mono quality active — switch to Stereo for L/R split'
                        : !canSplit
                          ? 'Connect another phone to split Left & Right speakers'
                          : summaryParts.length > 0
                            ? summaryParts.join(' • ')
                            : 'Choose a room layout or set each device below';

                    const badgeText =
                      activePreset === 'all-stereo'
                        ? 'All Stereo'
                        : activePreset === 'auto-lr'
                          ? 'L / R Active'
                          : activePreset === 'lr-sub'
                            ? 'L / R + Sub'
                            : `${splitMembers.length} Custom`;

                    return (
                      <View style={styles.spatialHostDeck} testID="host-spatial-deck">
                        <View style={styles.spatialHostHead}>
                          <View style={{ flex: 1, paddingRight: 8 }}>
                            <Text style={styles.sliderLabel}>Stereo Speaker Split</Text>
                            <Text style={styles.mutedXs}>{subtitleText}</Text>
                          </View>
                          <View style={[styles.pill, activePreset === 'all-stereo' ? styles.pillMuted : styles.pillGreen]}>
                            <Text style={styles.pillText}>{badgeText}</Text>
                          </View>
                        </View>

                        <View style={styles.spatialSegTrack}>
                          <Pressable
                            testID="host-spatial-reset-btn"
                            style={[styles.spatialSegBtn, activePreset === 'all-stereo' && styles.spatialSegBtnActive]}
                            onPress={resetHostSpatialSplit}
                          >
                            <Text
                              style={[
                                styles.spatialSegText,
                                activePreset === 'all-stereo' && styles.spatialSegTextActive,
                              ]}
                              numberOfLines={1}
                            >
                              All Stereo
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="host-spatial-auto-btn"
                            disabled={!canSplit}
                            style={[
                              styles.spatialSegBtn,
                              activePreset === 'auto-lr' && styles.spatialSegBtnActive,
                              !canSplit && { opacity: 0.42 },
                            ]}
                            onPress={() => applyHostSpatialPreset(false)}
                          >
                            <Text
                              style={[
                                styles.spatialSegText,
                                activePreset === 'auto-lr' && styles.spatialSegTextActive,
                              ]}
                              numberOfLines={1}
                            >
                              Left &amp; Right
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="host-spatial-sub-btn"
                            disabled={!canSplit}
                            style={[
                              styles.spatialSegBtn,
                              activePreset === 'lr-sub' && styles.spatialSegBtnActive,
                              !canSplit && { opacity: 0.42 },
                            ]}
                            onPress={() => applyHostSpatialPreset(true)}
                          >
                            <Text
                              style={[
                                styles.spatialSegText,
                                activePreset === 'lr-sub' && styles.spatialSegTextActive,
                              ]}
                              numberOfLines={1}
                            >
                              L / R + Sub
                            </Text>
                          </Pressable>
                        </View>

                        <View style={{ gap: 8 }}>
                          {room.members.map((m) => {
                            const mSpatial = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
                            const mOpt = SPATIAL_MODE_OPTIONS.find((o) => o.id === mSpatial) || SPATIAL_MODE_OPTIONS[0];
                            const isSelf = m.id === clientId;
                            return (
                              <View key={`sp-${m.id}`} style={styles.spatialMemberRow}>
                                <View style={styles.spatialMemberHead}>
                                  <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                    <Text style={styles.squadName} numberOfLines={1}>
                                      {m.name}
                                    </Text>
                                    <Text style={styles.monoXs}>
                                      {m.role === 'host' ? (isSelf ? 'Host • You' : 'Host') : isSelf ? 'You' : 'Speaker'}
                                    </Text>
                                  </View>
                                  <Text style={styles.monoXs}>{mOpt.label}</Text>
                                </View>
                                <View style={styles.spatialSegTrack}>
                                  {SPATIAL_MODE_OPTIONS.map((opt) => {
                                    const active = mSpatial === opt.id;
                                    return (
                                      <Pressable
                                        key={`${m.id}-${opt.id}`}
                                        testID={`host-member-spatial-${m.id}-${opt.id}`}
                                        style={[styles.spatialSegBtn, active && styles.spatialSegBtnActive]}
                                        onPress={() => assignMemberSpatialMode(m.id, opt.id)}
                                      >
                                        {opt.id !== 'stereo' && (
                                          <View
                                            style={[
                                              styles.spatialDot,
                                              opt.id === 'left' && { backgroundColor: '#3b82f6' },
                                              opt.id === 'right' && { backgroundColor: '#f59e0b' },
                                              opt.id === 'sub' && { backgroundColor: active ? theme.onInk : theme.muted },
                                            ]}
                                          />
                                        )}
                                        <Text
                                          style={[styles.spatialSegText, active && styles.spatialSegTextActive]}
                                          numberOfLines={1}
                                        >
                                          {opt.shortLabel}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}
                                </View>
                              </View>
                            );
                          })}
                        </View>
                      </View>
                    );
                  })()}
                </View>
              );
            })()}

            {/* DECK TAB 3: Vibes & Notes */}
            {roomDeckTab === 'vibes' && (
              <View style={styles.card}>
                <View style={styles.sectionHead}>
                  <Text style={styles.cardSubTitle}>Vibes & Notes</Text>
                  {vibeBadge !== '' && (
                    <View style={[styles.pill, styles.pillMuted]}>
                      <Text style={styles.pillText}>{vibeBadge}</Text>
                    </View>
                  )}
                </View>

                <View style={styles.reactionsRow}>
                  {['🔥', '🎵', '💃', '🔊', '⚡', '❤️'].map((emo) => (
                    <Pressable
                      key={emo}
                      style={styles.reactBtn}
                      onPress={() => WaveJamNative.sendReaction(emo)}
                    >
                      <Text style={{ fontSize: 18 }}>{emo}</Text>
                    </Pressable>
                  ))}
                </View>

                <View style={styles.chatBox}>
                  <ScrollView
                    ref={chatScrollRef}
                    style={styles.chatScroll}
                    nestedScrollEnabled
                    showsVerticalScrollIndicator
                    contentContainerStyle={styles.chatBoxContent}
                    onContentSizeChange={() => chatScrollRef.current?.scrollToEnd({ animated: true })}
                  >
                    {chatLog.length === 0 ? (
                      <Text style={styles.mutedSm}>Say hello or tap an emoji vibe!</Text>
                    ) : (
                      chatLog.map((item) => (
                        <Text key={item.id} style={styles.chatRow}>
                          <Text style={styles.fwBold}>{item.author}</Text>
                          {item.kind === 'vibe' ? ` sent ${item.text}` : `: ${item.text}`}
                        </Text>
                      ))
                    )}
                  </ScrollView>
                </View>

                {emojiPickerOpen && (
                  <View style={styles.emojiStrip}>
                    {QUICK_EMOJIS.map((em) => (
                      <Pressable
                        key={em}
                        style={styles.emojiPickBtn}
                        onPress={() => setChatInput((prev) => `${prev}${em}`)}
                      >
                        <Text style={{ fontSize: 18 }}>{em}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}

                <View style={styles.chatInputRow}>
                  <Pressable
                    style={[styles.emojiToggleBtn, emojiPickerOpen && styles.chipBtnActive]}
                    onPress={() => setEmojiPickerOpen((v) => !v)}
                  >
                    <Text style={{ fontSize: 17 }}>😊</Text>
                  </Pressable>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    value={chatInput}
                    onChangeText={setChatInput}
                    maxLength={160}
                    placeholder="Add a room note…"
                    placeholderTextColor={theme.muted}
                  />
                  <Pressable
                    style={styles.btnDarkSm}
                    onPress={() => {
                      const t = chatInput.trim();
                      if (!t) return;
                      WaveJamNative.sendChat(t);
                      setChatInput('');
                      setEmojiPickerOpen(false);
                    }}
                  >
                    <Text style={styles.btnDarkText}>Send</Text>
                  </Pressable>
                </View>
              </View>
            )}

            {/* Party Mode inside Vibes & Notes below Chat */}
            {roomDeckTab === 'vibes' && (
              <PartyModeCard
                config={partyConfig}
                capabilities={partyCaps}
                dropdownOpen={partyDropdownOpen}
                onToggleDropdown={() => setPartyDropdownOpen((prev) => !prev)}
                onToggleParty={() => {
                  const nextEnabled = !partyConfig.enabled;
                  const nextCfg: PartyConfig = { ...partyConfig, enabled: nextEnabled };
                  partyConfigRef.current = nextCfg;
                  setPartyConfig(nextCfg);
                  setPartyDropdownOpen(nextEnabled);
                  WaveJamNative.setPartyConfig(nextCfg);
                  WaveJamNative.setPref('wavejam_party_config', JSON.stringify({ ...nextCfg, enabled: false }));
                  showStatusEvent(nextEnabled ? 'partyOn' : 'partyOff');
                }}
                onUpdateConfig={(patch) => {
                  const nextCfg: PartyConfig = { ...partyConfigRef.current, ...patch };
                  partyConfigRef.current = nextCfg;
                  setPartyConfig(nextCfg);
                  WaveJamNative.setPartyConfig(nextCfg);
                  WaveJamNative.setPref('wavejam_party_config', JSON.stringify({ ...nextCfg, enabled: false }));
                }}
                beatAnim={partyBeatAnim}
                isAudioLive={isAudioLive}
                accentColor={hasActiveStageGlow ? adaptiveAccent : sliderFillTint}
                theme={theme}
                trackColor={sliderTrackTint}
                thumbColor={sliderThumbTint}
              />
            )}
          </ScrollView>

          {/* Animated Floating Mini Player Dock on Scroll (Receiver & Host) */}
          <Animated.View
            pointerEvents={miniDockVisible ? 'auto' : 'none'}
            style={[
              styles.miniDock,
              showOfflineSongPlayer
                ? styles.miniDockExpanded
                : null,
              hasActiveStageGlow && { borderColor: adaptiveAccent },
              {
                bottom: Math.max(14, insets.bottom + 8),
                opacity: miniDockAnim,
                transform: [{ translateY: miniDockTranslateY }],
              },
            ]}
          >
            {showOfflineSongPlayer ? (
              <>
                <View style={styles.miniDockTopRow}>
                  <Pressable
                    style={styles.miniDockLeft}
                    onPress={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}
                  >
                    {miniDockVisible ? (
                      <LiveCircularSpectrum
                        subscribe={subscribeLevels}
                        initialLevels={latestLevelsRef.current}
                        size={42}
                        active={capturing && !captureMuted && (captureSource !== 'file' || fileProgress.playing)}
                        mode={vizMode}
                        mini
                        paused={!appActive}
                        inkColor={theme.ink}
                        accentColor={isDarkTheme ? '#ffffff' : undefined}
                      />
                    ) : (
                      <View style={{ width: 42, height: 42 }} />
                    )}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.miniDockTitle} numberOfLines={1}>
                        {capturing && captureSource !== 'file'
                          ? (room.streamConfig.nowPlaying || 'LIVE AUDIO').toUpperCase()
                          : fileProgress.title || offlinePlaylist[offlineTrackIdx]?.name || 'Offline Songs'}
                      </Text>
                      <Text style={styles.mutedXs} numberOfLines={1}>
                        {capturing && captureSource !== 'file'
                          ? `${captureSource === 'system' ? 'Device Audio Live' : 'Live Mic On'} • Tap ▶ for Songs`
                          : `Track ${offlinePlaylist.length > 0 ? Math.min(offlineTrackIdx + 1, offlinePlaylist.length) : 1}/${Math.max(1, offlinePlaylist.length)} • ${fmtDuration(fileProgress.positionSec)} / ${fmtDuration(fileProgress.durationSec)}`}
                      </Text>
                    </View>
                  </Pressable>
                  <Pressable
                    testID="mini-open-playlist-drawer-btn"
                    style={styles.miniIconBtn}
                    onPress={() => setPlaylistDrawerOpen(true)}
                  >
                    <FolderMusicIcon size={16} color={theme.ink} />
                  </Pressable>
                  <Pressable
                    style={[
                      styles.miniIconBtn,
                      (capturing && captureSource !== 'file' ? captureMuted : !hostFileSpeaker) && styles.mutedIconBg,
                    ]}
                    onPress={() => {
                      if (capturing && captureSource !== 'file') {
                        handleToggleCaptureMute();
                      } else {
                        const next = !hostFileSpeaker;
                        setHostFileSpeaker(next);
                        WaveJamNative.setHostFileMonitor(next);
                      }
                    }}
                  >
                    <SpeakerIcon
                      size={18}
                      color={
                        (capturing && captureSource !== 'file' ? captureMuted : !hostFileSpeaker)
                          ? theme.danger
                          : theme.ink
                      }
                      muted={capturing && captureSource !== 'file' ? captureMuted : !hostFileSpeaker}
                    />
                  </Pressable>
                </View>
                {renderAudioPlayerTransport(true)}
              </>
            ) : (
              <>
                <Pressable
                  style={styles.miniDockLeft}
                  onPress={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}
                >
                  {miniDockVisible ? (
                    <LiveCircularSpectrum
                      subscribe={subscribeLevels}
                      initialLevels={latestLevelsRef.current}
                      size={44}
                      active={isAudioLive}
                      mode={vizMode}
                      mini
                      paused={!appActive}
                      inkColor={theme.ink}
                      accentColor={isDarkTheme ? '#ffffff' : undefined}
                    />
                  ) : (
                    <View style={{ width: 44, height: 44 }} />
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.miniDockTitle} numberOfLines={1}>
                      {streamActive ? (room.streamConfig.nowPlaying || 'LIVE DEVICE AUDIO').toUpperCase() : room.title}
                    </Text>
                    <Text style={styles.mutedXs} numberOfLines={1}>
                      {role === 'host'
                        ? !capturing
                          ? 'Ready to share • Tap to scroll up'
                          : captureMuted
                            ? 'Broadcast muted • Tap ▶ to resume'
                            : `${captureSource === 'system' ? 'Device Audio Live' : captureSource === 'file' ? 'Offline Song Live' : 'Live Mic On'} • ${roomLatency}ms`
                        : playerMuted
                          ? 'Muted • Tap ▶ to resume'
                          : readoutText}
                    </Text>
                  </View>
                </Pressable>

                <View style={styles.miniDockRight}>
                  {role === 'host' ? (
                    <>
                      <Pressable
                        style={[styles.miniIconBtn, captureMuted && styles.mutedIconBg]}
                        onPress={() => {
                          if (!capturing) {
                            handleStartSystemAudio();
                            return;
                          }
                          handleToggleCaptureMute();
                        }}
                      >
                        <SpeakerIcon size={18} color={captureMuted ? theme.danger : theme.ink} muted={captureMuted} />
                      </Pressable>
                      <Pressable
                        style={styles.miniPlayBtn}
                        onPress={() => {
                          if (!capturing) {
                            handleStartSystemAudio();
                            return;
                          }
                          handleToggleCaptureMute();
                        }}
                      >
                        {capturing && !captureMuted ? (
                          <PauseIcon size={16} color={theme.onInk} />
                        ) : (
                          <PlayIcon size={16} color={theme.onInk} />
                        )}
                      </Pressable>
                    </>
                  ) : (
                    <>
                      <Pressable
                        style={[styles.miniIconBtn, playerMuted && styles.mutedIconBg]}
                        onPress={togglePlayPause}
                      >
                        <SpeakerIcon size={18} color={playerMuted ? theme.danger : theme.ink} muted={playerMuted} />
                      </Pressable>
                      <Pressable style={styles.miniPlayBtn} onPress={togglePlayPause}>
                        {audioUnlocked && !playerMuted ? (
                          <PauseIcon size={16} color={theme.onInk} />
                        ) : (
                          <PlayIcon size={16} color={theme.onInk} />
                        )}
                      </Pressable>
                    </>
                  )}
                </View>
              </>
            )}
          </Animated.View>
        </View>
      )}

      {/* Offline Song Picker Choice Modal (Folder vs Individual Files) */}
      <Modal
        visible={songPickerModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSongPickerModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <View style={styles.sectionHead}>
              <Text style={styles.cardSubTitle}>Offline Songs</Text>
              <Pressable style={styles.circleIconBtnSm} onPress={() => setSongPickerModalOpen(false)}>
                <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
              </Pressable>
            </View>
            {offlinePlaylist.length > 0 && (
              <Pressable
                style={[styles.nearbyRow, styles.tileGreen]}
                onPress={() => {
                  setSongPickerModalOpen(false);
                  setOfflineSongsSelected(true);
                  playOfflineTrackAt(
                    offlineTrackIdx < offlinePlaylist.length ? offlineTrackIdx : 0,
                    offlinePlaylist,
                  );
                }}
              >
                <PlayIcon size={20} color={theme.ink} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.sliderLabel}>
                    Play Loaded Playlist ({offlinePlaylist.length}{' '}
                    {offlinePlaylist.length === 1 ? 'song' : 'songs'})
                  </Text>
                  <Text style={styles.mutedXs} numberOfLines={1}>
                    {offlinePlaylist[offlineTrackIdx]?.name || offlinePlaylist[0]?.name}
                  </Text>
                </View>
              </Pressable>
            )}
            <Pressable
              style={[styles.nearbyRow, styles.tileBlue]}
              onPress={() => {
                setSongPickerModalOpen(false);
                handlePickOfflineFolder();
              }}
            >
              <FolderMusicIcon size={22} color={theme.ink} />
              <View style={{ flex: 1 }}>
                <Text style={styles.sliderLabel}>Select Music Folder</Text>
                <Text style={styles.mutedXs}>Auto-loads every song in the folder &amp; plays automatically</Text>
              </View>
            </Pressable>
            <Pressable
              style={styles.nearbyRow}
              onPress={() => {
                setSongPickerModalOpen(false);
                handlePickOfflineSongs();
              }}
            >
              <MusicNoteIcon size={22} color={theme.ink} />
              <View style={{ flex: 1 }}>
                <Text style={styles.sliderLabel}>Select Audio File(s)</Text>
                <Text style={styles.mutedXs}>Pick specific MP3 / M4A / WAV files from storage</Text>
              </View>
            </Pressable>
          </View>
        </View>
      </Modal>

      <OfflinePlaylistDrawer
        visible={playlistDrawerOpen}
        playlist={offlinePlaylist}
        currentIdx={offlineTrackIdx}
        isPlaying={capturing && captureSource === 'file' && fileProgress.playing && !captureMuted}
        currentDurationSec={fileProgress.durationSec}
        theme={theme}
        accentColor={adaptiveAccent}
        onClose={() => setPlaylistDrawerOpen(false)}
        onSelectTrack={(idx) => playOfflineTrackAt(idx)}
        onQueueNext={handleQueueOfflineNext}
        onRemoveTrack={handleRemoveOfflineTrack}
        onPickFolder={handlePickOfflineFolder}
        onPickFiles={handlePickOfflineSongs}
      />

      {/* Live Song & Artist Access Guide Modal */}
      <Modal
        visible={mediaAccessModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMediaAccessModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View testID="media-access-guide-modal" style={styles.modalCard}>
            <View style={styles.sectionHead}>
              <View style={styles.mediaModalTitleRow}>
                <View style={styles.mediaListenerIconCircle}>
                  <MusicNoteIcon size={16} color={theme.onInk} />
                </View>
                <Text style={styles.cardSubTitle}>Real Song &amp; Artist</Text>
              </View>
              <Pressable style={styles.circleIconBtnSm} onPress={() => setMediaAccessModalOpen(false)}>
                <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
              </Pressable>
            </View>

            <Text style={styles.mutedSm}>
              Display live track names and artists from JioSaavn or YT Music across Host &amp; Listener screens in two quick steps:
            </Text>

            <View style={styles.mediaStepCard}>
              <Text style={styles.mediaStepLabel}>STEP 1 • ANDROID 13+ UNLOCK</Text>
              <Text style={styles.mediaStepText}>
                Open App Info, tap the top-right ⋮ menu (or bottom of App Info on Xiaomi/Redmi) and select{' '}
                <Text style={{ fontWeight: '700', color: theme.ink }}>Allow restricted settings</Text>.
              </Text>
              <Pressable
                testID="open-app-info-btn"
                style={styles.btnSecondary}
                onPress={() => WaveJamNative.openAppInfoSettings()}
              >
                <Text style={styles.btnSecondaryText}>Open App Info</Text>
              </Pressable>
            </View>

            <View style={styles.mediaStepCard}>
              <Text style={styles.mediaStepLabel}>STEP 2 • ENABLE TRACK READER</Text>
              <Text style={styles.mediaStepText}>
                Open Notification Access and turn ON{' '}
                <Text style={{ fontWeight: '700', color: theme.ink }}>waveJam</Text>. This notice disappears automatically once enabled.
              </Text>
              <Pressable
                testID="open-notif-access-btn"
                style={styles.btnPrimary}
                onPress={() => WaveJamNative.openMediaListenerSettings()}
              >
                <Text style={styles.btnPrimaryText}>Open Notification Access</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* QR Invite Modal (Online Anywhere only) */}
      <Modal
        visible={qrModalOpen && netMode === 'online'}
        transparent
        animationType="fade"
        onRequestClose={() => setQrModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <View style={styles.sectionHead}>
              <Text style={styles.cardSubTitle}>Scan to Join &amp; Sync</Text>
              <Pressable style={styles.circleIconBtnSm} onPress={() => setQrModalOpen(false)}>
                <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
              </Pressable>
            </View>
            <View style={styles.qrBox}>
              <QrCodeSvg value={inviteUrl} size={196} />
            </View>
            <Text style={styles.monoXs} numberOfLines={2}>
              {inviteUrl}
            </Text>
            <Pressable
              style={styles.btnPrimary}
              onPress={() => {
                WaveJamNative.copyText(inviteUrl);
                setQrModalOpen(false);
                showStatusEvent('copied');
              }}
            >
              <Text style={styles.btnPrimaryText}>Copy Invite Link</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* Exit Confirmation Modal */}
      <Modal visible={exitModalOpen} transparent animationType="fade" onRequestClose={() => setExitModalOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.cardSubTitle}>
              {role === 'host' ? 'Close Jam Room?' : 'Leave Jam Room?'}
            </Text>
            <Text style={styles.mutedText}>
              {role === 'host'
                ? `Do you want to close "${room?.title}"${netMode === 'online' ? ` (${room?.code})` : ''} and disconnect listeners?`
                : `Do you want to exit "${room?.title}"${netMode === 'online' ? ` (${room?.code})` : ''} and stop synced audio on this phone?`}
            </Text>
            <View style={[styles.rowGap, { marginTop: 10 }]}>
              <Pressable style={[styles.btnSecondary, { flex: 1 }]} onPress={() => setExitModalOpen(false)}>
                <Text style={styles.btnSecondaryText}>Stay</Text>
              </Pressable>
              <Pressable
                style={[role === 'host' ? styles.btnDanger : styles.btnPrimary, { flex: 1 }]}
                onPress={confirmExitRoom}
              >
                <Text style={role === 'host' ? styles.btnDangerText : styles.btnPrimaryText}>
                  {role === 'host' ? 'Close Room' : 'Leave Room'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Room Disbanded Modal */}
      <Modal visible={Boolean(disbandedMsg)} transparent animationType="fade" onRequestClose={() => setDisbandedMsg(null)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.cardSubTitle}>Room Disbanded</Text>
            <Text style={styles.mutedText}>{disbandedMsg}</Text>
            <View style={[styles.rowGap, { marginTop: 10 }]}>
              <Pressable
                style={[styles.btnSecondary, { flex: 1 }]}
                onPress={() => {
                  setDisbandedMsg(null);
                  setLobbyTab('home');
                }}
              >
                <Text style={styles.btnSecondaryText}>Home</Text>
              </Pressable>
              <Pressable
                style={[styles.btnPrimary, { flex: 1 }]}
                onPress={() => {
                  setDisbandedMsg(null);
                  setJoinCode('');
                  setLobbyTab('join');
                  if (netMode === 'offline') {
                    WaveJamNative.startOfflineDiscovery();
                  }
                }}
              >
                <Text style={styles.btnPrimaryText}>Join Another</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
      {/* Overlay Style Customizer & Island Calibration Modal */}
      <Modal
        visible={overlayCustomizerOpen}
        transparent
        animationType="fade"
        onRequestClose={closeOverlayCustomizer}
      >
        <View style={styles.modalOverlay}>
          <View testID="overlay-customizer-modal" style={[styles.modalCard, { maxHeight: '90%' }]}>
            <ScrollView bounces={false} showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12 }}>
              <View style={styles.sectionHead}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardSubTitle}>Floating Player &amp; Island Setup</Text>
                  <Text style={styles.mutedXs}>Customize style themes or calibrate notch / Clear Bar placement</Text>
                </View>
                <Pressable
                  testID="overlay-customizer-close"
                  style={[styles.circleIconBtnSm, { flexShrink: 0 }]}
                  onPress={closeOverlayCustomizer}
                >
                  <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
                </Pressable>
              </View>

              {!canDrawOverlay && (
                <Pressable
                  style={[styles.nearbyRow, styles.tilePeach]}
                  onPress={() => WaveJamNative.openOverlaySettings()}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.sliderLabel}>Overlay Permission Required</Text>
                    <Text style={styles.mutedXs}>Tap to grant Display Over Other Apps so live preview and floating players work.</Text>
                  </View>
                  <View style={[styles.chipBtn, styles.chipBtnActive, { marginRight: 0 }]}>
                    <Text style={[styles.chipText, styles.chipTextActive]}>Allow →</Text>
                  </View>
                </Pressable>
              )}

              <View style={styles.switcher}>
                <Pressable
                  testID="customizer-tab-receiver"
                  onPress={() => {
                    setOverlayCustomizerTab('receiver');
                    if (overlayDemoMode !== 'none') {
                      WaveJamNative.startOverlayDemo('receiver', overlayDemoMode === 'mini');
                    }
                  }}
                  style={[styles.switchPill, overlayCustomizerTab === 'receiver' && styles.switchPillActive]}
                >
                  <Text style={[styles.switchText, overlayCustomizerTab === 'receiver' && styles.switchTextActive]}>
                    Receiver Styles
                  </Text>
                </Pressable>
                <Pressable
                  testID="customizer-tab-host"
                  onPress={() => {
                    setOverlayCustomizerTab('host');
                    if (overlayDemoMode !== 'none') {
                      WaveJamNative.startOverlayDemo('host', overlayDemoMode === 'mini');
                    }
                  }}
                  style={[styles.switchPill, overlayCustomizerTab === 'host' && styles.switchPillActive]}
                >
                  <Text style={[styles.switchText, overlayCustomizerTab === 'host' && styles.switchTextActive]}>
                    Host Styles
                  </Text>
                </Pressable>
              </View>

              {overlayCustomizerTab === 'host' ? (
                <View style={styles.stack}>
                  <Text style={styles.fieldLabel}>Choose Host Floating Window Style</Text>
                  {HOST_OVERLAY_STYLES.map((st) => {
                    const selected = hostOverlayStyle === st.id;
                    return (
                      <Pressable
                        key={st.id}
                        testID={`modal-host-style-${st.id}`}
                        style={[styles.styleOptionCard, selected && styles.styleOptionCardActive]}
                        onPress={() => {
                          handleSelectHostOverlayStyle(st.id);
                          if (overlayDemoMode !== 'none') {
                            WaveJamNative.startOverlayDemo('host', overlayDemoMode === 'mini');
                          }
                        }}
                      >
                        <View style={{ flex: 1 }}>
                          <Text style={styles.sliderLabel}>{st.label}</Text>
                          <Text style={styles.mutedXs}>{st.desc}</Text>
                        </View>
                        <View style={[styles.chipBtn, selected && styles.chipBtnActive, { marginRight: 0 }]}>
                          <Text style={[styles.chipText, selected && styles.chipTextActive]}>
                            {selected ? 'Active' : 'Use'}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <View style={styles.stack}>
                  <Text style={styles.fieldLabel}>Choose Receiver Floating Player Style</Text>
                  {!overlayHasPunchHole && receiverOverlayStyle === 'island' && (
                    <View style={[styles.subBox, { flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sliderLabel}>No Center Punch-Hole Detected</Text>
                        <Text style={styles.mutedXs}>Clear Bar floats smoothly at the bottom without needing a punch-hole camera.</Text>
                      </View>
                      <Pressable
                        style={[styles.chipBtn, styles.chipBtnActive, { marginRight: 0 }]}
                        onPress={() => handleSelectReceiverOverlayStyle('clear-bar')}
                      >
                        <Text style={[styles.chipText, styles.chipTextActive]}>Use Clear Bar</Text>
                      </Pressable>
                    </View>
                  )}

                  {RECEIVER_OVERLAY_STYLES.map((st) => {
                    const selected = receiverOverlayStyle === st.id;
                    return (
                      <Pressable
                        key={st.id}
                        testID={`modal-receiver-style-${st.id}`}
                        style={[styles.styleOptionCard, selected && styles.styleOptionCardActive]}
                        onPress={() => {
                          handleSelectReceiverOverlayStyle(st.id);
                          if (overlayDemoMode !== 'none') {
                            WaveJamNative.startOverlayDemo('receiver', overlayDemoMode === 'mini');
                          }
                        }}
                      >
                        <View style={{ flex: 1 }}>
                          <Text style={styles.sliderLabel}>{st.label}</Text>
                          <Text style={styles.mutedXs}>{st.desc}</Text>
                        </View>
                        <View style={[styles.chipBtn, selected && styles.chipBtnActive, { marginRight: 0 }]}>
                          <Text style={[styles.chipText, selected && styles.chipTextActive]}>
                            {selected ? 'Active' : 'Use'}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}

                  {receiverOverlayStyle === 'island' && (
                    <View style={styles.subBox}>
                      <View style={styles.sectionHead}>
                        <Text style={styles.sliderLabel}>Dynamic Island Calibration</Text>
                        <Text style={styles.monoXs}>{islandCalibPreset.toUpperCase()}</Text>
                      </View>
                      <Text style={styles.mutedXs}>
                        Adjust pill size or move away from the status bar if your screen cutout or ROM blocks top touches.
                      </Text>

                      <View style={styles.quickUrlRow}>
                        <Pressable
                          testID="island-preset-auto"
                          style={[styles.chipBtn, islandCalibPreset === 'auto' && styles.chipBtnActive]}
                          onPress={() => applyIslandCalibrationUpdate('auto', 0, 0, 0)}
                        >
                          <Text style={[styles.chipText, islandCalibPreset === 'auto' && styles.chipTextActive]}>
                            Auto Cutout
                          </Text>
                        </Pressable>
                        <Pressable
                          testID="island-preset-below"
                          style={[styles.chipBtn, islandCalibPreset === 'below' && styles.chipBtnActive]}
                          onPress={() => applyIslandCalibrationUpdate('below', 0, 0, islandCalibWidth)}
                        >
                          <Text style={[styles.chipText, islandCalibPreset === 'below' && styles.chipTextActive]}>
                            Safe Below Bar
                          </Text>
                        </Pressable>
                        <Pressable
                          testID="island-preset-reset"
                          style={styles.chipBtn}
                          onPress={() => {
                            setIslandCalibWidth(148);
                            applyIslandCalibrationUpdate('auto', 0, 0, 0);
                          }}
                        >
                          <Text style={styles.chipText}>Reset</Text>
                        </Pressable>
                      </View>

                      <View style={styles.sliderHead}>
                        <Text style={styles.mutedXs}>Horizontal Offset (X)</Text>
                        <Text style={styles.monoXs}>{islandCalibX}dp</Text>
                      </View>
                      <TouchSlider
                        value={islandCalibX}
                        min={-120}
                        max={120}
                        step={2}
                        trackColor={sliderTrackTint}
                        fillColor={sliderFillTint}
                        thumbColor={sliderThumbTint}
                        onChange={(v) => applyIslandCalibrationUpdate('custom', v, islandCalibY, islandCalibWidth)}
                      />

                      <View style={styles.sliderHead}>
                        <Text style={styles.mutedXs}>Vertical Offset (Y)</Text>
                        <Text style={styles.monoXs}>{islandCalibY}dp</Text>
                      </View>
                      <TouchSlider
                        value={islandCalibY}
                        min={-12}
                        max={160}
                        step={2}
                        trackColor={sliderTrackTint}
                        fillColor={sliderFillTint}
                        thumbColor={sliderThumbTint}
                        onChange={(v) => applyIslandCalibrationUpdate('custom', islandCalibX, v, islandCalibWidth)}
                      />

                      <View style={styles.sliderHead}>
                        <Text style={styles.mutedXs}>Island Width / Camera Gap</Text>
                        <Text style={styles.monoXs}>{islandCalibWidth}dp</Text>
                      </View>
                      <TouchSlider
                        value={islandCalibWidth}
                        min={114}
                        max={220}
                        step={4}
                        trackColor={sliderTrackTint}
                        fillColor={sliderFillTint}
                        thumbColor={sliderThumbTint}
                        onChange={(v) => applyIslandCalibrationUpdate('custom', islandCalibX, islandCalibY, v)}
                      />
                    </View>
                  )}
                </View>
              )}

              <View style={styles.subBox}>
                <Text style={styles.sliderLabel}>Interactive Live Screen Demo</Text>
                <Text style={styles.mutedXs}>
                  {overlayDemoMode !== 'none'
                    ? 'Demo active! Tap the pill to expand/collapse, test Mute & Rotary controls, or tap the active button again to hide.'
                    : 'Launch the real floating overlay right here to test taps, animations, and drag position.'}
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 }}>
                  <Pressable
                    testID="overlay-demo-collapsed"
                    style={[
                      styles.chipBtn,
                      overlayDemoMode === 'mini' && styles.chipBtnActive,
                      { marginRight: 0, paddingHorizontal: 11 },
                    ]}
                    onPress={async () => {
                      if (overlayDemoMode === 'mini') {
                        setOverlayDemoMode('none');
                        WaveJamNative.stopOverlayDemo();
                        return;
                      }
                      const ok = await WaveJamNative.startOverlayDemo(overlayCustomizerTab, true);
                      setOverlayDemoMode(ok ? 'mini' : 'none');
                    }}
                  >
                    <Text style={[styles.chipText, overlayDemoMode === 'mini' && styles.chipTextActive]}>
                      Show Mini Pill
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="overlay-demo-expanded"
                    style={[
                      styles.chipBtn,
                      overlayDemoMode === 'expanded' && styles.chipBtnActive,
                      { marginRight: 0, paddingHorizontal: 11 },
                    ]}
                    onPress={async () => {
                      if (overlayDemoMode === 'expanded') {
                        setOverlayDemoMode('none');
                        WaveJamNative.stopOverlayDemo();
                        return;
                      }
                      const ok = await WaveJamNative.startOverlayDemo(overlayCustomizerTab, false);
                      setOverlayDemoMode(ok ? 'expanded' : 'none');
                    }}
                  >
                    <Text style={[styles.chipText, overlayDemoMode === 'expanded' && styles.chipTextActive]}>
                      Show Expanded
                    </Text>
                  </Pressable>
                  {overlayDemoMode !== 'none' && (
                    <Pressable
                      testID="overlay-demo-stop"
                      accessibilityLabel="Hide Demo"
                      style={[
                        styles.chipBtn,
                        {
                          marginRight: 0,
                          paddingHorizontal: 9,
                          paddingVertical: 7,
                          backgroundColor: theme.dangerBg,
                          borderColor: theme.dangerBorder,
                          alignItems: 'center',
                          justifyContent: 'center',
                        },
                      ]}
                      onPress={() => {
                        setOverlayDemoMode('none');
                        WaveJamNative.stopOverlayDemo();
                      }}
                    >
                      <TrashIcon size={14} color={theme.danger} />
                    </Pressable>
                  )}
                </View>
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* In-App Software Update Modal */}
      <Modal
        visible={updateModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (updateState?.phase !== 'downloading' && updateState?.phase !== 'verifying') {
            setUpdateModalOpen(false);
          }
        }}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { maxHeight: '90%' }]} testID="update-classic-modal">
            <ScrollView bounces={false} showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12 }}>
              <View style={styles.sectionHead}>
                <View
                  style={[
                    styles.badgeDark,
                    { flexShrink: 1, maxWidth: '82%' },
                    !updateInfo?.hasUpdate && { backgroundColor: theme.surfaceMuted },
                  ]}
                >
                  <Text
                    style={[styles.badgeDarkText, !updateInfo?.hasUpdate && { color: theme.ink }]}
                    numberOfLines={1}
                  >
                    {updateInfo?.hasUpdate ? 'UPDATE AVAILABLE' : 'APP STATUS'}
                  </Text>
                </View>
                {updateState?.phase !== 'downloading' && updateState?.phase !== 'verifying' && (
                  <Pressable style={[styles.circleIconBtnSm, { flexShrink: 0 }]} onPress={() => setUpdateModalOpen(false)}>
                    <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
                  </Pressable>
                )}
              </View>

              <View style={styles.updateHeroRow}>
                <View style={styles.updateAppIcon}>
                  <PrismLogoIcon size={22} color="#ffffff" />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.cardSubTitle} numberOfLines={1}>
                    waveJam {updateInfo?.latestVersionName ? `v${updateInfo.latestVersionName}` : `v${appVersionInfo.versionName}`}
                  </Text>
                  <Text style={[styles.mutedXs, { flexShrink: 1 }]}>
                    Installed: v{appVersionInfo.versionName} (Build {appVersionInfo.versionCode})
                    {updateInfo?.sizeBytes ? ` • ${formatBytesMb(updateInfo.sizeBytes)}` : ''}
                  </Text>
                </View>
              </View>

              {updateInfo?.hasUpdate && (
                <View style={styles.updateVersionStrip}>
                  <Text style={styles.monoXs}>v{updateInfo.currentVersionName}</Text>
                  <Text style={styles.mutedXs}>→</Text>
                  <Text style={[styles.monoXs, { fontWeight: '700', color: theme.green }]}>
                    v{updateInfo.latestVersionName} (Build {updateInfo.latestVersionCode})
                  </Text>
                </View>
              )}

              <View style={styles.updateNotesBox}>
                <Text style={[styles.fieldLabel, { marginTop: 0 }]}>
                  {updateInfo?.hasUpdate ? "What's New" : 'Version Details'}
                </Text>
                <Text style={styles.mutedSm}>
                  {updateChecking
                    ? 'Checking latest waveJam release…'
                    : updateInfo?.hasUpdate
                      ? updateInfo.notes || 'Includes latest audio sync improvements and features.'
                      : `You are running the latest waveJam release (v${appVersionInfo.versionName}).`}
                </Text>
              </View>

              {updateState && (
                <View style={styles.updateProgressWrap}>
                  <View style={styles.sliderHead}>
                    <Text style={styles.mutedXs}>
                      {updateState.phase === 'downloading'
                        ? `Downloading APK… ${updateState.progress}%`
                        : updateState.phase === 'verifying'
                          ? 'Verifying package…'
                          : updateState.phase === 'needs_permission'
                            ? "Enable 'Allow from this source' in Android Settings"
                            : updateState.phase === 'permission_denied'
                              ? 'Install permission needed — tap Install below'
                              : updateState.phase === 'installing'
                                ? 'Launching Android installer…'
                                : updateState.message || 'Update status'}
                    </Text>
                    {Boolean(updateState.totalBytes) && updateState.phase === 'downloading' && (
                      <Text style={styles.monoXs}>
                        {formatBytesMb(updateState.downloadedBytes)} / {formatBytesMb(updateState.totalBytes)}
                      </Text>
                    )}
                  </View>
                  <View style={styles.updateProgressTrack}>
                    <View
                      style={[
                        styles.updateProgressFill,
                        { width: `${Math.max(4, Math.min(100, updateState.progress || 0))}%` },
                      ]}
                    />
                  </View>
                </View>
              )}

              {updateError && (
                <Text style={[styles.mutedSm, { color: theme.danger }]}>{updateError}</Text>
              )}

              <View style={[styles.rowGap, { marginTop: 4 }]}>
                {updateState?.phase === 'downloading' || updateState?.phase === 'verifying' ? (
                  <View style={[styles.btnPrimary, { flex: 1, opacity: 0.7 }]}>
                    <Text style={styles.btnPrimaryText}>
                      {updateState.phase === 'verifying'
                        ? 'Preparing Installer…'
                        : `Downloading ${updateState.progress}%`}
                    </Text>
                  </View>
                ) : downloadedApkPath ? (
                  <>
                    <Pressable
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={() => setUpdateModalOpen(false)}
                    >
                      <Text style={styles.btnSecondaryText}>Close</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.btnPrimary, { flex: 1.5, flexDirection: 'row', gap: 8 }]}
                      onPress={handleInstallDownloadedApk}
                    >
                      <DownloadIcon size={17} color={theme.onInk} />
                      <Text style={styles.btnPrimaryText}>Install Now</Text>
                    </Pressable>
                  </>
                ) : updateInfo?.hasUpdate ? (
                  <>
                    <Pressable
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={() => setUpdateModalOpen(false)}
                    >
                      <Text style={styles.btnSecondaryText}>Later</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.btnPrimary, { flex: 1.6, flexDirection: 'row', gap: 8 }]}
                      onPress={handleDownloadAndInstallUpdate}
                    >
                      <DownloadIcon size={17} color={theme.onInk} />
                      <Text style={styles.btnPrimaryText}>Download &amp; Install</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <Pressable
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={() => setUpdateModalOpen(false)}
                    >
                      <Text style={styles.btnSecondaryText}>Close</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.btnPrimary, { flex: 1.3 }]}
                      disabled={updateChecking}
                      onPress={() => handleCheckForUpdates(false)}
                    >
                      <Text style={styles.btnPrimaryText}>
                        {updateChecking ? 'Checking…' : 'Check Again'}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Top-Center Expandable Notification Card Portal (Light + Dark, smooth Swipe up to close) */}
      {notifExpanded && ((notifExpanded === 'update' && updateInfo?.hasUpdate && !updateModalOpen) || (notifExpanded === 'toast' && Boolean(banner))) && (
        <View
          pointerEvents="box-none"
          style={[styles.islandSlotOverlay, { top: insets.top + 56 }]}
        >
          <Animated.View
            testID="detailed-notif-popup"
            {...cardPanResponder.panHandlers}
            style={[
              styles.islandWrap,
              {
                opacity: Animated.multiply(detailCardAnim, cardDragOpacity),
                transform: [
                  { translateY: Animated.add(detailTranslateY, cardSwipeY) },
                  { scale: Animated.multiply(detailScale, cardDragScale) },
                ],
              },
            ]}
          >
            {(() => {
              const isUpd = notifExpanded === 'update' && Boolean(updateInfo?.hasUpdate);
              const tone: NotificationTone = isUpd ? 'good' : banner?.tone || 'neutral';
              const tp = getTonePalette(tone);
              const titleMsg = isUpd
                ? `WaveJam v${updateInfo?.latestVersionName} Ready`
                : banner?.text || '';
              const subMsg = isUpd
                ? updateInfo?.notes || 'Tap Open Menu to download & install'
                : banner?.sub || '';
              const iconChar = isUpd ? '⬇' : banner?.icon || '●';
              const tagLabel = isUpd ? 'MOBILE' : banner?.platform ? banner.platform.toUpperCase() : '';

              return (
                  <View
                    style={[
                      styles.islandCard,
                      {
                        backgroundColor: notifSurfaceColors.cardBg,
                        borderColor: notifSurfaceColors.cardBorder,
                        shadowColor: isDarkTheme ? '#000000' : notifSurfaceColors.cardShadow,
                      },
                    ]}
                  >
                    <View style={styles.islandTopRow}>
                      <View style={styles.islandBrandRow}>
                        <View
                          style={[
                            styles.islandLogoBadge,
                            { backgroundColor: notifSurfaceColors.solidBtnBg },
                          ]}
                        >
                          <PrismLogoIcon size={14} color={notifSurfaceColors.solidBtnInk} />
                        </View>
                        <Text style={[styles.islandBrandText, { color: notifSurfaceColors.ink }]}>
                          <Text style={styles.fwLight}>wave</Text>
                          <Text style={styles.fwBold}>Jam</Text>
                        </Text>
                      </View>
                      {tagLabel ? (
                        <View
                          style={[
                            styles.islandTagChip,
                            {
                              backgroundColor: notifSurfaceColors.tagBg,
                              borderColor: notifSurfaceColors.cardBorder,
                            },
                          ]}
                        >
                          <Text style={[styles.islandTagText, { color: notifSurfaceColors.tagText }]}>
                            {tagLabel}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    <View style={styles.islandWhoRow}>
                      <View
                        style={[
                          styles.islandCircleIc,
                          {
                            backgroundColor:
                              tone === 'bad'
                                ? tp.dot
                                : notifSurfaceColors.solidBtnBg,
                          },
                        ]}
                      >
                        {isUpd ? (
                          <UpdateArrowIcon size={22} color={notifSurfaceColors.solidBtnInk} />
                        ) : (
                          <Text
                            style={[
                              styles.islandIcText,
                              {
                                color:
                                  tone === 'bad'
                                    ? '#ffffff'
                                    : notifSurfaceColors.solidBtnInk,
                              },
                            ]}
                          >
                            {iconChar}
                          </Text>
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Animated.Text
                          style={[
                            styles.islandMsg,
                            {
                              color: notifSurfaceColors.ink,
                              opacity: cardTitleAnim,
                              transform: [{ translateY: cardTitleTranslateY }],
                            },
                          ]}
                          numberOfLines={3}
                        >
                          {titleMsg}
                        </Animated.Text>
                        <Animated.Text
                          style={[
                            styles.islandSubText,
                            {
                              color: notifSurfaceColors.muted,
                              opacity: cardSubAnim,
                              transform: [{ translateY: cardSubTranslateY }],
                            },
                          ]}
                          numberOfLines={2}
                        >
                          {subMsg.toUpperCase()}
                        </Animated.Text>
                      </View>
                    </View>

                    <View style={styles.islandBtnRow}>
                      <Pressable
                        style={[
                          styles.islandBtn,
                          {
                            flex: 1,
                            backgroundColor: isUpd
                              ? notifSurfaceColors.secondaryBtnBg
                              : notifSurfaceColors.solidBtnBg,
                          },
                        ]}
                        onPress={() => setNotifExpanded(null)}
                      >
                        <Text
                          style={[
                            styles.islandBtnText,
                            {
                              color: isUpd
                                ? notifSurfaceColors.ink
                                : notifSurfaceColors.solidBtnInk,
                            },
                          ]}
                        >
                          Dismiss
                        </Text>
                      </Pressable>
                      {isUpd && (
                        <Pressable
                          testID="detailed-notif-action"
                          style={[
                            styles.islandBtnPrimary,
                            { flex: 1, backgroundColor: notifSurfaceColors.solidBtnBg },
                          ]}
                          onPress={() => {
                            setNotifExpanded(null);
                            setUpdatePopupVisible(false);
                            setUpdateModalOpen(true);
                          }}
                        >
                          <Text
                            style={[
                              styles.islandBtnPrimaryText,
                              { color: notifSurfaceColors.solidBtnInk },
                            ]}
                          >
                            Open Menu
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  </View>
              );
            })()}
          </Animated.View>
        </View>
      )}

      {/* Global Screen Reaction Overlay matching browser floatUpGlobal */}
      <View pointerEvents="none" style={styles.globalReactionOverlay}>
        {globalBursts.map((b) => (
          <FloatingEmojiBurst key={b.id} burst={b} />
        ))}
      </View>
    </View>
  );
}

function createStyles(C: ThemePalette) {
  return StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: C.bg,
  },
  topbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  topbarCenterSlot: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 0,
  },
  brandBadge: {
    width: 28,
    height: 28,
    borderRadius: 8,
    backgroundColor: '#141416',
    borderWidth: C.isDark ? 1 : 0,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandText: {
    fontSize: 18.5,
    color: C.ink,
  },
  fwLight: { fontWeight: '300' },
  fwBold: { fontWeight: '700' },
  topPills: {
    flexGrow: 0,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: 'row',
    flexWrap: 'nowrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 5,
  },
  themeIconPill: {
    width: 30,
    height: 28,
    borderRadius: 14,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  themeChipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    justifyContent: 'flex-end',
  },
  adaptiveDotPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    backgroundColor: C.surfaceMuted,
  },
  adaptiveReadoutRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  deckTabInner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  unreadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.border,
  },
  pillHeaderCompact: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    gap: 5,
  },
  pillGreen: { backgroundColor: C.greenBg, borderColor: C.greenBorder },
  pillAmber: { backgroundColor: C.amberBg, borderColor: C.amberBorder },
  pillMuted: { backgroundColor: C.surface },
  pillText: { fontSize: 12, fontWeight: '600', color: C.ink },
  dot: { width: 7, height: 7, borderRadius: 4 },
  updateHeaderPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: C.ink,
    flexShrink: 0,
    maxWidth: 112,
  },
  updateHeaderPillText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: C.onInk,
  },
  updateCardTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    minWidth: 0,
  },
  updateReadyCard: {
    borderColor: C.greenBorder,
    borderWidth: 1.5,
  },
  serverUpdateRow: {
    marginTop: 6,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: C.border,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  updateHeroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  updateAppIcon: {
    width: 46,
    height: 46,
    borderRadius: 13,
    backgroundColor: '#141416',
    borderWidth: C.isDark ? 1 : 0,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  updateVersionStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
  },
  updateNotesBox: {
    padding: 12,
    borderRadius: 14,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    gap: 4,
  },
  updateProgressWrap: {
    gap: 6,
  },
  updateProgressTrack: {
    height: 8,
    borderRadius: 4,
    backgroundColor: C.progressTrack,
    overflow: 'hidden',
  },
  updateProgressFill: {
    height: '100%',
    borderRadius: 4,
    backgroundColor: C.ink,
  },
  serverBar: {
    marginHorizontal: 14,
    marginBottom: 8,
    padding: 12,
    borderRadius: 16,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.borderStrong,
    gap: 8,
  },
  serverInputRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  quickUrlRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  islandSlotOverlay: {
    position: 'absolute',
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: 65,
  },
  islandPill: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1.5,
    overflow: 'hidden',
    maxWidth: '100%',
    elevation: 10,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  islandLiveDot: {
    width: 9,
    height: 9,
    borderRadius: 5,
    flexShrink: 0,
  },
  islandPillText: {
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  islandWrap: {
    position: 'relative',
    width: '100%',
    maxWidth: 372,
    alignItems: 'center',
  },
  islandCard: {
    width: '100%',
    borderRadius: 32,
    padding: 22,
    borderWidth: 1.5,
    elevation: 18,
    shadowOpacity: 0.24,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
  },
  islandTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  islandBrandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  islandLogoBadge: {
    width: 28,
    height: 28,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  islandBrandText: {
    fontSize: 18,
  },
  islandTagChip: {
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1.5,
  },
  islandTagText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  islandWhoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 15,
    marginVertical: 20,
  },
  islandCircleIc: {
    width: 54,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  islandIcText: {
    fontSize: 22,
    fontWeight: '700',
  },
  islandMsg: {
    fontSize: 19.5,
    fontWeight: '700',
    lineHeight: 24,
  },
  islandSubText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 12,
    marginTop: 4,
    lineHeight: 16,
  },
  islandBtnRow: {
    flexDirection: 'row',
    gap: 10,
  },
  islandBtn: {
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  islandBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
  islandBtnPrimary: {
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  islandBtnPrimaryText: {
    fontSize: 15,
    fontWeight: '600',
  },
  scrollPad: { paddingHorizontal: 14, paddingTop: 4, gap: 12 },
  stack: { gap: 12 },
  stackSm: { gap: 10 },
  switcher: {
    flexDirection: 'row',
    backgroundColor: C.surfaceMuted,
    padding: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.border,
  },
  switchPill: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 999,
    alignItems: 'center',
  },
  switchPillActive: {
    backgroundColor: C.ink,
  },
  switchText: { fontSize: 13, fontWeight: '600', color: C.muted },
  switchTextActive: { color: C.onInk },
  heroBlock: { paddingVertical: 4, alignItems: 'center' },
  heroTitle: { fontSize: 27, textAlign: 'center', color: C.ink, lineHeight: 33 },
  heroSub: { marginTop: 6, textAlign: 'center', color: C.muted, fontSize: 13.5, lineHeight: 19 },
  card: {
    backgroundColor: C.surface,
    borderRadius: 22,
    padding: 15,
    borderWidth: 1,
    borderColor: C.border,
    gap: 9,
  },
  cardTitle: { fontSize: 20, fontWeight: '700', color: C.ink },
  cardSubTitle: { fontSize: 16, fontWeight: '700', color: C.ink },
  mutedText: { fontSize: 13.5, color: C.muted, lineHeight: 19 },
  mutedSm: { fontSize: 12.5, color: C.muted },
  mutedXs: { fontSize: 11, color: C.muted },
  badgeDark: {
    alignSelf: 'flex-start',
    backgroundColor: C.ink,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgeDarkText: { color: C.onInk, fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  badgeOutline: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: C.borderStrong,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgeOutlineText: { color: C.ink, fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  fieldLabel: { fontSize: 12.5, fontWeight: '600', color: C.ink, marginTop: 4 },
  input: {
    borderWidth: 1,
    borderColor: C.borderStrong,
    borderRadius: 13,
    paddingHorizontal: 13,
    paddingVertical: Platform.OS === 'android' ? 10 : 12,
    backgroundColor: C.inputBg,
    color: C.ink,
    fontSize: 15,
  },
  codeInput: { fontWeight: '700', letterSpacing: 3, textAlign: 'center', fontSize: 17 },
  codeScanRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  scanQrBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.borderStrong,
    backgroundColor: C.surfaceMuted,
  },
  scanQrText: { fontSize: 13.5, fontWeight: '700', color: C.ink },
  btnPrimary: {
    marginTop: 6,
    backgroundColor: C.ink,
    paddingVertical: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimaryText: { color: C.onInk, fontSize: 15, fontWeight: '700' },
  btnSecondary: {
    backgroundColor: C.surfaceMuted,
    paddingVertical: 13,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: C.borderStrong,
  },
  btnSecondaryText: { color: C.ink, fontSize: 14, fontWeight: '700' },
  btnDanger: {
    backgroundColor: C.dangerBg,
    paddingVertical: 13,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: C.dangerBorder,
  },
  btnDangerText: { color: C.danger, fontSize: 14, fontWeight: '700' },
  btnDarkSm: {
    backgroundColor: C.ink,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 999,
  },
  btnDarkText: { color: C.onInk, fontSize: 13, fontWeight: '700' },
  tipItem: { fontSize: 13, color: C.muted, lineHeight: 19 },
  netModeRow: { flexDirection: 'row', gap: 8 },
  netBtn: {
    flex: 1,
    padding: 11,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.borderStrong,
    backgroundColor: C.surfaceMuted,
  },
  netBtnActive: {
    borderColor: C.ink,
    backgroundColor: C.inputBg,
    borderWidth: 1.8,
  },
  netTitle: { fontSize: 14, fontWeight: '700', color: C.ink },
  netSub: { fontSize: 11.5, color: C.muted, marginTop: 2 },
  chipScroll: { flexDirection: 'row', marginVertical: 2 },
  chipBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.borderStrong,
    backgroundColor: C.surfaceMuted,
    marginRight: 6,
  },
  chipBtnActive: { backgroundColor: C.ink, borderColor: C.ink },
  chipText: { fontSize: 12, fontWeight: '600', color: C.ink },
  chipTextActive: { color: C.onInk },
  rowGap: { flexDirection: 'row', gap: 10 },
  roomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 4,
  },
  circleIconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleIconBtnSm: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roomCenterMeta: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  roomTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, flexWrap: 'wrap' },
  roomTitle: { fontSize: 17, fontWeight: '700', color: C.ink },
  roomCodeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  monoCode: { fontFamily: 'monospace', fontSize: 13.5, fontWeight: '700', color: C.ink, letterSpacing: 2 },
  monoSm: { fontFamily: 'monospace', fontSize: 12, color: C.ink },
  monoXs: { fontFamily: 'monospace', fontSize: 11, color: C.muted },
  stageCard: { alignItems: 'center' },
  stageReadout: { width: '100%', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  stageReadoutMeta: { gap: 4, alignItems: 'flex-start' },
  vizToggle: { flexDirection: 'row' },
  spectrumWrap: { position: 'relative', alignItems: 'center', justifyContent: 'center', marginVertical: 6 },
  stageReactionOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden' },
  globalReactionOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 60, overflow: 'hidden' },
  floatingEmoji: { position: 'absolute', bottom: 10, fontSize: 28 },
  globalFloatingEmoji: {
    position: 'absolute',
    bottom: 84,
    fontSize: 32,
    textShadowColor: 'rgba(0,0,0,0.22)',
    textShadowOffset: { width: 0, height: 4 },
    textShadowRadius: 8,
  },
  eqSlidersStack: { marginTop: 6, gap: 2 },
  stageTrackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 11,
    width: '100%',
    maxWidth: '100%',
    paddingHorizontal: 2,
    marginTop: 4,
    overflow: 'hidden',
  },
  stageAlbumArt: {
    width: 44,
    height: 44,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: C.borderStrong,
    flexShrink: 0,
  },
  trackTitle: { fontSize: 16, fontWeight: '700', color: C.ink, letterSpacing: 0.6 },
  transportRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, marginTop: 8 },
  transportBtn: {
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 999,
    backgroundColor: C.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playCircleBtn: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: C.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playCircleGlyph: { color: C.onInk, fontSize: 20, fontWeight: '700' },
  mutedIconBg: { backgroundColor: C.dangerBg },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  captureTile: {
    flex: 1,
    padding: 14,
    borderRadius: 18,
    gap: 6,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  tileBlue: {
    backgroundColor: C.tileBlueBg,
    borderColor: C.tileBlueBorder,
  },
  tilePeach: {
    backgroundColor: C.tilePeachBg,
    borderColor: C.tilePeachBorder,
  },
  tileGreen: {
    backgroundColor: C.tileGreenBg,
    borderColor: C.tileGreenBorder,
  },
  captureTileActive: { borderColor: C.ink, borderWidth: 2 },
  tileTitle: { fontSize: 15, fontWeight: '700', color: C.tileText },
  tileSub: { fontSize: 11.5, color: C.tileSubText },
  subBox: {
    marginTop: 6,
    padding: 12,
    borderRadius: 14,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    gap: 6,
  },
  sliderHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sliderLabel: { fontSize: 13, fontWeight: '600', color: C.ink },
  telemetryGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  telCell: {
    width: '48%',
    backgroundColor: C.surfaceMuted,
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.border,
  },
  squadGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  squadItem: { width: 72, alignItems: 'center', gap: 4 },
  squadAvatarContainer: { position: 'relative', alignItems: 'center', justifyContent: 'center' },
  squadAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  squadAvatarHost: { backgroundColor: C.ink, borderColor: C.ink },
  squadSpatialBadge: {
    position: 'absolute',
    bottom: -4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.surface,
    backgroundColor: C.ink,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  squadSpatialDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  squadSpatialBadgeText: {
    fontSize: 9,
    fontWeight: '800',
    color: C.onInk,
    letterSpacing: 0.4,
  },
  spatialSegTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    borderRadius: 12,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
    gap: 3,
  },
  spatialSegBtn: {
    flex: 1,
    paddingVertical: 7,
    paddingHorizontal: 4,
    borderRadius: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  spatialSegBtnActive: {
    backgroundColor: C.ink,
  },
  spatialDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  spatialSegText: {
    fontSize: 12,
    fontWeight: '600',
    color: C.muted,
  },
  spatialSegTextActive: {
    color: C.onInk,
  },
  spatialHostDeck: {
    marginTop: 14,
    padding: 12,
    borderRadius: 14,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    gap: 10,
  },
  spatialHostHead: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
  spatialMemberRow: {
    gap: 7,
    padding: 10,
    borderRadius: 12,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
  },
  spatialMemberHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  squadInitials: { fontSize: 15, fontWeight: '700', color: C.ink },
  squadName: { fontSize: 12, fontWeight: '600', color: C.ink },
  reactionsRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 6 },
  reactBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    alignItems: 'center',
  },
  chatBox: {
    minHeight: 84,
    maxHeight: 156,
    borderRadius: 12,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    overflow: 'hidden',
  },
  chatScroll: {
    maxHeight: 154,
    flexGrow: 0,
  },
  chatBoxContent: {
    padding: 10,
    gap: 5,
  },
  chatRow: { fontSize: 13, color: C.ink },
  emojiStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    padding: 6,
    borderRadius: 12,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
  },
  emojiPickBtn: { padding: 4 },
  chatInputRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  emojiToggleBtn: {
    width: 38,
    height: 38,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: C.borderStrong,
    backgroundColor: C.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniDock: {
    position: 'absolute',
    left: 12,
    right: 12,
    backgroundColor: C.miniDockBg,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderWidth: 1,
    borderColor: C.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: C.isDark ? 0.45 : 0.16,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  miniDockLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  miniDockTitle: { fontSize: 12.5, fontWeight: '700', color: C.ink },
  miniDockRight: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  miniIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniPlayBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: C.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: C.isDark ? 'rgba(0,0,0,0.74)' : 'rgba(0,0,0,0.52)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: C.surface,
    borderRadius: 22,
    padding: 20,
    borderWidth: C.isDark ? 1 : 0,
    borderColor: C.borderStrong,
    gap: 12,
  },
  qrBox: {
    alignSelf: 'center',
    padding: 12,
    backgroundColor: C.qrBg,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
  },
  nearbyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 14,
    backgroundColor: C.surfaceMuted,
    borderWidth: 1,
    borderColor: C.borderStrong,
  },
  offlineBannerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  ipPillWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  ipCardBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.borderStrong,
    backgroundColor: C.inputBg,
  },
  ipCardBtnActive: {
    backgroundColor: C.ink,
    borderColor: C.ink,
  },
  miniDockExpanded: {
    borderRadius: 24,
    flexDirection: 'column',
    alignItems: 'stretch',
    paddingVertical: 10,
    paddingHorizontal: 12,
    gap: 8,
  },
  miniDockTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  miniTransportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: 4,
    borderTopWidth: 1,
    borderTopColor: C.border,
  },
  miniTransportBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.surfaceMuted,
  },
  miniTransportBtnActive: {
    backgroundColor: C.ink,
  },
  playerCard: {
    marginTop: 8,
    padding: 14,
    borderRadius: 16,
    backgroundColor: C.playerCardBg,
    borderWidth: 1,
    borderColor: C.borderStrong,
    gap: 10,
  },
  playerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  playerArtBadge: {
    position: 'relative',
    width: 42,
    height: 42,
    borderRadius: 12,
    backgroundColor: '#141416',
    borderWidth: C.isDark ? 1 : 0,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  playerArtImg: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: 42,
    height: 42,
  },
  playerArtBarsOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0,0,0,0.44)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playerTrackTitle: {
    fontSize: 14.5,
    fontWeight: '700',
    color: C.ink,
  },
  playerTransportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-evenly',
    paddingVertical: 4,
  },
  playerCtrlBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.inputBg,
    borderWidth: 1,
    borderColor: C.borderStrong,
  },
  playerCtrlBtnActive: {
    backgroundColor: C.ink,
    borderColor: C.ink,
  },
  playerPlayBtn: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: C.ink,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  playerUtilRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  playerFolderPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  mediaListenerStrip: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: C.surfaceMuted,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.border,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  mediaListenerIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: C.ink,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  mediaListenerTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: C.ink,
  },
  mediaModalTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  mediaStepCard: {
    backgroundColor: C.surfaceMuted,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.border,
    padding: 12,
    gap: 8,
  },
  mediaStepLabel: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    fontWeight: '700',
    color: C.muted,
    letterSpacing: 0.4,
  },
  mediaStepText: {
    fontSize: 13,
    lineHeight: 18,
    color: C.muted,
  },
  fileTransportRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  overlayStyleBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  styleOptionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: C.surfaceMuted,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: C.border,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  styleOptionCardActive: {
    borderColor: C.ink,
    borderWidth: 1.6,
    backgroundColor: C.inputBg,
  },
  });
}

const LIGHT_STYLES = createStyles(LIGHT_COLORS);
const DARK_STYLES = createStyles(DARK_COLORS);
