import React, { ComponentRef, useEffect, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { CircularSpectrum } from './src/components/CircularSpectrum';
import {
  BackIcon,
  MicIcon,
  PhoneAudioIcon,
  PrismLogoIcon,
  QrIcon,
  SpeakerIcon,
} from './src/components/Icons';
import { QrCodeSvg } from './src/components/QrCodeSvg';
import { TouchSlider } from './src/components/TouchSlider';
import {
  normalizeServerUrl,
  parseScannedQrPayload,
  WaveJamNative,
} from './src/native/WaveJamNative';
import {
  ChatEntry,
  CODEC_OPTIONS,
  COLORS,
  EQ_PRESETS,
  LATENCY_OPTIONS,
  LobbyTab,
  NetworkMode,
  QUICK_EMOJIS,
  RoomState,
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
        burst.global ? styles.globalFloatingEmoji : styles.floatingEmoji,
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

const DEFAULT_SERVER_URL = 'https://wavejam.onrender.com';

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <WaveJamApp />
    </SafeAreaProvider>
  );
}

function WaveJamApp() {
  const insets = useSafeAreaInsets();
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

  // Lobby state
  const [lobbyTab, setLobbyTab] = useState<LobbyTab>('join');
  const [netMode, setNetMode] = useState<NetworkMode>('online');
  const [hostName, setHostName] = useState('');
  const [hostRoomTitle, setHostRoomTitle] = useState('');
  const [hostCustomCode, setHostCustomCode] = useState('');
  const [hostCodec, setHostCodec] = useState('auto');
  const [hostLatency, setHostLatency] = useState(260);

  const [joinCode, setJoinCode] = useState('');
  const [listenerName, setListenerName] = useState('');
  const listenerNameRef = useRef('');

  // Room & Playback state
  const [room, setRoom] = useState<RoomState | null>(null);
  const [role, setRole] = useState<'host' | 'listener'>('listener');
  const [banner, setBanner] = useState<{ text: string; kind: 'error' | 'info' } | null>(null);

  // Capture state (Host)
  const [capturing, setCapturing] = useState(false);
  const [captureMuted, setCaptureMuted] = useState(false);
  const [captureSource, setCaptureSource] = useState('none');
  const [inputGain, setInputGain] = useState(1.4);
  const [roomLatency, setRoomLatency] = useState(260);
  const [masterVol, setMasterVol] = useState(1.0);
  const lastNonZeroMaster = useRef(1.0);

  // Playout state (Receiver)
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [playerMuted, setPlayerMuted] = useState(false);
  const [vol, setVol] = useState(1.4);
  const [trimMs, setTrimMs] = useState(0);
  const [eqPreset, setEqPreset] = useState<keyof typeof EQ_PRESETS>('flat');
  const [eqBass, setEqBass] = useState(0);
  const [eqMid, setEqMid] = useState(0);
  const [eqTreble, setEqTreble] = useState(0);
  const [telemetry, setTelemetry] = useState({
    status: 'waiting',
    syncErrorMs: 0,
    bufferMs: 0,
  });

  // Visualizer & Vibes
  const [vizMode, setVizMode] = useState<VizMode>('bars');
  const [levels, setLevels] = useState<{ peak: number; bins: number[] }>({
    peak: 0,
    bins: new Array(32).fill(0),
  });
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

  const showToast = (text: string, kind: 'error' | 'info' = 'error') => {
    setBanner({ text, kind });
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
    let mounted = true;
    (async () => {
      const [savedUrl, savedHost, savedListener] = await Promise.all([
        WaveJamNative.getPref('wavejam_server_url'),
        WaveJamNative.getPref('wavejam_host_name'),
        WaveJamNative.getPref('wavejam_listener_name'),
      ]);
      if (!mounted) return;
      const cleanUrl = savedUrl ? normalizeServerUrl(savedUrl) : DEFAULT_SERVER_URL;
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
      } else {
        setConnStatus('disconnected');
        setConnText('Android Native Required');
      }
    })();

    const subs = [
      WaveJamNative.addListener('wj:connection', (p) => {
        setConnStatus(p.status);
        setConnText(p.text || p.status);
      }),
      WaveJamNative.addListener('wj:hello', (p) => {
        setClientId(p.clientId || '');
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
            setRole(msg.role === 'host' ? 'host' : 'listener');
            if (msg.room) {
              setRoom(msg.room);
              setRoomLatency(msg.room.targetLatencyMs || 120);
              setMasterVol(msg.room.masterVolume ?? 1.0);
              desiredRef.current = {
                role: msg.role === 'host' ? 'host' : 'listener',
                code: msg.room.code,
                title: msg.room.title,
                name: msg.role === 'host' ? (msg.room.hostName || 'Host') : (listenerNameRef.current || 'Listener'),
                hostToken: msg.hostToken || desiredRef.current?.hostToken,
              };
            }
          } else if (msg.type === 'room:state' && msg.room) {
            setRoom(msg.room);
            setRoomLatency(msg.room.targetLatencyMs || 120);
            setMasterVol(msg.room.masterVolume ?? 1.0);
          } else if (msg.type === 'room:left') {
            cleanupRoomLocal();
          } else if (msg.type === 'host:stream-config') {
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
            setRoom((prev) =>
              prev
                ? {
                    ...prev,
                    streamConfig: { ...prev.streamConfig, active: false, nowPlaying: '' },
                  }
                : prev
            );
          } else if (msg.type === 'room:target-latency') {
            setRoomLatency(msg.targetLatencyMs || 120);
          } else if (msg.type === 'room:master-volume') {
            setMasterVol(msg.masterVolume ?? 1.0);
          }
        } catch {
          // ignore malformed payload
        }
      }),
      WaveJamNative.addListener('wj:disbanded', (p) => {
        cleanupRoomLocal();
        setLobbyTab('home');
        setDisbandedMsg(p.message || 'This room has been disbanded by the host.');
      }),
      WaveJamNative.addListener('wj:error', (p) => {
        showToast(p.message || 'Room error', 'error');
      }),
      WaveJamNative.addListener('wj:advisory', (p) => {
        if (p.message) showToast(p.message, 'info');
      }),
      WaveJamNative.addListener('wj:capture', (p) => {
        setCapturing(Boolean(p.active));
        setCaptureMuted(Boolean(p.muted));
        setCaptureSource(p.sourceType || 'none');
        if (p.reason) showToast(p.reason, 'info');
      }),
      WaveJamNative.addListener('wj:telemetry', (p) => {
        setTelemetry({
          status: p.status || 'waiting',
          syncErrorMs: Number(p.syncErrorMs || 0),
          bufferMs: Number(p.bufferMs || 0),
        });
        if (Number.isFinite(p.rttMs) && p.rttMs >= 0) {
          setRttMs(Math.round(p.rttMs));
        }
      }),
      WaveJamNative.addListener('wj:levels', (p) => {
        setLevels({
          peak: Number(p.peak || 0),
          bins: Array.isArray(p.bins) ? p.bins : new Array(32).fill(0),
        });
      }),
      WaveJamNative.addListener('wj:chat', (p) => {
        setChatLog((prev) => [
          ...prev.slice(-59),
          { id: `${Date.now()}_${Math.random()}`, kind: 'chat', author: p.fromName || 'User', text: p.text || '' },
        ]);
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

        const tStage = setTimeout(() => {
          setStageBursts((prev) => prev.filter((b) => b.id !== stageId));
        }, 2000);
        const tGlobal1 = setTimeout(() => {
          setGlobalBursts((prev) => prev.filter((b) => b.id !== globalId1));
        }, 2200);
        const tStagger = setTimeout(() => {
          if (!mounted) return;
          const globalId2 = Date.now() + Math.random() + 2;
          setGlobalBursts((prev) => [
            ...prev.slice(-14),
            { id: globalId2, emoji, leftPct: 18 + Math.random() * 64, global: true },
          ]);
          const tGlobal2 = setTimeout(() => {
            setGlobalBursts((prev) => prev.filter((b) => b.id !== globalId2));
          }, 2200);
          reactionTimersRef.current.push(tGlobal2);
        }, 140);
        reactionTimersRef.current.push(tStage, tGlobal1, tStagger);

        if (author) {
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
    return () => sub.remove();
  }, [room, qrModalOpen, exitModalOpen]);

  const cleanupRoomLocal = () => {
    desiredRef.current = null;
    setRoom(null);
    setRole('listener');
    setCapturing(false);
    setCaptureMuted(false);
    setCaptureSource('none');
    setAudioUnlocked(false);
    setPlayerMuted(false);
    setMiniDockVisible(false);
    setExitModalOpen(false);
    setQrModalOpen(false);
    setChatLog([]);
    setStageBursts([]);
    setGlobalBursts([]);
    setVibeBadge('');
    setTelemetry({ status: 'waiting', syncErrorMs: 0, bufferMs: 0 });
  };

  const handleSaveServerUrl = () => {
    const clean = normalizeServerUrl(serverDraft);
    setServerUrl(clean);
    setServerDraft(clean);
    WaveJamNative.setPref('wavejam_server_url', clean);
    WaveJamNative.connect(clean);
    setShowServerConfig(false);
    const looksLan = /^(http:\/\/)?(192\.168\.|10\.|172\.|localhost)/i.test(clean);
    setNetMode(looksLan ? 'wifi' : 'online');
    setHostLatency(looksLan ? 80 : 260);
    setHostCodec(looksLan ? 'adpcm' : 'auto');
  };

  const handleLaunchRoom = () => {
    setBanner(null);
    const cleanName = hostName.trim();
    if (!cleanName) {
      showToast('Please enter your name before starting a jam room.');
      return;
    }
    if (connStatus !== 'connected') {
      showToast('Waiting for WaveJam server connection…');
      return;
    }
    WaveJamNative.setPref('wavejam_host_name', cleanName);
    const title = hostRoomTitle.trim() || `${cleanName}'s Jam`;
    WaveJamNative.createRoom({
      roomTitle: title,
      roomCode: hostCustomCode.trim().toUpperCase() || undefined,
      name: cleanName,
      codec: hostCodec,
      targetLatencyMs: hostLatency,
    });
  };

  const handleJoinRoom = (overrideCode?: string) => {
    setBanner(null);
    const code = (overrideCode ?? joinCode).trim().toUpperCase();
    const cleanName = listenerName.trim();
    if (!code) {
      showToast('Please enter or scan a valid Room Code.');
      return;
    }
    if (!cleanName) {
      showToast('Please enter your name before joining the room.');
      return;
    }
    if (connStatus !== 'connected') {
      showToast('Waiting for WaveJam server connection…');
      return;
    }
    WaveJamNative.setPref('wavejam_listener_name', cleanName);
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
      if (parsed.origin && parsed.origin !== serverUrl) {
        const nextUrl = normalizeServerUrl(parsed.origin);
        setServerUrl(nextUrl);
        setServerDraft(nextUrl);
        WaveJamNative.setPref('wavejam_server_url', nextUrl);
        WaveJamNative.connect(nextUrl);
        showToast(`Switched server & loaded room ${parsed.roomCode}. Tap Join once connected!`, 'info');
        return;
      }
      if (listenerName.trim()) {
        handleJoinRoom(parsed.roomCode);
      } else {
        showToast(`Scanned room ${parsed.roomCode}! Enter your name below and tap Join.`, 'info');
      }
    } catch (err: any) {
      if (err?.code !== 'CANCELLED') {
        showToast(err?.message || 'Unable to scan QR code.');
      }
    }
  };

  const handleStartSystemAudio = async () => {
    setBanner(null);
    try {
      await WaveJamNative.requestSystemAudioCapture(hostCodec, netMode === 'online');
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
    } catch (err: any) {
      showToast(err?.message || 'Failed to start microphone capture.');
    }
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
      return;
    }
    const nextMuted = !playerMuted;
    setPlayerMuted(nextMuted);
    WaveJamNative.setReceiverMuted(nextMuted);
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

  const confirmExitRoom = () => {
    setExitModalOpen(false);
    if (role === 'host') {
      WaveJamNative.closeRoom();
      cleanupRoomLocal();
      setLobbyTab('home');
    } else {
      WaveJamNative.leaveRoom();
      cleanupRoomLocal();
    }
  };

  const inviteUrl = room ? `${serverUrl}/?room=${room.code}` : serverUrl;
  const streamActive = Boolean(room?.streamConfig?.active);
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

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      {/* Top Header */}
      <View style={styles.topbar}>
        <View style={styles.brand}>
          <View style={styles.brandBadge}>
            <PrismLogoIcon size={18} color="#ffffff" />
          </View>
          <Text style={styles.brandText}>
            <Text style={styles.fwLight}>wave</Text>
            <Text style={styles.fwBold}>Jam</Text>
          </Text>
        </View>

        <View style={styles.topPills}>
          <Pressable
            onPress={() => setShowServerConfig((v) => !v)}
            style={[
              styles.pill,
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
                      ? COLORS.green
                      : connStatus === 'connecting'
                        ? COLORS.amber
                        : COLORS.muted,
                },
              ]}
            />
            <Text style={styles.pillText}>{connText}</Text>
          </Pressable>

          {rttMs !== null && (
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.monoXs}>{rttMs}ms</Text>
            </View>
          )}
        </View>
      </View>

      {/* Collapsible Server URL Switcher */}
      {showServerConfig && (
        <View style={styles.serverBar}>
          <Text style={styles.fieldLabel}>WaveJam Server (Render Online or LAN Wi-Fi IP)</Text>
          <View style={styles.serverInputRow}>
            <TextInput
              style={[styles.input, { flex: 1 }]}
              value={serverDraft}
              onChangeText={setServerDraft}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="https://wavejam.onrender.com"
              placeholderTextColor={COLORS.muted}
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
              <Text style={styles.chipText}>Online (Render)</Text>
            </Pressable>
            <Pressable
              style={styles.chipBtn}
              onPress={() => setServerDraft('http://192.168.1.2:3000')}
            >
              <Text style={styles.chipText}>LAN Template</Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* Alert Banner */}
      {banner && (
        <View style={[styles.banner, banner.kind === 'info' ? styles.bannerInfo : styles.bannerErr]}>
          <Text style={styles.bannerText}>{banner.text}</Text>
          <Pressable onPress={() => setBanner(null)} hitSlop={10}>
            <Text style={styles.bannerClose}>✕</Text>
          </Pressable>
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
                onPress={() => setLobbyTab(tab)}
                style={[styles.switchPill, lobbyTab === tab && styles.switchPillActive]}
              >
                <Text style={[styles.switchText, lobbyTab === tab && styles.switchTextActive]}>
                  {tab === 'home' ? 'Home' : tab === 'join' ? 'Join Room' : 'Broadcast'}
                </Text>
              </Pressable>
            ))}
          </View>

          {lobbyTab === 'home' && (
            <View style={styles.stack}>
              <View style={styles.heroBlock}>
                <Text style={styles.heroTitle}>
                  <Text style={styles.fwBold}>Elevate </Text>Every{'\n'}Moment With{' '}
                  <Text style={styles.fwBold}>Music</Text>
                </Text>
                <Text style={styles.heroSub}>
                  Capture Spotify, YouTube Music, or any sound straight from your Android phone and play tightly synced across every speaker.
                </Text>
              </View>

              <View style={styles.card}>
                <View style={styles.badgeOutline}>
                  <Text style={styles.badgeOutlineText}>MOBILE ANDROID STUDIO</Text>
                </View>
                <Text style={styles.cardTitle}>Stream from phone speakers or sync together</Text>
                <Text style={styles.mutedText}>
                  Built with Android MediaProjection AudioPlaybackCapture for whole-device streaming and native AudioTrack sub-millisecond clock lock.
                </Text>
                <View style={styles.rowGap}>
                  <Pressable style={[styles.btnPrimary, { flex: 1 }]} onPress={() => setLobbyTab('broadcast')}>
                    <Text style={styles.btnPrimaryText}>Broadcast Phone</Text>
                  </Pressable>
                  <Pressable style={[styles.btnSecondary, { flex: 1 }]} onPress={() => setLobbyTab('join')}>
                    <Text style={styles.btnSecondaryText}>Join Room</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          )}

          {lobbyTab === 'join' && (
            <View style={styles.stack}>
              <View style={styles.card}>
                <View style={styles.badgeDark}>
                  <Text style={styles.badgeDarkText}>RECEIVER / SPEAKER</Text>
                </View>
                <Text style={styles.cardTitle}>Join a Jam Session</Text>
                <Text style={styles.mutedText}>Enter the room code or scan the host QR code directly.</Text>

                <Text style={styles.fieldLabel}>Room Code</Text>
                <View style={styles.codeScanRow}>
                  <TextInput
                    style={[styles.input, styles.codeInput, { flex: 1 }]}
                    value={joinCode}
                    onChangeText={(t) => setJoinCode(t.toUpperCase())}
                    autoCapitalize="characters"
                    maxLength={16}
                    placeholder="ABC123"
                    placeholderTextColor={COLORS.muted}
                  />
                  <Pressable style={styles.scanQrBtn} onPress={handleScanQr}>
                    <QrIcon size={17} color={COLORS.ink} />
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
                  placeholderTextColor={COLORS.muted}
                />

                <Pressable style={styles.btnPrimary} onPress={() => handleJoinRoom()}>
                  <Text style={styles.btnPrimaryText}>Join & Sync Audio</Text>
                </Pressable>
              </View>

              <View style={styles.card}>
                <View style={styles.badgeOutline}>
                  <Text style={styles.badgeOutlineText}>RECEIVER INFO</Text>
                </View>
                <Text style={styles.cardSubTitle}>Connect in seconds</Text>
                <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Scan QR or Enter Code:</Text> Tap Scan QR to point your camera at the Host screen.</Text>
                <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Wi-Fi or Mobile Data:</Text> Tap the connection pill at top to switch between Render Online and local Wi-Fi IP.</Text>
                <Text style={styles.tipItem}>• <Text style={styles.fwBold}>Bluetooth Offset:</Text> Adjust -140ms Bluetooth trim inside tuning if using wireless speakers.</Text>
              </View>
            </View>
          )}

          {lobbyTab === 'broadcast' && (
            <View style={styles.stack}>
              <View style={styles.card}>
                <View style={styles.badgeOutline}>
                  <Text style={styles.badgeOutlineText}>HOST / BROADCASTER</Text>
                </View>
                <Text style={styles.cardTitle}>Start a Jam Room</Text>

                <View style={styles.netModeRow}>
                  <Pressable
                    onPress={() => {
                      setNetMode('wifi');
                      setHostLatency(80);
                      setHostCodec('adpcm');
                    }}
                    style={[styles.netBtn, netMode === 'wifi' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Same Wi-Fi</Text>
                    <Text style={styles.netSub}>LAN • 80ms Sync</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setNetMode('online');
                      setHostLatency(260);
                      setHostCodec('auto');
                    }}
                    style={[styles.netBtn, netMode === 'online' && styles.netBtnActive]}
                  >
                    <Text style={styles.netTitle}>Online Anywhere</Text>
                    <Text style={styles.netSub}>4G/5G • No Wi-Fi</Text>
                  </Pressable>
                </View>

                <Text style={styles.fieldLabel}>Your Name *</Text>
                <TextInput
                  style={styles.input}
                  value={hostName}
                  onChangeText={setHostName}
                  maxLength={24}
                  placeholder="Enter your name (e.g. Anubhav)"
                  placeholderTextColor={COLORS.muted}
                />

                <Text style={styles.fieldLabel}>Jam Room Name (Optional)</Text>
                <TextInput
                  style={styles.input}
                  value={hostRoomTitle}
                  onChangeText={setHostRoomTitle}
                  maxLength={40}
                  placeholder="Auto: YourName's Jam"
                  placeholderTextColor={COLORS.muted}
                />

                <Text style={styles.fieldLabel}>Custom Code (Optional)</Text>
                <TextInput
                  style={styles.input}
                  value={hostCustomCode}
                  onChangeText={(t) => setHostCustomCode(t.toUpperCase())}
                  maxLength={12}
                  placeholder="Auto"
                  placeholderTextColor={COLORS.muted}
                />

                <Text style={styles.fieldLabel}>Audio Quality</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll}>
                  {CODEC_OPTIONS.map((c) => (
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
                  {LATENCY_OPTIONS.map((l) => (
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
                  <Text style={styles.btnPrimaryText}>Launch Jam Room</Text>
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
                <BackIcon size={18} color={COLORS.ink} />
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
                <View style={styles.roomCodeRow}>
                  <Text style={styles.mutedSm}>Room</Text>
                  <Text style={styles.monoCode}>{room.code}</Text>
                </View>
              </View>

              <Pressable style={styles.circleIconBtn} onPress={() => setQrModalOpen(true)}>
                <QrIcon size={17} color={COLORS.ink} />
              </Pressable>
            </View>

            {/* Host Capture Studio */}
            {role === 'host' && (
              <View style={styles.card}>
                <View style={styles.sectionHead}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.cardSubTitle}>Audio Capture Studio</Text>
                    <Text style={styles.mutedSm}>Stream Spotify, YT Music, or live mic from your phone</Text>
                  </View>
                  <View style={[styles.pill, capturing ? (captureMuted ? styles.pillAmber : styles.pillGreen) : styles.pillMuted]}>
                    <Text style={styles.pillText}>
                      {!capturing ? 'Idle' : captureMuted ? 'Muted' : `Live (${captureSource})`}
                    </Text>
                  </View>
                </View>

                <View style={styles.rowGap}>
                  <Pressable
                    style={[
                      styles.captureTile,
                      { backgroundColor: '#f6cab2' },
                      capturing && captureSource === 'system' && styles.captureTileActive,
                    ]}
                    onPress={() => {
                      if (capturing && captureSource === 'system') {
                        const next = !captureMuted;
                        setCaptureMuted(next);
                        WaveJamNative.setCaptureMuted(next);
                      } else {
                        handleStartSystemAudio();
                      }
                    }}
                  >
                    <PhoneAudioIcon size={22} color="#121212" />
                    <Text style={styles.tileTitle}>Whole Device</Text>
                    <Text style={styles.tileSub}>Spotify • YT Music • System</Text>
                  </Pressable>

                  <Pressable
                    style={[
                      styles.captureTile,
                      { backgroundColor: '#b7ddb9' },
                      capturing && captureSource === 'mic' && styles.captureTileActive,
                    ]}
                    onPress={() => {
                      if (capturing && captureSource === 'mic') {
                        const next = !captureMuted;
                        setCaptureMuted(next);
                        WaveJamNative.setCaptureMuted(next);
                      } else {
                        handleStartMic();
                      }
                    }}
                  >
                    <MicIcon size={22} color="#121212" />
                    <Text style={styles.tileTitle}>Live Mic</Text>
                    <Text style={styles.tileSub}>Vocals • Line-In</Text>
                  </Pressable>
                </View>

                {capturing && (
                  <View style={[styles.rowGap, { marginTop: 10 }]}>
                    <Pressable
                      style={[styles.btnSecondary, { flex: 1 }]}
                      onPress={() => {
                        const next = !captureMuted;
                        setCaptureMuted(next);
                        WaveJamNative.setCaptureMuted(next);
                      }}
                    >
                      <Text style={styles.btnSecondaryText}>{captureMuted ? '▶ Resume Audio' : '❚❚ Mute Broadcast'}</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.btnDanger, { flex: 1 }]}
                      onPress={() => WaveJamNative.stopCapture()}
                    >
                      <Text style={styles.btnDangerText}>Stop Capture</Text>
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
                    {CODEC_OPTIONS.map((c) => (
                      <Pressable
                        key={c.id}
                        onPress={() => {
                          setHostCodec(c.id);
                          WaveJamNative.setCodec(c.id, netMode === 'online');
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
                    min={60}
                    max={1000}
                    step={20}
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
                    <Text style={styles.monoSm}>{inputGain.toFixed(1)}x</Text>
                  </View>
                  <TouchSlider
                    value={inputGain}
                    min={0.5}
                    max={4.0}
                    step={0.1}
                    onChange={(v) => {
                      setInputGain(v);
                      WaveJamNative.setInputGain(v);
                    }}
                  />
                </View>
              </View>
            )}

            {/* Circular Spectrum Visualizer Card */}
            <View
              style={[styles.card, styles.stageCard]}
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
                  <Text style={styles.monoSm}>{readoutText}</Text>
                </View>
                <View style={styles.vizToggle}>
                  <Pressable
                    style={[styles.chipBtn, vizMode === 'bars' && styles.chipBtnActive]}
                    onPress={() => setVizMode('bars')}
                  >
                    <Text style={[styles.chipText, vizMode === 'bars' && styles.chipTextActive]}>Bars</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.chipBtn, vizMode === 'wave' && styles.chipBtnActive]}
                    onPress={() => setVizMode('wave')}
                  >
                    <Text style={[styles.chipText, vizMode === 'wave' && styles.chipTextActive]}>Wave</Text>
                  </Pressable>
                </View>
              </View>

              <View style={styles.spectrumWrap}>
                <CircularSpectrum
                  size={236}
                  bins={levels.bins}
                  peak={levels.peak}
                  active={(role === 'host' ? capturing && !captureMuted : streamActive && audioUnlocked && !playerMuted)}
                  mode={vizMode}
                />
                <View pointerEvents="none" style={styles.stageReactionOverlay}>
                  {stageBursts.map((b) => (
                    <FloatingEmojiBurst key={b.id} burst={b} />
                  ))}
                </View>
              </View>

              <Text style={styles.trackTitle} numberOfLines={1}>
                {streamActive ? (room.streamConfig.nowPlaying || 'LIVE DEVICE AUDIO').toUpperCase() : 'NO AUDIO CAPTURING YET'}
              </Text>
              <Text style={styles.mutedSm}>
                {streamActive
                  ? `${room.streamConfig.codec.toUpperCase()} • ${room.streamConfig.sourceType.toUpperCase()}`
                  : 'Waiting for host stream'}
              </Text>

              {role !== 'host' && (
                <View style={styles.transportRow}>
                  <Pressable style={styles.transportBtn} onPress={() => applyTrim(trimMs - 10)}>
                    <Text style={styles.monoXs}>-10ms</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.transportBtn, playerMuted && styles.mutedIconBg]}
                    onPress={togglePlayPause}
                  >
                    <SpeakerIcon size={20} color={playerMuted ? COLORS.danger : COLORS.ink} muted={playerMuted} />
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

            {/* Receiver Sound & Sync Tuning Deck */}
            {role !== 'host' && (
              <View style={styles.card}>
                <View style={styles.sectionHead}>
                  <Text style={styles.cardSubTitle}>Sound & Sync Tuning</Text>
                  <View
                    style={[
                      styles.pill,
                      telemetry.status === 'synced'
                        ? styles.pillGreen
                        : telemetry.status === 'buffering' || telemetry.status === 'syncing'
                          ? styles.pillAmber
                          : styles.pillMuted,
                    ]}
                  >
                    <Text style={styles.pillText}>
                      {telemetry.status === 'synced'
                        ? `Locked ±${absSyncErr.toFixed(1)}ms`
                        : telemetry.status}
                    </Text>
                  </View>
                </View>

                {!audioUnlocked ? (
                  <Pressable style={styles.btnPrimary} onPress={togglePlayPause}>
                    <Text style={styles.btnPrimaryText}>Tap to Start Synced Audio</Text>
                  </Pressable>
                ) : (
                  <View style={styles.stackSm}>
                    <View style={styles.sliderHead}>
                      <Text style={styles.sliderLabel}>Volume & Boost</Text>
                      <Text style={styles.monoSm}>{Math.round(vol * 100)}%</Text>
                    </View>
                    <TouchSlider
                      value={vol}
                      min={0}
                      max={2.5}
                      step={0.05}
                      onChange={(v) => {
                        setVol(v);
                        WaveJamNative.setReceiverVolume(v);
                      }}
                    />

                    <View style={styles.subBox}>
                      <View style={styles.sliderHead}>
                        <Text style={styles.sliderLabel}>Bluetooth / Speaker Trim</Text>
                        <Text style={styles.monoSm}>{trimMs > 0 ? `+${trimMs}ms` : `${trimMs}ms`}</Text>
                      </View>
                      <TouchSlider
                        value={trimMs}
                        min={-300}
                        max={300}
                        step={5}
                        onChange={(v) => applyTrim(v)}
                      />
                      <View style={styles.quickUrlRow}>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(trimMs - 10)}>
                          <Text style={styles.chipText}>-10ms</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(-140)}>
                          <Text style={styles.chipText}>Bluetooth (-140ms)</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(0)}>
                          <Text style={styles.chipText}>Reset 0ms</Text>
                        </Pressable>
                        <Pressable style={styles.chipBtn} onPress={() => applyTrim(trimMs + 10)}>
                          <Text style={styles.chipText}>+10ms</Text>
                        </Pressable>
                      </View>
                    </View>

                    <View style={styles.subBox}>
                      <View style={styles.sliderHead}>
                        <Text style={styles.sliderLabel}>Song EQ</Text>
                      </View>
                      <View style={styles.quickUrlRow}>
                        {(Object.keys(EQ_PRESETS) as Array<keyof typeof EQ_PRESETS>).map((k) => (
                          <Pressable
                            key={k}
                            style={[styles.chipBtn, eqPreset === k && styles.chipBtnActive]}
                            onPress={() => applyEqPreset(k)}
                          >
                            <Text style={[styles.chipText, eqPreset === k && styles.chipTextActive]}>
                              {EQ_PRESETS[k].label}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                      <View style={styles.eqSlidersStack}>
                        <View style={styles.sliderHead}>
                          <Text style={styles.mutedXs}>Bass</Text>
                          <Text style={styles.monoXs}>{eqBass > 0 ? `+${eqBass.toFixed(1)}` : eqBass.toFixed(1)} dB</Text>
                        </View>
                        <TouchSlider
                          value={eqBass}
                          min={-8}
                          max={10}
                          step={0.5}
                          onChange={(b) => {
                            setEqBass(b);
                            WaveJamNative.setEq(b, eqMid, eqTreble);
                          }}
                        />
                        <View style={styles.sliderHead}>
                          <Text style={styles.mutedXs}>Mid</Text>
                          <Text style={styles.monoXs}>{eqMid > 0 ? `+${eqMid.toFixed(1)}` : eqMid.toFixed(1)} dB</Text>
                        </View>
                        <TouchSlider
                          value={eqMid}
                          min={-8}
                          max={10}
                          step={0.5}
                          onChange={(m) => {
                            setEqMid(m);
                            WaveJamNative.setEq(eqBass, m, eqTreble);
                          }}
                        />
                        <View style={styles.sliderHead}>
                          <Text style={styles.mutedXs}>Treble</Text>
                          <Text style={styles.monoXs}>{eqTreble > 0 ? `+${eqTreble.toFixed(1)}` : eqTreble.toFixed(1)} dB</Text>
                        </View>
                        <TouchSlider
                          value={eqTreble}
                          min={-8}
                          max={10}
                          step={0.5}
                          onChange={(t) => {
                            setEqTreble(t);
                            WaveJamNative.setEq(eqBass, eqMid, t);
                          }}
                        />
                      </View>
                    </View>

                    <View style={styles.telemetryGrid}>
                      <View style={styles.telCell}>
                        <Text style={styles.mutedXs}>Sync Offset</Text>
                        <Text style={styles.monoSm}>±{absSyncErr.toFixed(1)}ms</Text>
                      </View>
                      <View style={styles.telCell}>
                        <Text style={styles.mutedXs}>Buffer</Text>
                        <Text style={styles.monoSm}>{Math.round(telemetry.bufferMs)}ms</Text>
                      </View>
                      <View style={styles.telCell}>
                        <Text style={styles.mutedXs}>Ping</Text>
                        <Text style={styles.monoSm}>{rttMs !== null ? `${rttMs}ms` : '--'}</Text>
                      </View>
                      <View style={styles.telCell}>
                        <Text style={styles.mutedXs}>Engine</Text>
                        <Text style={styles.monoSm}>AudioTrack</Text>
                      </View>
                    </View>
                  </View>
                )}
              </View>
            )}

            {/* Jam Squad */}
            <View style={styles.card}>
              <View style={styles.sectionHead}>
                <Text style={styles.cardSubTitle}>Jam Squad</Text>
                <View style={[styles.pill, styles.pillMuted]}>
                  <Text style={styles.pillText}>{room.members.length} online</Text>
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
                  return (
                    <View key={m.id} style={styles.squadItem}>
                      <View style={[styles.squadAvatar, isMHost && styles.squadAvatarHost]}>
                        <Text style={[styles.squadInitials, isMHost && { color: '#fff' }]}>{initials}</Text>
                      </View>
                      <Text style={styles.squadName} numberOfLines={1}>
                        {m.name}
                        {m.id === clientId ? ' •' : ''}
                      </Text>
                      <Text style={styles.monoXs}>
                        {isMHost
                          ? 'HOST'
                          : m.stats?.syncErrorMs !== null && m.stats?.syncErrorMs !== undefined
                            ? `±${Math.abs(m.stats.syncErrorMs).toFixed(1)}ms`
                            : m.stats?.status || 'waiting'}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </View>

            {/* Vibes & Notes */}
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
                  placeholderTextColor={COLORS.muted}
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
          </ScrollView>

          {/* Animated Floating Mini Player Dock on Scroll (Receiver & Host) */}
          <Animated.View
            pointerEvents={miniDockVisible ? 'auto' : 'none'}
            style={[
              styles.miniDock,
              {
                bottom: Math.max(14, insets.bottom + 8),
                opacity: miniDockAnim,
                transform: [{ translateY: miniDockTranslateY }],
              },
            ]}
          >
            <Pressable
              style={styles.miniDockLeft}
              onPress={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}
            >
              <CircularSpectrum
                size={44}
                bins={levels.bins}
                peak={levels.peak}
                active={role === 'host' ? capturing && !captureMuted : streamActive && audioUnlocked && !playerMuted}
                mode={vizMode}
                mini
              />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.miniDockTitle} numberOfLines={1}>
                  {streamActive ? (room.streamConfig.nowPlaying || 'LIVE DEVICE AUDIO').toUpperCase() : room.title}
                </Text>
                <Text style={styles.mutedXs} numberOfLines={1}>
                  {role === 'host'
                    ? !capturing
                      ? 'Ready to capture • Tap to scroll up'
                      : captureMuted
                        ? 'Broadcast muted • Tap ▶ to resume'
                        : `Live (${captureSource}) • ${roomLatency}ms`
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
                      const next = !captureMuted;
                      setCaptureMuted(next);
                      WaveJamNative.setCaptureMuted(next);
                    }}
                  >
                    <SpeakerIcon size={18} color={captureMuted ? COLORS.danger : COLORS.ink} muted={captureMuted} />
                  </Pressable>
                  <Pressable
                    style={styles.miniPlayBtn}
                    onPress={() => {
                      if (!capturing) {
                        handleStartSystemAudio();
                        return;
                      }
                      const next = !captureMuted;
                      setCaptureMuted(next);
                      WaveJamNative.setCaptureMuted(next);
                    }}
                  >
                    <Text style={{ color: '#fff', fontSize: 15, fontWeight: '700' }}>
                      {capturing && !captureMuted ? '❚❚' : '▶'}
                    </Text>
                  </Pressable>
                </>
              ) : (
                <>
                  <Pressable
                    style={[styles.miniIconBtn, playerMuted && styles.mutedIconBg]}
                    onPress={togglePlayPause}
                  >
                    <SpeakerIcon size={18} color={playerMuted ? COLORS.danger : COLORS.ink} muted={playerMuted} />
                  </Pressable>
                  <Pressable style={styles.miniPlayBtn} onPress={togglePlayPause}>
                    <Text style={{ color: '#fff', fontSize: 15, fontWeight: '700' }}>
                      {audioUnlocked && !playerMuted ? '❚❚' : '▶'}
                    </Text>
                  </Pressable>
                </>
              )}
            </View>
          </Animated.View>
        </View>
      )}

      {/* QR Invite Modal */}
      <Modal visible={qrModalOpen} transparent animationType="fade" onRequestClose={() => setQrModalOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <View style={styles.sectionHead}>
              <Text style={styles.cardSubTitle}>Scan to Join & Sync</Text>
              <Pressable style={styles.circleIconBtnSm} onPress={() => setQrModalOpen(false)}>
                <Text style={{ color: COLORS.ink, fontWeight: '700' }}>✕</Text>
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
                showToast('Invite link copied to clipboard!', 'info');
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
                ? `Do you want to close "${room?.title}" (${room?.code}) and disconnect listeners?`
                : `Do you want to exit "${room?.title}" (${room?.code}) and stop synced audio on this phone?`}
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
                }}
              >
                <Text style={styles.btnPrimaryText}>Join Another</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
      {/* Global Screen Reaction Overlay matching browser floatUpGlobal */}
      <View pointerEvents="none" style={styles.globalReactionOverlay}>
        {globalBursts.map((b) => (
          <FloatingEmojiBurst key={b.id} burst={b} />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  topbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  brandBadge: {
    width: 30,
    height: 30,
    borderRadius: 9,
    backgroundColor: '#141416',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandText: {
    fontSize: 20,
    color: COLORS.ink,
  },
  fwLight: { fontWeight: '300' },
  fwBold: { fontWeight: '700' },
  topPills: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  pillGreen: { backgroundColor: 'rgba(20,122,67,0.12)', borderColor: 'rgba(20,122,67,0.3)' },
  pillAmber: { backgroundColor: 'rgba(168,100,0,0.12)', borderColor: 'rgba(168,100,0,0.3)' },
  pillMuted: { backgroundColor: COLORS.surface },
  pillText: { fontSize: 12, fontWeight: '600', color: COLORS.ink },
  dot: { width: 7, height: 7, borderRadius: 4 },
  serverBar: {
    marginHorizontal: 14,
    marginBottom: 8,
    padding: 12,
    borderRadius: 16,
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    gap: 8,
  },
  serverInputRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  quickUrlRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  banner: {
    marginHorizontal: 14,
    marginBottom: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  bannerErr: { backgroundColor: '#fde8e8', borderWidth: 1, borderColor: '#f5b5b5' },
  bannerInfo: { backgroundColor: '#e9f2fe', borderWidth: 1, borderColor: '#b9d6fd' },
  bannerText: { flex: 1, color: COLORS.ink, fontSize: 13, fontWeight: '500' },
  bannerClose: { color: COLORS.ink, fontWeight: '700', fontSize: 15 },
  scrollPad: { paddingHorizontal: 14, paddingTop: 4, gap: 14 },
  stack: { gap: 14 },
  stackSm: { gap: 10 },
  switcher: {
    flexDirection: 'row',
    backgroundColor: COLORS.surfaceMuted,
    padding: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  switchPill: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 999,
    alignItems: 'center',
  },
  switchPillActive: {
    backgroundColor: COLORS.ink,
  },
  switchText: { fontSize: 13, fontWeight: '600', color: COLORS.muted },
  switchTextActive: { color: '#ffffff' },
  heroBlock: { paddingVertical: 10, alignItems: 'center' },
  heroTitle: { fontSize: 30, textAlign: 'center', color: COLORS.ink, lineHeight: 36 },
  heroSub: { marginTop: 8, textAlign: 'center', color: COLORS.muted, fontSize: 14, lineHeight: 20 },
  card: {
    backgroundColor: COLORS.surface,
    borderRadius: 22,
    padding: 16,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 10,
  },
  cardTitle: { fontSize: 20, fontWeight: '700', color: COLORS.ink },
  cardSubTitle: { fontSize: 16, fontWeight: '700', color: COLORS.ink },
  mutedText: { fontSize: 13.5, color: COLORS.muted, lineHeight: 19 },
  mutedSm: { fontSize: 12.5, color: COLORS.muted },
  mutedXs: { fontSize: 11, color: COLORS.muted },
  badgeDark: {
    alignSelf: 'flex-start',
    backgroundColor: COLORS.ink,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgeDarkText: { color: '#fff', fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  badgeOutline: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  badgeOutlineText: { color: COLORS.ink, fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  fieldLabel: { fontSize: 12.5, fontWeight: '600', color: COLORS.ink, marginTop: 4 },
  input: {
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: 13,
    paddingHorizontal: 13,
    paddingVertical: Platform.OS === 'android' ? 10 : 12,
    backgroundColor: '#ffffff',
    color: COLORS.ink,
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
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surfaceMuted,
  },
  scanQrText: { fontSize: 13.5, fontWeight: '700', color: COLORS.ink },
  btnPrimary: {
    marginTop: 6,
    backgroundColor: COLORS.ink,
    paddingVertical: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimaryText: { color: '#ffffff', fontSize: 15, fontWeight: '700' },
  btnSecondary: {
    backgroundColor: COLORS.surfaceMuted,
    paddingVertical: 13,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
  },
  btnSecondaryText: { color: COLORS.ink, fontSize: 14, fontWeight: '700' },
  btnDanger: {
    backgroundColor: '#fdeaea',
    paddingVertical: 13,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(198,40,40,0.35)',
  },
  btnDangerText: { color: COLORS.danger, fontSize: 14, fontWeight: '700' },
  btnDarkSm: {
    backgroundColor: COLORS.ink,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 999,
  },
  btnDarkText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  tipItem: { fontSize: 13, color: COLORS.muted, lineHeight: 19 },
  netModeRow: { flexDirection: 'row', gap: 8 },
  netBtn: {
    flex: 1,
    padding: 11,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surfaceMuted,
  },
  netBtnActive: {
    borderColor: COLORS.ink,
    backgroundColor: '#ffffff',
    borderWidth: 1.8,
  },
  netTitle: { fontSize: 14, fontWeight: '700', color: COLORS.ink },
  netSub: { fontSize: 11.5, color: COLORS.muted, marginTop: 2 },
  chipScroll: { flexDirection: 'row', marginVertical: 2 },
  chipBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surfaceMuted,
    marginRight: 6,
  },
  chipBtnActive: { backgroundColor: COLORS.ink, borderColor: COLORS.ink },
  chipText: { fontSize: 12, fontWeight: '600', color: COLORS.ink },
  chipTextActive: { color: '#ffffff' },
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
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleIconBtnSm: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roomCenterMeta: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  roomTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, flexWrap: 'wrap' },
  roomTitle: { fontSize: 17, fontWeight: '700', color: COLORS.ink },
  roomCodeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  monoCode: { fontFamily: 'monospace', fontSize: 13.5, fontWeight: '700', color: COLORS.ink, letterSpacing: 2 },
  monoSm: { fontFamily: 'monospace', fontSize: 12, color: COLORS.ink },
  monoXs: { fontFamily: 'monospace', fontSize: 11, color: COLORS.muted },
  stageCard: { alignItems: 'center' },
  stageReadout: { width: '100%', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  stageReadoutMeta: { gap: 4, alignItems: 'flex-start' },
  vizToggle: { flexDirection: 'row' },
  spectrumWrap: { position: 'relative', alignItems: 'center', justifyContent: 'center', marginVertical: 10 },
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
  trackTitle: { fontSize: 16, fontWeight: '700', color: COLORS.ink, letterSpacing: 0.6 },
  transportRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, marginTop: 8 },
  transportBtn: {
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 999,
    backgroundColor: COLORS.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playCircleBtn: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: COLORS.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playCircleGlyph: { color: '#fff', fontSize: 20, fontWeight: '700' },
  mutedIconBg: { backgroundColor: 'rgba(198,40,40,0.14)' },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  captureTile: {
    flex: 1,
    padding: 14,
    borderRadius: 18,
    gap: 6,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  captureTileActive: { borderColor: COLORS.ink },
  tileTitle: { fontSize: 15, fontWeight: '700', color: '#121212' },
  tileSub: { fontSize: 11.5, color: '#333333' },
  subBox: {
    marginTop: 6,
    padding: 12,
    borderRadius: 14,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 6,
  },
  sliderHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sliderLabel: { fontSize: 13, fontWeight: '600', color: COLORS.ink },
  telemetryGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  telCell: {
    width: '48%',
    backgroundColor: COLORS.surfaceMuted,
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  squadGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  squadItem: { width: 72, alignItems: 'center', gap: 4 },
  squadAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  squadAvatarHost: { backgroundColor: COLORS.ink, borderColor: COLORS.ink },
  squadInitials: { fontSize: 15, fontWeight: '700', color: COLORS.ink },
  squadName: { fontSize: 12, fontWeight: '600', color: COLORS.ink },
  reactionsRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 6 },
  reactBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  chatBox: {
    minHeight: 84,
    maxHeight: 156,
    borderRadius: 12,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.border,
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
  chatRow: { fontSize: 13, color: COLORS.ink },
  emojiStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    padding: 6,
    borderRadius: 12,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  emojiPickBtn: { padding: 4 },
  chatInputRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  emojiToggleBtn: {
    width: 38,
    height: 38,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniDock: {
    position: 'absolute',
    left: 12,
    right: 12,
    backgroundColor: 'rgba(252,252,249,0.96)',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  miniDockLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  miniDockTitle: { fontSize: 12.5, fontWeight: '700', color: COLORS.ink },
  miniDockRight: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  miniIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.surfaceMuted,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniPlayBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: COLORS.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 22,
    padding: 20,
    gap: 12,
  },
  qrBox: {
    alignSelf: 'center',
    padding: 12,
    backgroundColor: '#fff',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
});
