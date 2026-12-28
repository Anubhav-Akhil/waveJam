import { ClockSync } from './clock-sync.js?v=28';
import { AudioCaptureEngine } from './capture-engine.js?v=39';
import { ADAPTIVE_PROFILE_LADDER, getStreamProfile } from './dsp-core.js?v=35';
import { SyncPlayerEngine } from './player-engine.js?v=36';
import { WaveJamRtcPeer } from './rtc-peer.js?v=37';
import { renderQrSvg } from './qrcode.js?v=27';
import { QrCameraScanner } from './qr-scanner.js?v=28';
import { AudioVisualizer } from './visualizer.js?v=27';
import { showStatus, showCustomStatus, hideStatus } from './statusPopup.js?v=31';

const $ = (id) => document.getElementById(id);

const SPEAKER_ON_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4V5zm6.5 7c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>';
const SPEAKER_MUTED_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';

const state = {
  ws: null,
  clientId: null,
  role: null, // 'host' | 'listener'
  room: null,
  hostMonitorEnabled: false,
  networkInfo: null,
  playlist: [],
  playlistIndex: 0,
  reconnectTimer: null,
  desiredSession: null, // persists across transient WebSocket drops for auto-rejoin
  pendingQrJoin: null,
  inRoomHistoryEntry: false,
  autoAdaptMode: false,
  autoSyncEnabled: true,
  networkMode: 'online', // Website uses Online Anywhere mode exclusively
  serverOrigin: location.origin,
  onlineStatus: null,
  mySpatialMode: 'stereo',
  lastAdaptAt: 0,
  lastPoorNetworkAt: 0,
  wsBackoffMs: 1800,
};

function getServerBase() {
  return (state.serverOrigin || location.origin).replace(/\/+$/, '');
}

function getWsUrl() {
  return getServerBase().replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
}

function isLocalLoopbackOrigin(originStr = location.origin) {
  try {
    const h = new URL(originStr).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  } catch {
    return false;
  }
}

function isPublicInternetUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname;
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return false;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

const isMobile =
  /android|iphone|ipad|ipod|tablet|kindle|silk|playbook/i.test(navigator.userAgent || '') ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
  (window.innerWidth <= 1024 && ('ontouchstart' in window || navigator.maxTouchPoints > 0));

function applyTheme(mode) {
  const isHostTheme = mode === 'host';
  document.documentElement.classList.toggle('theme-host', isHostTheme);
  document.documentElement.classList.toggle('theme-receiver', !isHostTheme);
  document.body.classList.toggle('theme-host', isHostTheme);
  document.body.classList.toggle('theme-receiver', !isHostTheme);
  const meta = $('themeColorMeta');
  if (meta) {
    meta.setAttribute('content', isHostTheme ? '#121213' : '#ecebe6');
  }
}

function persistActiveSession(session) {
  try {
    if (session) {
      sessionStorage.setItem('wavejam_active_session', JSON.stringify(session));
    } else {
      sessionStorage.removeItem('wavejam_active_session');
    }
  } catch {
    // ignore storage limits
  }
}

const MAX_ONLINE_P2P_ADPCM_PEERS = 4;
const MAX_ONLINE_P2P_PCM_PEERS = 2;

function getMaxOnlineP2pPeers() {
  const codec = captureEngine?.codec || state.room?.streamConfig?.codec || 'adpcm';
  return codec === 'pcm16' ? MAX_ONLINE_P2P_PCM_PEERS : MAX_ONLINE_P2P_ADPCM_PEERS;
}

// Core Engines
const clockSync = new ClockSync((msg) => sendJson(msg));
let p2pActive = false;
let p2pSuppressedUntilWallMs = 0;
let p2pHandoffTimer = null;
let p2pHandoffUntilWallMs = 0;
let wsCongestedStreak = 0;
let rtcPeer = null;
const p2pClockSync = new ClockSync((msg) => {
  if (rtcPeer) {
    rtcPeer.sendClockPing(msg.clientSendMs);
  }
});

const playerEngine = new SyncPlayerEngine({
  clockSync,
  onStats: (stats) => updatePlayerTelemetry(stats),
});

rtcPeer = new WaveJamRtcPeer({
  sendSignal: (sig) => sendJson(sig),
  getServerNowMs: () => clockSync.nowServerMs(),
  onBinaryPacket: (buffer) => {
    if (state.role !== 'host' && playerEngine.enabled) {
      playerEngine.pushPacketBuffer(buffer);
    }
  },
  onP2pClockPong: (pong) => {
    p2pClockSync.handlePong(pong);
    const channelOpen = rtcPeer.isListenerP2pOpen();
    const binaryVerified = !state.room?.streamConfig?.active || rtcPeer.binaryRxCount >= 4 || rtcPeer.hasRecentBinaryRx(1200);
    if (
      channelOpen &&
      Date.now() >= p2pSuppressedUntilWallMs &&
      binaryVerified &&
      p2pClockSync.initialized &&
      p2pClockSync.samples.length >= 4
    ) {
      if (!p2pActive) {
        p2pActive = true;
        sendJson({ type: 'rtc:state', p2p: true });
      }
      if (Math.abs(p2pClockSync.offsetMs - clockSync.offsetMs) <= 25) {
        playerEngine.setClockSync(p2pClockSync);
      }
      playerEngine.setP2pTransport(true);
    }
    updateClockPill();
  },
  onP2pStateChange: (isOpen) => {
    if (isOpen && Date.now() >= p2pSuppressedUntilWallMs) {
      p2pClockSync.reset();
      p2pClockSync.start();
    } else {
      p2pActive = false;
      sendJson({ type: 'rtc:state', p2p: false });
      p2pClockSync.reset();
      playerEngine.setClockSync(clockSync);
      playerEngine.setP2pTransport(false);
    }
    updateClockPill();
  },
  onPeerStats: () => {
    if (state.role === 'host') {
      const members = state.room?.members || [];
      const listeners = members.filter((m) => m?.id && m.id !== state.clientId && m.role !== 'host');
      const maxP2pPeers = getMaxOnlineP2pPeers();
      p2pActive = listeners.length > 0 && listeners.length <= maxP2pPeers && !rtcPeer.needsWsFallback(members);
      const wsNeeded = listeners.length > maxP2pPeers || rtcPeer.needsWsFallback(members);
      const wsOnly = listeners.length > 0 && wsNeeded && !hasOpenOnlineP2pPeer(listeners);
      captureEngine.setWsRelayPacing(state.networkMode === 'online' && wsNeeded, state.networkMode === 'online' && wsOnly);
      updateClockPill();
    }
  },
});
rtcPeer.setRttProvider(() => p2pClockSync.rttMs);

function hasOpenOnlineP2pPeer(listeners = []) {
  if (state.networkMode !== 'online' || !rtcPeer) return false;
  if (listeners.length > getMaxOnlineP2pPeers() && Date.now() >= p2pHandoffUntilWallMs) return false;
  for (const m of listeners) {
    const e = rtcPeer.peers.get(m.id);
    if (e && !e.closed && e.iceHealthy && ((e.dc && e.dc.readyState === 'open') || (e.fastDc && e.fastDc.readyState === 'open'))) {
      return true;
    }
  }
  return false;
}

const captureEngine = new AudioCaptureEngine({
  clockSync,
  onPacket: (buffer) => {
    const members = state.room?.members || [];
    const listeners = members.filter((m) => m?.id && m.id !== state.clientId && m.role !== 'host');
    const listenerCount = listeners.length;
    const maxP2pPeers = getMaxOnlineP2pPeers();
    const allowP2p = state.networkMode === 'online' && state.role === 'host' && (listenerCount <= maxP2pPeers || Date.now() < p2pHandoffUntilWallMs);
    if (allowP2p) {
      rtcPeer.broadcastBinary(buffer);
    }
    const listenerNeedsWs = state.networkMode === 'online' && listeners.some((m) => !m.stats?.p2pActive);
    const needWs = state.networkMode !== 'online' || listenerCount > maxP2pPeers || listenerNeedsWs || rtcPeer.needsWsFallback(members);
    if (state.networkMode === 'online') {
      const wsOnly = needWs && listenerCount > 0 && !hasOpenOnlineP2pPeer(listeners);
      captureEngine.setWsRelayPacing(needWs, wsOnly);
    }
    if (needWs && state.ws && state.ws.readyState === WebSocket.OPEN) {
      const hdr = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : null;
      const isPcm16 = Boolean(hdr && hdr.byteLength >= 5 && hdr[4] === 1);
      const maxWsQueued = isPcm16 ? 256 * 1024 : 192 * 1024;
      const warnWsQueued = isPcm16 ? 144 * 1024 : 48 * 1024;
      const severeWsQueued = isPcm16 ? 224 * 1024 : 96 * 1024;
      const queued = state.ws.bufferedAmount;
      if (queued > warnWsQueued) {
        wsCongestedStreak++;
        if (wsCongestedStreak >= 6 || queued > severeWsQueued) {
          maybeAdaptStreamQuality(queued > severeWsQueued ? 'poor' : 'moderate', 'adpcm-low');
        }
      } else {
        wsCongestedStreak = 0;
      }
      if (queued <= maxWsQueued) {
        state.ws.send(buffer);
      }
    } else {
      wsCongestedStreak = 0;
    }
    if (state.hostMonitorEnabled && playerEngine.enabled) {
      playerEngine.pushPacketBuffer(buffer);
    }
  },
  onLevels: ({ peakL, peakR }) => {
    const peak = Math.max(peakL, peakR);
    $('vuLeft').style.width = `${Math.round(peakL * 100)}%`;
    $('vuRight').style.width = `${Math.round(peakR * 100)}%`;
    $('dockMeterBar').style.width = `${Math.round(peak * 100)}%`;
    visualizer.setLivePeak(peak);
  },
  onFileState: (info) => updateFileTransportUI(info),
  onStop: (reason) => {
    sendJson({ type: 'host:stream-stop' });
    if (state.hostMonitorEnabled) {
      playerEngine.resetBuffer();
    }
    visualizer.setAnalyser(null);
    updateHostCaptureUI(false);
    if (reason) showBanner(reason, 'info');
  },
});

const visualizer = new AudioVisualizer($('visualizerCanvas'));
visualizer.setMiniCanvas($('miniVisualizerCanvas'));
visualizer.setMiniActive(false);
visualizer.setPulseTarget($('livePulse'));
visualizer.start();

let pendingReconnectToast = false;
let prevMasterVol = 1.0;

function notifyRoomMemberChanges(prevRoom, nextRoom) {
  const prevMembers = Array.isArray(prevRoom?.members) ? prevRoom.members : null;
  const nextMembers = Array.isArray(nextRoom?.members) ? nextRoom.members : null;
  if (!prevMembers || !nextMembers) return;
  if (prevRoom?.code && nextRoom?.code && prevRoom.code !== nextRoom.code) return;

  if (prevRoom?.hostId && nextRoom?.hostId && prevRoom.hostId !== nextRoom.hostId) {
    const newHostName = String(nextRoom.hostName || 'New host').trim() || 'New host';
    showStatus('hostchanged', {
      pill: `${newHostName} hosting`,
      msg: `${newHostName} took over as Host`,
      sub: `Hosting ${nextRoom.title || 'the jam'}`,
    });
    return;
  }

  const prevById = new Map(prevMembers.filter((m) => m?.id).map((m) => [m.id, m]));
  const nextById = new Map(nextMembers.filter((m) => m?.id).map((m) => [m.id, m]));
  const joined = nextMembers.filter((m) => m?.id && m.id !== state.clientId && !prevById.has(m.id));
  const left = prevMembers.filter((m) => m?.id && m.id !== state.clientId && !nextById.has(m.id));

  const roomLabel = nextRoom?.title || 'the jam';
  if (joined.length === 1) {
    const name = String(joined[0].name || 'Guest').trim() || 'Guest';
    showStatus('joined', {
      pill: `${name} joined`,
      msg: `${name} joined the broadcast`,
      sub: `${nextMembers.length} ${nextMembers.length === 1 ? 'person' : 'people'} in ${roomLabel}`,
    });
  } else if (joined.length > 1) {
    const names = joined.slice(0, 2).map((m) => String(m.name || 'Guest').trim() || 'Guest').join(', ');
    showStatus('joined', {
      pill: `${joined.length} joined`,
      msg: `${names}${joined.length > 2 ? ` +${joined.length - 2}` : ''} joined`,
      sub: `${nextMembers.length} active in ${roomLabel}`,
    });
  } else if (left.length === 1) {
    const name = String(left[0].name || 'Guest').trim() || 'Guest';
    showStatus('left', {
      pill: `${name} left`,
      msg: `${name} left the broadcast`,
      sub: `${nextMembers.length} ${nextMembers.length === 1 ? 'person' : 'people'} remaining`,
    });
  } else if (left.length > 1) {
    const names = left.slice(0, 2).map((m) => String(m.name || 'Guest').trim() || 'Guest').join(', ');
    showStatus('left', {
      pill: `${left.length} left`,
      msg: `${names}${left.length > 2 ? ` +${left.length - 2}` : ''} left`,
      sub: `${nextMembers.length} remaining in ${roomLabel}`,
    });
  }
}

// WebSocket Connection
function connectWebSocket() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const ws = new WebSocket(getWsUrl());
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  setConnectionPill(
    'connecting',
    state.desiredSession?.roomCode ? `Rejoining ${state.desiredSession.roomCode}…` : 'Connecting…'
  );

  ws.addEventListener('open', () => {
    state.wsBackoffMs = 1800;
    if (state.room) {
      setConnectionPill('connected', 'Connected');
    } else if (state.desiredSession?.roomCode) {
      setConnectionPill('connecting', `Rejoining ${state.desiredSession.roomCode}…`);
    } else {
      setConnectionPill('hidden', '');
    }
    clockSync.start();
  });

  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      handleServerMessage(JSON.parse(event.data));
    } else if (event.data instanceof ArrayBuffer) {
      // Only listeners (or hosts if not capturing locally) consume server broadcast
      if (state.role !== 'host' && playerEngine.enabled) {
        playerEngine.pushPacketBuffer(event.data);
      }
    }
  });

  ws.addEventListener('close', () => {
    clockSync.stop();
    p2pClockSync.reset();
    rtcPeer.closeAll();
    p2pActive = false;
    playerEngine.setClockSync(clockSync);
    playerEngine.setP2pTransport(false);
    setConnectionPill('disconnected', 'Reconnecting…');
    if (state.room || state.desiredSession) {
      pendingReconnectToast = true;
      showStatus('reconnecting');
    }
    clearTimeout(state.reconnectTimer);
    const waitMs = state.wsBackoffMs;
    state.wsBackoffMs = Math.min(7000, Math.round(state.wsBackoffMs * 1.35));
    state.reconnectTimer = setTimeout(connectWebSocket, waitMs);
  });
}

function sendJson(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'hello':
      state.clientId = msg.clientId;
      if (state.pendingQrJoin) {
        const pj = state.pendingQrJoin;
        state.pendingQrJoin = null;
        sendJson({
          type: 'room:join',
          roomCode: pj.roomCode,
          name: pj.name,
          deviceType: isMobile ? 'mobile' : 'desktop',
        });
      } else if (state.desiredSession) {
        const s = state.desiredSession;
        if (s.role === 'host') {
          sendJson({
            type: 'room:reclaim',
            roomCode: s.roomCode,
            hostToken: s.hostToken,
            roomTitle: s.roomTitle,
            name: s.name,
            deviceType: s.deviceType,
            codec: s.codec,
            targetLatencyMs: s.targetLatencyMs,
          });
        } else {
          sendJson({
            type: 'room:join',
            roomCode: s.roomCode,
            name: s.name,
            deviceType: s.deviceType,
          });
        }
      }
      break;

    case 'sync:pong':
      clockSync.handlePong(msg);
      updateClockPill();
      break;

    case 'room:joined':
      p2pSuppressedUntilWallMs = 0;
      state.role = msg.role;
      state.room = msg.room;
      if (msg.role === 'host') {
        state.desiredSession = {
          role: 'host',
          roomCode: msg.room.code,
          hostToken: msg.hostToken || state.desiredSession?.hostToken,
          roomTitle: msg.room.title,
          name: $('hostName').value.trim() || 'Host',
          deviceType: isMobile ? 'mobile' : 'desktop',
          codec: $('hostLiveCodec').value,
          targetLatencyMs: msg.room.targetLatencyMs || 480,
        };
        persistActiveSession(state.desiredSession);
        if (captureEngine.isCapturing) {
          broadcastCurrentStreamConfig();
        } else if (msg.room?.streamConfig?.active) {
          // Host refreshed browser page -> notify room previous capture stopped
          sendJson({ type: 'host:stream-stop' });
        }
      } else {
        state.desiredSession = {
          role: 'listener',
          roomCode: msg.room.code,
          roomTitle: msg.room.title,
          name: $('listenerNameInput').value.trim() || (isMobile ? 'Phone Speaker' : 'Laptop Speaker'),
          deviceType: isMobile ? 'mobile' : 'desktop',
        };
        persistActiveSession(state.desiredSession);
      }
      enterRoomUI();
      rtcPeer.setSession({
        role: state.role,
        myId: state.clientId,
        isOnlineMode: state.networkMode === 'online',
      });
      if (pendingReconnectToast) {
        pendingReconnectToast = false;
        showStatus('reconnected', {
          sub: `Restored session in ${msg.room?.code || 'room'}`,
        });
      } else if (state.role === 'host') {
        const members = state.room?.members || [];
        const listeners = members.filter((m) => m?.id && m.id !== state.clientId && m.role !== 'host');
        rtcPeer.syncHostPeers(listeners.length <= getMaxOnlineP2pPeers() ? members : []);
        showStatus('created', {
          pill: msg.room?.code ? `Live • ${msg.room.code}` : 'Room live',
          msg: `${msg.room?.title || 'Jam Room'} is ready`,
          sub: `Share code ${msg.room?.code || ''} to invite friends`,
        });
      } else {
        const hostName = String(msg.room?.hostName || 'Host').trim() || 'Host';
        const roomName = String(msg.room?.title || 'Jam Room').trim() || 'Jam Room';
        showStatus('connected', {
          pill: roomName,
          msg: `Connected to ${hostName}`,
          sub: `Listening in ${roomName} (${msg.room?.code || ''})`,
        });
      }
      break;

    case 'room:state': {
      const prevRoom = state.room;
      const incomingRoom = msg.room;
      if (incomingRoom?.streamConfig?.artworkUnchanged && prevRoom?.streamConfig?.artworkData) {
        incomingRoom.streamConfig.artworkData = prevRoom.streamConfig.artworkData;
      }
      state.room = incomingRoom;
      rtcPeer.setSession({
        role: state.role,
        myId: state.clientId,
        isOnlineMode: state.networkMode === 'online',
      });
      const members = state.room?.members || [];
      const nonHostListeners = members.filter((m) => m?.id && m.role !== 'host');
      const maxP2pPeers = getMaxOnlineP2pPeers();
      if (state.role === 'host') {
        const listeners = nonHostListeners.filter((m) => m.id !== state.clientId);
        if (listeners.length <= maxP2pPeers) {
          if (p2pHandoffTimer) {
            clearTimeout(p2pHandoffTimer);
            p2pHandoffTimer = null;
          }
          p2pHandoffUntilWallMs = 0;
          rtcPeer.syncHostPeers(members);
        } else {
          if (rtcPeer.peers.size > 0 && !p2pHandoffTimer) {
            // Overlap P2P and WebSocket relay for 600ms when scaling above max P2P peers
            p2pHandoffUntilWallMs = Date.now() + 600;
            p2pHandoffTimer = setTimeout(() => {
              p2pHandoffTimer = null;
              p2pHandoffUntilWallMs = 0;
              if (state.role === 'host') {
                const cur = state.room?.members || [];
                const curListeners = cur.filter((m) => m?.id && m.id !== state.clientId && m.role !== 'host');
                rtcPeer.syncHostPeers(curListeners.length <= getMaxOnlineP2pPeers() ? cur : []);
              }
            }, 600);
          } else if (rtcPeer.peers.size === 0) {
            rtcPeer.syncHostPeers([]);
          }
        }
        p2pActive = listeners.length > 0 && listeners.length <= maxP2pPeers && !rtcPeer.needsWsFallback(members);
        const wsNeededNow = listeners.length > maxP2pPeers || rtcPeer.needsWsFallback(members);
        const wsOnlyNow = listeners.length > 0 && wsNeededNow && !hasOpenOnlineP2pPeer(listeners);
        captureEngine.setWsRelayPacing(state.networkMode === 'online' && wsNeededNow, state.networkMode === 'online' && wsOnlyNow);
      } else if (state.networkMode === 'online' && nonHostListeners.length > maxP2pPeers && p2pActive) {
        p2pActive = false;
        p2pSuppressedUntilWallMs = Date.now() + 25000;
        p2pClockSync.reset();
        playerEngine.setClockSync(clockSync);
        playerEngine.setP2pTransport(false);
        sendJson({ type: 'rtc:state', p2p: false });
      }
      notifyRoomMemberChanges(prevRoom, msg.room);
      updateRoomStateUI();
      updateClockPill();
      break;
    }

    case 'rtc:offer':
    case 'rtc:answer':
    case 'rtc:ice':
      rtcPeer.handleSignal(msg);
      break;

    case 'room:left':
      state.desiredSession = null;
      persistActiveSession(null);
      if (state.room) {
        leaveRoomCleanup();
      }
      break;

    case 'room:disbanded': {
      const disbandedMsg = msg.message || 'This room has been disbanded by the host.';
      state.desiredSession = null;
      persistActiveSession(null);
      leaveRoomCleanup({ targetTab: 'home' });
      showStatus('exited');
      openDisbandedModal(disbandedMsg);
      break;
    }

    case 'room:error':
      if (msg.code === 'ROOM_NOT_FOUND' && !state.room) {
        state.desiredSession = null;
        persistActiveSession(null);
        leaveRoomCleanup();
      }
      showBanner(msg.message || 'Room error');
      break;

    case 'host:stream-config': {
      const wasActive = Boolean(state.room?.streamConfig?.active);
      const prevNp = state.room?.streamConfig?.nowPlaying || '';
      if (state.room) {
        state.room.streamConfig = msg.streamConfig;
        state.room.targetLatencyMs = msg.targetLatencyMs;
      }
      const nextNp = msg.streamConfig?.nowPlaying || '';
      if (!wasActive && msg.streamConfig?.active) {
        if (msg.streamConfig?.sourceType === 'mic') {
          showStatus('micOn');
        } else if (nextNp && nextNp !== 'Phone Device Audio' && nextNp !== 'Live Device Audio') {
          showStatus('trackChanged', { pill: nextNp, msg: nextNp, sub: 'Now playing' });
        } else {
          showStatus('started');
        }
      } else if (
        wasActive &&
        msg.streamConfig?.active &&
        nextNp &&
        nextNp !== prevNp &&
        nextNp !== 'Phone Device Audio' &&
        nextNp !== 'Live Device Audio'
      ) {
        showStatus('trackChanged', { pill: nextNp, msg: nextNp, sub: 'Now playing' });
      }
      playerEngine.setTargetLatency(msg.targetLatencyMs);
      playerEngine.updateMediaSession(msg.streamConfig?.nowPlaying, state.room?.title, msg.streamConfig?.artworkData);
      updateNowPlayingUI();
      break;
    }

    case 'room:target-latency': {
      if (state.room) {
        state.room.targetLatencyMs = msg.targetLatencyMs;
        if (Number.isFinite(msg.baseTargetLatencyMs)) {
          state.room.baseTargetLatencyMs = msg.baseTargetLatencyMs;
        }
      }
      playerEngine.setTargetLatency(msg.targetLatencyMs);
      const baseMs = Number.isFinite(msg.baseTargetLatencyMs) ? msg.baseTargetLatencyMs : msg.targetLatencyMs;
      const liftMs = Math.max(0, msg.targetLatencyMs - baseMs);
      $('roomLatencyVal').textContent = liftMs > 0 ? `${baseMs}ms (+${liftMs}ms sync)` : `${msg.targetLatencyMs}ms`;
      $('roomLatencySlider').value = String(baseMs);
      updateNowPlayingUI();
      break;
    }

    case 'room:master-volume':
      if (state.room) state.room.masterVolume = msg.masterVolume;
      applyRoomMasterVolume(msg.masterVolume);
      break;

    case 'room:auto-sync':
      if (state.room) state.room.autoSync = Boolean(msg.autoSync);
      state.autoSyncEnabled = Boolean(msg.autoSync);
      syncAutoSyncUI();
      playerEngine.setAutoSync(state.autoSyncEnabled);
      if (state.autoSyncEnabled && playerEngine.enabled) {
        clockSync.ping();
        if ((playerEngine.targetLatencyMs || 0) < 150) {
          playerEngine.resyncNow();
        }
      }
      break;

    case 'room:spatial-split': {
      const assignments = msg.assignments && typeof msg.assignments === 'object' ? msg.assignments : null;
      const myNext = state.clientId && assignments && assignments[state.clientId]
        ? assignments[state.clientId]
        : (state.clientId && msg.targetId === state.clientId ? msg.spatialMode : null);
      if (myNext) {
        const clean = normalizeSpatialMode(myNext);
        const changed = clean !== state.mySpatialMode;
        const shouldNotify = changed && (state.role !== 'host' || msg.byHost === false || state.hostMonitorEnabled);
        applyLocalSpatialMode(clean, { notify: shouldNotify });
      }
      if (state.role === 'host' && msg.byHost && msg.preset && msg.preset !== 'reset') {
        showStatus('spatialSplitApplied');
      }
      break;
    }

    case 'host:stream-stop':
      if (state.room) {
        state.room.streamConfig.active = false;
        state.room.streamConfig.nowPlaying = '';
      }
      if (state.role !== 'host') {
        playerEngine.resetBuffer();
      }
      showStatus('stopped');
      updateNowPlayingUI();
      break;

    case 'room:network-advisory':
      if (state.role === 'host' && captureEngine.isCapturing) {
        maybeAdaptStreamQuality(msg.quality, msg.suggestedCodec);
      }
      break;

    case 'jam:reaction':
      spawnFloatingEmoji(msg.emoji, msg.fromName);
      break;

    case 'jam:chat':
      appendChatMessage(msg.fromName, msg.text);
      break;

    default:
      break;
  }
}

// UI State Transitions
function setConnectionPill(status, text) {
  const pill = $('connPill');
  if (status === 'hidden') {
    pill.className = 'pill hidden';
    return;
  }
  pill.className = 'pill';
  if (status === 'connected') pill.classList.add('pill-green');
  else if (status === 'connecting') pill.classList.add('pill-amber');
  else pill.classList.add('pill-muted');
  $('connText').textContent = text;
}

function getDisplayedRttMs() {
  if (p2pActive) {
    if (state.role === 'host') {
      const peerRtt = rtcPeer.getBestHostP2pRttMs(state.room?.members || []);
      if (peerRtt !== null) return peerRtt;
    } else if (p2pClockSync.rttMs !== null) {
      return p2pClockSync.rttMs;
    }
  }
  return clockSync.rttMs;
}

function updateClockPill() {
  const rtt = getDisplayedRttMs();
  if (rtt === null || (!clockSync.initialized && !p2pClockSync.initialized)) return;
  const usingP2pRtt =
    p2pActive &&
    ((state.role === 'host' && rtcPeer.getBestHostP2pRttMs(state.room?.members || []) !== null) ||
      (state.role !== 'host' && p2pClockSync.rttMs !== null));
  const pill = $('clockPill');
  pill.classList.toggle('hidden', !state.room);
  pill.textContent = usingP2pRtt ? `P2P ${Math.round(rtt)}ms` : `Ping ${Math.round(rtt)}ms`;
  const rttEl = $('telRtt');
  if (rttEl) rttEl.textContent = usingP2pRtt ? `${Math.round(rtt)}ms P2P` : `${Math.round(rtt)}ms`;
}

function showBanner(message, kind = 'error', opts = null) {
  const low = String(message || '').toLowerCase();
  let tone = opts?.tone || (kind === 'info' ? 'good' : 'bad');
  if (kind === 'info' && (low.includes('connecting') || low.includes('scanned room') || low.includes('cancelled'))) {
    tone = 'warn';
  }
  const pill =
    opts?.pill ||
    (low.includes('your name')
      ? 'Enter name'
      : low.includes('room code')
        ? 'Enter code'
        : low.includes('connecting')
          ? 'Connecting…'
          : low.includes('scanned')
            ? 'QR scanned'
            : low.includes('online link')
              ? 'Link ready'
              : tone === 'bad'
                ? 'Alert'
                : tone === 'warn'
                  ? 'Notice'
                  : 'Status');
  const icon =
    opts?.icon ||
    (low.includes('scanned')
      ? '📷'
      : low.includes('online link')
        ? '🔗'
        : low.includes('connecting')
          ? '⏳'
          : tone === 'bad'
            ? '⚠'
            : tone === 'warn'
              ? 'ℹ'
              : '✓');
  const sub = opts?.sub || (state.room ? `Room ${state.room.code}` : 'WaveJam Web');
  showCustomStatus({ pill, icon, msg: message, sub, kind, tone, platform: 'Web' });
}

function hideBanner() {
  hideStatus();
}

function clearRestoringBootClasses() {
  document.documentElement.classList.remove('session-restoring', 'restoring-host', 'restoring-receiver');
}

function syncRoomCardPlacement(isHost) {
  const stageCol = $('stageCol');
  const sideCol = $('sideCol');
  const stageCard = $('stageCard');
  const vibesCard = $('vibesCard');
  const hostDeck = $('hostDeck');
  if (!stageCol || !sideCol || !stageCard || !vibesCard) return;

  if (isHost) {
    // Host: put Visualizer Stage on right column top and Vibes & Notes (chat) on left below Host Deck
    if (vibesCard.parentElement !== stageCol) {
      hostDeck ? hostDeck.after(vibesCard) : stageCol.appendChild(vibesCard);
    }
    if (stageCard.parentElement !== sideCol || sideCol.firstElementChild !== stageCard) {
      sideCol.prepend(stageCard);
    }
  } else {
    // Receiver: keep Visualizer Stage first on left/top and Vibes & Notes (chat) directly below it in the left column
    if (stageCard.parentElement !== stageCol) {
      hostDeck ? hostDeck.after(stageCard) : stageCol.appendChild(stageCard);
    }
    if (vibesCard.parentElement !== stageCol || stageCard.nextElementSibling !== vibesCard) {
      stageCard.after(vibesCard);
    }
  }
}

function syncRoleIdentityUI(isHost) {
  const badge = $('roleBadge');
  const hostPill = $('hostIdentityBadge');
  if (isHost) {
    badge.classList.add('hidden');
    hostPill.textContent = 'HOST';
    hostPill.classList.remove('hidden');
  } else {
    hostPill.classList.add('hidden');
    badge.textContent = 'RECEIVER';
    badge.className = 'badge stage-role-badge badge-outline';
  }
}

function primeRestoredRoomUI(session) {
  if (!session) return;
  const isRestoredHost = session.role === 'host';
  state.role = isRestoredHost ? 'host' : 'listener';
  $('lobbyView').classList.add('hidden');
  $('lobbyTopNav').classList.add('hidden');
  $('roomView').classList.remove('hidden');

  $('roomTitleDisplay').textContent = session.roomTitle || 'Jam Room';
  $('roomCodeDisplay').textContent = session.roomCode || '------';
  syncRoleIdentityUI(isRestoredHost);

  syncRoomCardPlacement(isRestoredHost);
  $('hostDeck').classList.toggle('hidden', !isRestoredHost);
  $('playerDeck').classList.toggle('hidden', isRestoredHost);
  $('receiverTransportRow').classList.toggle('hidden', isRestoredHost);
  $('hostBottomDock').classList.toggle('hidden', !isRestoredHost);
  $('receiverMiniDock').classList.toggle('hidden', isRestoredHost);

  $('unlockGate').classList.remove('hidden');
  $('playerControls').classList.add('hidden');
  $('syncStatusPill').textContent = 'Rejoining…';
  $('syncStatusPill').className = 'pill pill-amber';
  $('stageTimingReadout').textContent = 'REJOINING…';
  $('dockTitle').textContent = 'Ready to capture';
  $('dockSub').textContent = `Room ${session.roomCode} • Rejoining…`;
  $('receiverDockTitle').textContent = session.roomTitle || 'Jam Room';
  $('receiverDockSub').textContent = 'Rejoining room…';

  const url = new URL(location.href);
  if (session.roomCode && url.searchParams.get('room') !== session.roomCode) {
    url.searchParams.set('room', session.roomCode);
    history.replaceState(null, '', url.toString());
  }
  clearRestoringBootClasses();
}

function enterRoomUI() {
  clearRestoringBootClasses();
  closeQrScanner();
  $('disbandedModal').classList.add('hidden');
  $('closeRoomModal').classList.add('hidden');
  $('lobbyView').classList.add('hidden');
  $('lobbyTopNav').classList.add('hidden');
  $('roomView').classList.remove('hidden');
  setConnectionPill('connected', 'Connected');
  updateClockPill();

  const url = new URL(location.href);
  url.searchParams.set('room', state.room.code);
  if (!state.inRoomHistoryEntry) {
    history.pushState({ wavejamRoom: state.room.code }, '', url.toString());
    state.inRoomHistoryEntry = true;
  } else {
    history.replaceState({ wavejamRoom: state.room.code }, '', url.toString());
  }

  applyTheme(isMobile ? 'receiver' : 'host');
  syncRoomCardPlacement(state.role === 'host');

  if (state.role === 'host') {
    $('hostDeck').classList.remove('hidden');
    $('playerDeck').classList.toggle('hidden', !state.hostMonitorEnabled);
    $('receiverTransportRow').classList.add('hidden');
    $('hostBottomDock').classList.remove('hidden');
    $('receiverMiniDock').classList.add('hidden');
  } else {
    $('hostDeck').classList.add('hidden');
    $('playerDeck').classList.remove('hidden');
    $('receiverTransportRow').classList.remove('hidden');
    $('hostBottomDock').classList.add('hidden');
    $('receiverMiniDock').classList.remove('hidden');
  }

  playerEngine.setTargetLatency(state.room.targetLatencyMs || 480);
  $('roomLatencySlider').value = String(state.room.targetLatencyMs || 480);
  $('roomLatencyVal').textContent = `${state.room.targetLatencyMs || 480}ms`;
  state.autoSyncEnabled = state.room.autoSync !== false;
  syncAutoSyncUI();
  playerEngine.setAutoSync(state.autoSyncEnabled);

  // Restore saved trim & volume
  const savedTrim = Number(localStorage.getItem('wavejam_trim') || 0);
  if (Number.isFinite(savedTrim)) {
    $('trimSlider').value = String(savedTrim);
    $('trimVal').textContent = `${savedTrim > 0 ? '+' : ''}${savedTrim}ms`;
    playerEngine.setDeviceTrim(savedTrim);
  }

  const rawVol = localStorage.getItem('wavejam_volume');
  const savedVol = rawVol === null ? NaN : Number(rawVol);
  const vol = Number.isFinite(savedVol) && savedVol >= 0 ? Math.min(2.5, savedVol) : 1.4;
  $('volSlider').value = String(vol);
  $('volVal').textContent = `${Math.round(vol * 100)}%`;
  playerEngine.setVolume(vol);

  applyRoomMasterVolume(state.room.masterVolume ?? 1.0);

  if (playerEngine.enabled) {
    $('unlockGate').classList.add('hidden');
    $('playerControls').classList.remove('hidden');
  }
  syncPlayButtonUI();

  updateRoomStateUI();
  updateNowPlayingUI();
  fetchNetworkInfo();

  if (
    state.role === 'host' &&
    state.networkMode === 'online' &&
    isLocalLoopbackOrigin(location.origin) &&
    !state.onlineStatus?.publicUrl
  ) {
    startPublicOnlineTunnel();
  }

  if (state.role === 'host' && state.pendingQuickSource) {
    const q = state.pendingQuickSource;
    state.pendingQuickSource = null;
    if (q === 'synth') {
      startHostCapture('synth');
    } else if (q === 'system') {
      showBanner('Room ready! Click "Whole Device Audio" below to share JioSaavn / YT Music / PC speakers.', 'info');
    } else if (q === 'tab') {
      showBanner('Room ready! Click "Browser Tab (Echo-Free)" below and pick your music tab.', 'info');
    } else if (q === 'file') {
      showBanner('Room ready! Click "Local Song / Playlist" below to pick audio files.', 'info');
    } else if (q === 'mic') {
      $('extraSourceRow').classList.remove('hidden');
      showBanner('Room ready! Click "Capture Mic / Line-In" below to start.', 'info');
    }
  }
}

function leaveRoomCleanup({ targetTab = null } = {}) {
  clearRestoringBootClasses();
  p2pClockSync.reset();
  rtcPeer.closeAll();
  rtcPeer.setSession({ role: null, myId: null, isOnlineMode: false });
  p2pActive = false;
  playerEngine.setClockSync(clockSync);
  playerEngine.setP2pTransport(false);
  captureEngine.stop(null, { silentCallback: true });
  playerEngine.disable();
  state.role = null;
  state.room = null;
  state.hostMonitorEnabled = false;
  state.inRoomHistoryEntry = false;
  applyLocalSpatialMode('stereo', { notify: false });
  clearTimeout(deckCloseTimer);
  $('closeRoomModal').classList.add('hidden');
  $('qrModal').classList.add('hidden');
  $('hostMonitorToggle').checked = false;
  $('dockMonitorBtn').classList.remove('is-active');
  $('hostTuneToggleBtn').classList.remove('is-active');
  $('playerDeck').classList.remove('deck-animate-in', 'deck-animate-out');
  applyRoomMasterVolume(1.0);
  updateHostCaptureUI(false);

  $('roomView').classList.add('hidden');
  $('hostIdentityBadge').classList.add('hidden');
  $('lobbyView').classList.remove('hidden');
  $('lobbyTopNav').classList.remove('hidden');
  $('unlockGate').classList.remove('hidden');
  $('playerControls').classList.add('hidden');
  $('receiverTransportRow').classList.add('hidden');
  $('hostBottomDock').classList.add('hidden');
  $('receiverMiniDock').classList.remove('is-visible');
  $('receiverMiniDock').classList.add('hidden');
  visualizer.setMiniActive(false);
  $('stageTimingReadout').textContent = 'WAITING | 120ms';
  $('clockPill').classList.add('hidden');
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    setConnectionPill('hidden', '');
  } else {
    setConnectionPill('disconnected', 'Reconnecting…');
  }
  applyTheme(isMobile ? 'receiver' : 'host');
  syncRoomCardPlacement(false);
  closeQrScanner();
  clearTimeout(vibeBadgeTimer);
  $('vibeLastBadge').classList.add('hidden');
  $('chatEmojiStrip').classList.add('hidden');
  $('chatEmojiToggle').classList.remove('active');
  $('chatEmojiToggle').setAttribute('aria-expanded', 'false');
  $('globalReactionOverlay').innerHTML = '';
  setLobbyTab(targetTab || (isMobile ? 'join' : 'home'));
  syncPlayButtonUI();
  $('chatLog').innerHTML = '<div class="chat-empty">Say hello to everyone in the jam!</div>';

  const url = new URL(location.href);
  url.searchParams.delete('room');
  history.replaceState(null, '', url.toString());
}

function syncAutoSyncUI() {
  const on = Boolean(state.autoSyncEnabled);
  const hostToggle = $('hostAutoSyncToggle');
  if (hostToggle) hostToggle.checked = on;
  const rxBtn = $('autoSyncToggleBtn');
  if (rxBtn) {
    rxBtn.textContent = on ? 'ON' : 'OFF';
    rxBtn.className = `btn btn-xs ${on ? 'btn-secondary' : 'btn-ghost'}`;
  }
  const meta = $('autoSyncMeta');
  if (meta) {
    const resyncs = playerEngine.resyncCount || 0;
    meta.textContent = on ? (resyncs > 0 ? `Live 1s • ${resyncs}x fixed` : 'Live 1s') : 'Manual';
  }
}

function updateRoomStateUI() {
  if (!state.room) return;
  $('roomTitleDisplay').textContent = state.room.title;
  $('roomCodeDisplay').textContent = state.room.code;

  const isHost = state.room.hostId === state.clientId;
  state.role = isHost ? 'host' : 'listener';
  applyTheme(isMobile ? 'receiver' : 'host');
  syncRoomCardPlacement(isHost);
  const members = state.room.members || [];
  syncRoleIdentityUI(isHost);
  $('hostDeck').classList.toggle('hidden', !isHost);
  $('playerDeck').classList.toggle('hidden', isHost && !state.hostMonitorEnabled);
  $('receiverTransportRow').classList.toggle('hidden', isHost);
  $('hostBottomDock').classList.toggle('hidden', !isHost);
  updateReceiverMiniDockVisibility();
  if (isHost && !state.hostMonitorEnabled && playerEngine.enabled) {
    playerEngine.disable();
  }

  $('memberCountPill').textContent = `${members.length} online`;

  const roster = $('rosterList');
  roster.innerHTML = '';
  for (const m of members) {
    const li = document.createElement('li');
    const isMemberHost = m.role === 'host';
    const isSynced = m.stats?.status === 'synced';
    const spMode = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
    const spTag =
      spMode === 'left'
        ? '<span class="squad-spatial-tag is-left">L</span>'
        : spMode === 'right'
          ? '<span class="squad-spatial-tag is-right">R</span>'
          : spMode === 'sub'
            ? '<span class="squad-spatial-tag is-sub">SUB</span>'
            : '';
    li.className = `squad-bubble ${isMemberHost ? 'is-host' : ''} ${isSynced ? 'is-synced' : ''}`;

    const isSelf = m.id === state.clientId;
    const initials = (m.name || 'J')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join('') || 'J';

    let metaStr = isMemberHost ? 'HOST' : (m.stats?.status || 'waiting');
    if (!isMemberHost && m.stats?.syncErrorMs !== null && m.stats?.syncErrorMs !== undefined) {
      metaStr = `±${Math.abs(m.stats.syncErrorMs).toFixed(1)}ms`;
    }
    if (!isMemberHost && m.stats?.trimMs) {
      metaStr += ` • ${m.stats.trimMs > 0 ? '+' : ''}${m.stats.trimMs}ms`;
    }

    li.innerHTML = `
      <div class="squad-avatar-wrap">
        <div class="squad-avatar">${escapeHtml(initials)}</div>
        ${(isMemberHost || isSynced) ? '<span class="squad-check" title="Synced">✓</span>' : ''}
        ${spTag}
      </div>
      <div class="squad-name">${escapeHtml(m.name)}${isSelf ? ' •' : ''}</div>
      <div class="squad-meta">${escapeHtml(metaStr)}</div>
    `;
    roster.appendChild(li);
  }

  const myMember = members.find((m) => m.id === state.clientId);
  if (myMember) {
    applyLocalSpatialMode(normalizeSpatialMode(myMember.spatialMode || myMember.stats?.spatialMode), { notify: false });
  }
  renderHostSpatialDeck(isHost, members);
}

function updateNowPlayingUI() {
  const cfg = state.room?.streamConfig;
  const active = Boolean(cfg?.active);
  const captureMuted = state.role === 'host' && captureEngine.isCapturing && captureEngine.captureMuted;
  const profile = getStreamProfile(cfg?.codec);
  const effectiveLabel = profile ? profile.label : 'ADPCM 398k';

  $('livePulse').classList.toggle('spinning', active && !captureMuted);
  const artworkEl = document.querySelector('#livePulse .scallop-artwork');
  if (artworkEl) {
    const safeArt = active && typeof cfg?.artworkData === 'string' && cfg.artworkData.startsWith('data:image/')
      ? cfg.artworkData
      : '';
    if (safeArt) {
      artworkEl.style.backgroundImage = `url("${safeArt}")`;
      artworkEl.style.backgroundSize = 'cover';
      artworkEl.style.backgroundPosition = 'center';
    } else {
      artworkEl.style.backgroundImage = '';
    }
  }
  $('streamStatusLabel').textContent = active
    ? `${effectiveLabel} • ${cfg.sourceType?.toUpperCase() || 'LIVE'}${captureMuted ? ' • MUTED' : ''}`
    : 'Waiting for host stream';
  $('nowPlayingTitle').textContent = active
    ? (cfg.nowPlaying || 'LIVE DEVICE AUDIO').toUpperCase()
    : 'NO AUDIO CAPTURING YET';
  if (!active) {
    $('stageTimingReadout').textContent = `WAITING | ${state.room?.targetLatencyMs || 120}ms`;
  } else if (captureMuted) {
    $('stageTimingReadout').textContent = `MUTED | ${state.room?.targetLatencyMs || 120}ms`;
  } else if (state.role === 'host' && (!state.hostMonitorEnabled || playerEngine.latestStats?.status === 'waiting')) {
    $('stageTimingReadout').textContent = `LIVE | ${state.room?.targetLatencyMs || 120}ms`;
  }

  // Sync Arvo Host Floating Dock & Receiver Floating Mini Dock metadata
  $('dockTitle').textContent = active ? (cfg.nowPlaying || 'Live Device Audio') : 'Ready to capture';
  $('dockSub').textContent = state.room
    ? `Room ${state.room.code} • ${active ? (captureMuted ? 'Broadcast muted (screen shared)' : (state.autoAdaptMode ? 'Auto-adaptive stream' : 'Streaming live')) : 'Pick a source card above'}`
    : 'Not in room';
  $('dockTiming').textContent = `${state.room?.targetLatencyMs || 120}ms`;
  $('dockCodecTag').textContent = effectiveLabel;

  $('receiverDockTitle').textContent = active ? (cfg.nowPlaying || 'Live Device Audio') : 'Waiting for host stream';
  $('receiverDockDisc').classList.toggle('spinning', active && !captureMuted && !playerEngine.muted);
  if (!playerEngine.enabled) {
    $('receiverDockSub').textContent = active ? 'Tap ▶ to start synced audio' : 'Tap ▶ to unlock audio';
  } else if (playerEngine.muted) {
    $('receiverDockSub').textContent = 'Speaker muted • Tap ▶ to resume';
  } else if (!active) {
    $('receiverDockSub').textContent = 'Waiting for host audio';
  } else if (captureMuted) {
    $('receiverDockSub').textContent = 'Host paused audio';
  }
}

function updateHostCaptureUI(active, sourceType = 'none') {
  const paused = active && captureEngine.captureMuted;
  $('activeHostBar').classList.toggle('hidden', !active);
  $('captureGuideBox').classList.toggle('hidden', active);
  $('fileControlsBox').classList.toggle('hidden', !(active && sourceType === 'file'));
  $('hostSourcePill').textContent = !active ? 'Idle' : (paused ? `Muted (${sourceType})` : `Live (${sourceType})`);
  $('hostSourcePill').className = `pill ${!active ? 'pill-muted' : (paused ? 'pill-amber' : 'pill-green')}`;

  $('captureSystemBtn').classList.toggle('active', active && sourceType === 'system');
  $('captureTabBtn').classList.toggle('active', active && sourceType === 'tab');
  $('captureSynthBtn').classList.toggle('active', active && (sourceType === 'synth' || sourceType === 'mic'));

  document.querySelectorAll('.arvo-tile').forEach((tile) => {
    const isThisActive = tile.classList.contains('active');
    tile.classList.toggle('is-capture-paused', Boolean(isThisActive && paused));
    const badge = tile.querySelector('.arvo-tile-pause span');
    if (badge) {
      badge.textContent = isThisActive && paused ? '▶' : '❚❚';
    }
  });

  const dockSvgs = {
    system: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
    tab: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>',
    file: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
    synth: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="20" y1="21" x2="20" y2="16"/></svg>',
    mic: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>',
  };
  $('dockThumbIcon').innerHTML = active ? (dockSvgs[sourceType] || dockSvgs.file) : dockSvgs.file;
  const dockBtn = $('dockActionBtn');
  dockBtn.textContent = active ? (paused ? '▶' : '❚❚') : '▶';
  dockBtn.classList.toggle('is-capture-paused', paused);
  dockBtn.title = active
    ? (paused ? 'Resume Broadcast Audio' : 'Mute / Pause Broadcast Audio (keeps screen sharing)')
    : 'Start Whole Device Audio';
  if (!active) {
    $('dockMeterBar').style.width = '0%';
  }
  updateNowPlayingUI();
}

function updatePlayerTelemetry(stats) {
  if (!playerEngine.enabled) return;

  const absErr = Math.abs(stats.syncErrorMs || 0);
  const bufMs = Math.round(stats.bufferedMs || 0);
  const extraBuf = Math.round(stats.adaptiveBufferMs || 0);
  const targetMs = (state.room?.targetLatencyMs || 120) + extraBuf;
  $('telSyncErr').textContent = `±${absErr.toFixed(1)}ms`;
  $('telBuffer').textContent = extraBuf > 0 ? `${bufMs}ms (+${extraBuf})` : `${bufMs}ms`;
  $('telEngine').textContent = stats.engineMode || '--';
  syncAutoSyncUI();
  const statusStr = stats.status || 'waiting';
  $('stageTimingReadout').textContent = `${statusStr === 'synced' ? 'SYNC' : statusStr.toUpperCase()} ±${absErr.toFixed(1)}ms | ${bufMs}ms`;

  // Update Screen 3 circular progress ring & orbiting dot
  const circum = 2 * Math.PI * 130; // ~816.8
  const fillRatio = Math.max(0.08, Math.min(1, bufMs / Math.max(80, targetMs)));
  $('syncArcRing').setAttribute('stroke-dasharray', `${(circum * fillRatio).toFixed(1)} ${circum.toFixed(1)}`);
  const angleRad = -Math.PI / 2 + fillRatio * Math.PI * 2;
  $('orbitDot').setAttribute('cx', (140 + 130 * Math.cos(angleRad)).toFixed(1));
  $('orbitDot').setAttribute('cy', (140 + 130 * Math.sin(angleRad)).toFixed(1));

  const pill = $('syncStatusPill');
  if (stats.status === 'synced') {
    pill.textContent = `Locked ±${absErr.toFixed(1)}ms`;
    pill.className = 'pill pill-green';
    if (window.__wjLastSyncState !== 'synced') {
      showStatus('synced');
    }
  } else if (stats.status === 'syncing') {
    pill.textContent = 'Syncing…';
    pill.className = 'pill pill-amber';
  } else if (stats.status === 'buffering') {
    pill.textContent = 'Buffering…';
    pill.className = 'pill pill-amber';
  } else {
    pill.textContent = 'Waiting for stream';
    pill.className = 'pill pill-muted';
  }

  window.__wjLastSyncState = stats.status;
  if (state.role !== 'host') {
    if (playerEngine.muted) {
      $('receiverDockSub').textContent = 'Speaker muted • Tap ▶ to resume';
    } else if (stats.status === 'synced') {
      $('receiverDockSub').textContent = `Synced ±${absErr.toFixed(1)}ms • ${bufMs}ms`;
    } else if (stats.status === 'syncing') {
      $('receiverDockSub').textContent = 'Syncing stream…';
    } else if (stats.status === 'buffering') {
      $('receiverDockSub').textContent = 'Buffering audio…';
    } else {
      $('receiverDockSub').textContent = state.room?.streamConfig?.active ? 'Connecting audio…' : 'Waiting for host stream';
    }
  }

  maybePushUrgentCushionStats(extraBuf);
}

let lastUrgentStatsPushAt = 0;
let lastSentCushionMs = 0;

function maybePushUrgentCushionStats(cushionMs) {
  if (!state.room || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.role !== 'listener' && !state.hostMonitorEnabled) return;
  if (!playerEngine.enabled) return;
  const rounded = Math.max(0, Math.round(cushionMs || 0));
  if (Math.abs(rounded - lastSentCushionMs) < 10) return;
  const now = Date.now();
  if (now - lastUrgentStatsPushAt < 600) return;
  lastUrgentStatsPushAt = now;
  lastSentCushionMs = rounded;
  const s = playerEngine.latestStats;
  sendJson({
    type: 'client:stats',
    rttMs: getDisplayedRttMs(),
    syncErrorMs: s.syncErrorMs,
    bufferMs: s.bufferedMs,
    trimMs: playerEngine.deviceTrimMs,
    cushionMs: rounded,
    p2pActive,
    status: s.status,
  });
}

// Report listener stats every 1s when Auto Sync is ON (2s when OFF) to update host roster in real time
let lastStatsIntervalSentAt = 0;
setInterval(() => {
  if (!state.room || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  const cadenceMs = state.autoSyncEnabled ? 950 : 1950;
  if (now - lastStatsIntervalSentAt < cadenceMs) return;
  lastStatsIntervalSentAt = now;
  if (state.role === 'listener' || state.hostMonitorEnabled) {
    const s = playerEngine.latestStats;
    if (
      state.role === 'listener' &&
      state.networkMode === 'online' &&
      p2pActive &&
      state.room?.streamConfig?.active &&
      (!rtcPeer.isListenerP2pHealthy(1400) || (s.status === 'buffering' && !rtcPeer.hasRecentBinaryRx(950)))
    ) {
      p2pActive = false;
      p2pSuppressedUntilWallMs = Date.now() + 25000;
      p2pClockSync.reset();
      playerEngine.setClockSync(clockSync);
      playerEngine.setP2pTransport(false);
      sendJson({ type: 'rtc:state', p2p: false });
      updateClockPill();
    }
    const cushionMs = playerEngine.enabled ? Math.round(s.adaptiveBufferMs || 0) : 0;
    lastSentCushionMs = cushionMs;
    sendJson({
      type: 'client:stats',
      rttMs: getDisplayedRttMs(),
      syncErrorMs: playerEngine.enabled ? s.syncErrorMs : null,
      bufferMs: playerEngine.enabled ? s.bufferedMs : null,
      trimMs: playerEngine.deviceTrimMs,
      cushionMs,
      p2pActive,
      autoSync: state.autoSyncEnabled,
      resyncCount: playerEngine.resyncCount || 0,
      status: playerEngine.enabled ? s.status : 'awaiting-tap',
    });
  } else if (state.role === 'host') {
    sendJson({
      type: 'client:stats',
      rttMs: getDisplayedRttMs(),
      p2pActive,
      autoSync: state.autoSyncEnabled,
      status: captureEngine.isCapturing ? 'broadcasting' : 'ready',
    });
  }
}, 1000);

function resolveInitialCodecChoice(selection) {
  state.autoAdaptMode = selection === 'auto';
  if (selection !== 'auto') {
    return selection;
  }
  const rtt = clockSync.rttMs || 0;
  if (rtt >= 220) return 'adpcm-low';
  if (state.networkMode === 'online' || rtt >= 110) return 'adpcm-eco';
  return 'adpcm';
}

function broadcastCurrentStreamConfig(reason = '') {
  if (!captureEngine.isCapturing) return;
  const meta = captureEngine.getEffectiveStreamMeta();
  if (state.room) {
    state.room.streamConfig = {
      ...(state.room.streamConfig || {}),
      active: true,
      generation: meta.generation,
      codec: meta.codec,
      sampleRate: meta.sampleRate,
      channels: meta.channels,
      sourceType: meta.sourceType,
      nowPlaying: meta.nowPlaying,
    };
  }
  const activeTarget = state.room?.targetLatencyMs ?? Number($('roomLatencySlider').value);
  const cfgMsg = {
    type: 'host:stream-config',
    generation: meta.generation,
    codec: meta.codec,
    sampleRate: meta.sampleRate,
    channels: meta.channels,
    sourceType: meta.sourceType,
    nowPlaying: meta.nowPlaying,
    targetLatencyMs: activeTarget,
  };
  if (reason) cfgMsg.reason = reason;
  sendJson(cfgMsg);
  updateNowPlayingUI();
}

function maybeAdaptStreamQuality(quality, suggestedCodec) {
  if (!state.autoAdaptMode || !captureEngine.isCapturing) return;
  const now = Date.now();
  const ladder = ADAPTIVE_PROFILE_LADDER;
  const currentIdx = ladder.indexOf(captureEngine.codec);
  const idx = currentIdx >= 0 ? currentIdx : 0;

  if (quality === 'poor' || quality === 'moderate') {
    state.lastPoorNetworkAt = now;
    if (now - state.lastAdaptAt < 10000) return;

    // Step down smoothly one profile notch at a time instead of jumping abruptly to 16kHz mono
    const nextIdx = Math.min(ladder.length - 1, idx + 1);
    if (nextIdx > idx) {
      if (ladder[nextIdx] === 'adpcm-ultra' && quality !== 'poor') return;
      state.lastAdaptAt = now;
      const targetProfile = ladder[nextIdx];
      const meta = captureEngine.setCodec(targetProfile);
      broadcastCurrentStreamConfig('adapt');
      showStatus('qualityAdapted', {
        pill: `Auto: ${meta.label}`,
        msg: `Adapted stream to ${meta.label}`,
        sub: 'Slow connection detected — keeping audio smooth',
      });
    }
  } else if (quality === 'good' && idx > 0) {
    if (now - state.lastPoorNetworkAt > 45000 && now - state.lastAdaptAt > 30000) {
      state.lastAdaptAt = now;
      const targetProfile = ladder[idx - 1];
      const meta = captureEngine.setCodec(targetProfile);
      broadcastCurrentStreamConfig('adapt');
    }
  }
}

// Host Capture Starters
async function startHostCapture(kind, extraArg = null) {
  hideBanner();
  try {
    let info;
    const chosen = $('hostLiveCodec').value;
    const effectiveCodec = resolveInitialCodecChoice(chosen);
    captureEngine.setCodec(effectiveCodec);

    if (kind === 'system') {
      info = await captureEngine.startSystemAudio({ suppressLocal: false });
      await setHostMonitor(false);
    } else if (kind === 'tab') {
      info = await captureEngine.startSystemAudio({ suppressLocal: true });
      await setHostMonitor(true);
    } else if (kind === 'file') {
      info = await captureEngine.startLocalFile(extraArg);
      await setHostMonitor(true);
    } else if (kind === 'mic') {
      info = await captureEngine.startMicOrLineIn();
      await setHostMonitor(false);
    } else if (kind === 'synth') {
      info = await captureEngine.startDemoSynth();
      await setHostMonitor(true);
    }

    const meta = captureEngine.getEffectiveStreamMeta();
    broadcastCurrentStreamConfig();
    updateHostCaptureUI(true, info.sourceType);
    if (kind === 'mic') {
      showStatus('micOn');
    } else if (kind === 'file') {
      const trackLabel = info?.nowPlaying || meta.nowPlaying || 'Audio Track';
      showStatus('trackChanged', {
        pill: trackLabel,
        msg: trackLabel,
        sub: 'Now playing',
      });
    } else {
      showStatus('started');
    }
    if (!state.hostMonitorEnabled) {
      visualizer.setAnalyser(captureEngine.getAnalyserNode());
    }
  } catch (err) {
    if (err.name === 'NotAllowedError') {
      showBanner('Screen/audio permission was cancelled.', 'info');
    } else {
      showBanner(err.message || 'Failed to start audio capture.');
    }
  }
}

let deckCloseTimer = null;
let lastNonZeroMasterVol = 1.0;

function applyRoomMasterVolume(val) {
  const clamped = Math.max(0, Math.min(2.0, Number.isFinite(Number(val)) ? Number(val) : 1.0));
  if (clamped > 0) lastNonZeroMasterVol = clamped;
  if (state.role !== 'host' && prevMasterVol > 0 && clamped === 0) {
    showStatus('hostMuted');
  }
  prevMasterVol = clamped;
  playerEngine.setMasterVolume(clamped);

  const pct = Math.round(clamped * 100);
  $('hostMasterVolSlider').value = String(clamped);
  $('hostMasterVolVal').textContent = `${pct}%`;
  $('dockMasterVolSlider').value = String(clamped);
  $('dockMasterVolVal').textContent = `${pct}%`;
  $('hostMasterMuteBtn').textContent = clamped === 0 ? 'Unmute All' : 'Mute All';

  const notice = $('masterVolNotice');
  if (pct === 100) {
    notice.classList.add('hidden');
  } else {
    notice.classList.remove('hidden');
    notice.textContent = clamped === 0 ? 'Muted by Host' : `Host Master ${pct}%`;
    notice.classList.toggle('is-muted', clamped === 0);
  }
}

async function setHostMonitor(enabled, { scroll = false } = {}) {
  state.hostMonitorEnabled = enabled;
  $('hostMonitorToggle').checked = enabled;
  $('dockMonitorBtn').classList.toggle('is-active', enabled);
  $('hostTuneToggleBtn').classList.toggle('is-active', enabled);

  const deck = $('playerDeck');
  clearTimeout(deckCloseTimer);

  if (enabled) {
    deck.classList.remove('hidden', 'deck-animate-out', 'deck-animate-in');
    void deck.offsetWidth;
    deck.classList.add('deck-animate-in');
    await unlockPlayerAudio();
    if (scroll) {
      deck.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } else {
    await playerEngine.disable();
    if (captureEngine.isCapturing) {
      visualizer.setAnalyser(captureEngine.getAnalyserNode());
    }
    if (!deck.classList.contains('hidden')) {
      deck.classList.remove('deck-animate-in');
      deck.classList.add('deck-animate-out');
      deckCloseTimer = setTimeout(() => {
        if (!state.hostMonitorEnabled && state.role === 'host') {
          deck.classList.add('hidden');
          deck.classList.remove('deck-animate-out');
        }
      }, 210);
    }
  }
}

async function unlockPlayerAudio() {
  await playerEngine.enable();
  playerEngine.setTargetLatency(state.room?.targetLatencyMs || 120);
  playerEngine.updateMediaSession(state.room?.streamConfig?.nowPlaying, state.room?.title, state.room?.streamConfig?.artworkData);
  visualizer.setAnalyser(playerEngine.getAnalyserNode());
  $('unlockGate').classList.add('hidden');
  $('playerControls').classList.remove('hidden');
  syncPlayButtonUI();
}

function syncSpeakerButton(btn) {
  if (!btn) return;
  btn.innerHTML = playerEngine.muted ? SPEAKER_MUTED_SVG : SPEAKER_ON_SVG;
  btn.classList.toggle('is-muted', playerEngine.muted);
  btn.setAttribute('aria-pressed', String(playerEngine.muted));
  btn.title = playerEngine.muted ? 'Unmute Speaker' : 'Mute Speaker';
}

let miniDockRafPending = false;
let miniDockHideTimer = null;

function updateReceiverMiniDockVisibility() {
  const dock = $('receiverMiniDock');
  if (!dock) return;

  if (!state.room || state.role === 'host') {
    clearTimeout(miniDockHideTimer);
    dock.classList.remove('is-visible');
    dock.classList.add('hidden');
    visualizer.setMiniActive(false);
    return;
  }

  dock.classList.remove('hidden');
  const stageEl = $('scallopStage');
  const rect = stageEl?.getBoundingClientRect();
  const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
  // Reveal smoothly once the main circular spectrum hero has scrolled toward/past the top edge
  const shouldShow = Boolean(rect && rect.height > 0 && scrollY > 40 && rect.bottom <= 116);

  if (shouldShow) {
    clearTimeout(miniDockHideTimer);
    visualizer.setMiniActive(true);
    dock.classList.add('is-visible');
  } else if (dock.classList.contains('is-visible')) {
    dock.classList.remove('is-visible');
    clearTimeout(miniDockHideTimer);
    miniDockHideTimer = setTimeout(() => {
      if (!dock.classList.contains('is-visible')) {
        visualizer.setMiniActive(false);
      }
    }, 380);
  }
}

function scheduleMiniDockSync() {
  if (miniDockRafPending || !state.room || state.role === 'host') return;
  miniDockRafPending = true;
  requestAnimationFrame(() => {
    miniDockRafPending = false;
    updateReceiverMiniDockVisibility();
  });
}

function syncPlayButtonUI() {
  const isPlaying = playerEngine.enabled && !playerEngine.muted;
  const glyph = isPlaying ? '❚❚' : '▶';
  $('heroPlayGlyph').textContent = glyph;
  $('receiverDockPlayGlyph').textContent = glyph;
  $('receiverDockDisc').classList.toggle('spinning', Boolean(state.room?.streamConfig?.active) && isPlaying);
  $('muteBtn').textContent = playerEngine.muted ? 'Unmute' : 'Mute';

  syncSpeakerButton($('heroMuteShortcut'));
  syncSpeakerButton($('receiverDockMuteBtn'));

  if (!playerEngine.enabled) {
    $('receiverDockSub').textContent = state.room?.streamConfig?.active
      ? 'Tap ▶ to start synced audio'
      : 'Tap ▶ to unlock audio';
  } else if (playerEngine.muted) {
    $('receiverDockSub').textContent = 'Speaker muted • Tap ▶ to resume';
  } else {
    $('receiverDockSub').textContent = state.room?.streamConfig?.active
      ? 'Synced stream live'
      : 'Waiting for host stream';
  }
}

function toggleHostCaptureMute() {
  if (!captureEngine.isCapturing) return;
  const muted = captureEngine.toggleCaptureMuted();
  updateHostCaptureUI(true, captureEngine.sourceType);
  showStatus(muted ? 'micOff' : 'micUnmuted');
}

// Local File Playlist UI
function updateFileTransportUI(info) {
  if (!info) return;
  $('filePlayPauseBtn').textContent = info.playing ? 'Pause' : 'Play';
  const slider = $('fileSeekSlider');
  if (info.duration > 0) {
    slider.max = String(info.duration);
    slider.value = String(info.currentTime || 0);
  }
  $('fileTimeLabel').textContent = `${fmtTime(info.currentTime)} / ${fmtTime(info.duration)}`;
  if (info.ended && state.playlist.length > 1) {
    playPlaylistIndex((state.playlistIndex + 1) % state.playlist.length);
  }
}

function renderPlaylistChips() {
  const wrap = $('playlistQueue');
  wrap.innerHTML = '';
  state.playlist.forEach((file, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `playlist-chip ${idx === state.playlistIndex ? 'active' : ''}`;
    btn.textContent = file.name.replace(/\.[^.]+$/, '');
    btn.addEventListener('click', () => playPlaylistIndex(idx));
    wrap.appendChild(btn);
  });
}

function playPlaylistIndex(idx) {
  if (!state.playlist[idx]) return;
  state.playlistIndex = idx;
  renderPlaylistChips();
  startHostCapture('file', state.playlist[idx]);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

async function detectPreferredApkArch() {
  const ua = navigator.userAgent || '';
  if (!/android/i.test(ua)) return null;
  try {
    if (navigator.userAgentData?.getHighEntropyValues) {
      const hints = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness']);
      if (hints?.architecture === 'arm') {
        if (hints.bitness === '64') return 'arm64';
        if (hints.bitness === '32') return 'armv7';
      }
    }
  } catch {
    // ignore browser hint restrictions
  }
  if (/arm64|aarch64|arm64-v8a/i.test(ua)) return 'arm64';
  if (/armv7|armeabi/i.test(ua)) return 'armv7';
  return null;
}

async function fetchAppReleaseInfo() {
  try {
    const [res, prefArch] = await Promise.all([
      fetch(`${getServerBase()}/api/app/latest`),
      detectPreferredApkArch(),
    ]);
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.ok) return;
    const verLabel = data.versionName ? `v${data.versionName}` : 'Latest';
    const homeVer = $('homeAppVersionBadge');
    const joinVer = $('joinAppVersionBadge');
    const sizeMeta = $('homeAppSizeMeta');
    const notesEl = $('homeAppNotes');
    const homeBtn = $('homeDownloadApkBtn');
    const heroBtn = $('homeDownloadHeroBtn');
    const joinBtn = $('joinDownloadApkBtn');

    if (homeVer) homeVer.textContent = `${verLabel} • Latest`;
    if (joinVer) joinVer.textContent = verLabel;

    let href = data.versionedDownloadPath || data.downloadPath || '/download/waveJam.apk';
    let displayBytes = Number(data.sizeBytes);
    if (prefArch === 'arm64' && data.arm64DownloadPath) {
      href = data.arm64DownloadPath;
      if (Number(data.arm64SizeBytes) > 0) displayBytes = Number(data.arm64SizeBytes);
    } else if (prefArch === 'armv7' && data.armv7DownloadPath) {
      href = data.armv7DownloadPath;
      if (Number(data.armv7SizeBytes) > 0) displayBytes = Number(data.armv7SizeBytes);
    }

    if (sizeMeta && Number.isFinite(displayBytes) && displayBytes > 0) {
      const mb = (displayBytes / (1024 * 1024)).toFixed(1);
      sizeMeta.textContent = `APK • ${mb} MB`;
    }
    if (notesEl && data.notes) {
      notesEl.textContent = `Latest release notes: ${String(data.notes)}`;
    }
    if (homeBtn) homeBtn.setAttribute('href', href);
    if (heroBtn) heroBtn.setAttribute('href', href);
    if (joinBtn) joinBtn.setAttribute('href', href);
  } catch {
    // keep default download fallback cleanly
  }
}

document.querySelectorAll('.app-dl-btn, .app-dl-primary').forEach((link) => {
  link.addEventListener('click', (e) => {
    if (link.dataset.dlBusy === '1') {
      e.preventDefault();
      return;
    }
    link.dataset.dlBusy = '1';
    const labelSpan = link.querySelector('span');
    const prevText = labelSpan ? labelSpan.textContent : '';
    if (labelSpan) labelSpan.textContent = 'Starting download…';
    showBanner('Starting WaveJam APK download… Check your browser downloads bar.', 'info');
    setTimeout(() => {
      link.dataset.dlBusy = '0';
      if (labelSpan && prevText) labelSpan.textContent = prevText;
    }, 2800);
  });
});

// QR, Network Discovery & Two-Option Mode (Same Wi-Fi vs Online Anywhere)
async function fetchOnlineStatus() {
  try {
    const res = await fetch(`${getServerBase()}/api/online-status`);
    if (!res.ok) return;
    state.onlineStatus = await res.json();
    updateOnlineUI();
  } catch {
    // ignore
  }
}

function updateOnlineUI() {
  const st = state.onlineStatus;
  const externalHost = isPublicInternetUrl(getServerBase());
  const activePub = st?.effectivePublicUrl || (externalHost ? getServerBase() : '');
  const hasTunnel = Boolean(st?.publicUrl);

  const statusPill = $('onlineStatusPill');
  if (hasTunnel || externalHost) {
    statusPill.textContent = hasTunnel ? 'Public Link Active' : 'Online Ready';
    statusPill.className = 'pill pill-green';
    $('onlineHintText').textContent = activePub
      ? `Works on 4G/5G Mobile Data: ${activePub}`
      : 'Works across 4G/5G mobile data & any network.';
  } else {
    statusPill.textContent = 'Auto-starts when launched';
    statusPill.className = 'pill pill-muted';
    $('onlineHintText').textContent =
      'Automatically creates a shareable 4G/5G public link when you launch your room. (Use the Android app for offline Hotspot mode.)';
  }
}

function updateHostGuides() {
  $('hostGuideBadge').textContent = 'Online Anywhere (4G/5G)';
  $('hostGuideTitle').innerHTML = '<strong>Online</strong> broadcast setup';
  $('hostGuideList').innerHTML = `
    <li><strong>Works Everywhere:</strong> Listeners can join on 4G/5G mobile data or any Wi-Fi network around you.</li>
    <li><strong>Online Buffer &amp; Bitrate:</strong> Uses <code>Smart Auto</code> (206k→77k) and <code>480ms</code> buffer to absorb internet &amp; mobile ping cleanly.</li>
    <li><strong>Public Invite Link &amp; Offline App:</strong> Click <em>QR</em> inside your room to share the invite link; use the Android app for offline Hotspot jams without internet.</li>
  `;
  $('roomGuideTitle').textContent = 'Online Broadcast Setup (4G / 5G / Remote):';
  $('roomGuideList').innerHTML = `
    <li>Click <b>Whole Device Audio</b> or <b>Browser Tab (Echo-Free)</b> above to share audio.</li>
    <li>Open <b>QR</b> (bottom bar or header) to share the live invite link or QR code.</li>
    <li>If remote phones report >200ms ping, adjust <b>Room Buffer</b> around <b>480ms–700ms</b> below.</li>
  `;
  $('roomGuideTip').innerHTML =
    'Online tip: Use <b>Browser Tab (Echo-Free)</b> or headphones if any listener is physically in the same room with you.';
}

function setNetworkMode(_mode = 'online', { applyPresets = true } = {}) {
  state.networkMode = 'online';

  $('onlineSetupBox').classList.remove('hidden');
  updateHostGuides();

  if (applyPresets) {
    const codec = 'auto';
    const lat = '480';
    $('hostInitCodec').value = codec;
    $('hostLiveCodec').value = codec;
    $('hostInitLatency').value = lat;
    document.querySelectorAll('.preset-codec-pill').forEach((b) => {
      b.classList.toggle('active', b.dataset.codec === codec);
    });
    document.querySelectorAll('.preset-lat-pill').forEach((b) => {
      b.classList.toggle('active', b.dataset.latency === lat);
    });
  }

  fetchOnlineStatus();
  updateOnlineUI();
  populateLanSelect();
}

async function startPublicOnlineTunnel() {
  $('onlineStatusPill').textContent = 'Creating public link…';
  $('onlineStatusPill').className = 'pill pill-amber';
  hideBanner();

  try {
    const res = await fetch(`${getServerBase()}/api/tunnel/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'auto' }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Unable to start public link.');
    }
    state.onlineStatus = data;
    await fetchNetworkInfo();
    if (data.publicUrl && Array.from($('lanSelect').options).some((o) => o.value === data.publicUrl)) {
      $('lanSelect').value = data.publicUrl;
      updateQrUrl();
    }
    if (state.room) {
      showBanner(`Online link ready (${data.publicUrl}) — anyone on 4G/5G can join.`, 'info');
    }
  } catch (err) {
    showBanner(`${err.message} (Tip: Deploy on Render for permanent Online Anywhere links.)`);
  } finally {
    updateOnlineUI();
  }
}

async function stopPublicOnlineTunnel() {
  try {
    const res = await fetch(`${getServerBase()}/api/tunnel/stop`, { method: 'POST' });
    if (res.ok) {
      state.onlineStatus = await res.json();
    }
  } catch {
    // ignore
  }
  updateOnlineUI();
  await fetchNetworkInfo();
}

async function fetchNetworkInfo() {
  try {
    const res = await fetch(`${getServerBase()}/api/network-info`);
    if (!res.ok) return;
    state.networkInfo = await res.json();
    if (state.networkInfo?.tunnel) {
      state.onlineStatus = state.networkInfo.tunnel;
      updateOnlineUI();
    }
    populateLanSelect();
  } catch {
    // ignore
  }
}

function populateLanSelect() {
  const select = $('lanSelect');
  if (!select) return;
  select.innerHTML = '';
  const info = state.networkInfo;
  const currentOriginOpt = {
    label: `Current Browser Origin (${location.host})`,
    origin: `${location.protocol}//${location.host}`,
  };

  const isLoopback = isLocalLoopbackOrigin(location.origin);
  const options = [];
  const seen = new Set();
  const pushOpt = (label, origin) => {
    if (!origin || seen.has(origin)) return;
    seen.add(origin);
    options.push({ label, origin });
  };

  if (state.networkMode === 'online' && info?.publicUrl) {
    pushOpt(`Online Anywhere (${info.publicUrl})`, info.publicUrl);
  }
  if (!isLoopback) {
    pushOpt(currentOriginOpt.label, currentOriginOpt.origin);
  }
  if (info?.lanAddresses?.length) {
    for (const item of info.lanAddresses) {
      pushOpt(`${item.name} (${item.address})`, `${info.protocol}://${item.address}:${info.port}`);
    }
  }
  if (info?.publicUrl && state.networkMode !== 'online') {
    pushOpt(`Online Anywhere (${info.publicUrl})`, info.publicUrl);
  }
  if (isLoopback) {
    pushOpt(currentOriginOpt.label, currentOriginOpt.origin);
  }

  for (const opt of options) {
    const el = document.createElement('option');
    el.value = opt.origin;
    el.textContent = opt.label;
    select.appendChild(el);
  }
  updateQrUrl();
}

function updateQrUrl() {
  if (!state.room) return;
  const baseOrigin = $('lanSelect').value || getServerBase();
  const joinUrl = `${baseOrigin}/?room=${encodeURIComponent(state.room.code)}`;
  $('shareUrlInput').value = joinUrl;
  $('qrContainer').innerHTML = renderQrSvg(joinUrl);

  const isPublic = isPublicInternetUrl(baseOrigin);
  $('qrModeBadge').textContent = isPublic ? 'Online Anywhere • Works on 4G/5G' : 'Local Preview Server';
  $('qrModeBadge').className = `pill ${isPublic ? 'pill-green' : 'pill-muted'}`;
  $('qrModeHelp').textContent = isPublic
    ? 'Works on mobile data (4G/5G) or any Wi-Fi — scan or copy link:'
    : 'Scan with another device or switch to your Online public link above:';
}

// Chat & Emoji Bursts
let vibeBadgeTimer = null;

function appendFloatingBurst(container, emoji, leftPct) {
  if (!container) return;
  const el = document.createElement('span');
  el.className = 'floating-emoji';
  el.textContent = emoji;
  el.style.left = `${leftPct}%`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

function appendVibeMessage(author, emoji) {
  const log = $('chatLog');
  if (!log) return;
  const empty = log.querySelector('.chat-empty');
  if (empty) empty.remove();

  const row = document.createElement('div');
  row.className = 'chat-msg chat-vibe';
  row.innerHTML = `<strong>${escapeHtml(author)}</strong><span>sent</span><span class="chat-vibe-emoji">${escapeHtml(emoji)}</span>`;
  log.appendChild(row);
  while (log.children.length > 60) {
    log.firstElementChild?.remove();
  }
  log.scrollTop = log.scrollHeight;
}

function spawnFloatingEmoji(emoji, fromName = '') {
  const safeEmoji = emoji || '🔥';
  const stageOverlay = $('reactionOverlay');
  const globalOverlay = $('globalReactionOverlay');

  // Floating burst inside circular player stage AND global screen overlay so emojis are always visible
  appendFloatingBurst(stageOverlay, safeEmoji, 16 + Math.random() * 68);
  appendFloatingBurst(globalOverlay, safeEmoji, 14 + Math.random() * 72);
  setTimeout(() => {
    appendFloatingBurst(globalOverlay, safeEmoji, 18 + Math.random() * 64);
  }, 140);

  if (fromName) {
    appendVibeMessage(fromName, safeEmoji);
    const badge = $('vibeLastBadge');
    if (badge) {
      badge.textContent = `${safeEmoji} ${fromName}`;
      badge.classList.remove('hidden');
      clearTimeout(vibeBadgeTimer);
      vibeBadgeTimer = setTimeout(() => {
        badge.classList.add('hidden');
      }, 3200);
    }
  }
}

function appendChatMessage(author, text) {
  const log = $('chatLog');
  const empty = log.querySelector('.chat-empty');
  if (empty) empty.remove();

  const row = document.createElement('div');
  row.className = 'chat-msg';
  row.innerHTML = `<strong>${escapeHtml(author)}:</strong><span>${escapeHtml(text)}</span>`;
  log.appendChild(row);
  while (log.children.length > 60) {
    log.firstElementChild?.remove();
  }
  log.scrollTop = log.scrollHeight;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Event Listeners
$('alertClose')?.addEventListener('click', hideBanner);

$('createRoomForm').addEventListener('submit', (e) => {
  e.preventDefault();
  hideBanner();
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showBanner('Connecting to WaveJam server… please try again in a second.', 'info');
    return;
  }
  const name = $('hostName').value.trim();
  if (!name) {
    showBanner('Please enter your name before launching a jam room.');
    setLobbyTab('broadcast');
    $('hostName').focus();
    return;
  }
  localStorage.setItem('wavejam_host_name', name);
  const customTitle = $('hostRoomTitle').value.trim();
  const roomTitle = customTitle || `${name}'s Jam`;
  const codec = $('hostInitCodec').value;
  $('hostLiveCodec').value = codec;

  sendJson({
    type: 'room:create',
    roomTitle,
    roomCode: $('hostCustomCode').value.trim() || undefined,
    name,
    deviceType: isMobile ? 'mobile' : 'desktop',
    codec,
    targetLatencyMs: Number($('hostInitLatency').value),
  });
});

$('joinRoomForm').addEventListener('submit', (e) => {
  e.preventDefault();
  hideBanner();
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showBanner('Connecting to WaveJam server… please try again in a second.', 'info');
    return;
  }
  const roomCode = $('joinCodeInput').value.trim().toUpperCase();
  const name = $('listenerNameInput').value.trim();
  if (!roomCode) {
    showBanner('Please enter or scan a room code.');
    $('joinCodeInput').focus();
    return;
  }
  if (!name) {
    showBanner('Please enter your name before joining the room.');
    $('listenerNameInput').focus();
    return;
  }
  localStorage.setItem('wavejam_listener_name', name);

  sendJson({
    type: 'room:join',
    roomCode,
    name,
    deviceType: isMobile ? 'mobile' : 'desktop',
  });
});

function openExitConfirmModal() {
  if (!state.room) return;
  const titleEl = $('closeRoomModalTitle');
  const confirmBtn = $('closeRoomConfirmBtn');
  if (state.role === 'host') {
    const others = Math.max(0, (state.room.members?.length || 1) - 1);
    titleEl.innerHTML = '<strong>Close</strong> Jam Room?';
    $('closeRoomSummary').textContent = others > 0
      ? `Do you want to close room "${state.room.title}" (${state.room.code})? Sharing will stop and ${others} connected listener${others === 1 ? '' : 's'} will be disconnected and redirected home.`
      : `Do you want to close and disband room "${state.room.title}" (${state.room.code})?`;
    confirmBtn.textContent = 'Close Room';
    confirmBtn.className = 'btn btn-sm btn-danger btn-pill';
  } else {
    titleEl.innerHTML = '<strong>Leave</strong> Jam Room?';
    $('closeRoomSummary').textContent =
      `Do you want to exit room "${state.room.title}" (${state.room.code}) and stop synced audio on this device?`;
    confirmBtn.textContent = 'Leave Room';
    confirmBtn.className = 'btn btn-sm btn-primary btn-pill';
  }
  $('closeRoomModal').classList.remove('hidden');
}

function closeCloseRoomModal() {
  $('closeRoomModal').classList.add('hidden');
}

function confirmExitRoom() {
  closeCloseRoomModal();
  const wasHost = state.role === 'host';
  captureEngine.stop(null, { silentCallback: true });
  state.desiredSession = null;
  persistActiveSession(null);
  if (wasHost) {
    sendJson({ type: 'room:close' });
    leaveRoomCleanup({ targetTab: 'home' });
  } else {
    sendJson({ type: 'room:leave' });
    leaveRoomCleanup();
  }
}

function openDisbandedModal(message) {
  $('disbandedMessage').textContent =
    message || 'This room has been disbanded by the host. Return to the main home page or join another room.';
  $('disbandedModal').classList.remove('hidden');
}

function closeDisbandedModal() {
  $('disbandedModal').classList.add('hidden');
}

$('leaveRoomBtn').addEventListener('click', () => {
  if (state.room) {
    openExitConfirmModal();
    return;
  }
  state.desiredSession = null;
  persistActiveSession(null);
  sendJson({ type: 'room:leave' });
  leaveRoomCleanup();
});

$('closeRoomCancelBtn').addEventListener('click', closeCloseRoomModal);
$('closeRoomCloseBtn').addEventListener('click', closeCloseRoomModal);
$('closeRoomBackdrop').addEventListener('click', closeCloseRoomModal);
$('closeRoomConfirmBtn').addEventListener('click', confirmExitRoom);

$('disbandedCloseBtn').addEventListener('click', closeDisbandedModal);
$('disbandedBackdrop').addEventListener('click', closeDisbandedModal);
$('disbandedHomeBtn').addEventListener('click', () => {
  closeDisbandedModal();
  hideBanner();
  setLobbyTab('home');
});
$('disbandedJoinBtn').addEventListener('click', () => {
  closeDisbandedModal();
  hideBanner();
  setLobbyTab('join');
  $('joinCodeInput').value = '';
  $('joinCodeInput').focus();
});

window.addEventListener('popstate', () => {
  if (!state.room) return;
  const url = new URL(location.href);
  url.searchParams.set('room', state.room.code);
  history.pushState({ wavejamRoom: state.room.code }, '', url.toString());
  openExitConfirmModal();
});

$('captureSystemBtn').addEventListener('click', () => {
  if (captureEngine.isCapturing && captureEngine.sourceType === 'system') {
    toggleHostCaptureMute();
    return;
  }
  startHostCapture('system');
});
$('captureTabBtn').addEventListener('click', () => {
  if (captureEngine.isCapturing && captureEngine.sourceType === 'tab') {
    toggleHostCaptureMute();
    return;
  }
  startHostCapture('tab');
});
$('captureSynthBtn').addEventListener('click', () => {
  $('extraSourceRow').classList.toggle('hidden');
});
$('startSynthAction').addEventListener('click', () => {
  $('extraSourceRow').classList.add('hidden');
  startHostCapture('synth');
});
$('startMicAction').addEventListener('click', () => {
  $('extraSourceRow').classList.add('hidden');
  startHostCapture('mic');
});

$('localFileInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;
  state.playlist = files;
  renderPlaylistChips();
  playPlaylistIndex(0);
  e.target.value = '';
});

$('filePlayPauseBtn').addEventListener('click', () => {
  const playing = captureEngine.toggleFilePlayPause();
  if (playing !== null) $('filePlayPauseBtn').textContent = playing ? 'Pause' : 'Play';
});
$('filePrevBtn').addEventListener('click', () => {
  if (!state.playlist.length) return;
  playPlaylistIndex((state.playlistIndex - 1 + state.playlist.length) % state.playlist.length);
});
$('fileNextBtn').addEventListener('click', () => {
  if (!state.playlist.length) return;
  playPlaylistIndex((state.playlistIndex + 1) % state.playlist.length);
});
$('fileSeekSlider').addEventListener('input', (e) => {
  captureEngine.seekFile(Number(e.target.value));
});

$('stopCaptureBtn').addEventListener('click', () => {
  captureEngine.stop();
  sendJson({ type: 'host:stream-stop' });
  if (state.hostMonitorEnabled) {
    playerEngine.resetBuffer();
  }
  visualizer.setAnalyser(null);
  updateHostCaptureUI(false);
});

$('hostMonitorToggle').addEventListener('change', (e) => {
  setHostMonitor(e.target.checked);
});

$('hostAutoSyncToggle')?.addEventListener('change', (e) => {
  const next = Boolean(e.target.checked);
  state.autoSyncEnabled = next;
  syncAutoSyncUI();
  playerEngine.setAutoSync(next);
  sendJson({ type: 'host:auto-sync', autoSync: next });
  showStatus(next ? 'autoSyncOn' : 'autoSyncOff');
});

$('autoSyncToggleBtn')?.addEventListener('click', () => {
  const next = !state.autoSyncEnabled;
  state.autoSyncEnabled = next;
  syncAutoSyncUI();
  playerEngine.setAutoSync(next);
  if (next && playerEngine.enabled) playerEngine.resyncNow(false);
  if (state.role === 'host') sendJson({ type: 'host:auto-sync', autoSync: next });
  showStatus(next ? 'autoSyncOn' : 'autoSyncOff');
});

$('resyncNowBtn')?.addEventListener('click', () => {
  showStatus('resyncing');
  clockSync.recalibrateBurst(false);
  if (p2pActive && p2pClockSync.samples.length > 0) {
    p2pClockSync.recalibrateBurst(false);
  }
  playerEngine.resyncNow(true);
  syncAutoSyncUI();
  const btn = $('resyncNowBtn');
  if (btn) {
    btn.textContent = 'Syncing…';
    setTimeout(() => {
      if (playerEngine.enabled) {
        playerEngine.resyncNow(true);
      }
      syncAutoSyncUI();
      btn.textContent = 'Resync Now';
    }, 240);
  }
});

$('hostLiveCodec').addEventListener('change', (e) => {
  const prevCodec = captureEngine.codec;
  const effectiveCodec = resolveInitialCodecChoice(e.target.value);
  const meta = captureEngine.setCodec(effectiveCodec);
  if (captureEngine.isCapturing) {
    broadcastCurrentStreamConfig();
  }
  if (meta && prevCodec !== meta.id) {
    showStatus('qualityAdapted', {
      pill: meta.label,
      msg: `Codec: ${meta.label}`,
      sub: `Audio encoding switched to ${meta.label}`,
    });
  }
});

$('inputGainSlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  captureEngine.setInputGain(val);
  $('inputGainVal').textContent = `${val.toFixed(1)}x`;
});

$('roomLatencySlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  $('roomLatencyVal').textContent = `${val}ms`;
  if (state.desiredSession) state.desiredSession.targetLatencyMs = val;
  sendJson({ type: 'host:target-latency', targetLatencyMs: val });
});

$('enableAudioBtn').addEventListener('click', async () => {
  await unlockPlayerAudio();
});

async function toggleHeroPlayPause() {
  if (!playerEngine.enabled) {
    await unlockPlayerAudio();
    return;
  }
  const next = !playerEngine.muted;
  playerEngine.setMuted(next);
  syncPlayButtonUI();
  showStatus(next ? 'speakerMuted' : 'speakerUnmuted');
}

$('heroPlayBtn').addEventListener('click', toggleHeroPlayPause);
$('receiverDockPlayBtn').addEventListener('click', toggleHeroPlayPause);

async function toggleMuteState() {
  if (!playerEngine.enabled) {
    await unlockPlayerAudio();
  }
  const next = !playerEngine.muted;
  playerEngine.setMuted(next);
  syncPlayButtonUI();
  showStatus(next ? 'speakerMuted' : 'speakerUnmuted');
}

$('muteBtn').addEventListener('click', toggleMuteState);
$('heroMuteShortcut').addEventListener('click', toggleMuteState);
$('receiverDockMuteBtn').addEventListener('click', toggleMuteState);
$('receiverDockStageBtn').addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
window.addEventListener('scroll', scheduleMiniDockSync, { passive: true });
window.addEventListener('resize', scheduleMiniDockSync, { passive: true });

$('volSlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  playerEngine.setVolume(val);
  $('volVal').textContent = `${Math.round(val * 100)}%`;
  localStorage.setItem('wavejam_volume', String(val));
});

function applyTrim(ms) {
  const clamped = Math.max(-300, Math.min(300, ms));
  $('trimSlider').value = String(clamped);
  $('trimVal').textContent = `${clamped > 0 ? '+' : ''}${clamped}ms`;
  playerEngine.setDeviceTrim(clamped);
  localStorage.setItem('wavejam_trim', String(clamped));
}

$('trimSlider').addEventListener('input', (e) => applyTrim(Number(e.target.value)));
document.querySelectorAll('.trim-nudge').forEach((btn) => {
  btn.addEventListener('click', () => {
    applyTrim(Number($('trimSlider').value) + Number(btn.dataset.delta));
  });
});
document.querySelectorAll('.trim-set').forEach((btn) => {
  btn.addEventListener('click', () => applyTrim(Number(btn.dataset.val)));
});

document.querySelectorAll('.eq-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.eq-preset').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const eq = playerEngine.setEqPreset(btn.dataset.preset);
    if (eq) {
      $('eqBass').value = String(eq.bass);
      $('eqMid').value = String(eq.mid);
      $('eqTreble').value = String(eq.treble);
    }
  });
});

['eqBass', 'eqMid', 'eqTreble'].forEach((id) => {
  $(id).addEventListener('input', () => {
    document.querySelectorAll('.eq-preset').forEach((b) => b.classList.remove('active'));
    playerEngine.setEqBands({
      bass: Number($('eqBass').value),
      mid: Number($('eqMid').value),
      treble: Number($('eqTreble').value),
    });
  });
});

const SPATIAL_LABELS = {
  stereo: 'Full Stereo',
  left: 'Left (L)',
  right: 'Right (R)',
  sub: 'Bass (Sub)',
};

const SPATIAL_HINTS = {
  stereo: 'Balanced left & right sound on this device',
  left: 'Left speaker only — place this device on the left',
  right: 'Right speaker only — place this device on the right',
  sub: 'Deep bass only — pair alongside Left & Right devices',
};

const SPATIAL_NOTIFY_EVENTS = {
  stereo: 'spatialStereo',
  left: 'spatialLeft',
  right: 'spatialRight',
  sub: 'spatialSub',
};

function normalizeSpatialMode(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : 'stereo';
  return clean === 'left' || clean === 'right' || clean === 'sub' ? clean : 'stereo';
}

function applyLocalSpatialMode(mode, { notify = false } = {}) {
  const clean = playerEngine.setSpatialMode(normalizeSpatialMode(mode));
  const changed = state.mySpatialMode !== clean;
  state.mySpatialMode = clean;

  const valEl = $('spatialModeVal');
  if (valEl) valEl.textContent = SPATIAL_LABELS[clean] || 'Full Stereo';
  const hintEl = $('spatialModeHint');
  if (hintEl) hintEl.textContent = SPATIAL_HINTS[clean] || SPATIAL_HINTS.stereo;
  document.querySelectorAll('.spatial-btn').forEach((btn) => {
    const isActive = btn.dataset.spatial === clean;
    btn.classList.toggle('active', isActive);
  });

  if (notify && changed) {
    showStatus(SPATIAL_NOTIFY_EVENTS[clean] || 'spatialStereo');
  }
}

function buildAutoSpatialAssignments(members = [], includeSub = false) {
  const listeners = members.filter((m) => m && m.role !== 'host');
  const host = members.find((m) => m && m.role === 'host');
  const assignments = {};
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

function detectSpatialPreset(members = []) {
  if (!members.length) return 'all-stereo';
  const current = {};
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

function renderHostSpatialDeck(isHost, members = []) {
  const deck = $('hostSpatialDeck');
  const list = $('hostSpatialList');
  const summaryEl = $('hostSpatialSummary');
  const badgeEl = $('hostSpatialBadge');
  const resetBtn = $('spatialResetAllBtn');
  const autoBtn = $('spatialAutoSplitBtn');
  const subBtn = $('spatialSubSplitBtn');
  if (!deck || !list) return;
  deck.classList.toggle('hidden', !isHost);
  if (!isHost) return;

  const preset = detectSpatialPreset(members);
  const splitMembers = members.filter((m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) !== 'stereo');
  const activeCodec = state.room?.streamConfig?.codec || $('hostLiveCodec')?.value || 'adpcm';
  const profile = getStreamProfile(activeCodec);
  const hasMonoWarning = profile?.channels === 1 && splitMembers.some((m) => {
    const sp = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
    return sp === 'left' || sp === 'right';
  });

  if (badgeEl) {
    badgeEl.textContent =
      preset === 'all-stereo'
        ? 'All Stereo'
        : preset === 'auto-lr'
          ? 'L / R Active'
          : preset === 'lr-sub'
            ? 'L / R + Sub'
            : `${splitMembers.length} Custom`;
    badgeEl.className = `pill ${preset === 'all-stereo' ? 'pill-muted' : 'pill-good'}`;
  }

  if (summaryEl) {
    if (hasMonoWarning) {
      summaryEl.textContent = 'Mono audio quality active — switch to Stereo for L/R separation';
    } else if (members.length < 2) {
      summaryEl.textContent = 'Connect another phone or laptop to split Left & Right speakers';
    } else if (splitMembers.length > 0) {
      const lCount = members.filter((m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'left').length;
      const rCount = members.filter((m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'right').length;
      const sCount = members.filter((m) => normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode) === 'sub').length;
      const parts = [];
      if (lCount) parts.push(`${lCount} Left`);
      if (rCount) parts.push(`${rCount} Right`);
      if (sCount) parts.push(`${sCount} Sub`);
      summaryEl.textContent = parts.join(' • ') || 'Play full stereo or assign speakers below';
    } else {
      summaryEl.textContent = 'Choose a quick room setup or tap any device below';
    }
  }

  const canSplit = members.length >= 2;
  if (resetBtn) resetBtn.classList.toggle('is-active', preset === 'all-stereo');
  if (autoBtn) {
    autoBtn.disabled = !canSplit;
    autoBtn.classList.toggle('is-active', preset === 'auto-lr');
  }
  if (subBtn) {
    subBtn.disabled = !canSplit;
    subBtn.classList.toggle('is-active', preset === 'lr-sub');
  }

  const options = [
    ['stereo', 'Stereo', ''],
    ['left', 'Left', 'is-left'],
    ['right', 'Right', 'is-right'],
    ['sub', 'Sub', 'is-sub'],
  ];
  list.innerHTML = members.map((m) => {
    const mode = normalizeSpatialMode(m.spatialMode || m.stats?.spatialMode);
    const isSelf = m.id === state.clientId;
    const roleLabel = m.role === 'host' ? (isSelf ? 'Host • You' : 'Host') : (isSelf ? 'You' : 'Speaker');
    const chipsHtml = options.map(([id, label, dotCls]) => `
      <button
        type="button"
        class="host-spatial-chip ${mode === id ? 'is-active' : ''}"
        data-member-id="${escapeHtml(m.id)}"
        data-spatial="${id}"
      >${dotCls ? `<span class="sp-dot ${dotCls}" aria-hidden="true"></span>` : ''}${label}</button>
    `).join('');
    return `
      <div class="host-spatial-row">
        <div class="host-spatial-row-head">
          <div class="host-spatial-member">
            <span class="host-spatial-member-name">${escapeHtml(m.name || 'Speaker')}</span>
            <span class="host-spatial-member-role">${roleLabel}</span>
          </div>
          <span class="host-spatial-member-role">${SPATIAL_LABELS[mode] || 'Full Stereo'}</span>
        </div>
        <div class="host-spatial-chips">${chipsHtml}</div>
      </div>
    `;
  }).join('');
}

document.querySelectorAll('.spatial-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = normalizeSpatialMode(btn.dataset.spatial);
    applyLocalSpatialMode(mode, { notify: true });
    if (state.ws && state.ws.readyState === WebSocket.OPEN && state.room) {
      sendJson({ type: 'client:spatial-mode', spatialMode: mode });
    }
  });
});

$('hostSpatialList')?.addEventListener('click', (e) => {
  const chip = e.target.closest('.host-spatial-chip');
  if (!chip || state.role !== 'host') return;
  const targetId = chip.dataset.memberId;
  const mode = normalizeSpatialMode(chip.dataset.spatial);
  if (!targetId) return;
  sendJson({ type: 'host:spatial-split', targetId, spatialMode: mode });
  if (targetId === state.clientId) {
    applyLocalSpatialMode(mode, { notify: Boolean(state.hostMonitorEnabled) });
  }
});

$('spatialAutoSplitBtn')?.addEventListener('click', () => {
  if (state.role !== 'host' || !state.room) return;
  const members = state.room.members || [];
  if (members.length < 2) {
    showBanner('Need at least 2 connected devices in the room to split Left & Right.', 'info');
    return;
  }
  const assignments = buildAutoSpatialAssignments(members, false);
  sendJson({ type: 'host:spatial-split', assignments, preset: 'auto-lr' });
});

$('spatialSubSplitBtn')?.addEventListener('click', () => {
  if (state.role !== 'host' || !state.room) return;
  const members = state.room.members || [];
  if (members.length < 2) {
    showBanner('Connect 2+ devices to split Left, Right & Sub channels.', 'info');
    return;
  }
  const assignments = buildAutoSpatialAssignments(members, true);
  sendJson({ type: 'host:spatial-split', assignments, preset: 'lr-sub' });
});

$('spatialResetAllBtn')?.addEventListener('click', () => {
  if (state.role !== 'host' || !state.room) return;
  const assignments = {};
  for (const m of state.room.members || []) {
    if (m?.id) assignments[m.id] = 'stereo';
  }
  sendJson({ type: 'host:spatial-split', assignments, preset: 'reset' });
});

$('vizBarsBtn').addEventListener('click', () => {
  visualizer.setMode('bars');
  $('vizBarsBtn').classList.add('active');
  $('vizWaveBtn').classList.remove('active');
});

$('vizWaveBtn').addEventListener('click', () => {
  visualizer.setMode('wave');
  $('vizWaveBtn').classList.add('active');
  $('vizBarsBtn').classList.remove('active');
});

document.querySelectorAll('.react-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    btn.classList.remove('is-popped');
    void btn.offsetWidth;
    btn.classList.add('is-popped');
    setTimeout(() => btn.classList.remove('is-popped'), 220);

    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showBanner('Connecting to room… please wait a moment before sending vibes.', 'info');
      return;
    }
    sendJson({ type: 'jam:reaction', emoji: btn.dataset.emoji || '🔥' });
  });
});

$('chatEmojiToggle').addEventListener('click', () => {
  const strip = $('chatEmojiStrip');
  const isOpen = !strip.classList.toggle('hidden');
  $('chatEmojiToggle').classList.toggle('active', isOpen);
  $('chatEmojiToggle').setAttribute('aria-expanded', String(isOpen));
});

document.querySelectorAll('.chat-emoji-pick').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = $('chatInput');
    const emoji = btn.dataset.emoji || '🔥';
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.value = `${input.value.slice(0, start)}${emoji}${input.value.slice(end)}`;
    input.focus();
    const nextPos = start + emoji.length;
    input.setSelectionRange(nextPos, nextPos);
  });
});

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  sendJson({ type: 'jam:chat', text });
  $('chatInput').value = '';
  $('chatEmojiStrip').classList.add('hidden');
  $('chatEmojiToggle').classList.remove('active');
  $('chatEmojiToggle').setAttribute('aria-expanded', 'false');
});

// Direct In-Website QR Code Scanner (Join Section)
let qrScanner = null;

function setQrScanStatus(text, tone = 'info') {
  const el = $('qrScanStatus');
  if (!el) return;
  el.textContent = text;
  el.className = tone === 'warn' ? 'tiny warn' : 'muted tiny';
}

function closeQrScanner() {
  if (qrScanner) qrScanner.stop();
  const panel = $('qrScannerPanel');
  if (panel) panel.classList.add('hidden');
  const btn = $('openQrScanBtn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function handleScannedQr(parsed) {
  closeQrScanner();
  $('joinCodeInput').value = parsed.roomCode;
  if (parsed.url && parsed.origin && parsed.origin !== location.origin) {
    showBanner(`Scanned room ${parsed.roomCode} — opening host invite link…`, 'info');
    location.href = parsed.url;
    return;
  }
  const name = $('listenerNameInput').value.trim();
  if (!name) {
    showBanner(`Scanned room ${parsed.roomCode}! Enter your name below and tap Join & Sync Audio.`, 'info');
    $('listenerNameInput').focus();
    return;
  }
  showBanner(`QR scanned! Joining room ${parsed.roomCode}…`, 'info');
  localStorage.setItem('wavejam_listener_name', name);
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendJson({
      type: 'room:join',
      roomCode: parsed.roomCode,
      name,
      deviceType: isMobile ? 'mobile' : 'desktop',
    });
  } else {
    state.pendingQrJoin = { roomCode: parsed.roomCode, name };
    if (!state.ws || state.ws.readyState === WebSocket.CLOSED || state.ws.readyState === WebSocket.CLOSING) {
      connectWebSocket();
    }
  }
}

$('openQrScanBtn').addEventListener('click', async () => {
  const panel = $('qrScannerPanel');
  if (!panel.classList.contains('hidden')) {
    closeQrScanner();
    return;
  }
  if (!qrScanner) {
    qrScanner = new QrCameraScanner({
      videoEl: $('qrScannerVideo'),
      onStatus: setQrScanStatus,
      onDetected: handleScannedQr,
    });
  }
  panel.classList.remove('hidden');
  $('openQrScanBtn').setAttribute('aria-expanded', 'true');
  await qrScanner.start();
});

$('closeQrScanBtn').addEventListener('click', closeQrScanner);

$('qrScanFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (!qrScanner) {
    qrScanner = new QrCameraScanner({
      videoEl: $('qrScannerVideo'),
      onStatus: setQrScanStatus,
      onDetected: handleScannedQr,
    });
  }
  try {
    await qrScanner.scanImageFile(file);
  } catch (err) {
    setQrScanStatus(err?.message || 'Could not read image file.', 'warn');
  }
});

// QR & Copy Actions
function openQrModal() {
  fetchNetworkInfo();
  fetchOnlineStatus();
  updateQrUrl();
  $('qrModal').classList.remove('hidden');
}
$('showQrBtn').addEventListener('click', openQrModal);
$('dockQrBtn').addEventListener('click', openQrModal);
$('qrCloseBtn').addEventListener('click', () => $('qrModal').classList.add('hidden'));
$('qrBackdrop').addEventListener('click', () => $('qrModal').classList.add('hidden'));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    $('qrModal').classList.add('hidden');
    closeCloseRoomModal();
    closeDisbandedModal();
  }
});
$('lanSelect').addEventListener('change', updateQrUrl);

// Arvo Floating Dock Actions
$('dockActionBtn').addEventListener('click', () => {
  if (captureEngine.isCapturing) {
    toggleHostCaptureMute();
  } else {
    $('captureSystemBtn').click();
  }
});

$('dockMonitorBtn').addEventListener('click', () => {
  setHostMonitor(!state.hostMonitorEnabled, { scroll: !state.hostMonitorEnabled });
});

$('hostTuneToggleBtn').addEventListener('click', () => {
  setHostMonitor(!state.hostMonitorEnabled, { scroll: !state.hostMonitorEnabled });
});

function broadcastMasterVolume(val) {
  const num = Math.max(0, Math.min(2.0, Number(val)));
  applyRoomMasterVolume(num);
  sendJson({ type: 'host:master-volume', masterVolume: num });
}

$('hostMasterVolSlider').addEventListener('input', (e) => broadcastMasterVolume(e.target.value));
$('dockMasterVolSlider').addEventListener('input', (e) => broadcastMasterVolume(e.target.value));
$('hostMasterMuteBtn').addEventListener('click', () => {
  const current = Number($('hostMasterVolSlider').value);
  const next = current === 0 ? (lastNonZeroMasterVol || 1.0) : 0;
  broadcastMasterVolume(next);
});

// Lobby Page Tabs: Home (Landing), Broadcast (Host), Join Room (Receiver)
function setLobbyTab(tab) {
  const activeTab = ['home', 'broadcast', 'join'].includes(tab) ? tab : 'home';

  $('navHomeBtn').classList.toggle('active', activeTab === 'home');
  $('navBroadcastBtn').classList.toggle('active', activeTab === 'broadcast');
  $('navJoinBtn').classList.toggle('active', activeTab === 'join');

  $('showHomeCardBtn').classList.toggle('active', activeTab === 'home');
  $('showHostCardBtn').classList.toggle('active', activeTab === 'broadcast');
  $('showJoinCardBtn').classList.toggle('active', activeTab === 'join');

  $('lobbyHomePanel').classList.toggle('hidden', activeTab !== 'home');
  $('lobbyBroadcastPanel').classList.toggle('hidden', activeTab !== 'broadcast');
  $('lobbyJoinPanel').classList.toggle('hidden', activeTab !== 'join');
  if (activeTab !== 'join') {
    closeQrScanner();
  }
}

$('navHomeBtn').addEventListener('click', () => {
  setLobbyTab('home');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('navBroadcastBtn').addEventListener('click', () => {
  setLobbyTab('broadcast');
  ($('hostName').value.trim() ? $('hostRoomTitle') : $('hostName')).focus();
});
$('navJoinBtn').addEventListener('click', () => {
  setLobbyTab('join');
  ($('joinCodeInput').value.trim() ? $('listenerNameInput') : $('joinCodeInput')).focus();
});

$('homeGoBroadcastBtn').addEventListener('click', () => {
  setLobbyTab('broadcast');
  ($('hostName').value.trim() ? $('hostRoomTitle') : $('hostName')).focus();
});
$('homeGoJoinBtn').addEventListener('click', () => {
  setLobbyTab('join');
  ($('joinCodeInput').value.trim() ? $('listenerNameInput') : $('joinCodeInput')).focus();
});

$('showHomeCardBtn').addEventListener('click', () => setLobbyTab('home'));
$('showHostCardBtn').addEventListener('click', () => setLobbyTab('broadcast'));
$('showJoinCardBtn').addEventListener('click', () => setLobbyTab('join'));

$('arvoQuickLaunchBtn').addEventListener('click', () => {
  $('createRoomForm').requestSubmit();
});

document.querySelectorAll('.preset-codec-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.preset-codec-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const c = btn.dataset.codec;
    $('hostInitCodec').value = c;
    $('hostLiveCodec').value = c;
  });
});

document.querySelectorAll('.preset-lat-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.preset-lat-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    $('hostInitLatency').value = btn.dataset.latency;
  });
});

async function copyShareLink(btn) {
  if (!state.room) return;
  updateQrUrl();
  const text = $('shareUrlInput').value || `${location.origin}/?room=${state.room.code}`;
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = 'Copied!';
    showStatus('copied');
    setTimeout(() => { btn.textContent = old; }, 1500);
  } catch {
    $('shareUrlInput').select();
  }
}

$('modalCopyBtn').addEventListener('click', (e) => copyShareLink(e.currentTarget));

// Startup initialization
(() => {
  const savedHost = localStorage.getItem('wavejam_host_name');
  const savedListener = localStorage.getItem('wavejam_listener_name');
  if (savedHost && savedHost.trim().toLowerCase() === 'dj' + ' host') {
    localStorage.removeItem('wavejam_host_name');
  } else if (savedHost) {
    $('hostName').value = savedHost;
  }
  if (savedListener) $('listenerNameInput').value = savedListener;

  const params = new URLSearchParams(location.search);
  const urlRoom = params.get('room')?.trim().toUpperCase() || '';
  if (urlRoom) {
    $('joinCodeInput').value = urlRoom;
  }

  // Restore active Jam Session directly on page refresh without flashing lobby/home screen
  let savedSession = window.__WAVEJAM_RESTORE_SESSION__ || null;
  if (!savedSession) {
    try {
      const rawSession = sessionStorage.getItem('wavejam_active_session');
      if (rawSession) {
        const parsed = JSON.parse(rawSession);
        if (parsed?.roomCode && (!urlRoom || parsed.roomCode === urlRoom)) {
          savedSession = parsed;
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }

  if (savedSession) {
    state.desiredSession = savedSession;
    localStorage.removeItem('wavejam_trim');
    localStorage.removeItem('wavejam_volume');
    $('volSlider').value = '1.4';
    $('volVal').textContent = '140%';
    $('trimSlider').value = '0';
    $('trimVal').textContent = '0ms';
  }

  setNetworkMode('online', { applyPresets: true });

  // Strictly enforce Light UI on phones/tablets and Dark UI on PCs/desktops (zero flash)
  applyTheme(isMobile ? 'receiver' : 'host');
  if (savedSession) {
    primeRestoredRoomUI(savedSession);
  } else {
    clearRestoringBootClasses();
    setLobbyTab(isMobile || urlRoom ? 'join' : 'home');
  }

  $('chatLog').innerHTML = '<div class="chat-empty">Say hello to everyone in the jam!</div>';
  connectWebSocket();
  fetchOnlineStatus();
  fetchAppReleaseInfo();

  // Keep mobile browsers connected & AudioContext alive across screen locks / Wi-Fi shifts
  const wakeResume = () => {
    if (!state.ws || state.ws.readyState === WebSocket.CLOSED || state.ws.readyState === WebSocket.CLOSING) {
      connectWebSocket();
    } else if (state.ws.readyState === WebSocket.OPEN) {
      clockSync.ping();
    }
    if (playerEngine.enabled && playerEngine.audioCtx?.state === 'suspended') {
      playerEngine.audioCtx.resume().catch(() => {});
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      wakeResume();
    } else {
      closeQrScanner();
    }
  });
  window.addEventListener('online', wakeResume);
})();
