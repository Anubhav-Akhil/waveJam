import { ClockSync } from './clock-sync.js?v=23';
import { AudioCaptureEngine } from './capture-engine.js?v=23';
import { ADAPTIVE_PROFILE_LADDER, computeAutoTargetLatencyMs, getStreamProfile } from './dsp-core.js?v=23';
import { SyncPlayerEngine } from './player-engine.js?v=23';
import { renderQrSvg } from './qrcode.js?v=23';
import { QrCameraScanner } from './qr-scanner.js?v=23';
import { AudioVisualizer } from './visualizer.js?v=23';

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
  inRoomHistoryEntry: false,
  autoAdaptMode: false,
  autoLatencyMode: true,
  lastAutoLatencyBumpAt: 0,
  networkMode: 'wifi', // 'wifi' | 'online'
  serverOrigin: location.origin,
  onlineStatus: null,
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

// Core Engines
const clockSync = new ClockSync((msg) => sendJson(msg));

const playerEngine = new SyncPlayerEngine({
  clockSync,
  onStats: (stats) => updatePlayerTelemetry(stats),
});

const captureEngine = new AudioCaptureEngine({
  clockSync,
  onPacket: (buffer) => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      // Backpressure guard: avoid queueing seconds of stale packets over slow upload links
      if (state.ws.bufferedAmount > 48 * 1024) {
        maybeAdaptStreamQuality('poor', 'adpcm-ultra');
      } else {
        state.ws.send(buffer);
      }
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
    setConnectionPill('disconnected', 'Reconnecting…');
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
      if (state.desiredSession) {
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
          targetLatencyMs: msg.room.targetLatencyMs || 120,
          autoLatencyMode: state.autoLatencyMode,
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
      break;

    case 'room:state':
      state.room = msg.room;
      updateRoomStateUI();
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
      showBanner(`${disbandedMsg} Choose Home or Join Another Room.`, 'info');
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

    case 'host:stream-config':
      if (state.room) {
        state.room.streamConfig = msg.streamConfig;
        state.room.targetLatencyMs = msg.targetLatencyMs;
      }
      playerEngine.setTargetLatency(msg.targetLatencyMs);
      playerEngine.updateMediaSession(msg.streamConfig?.nowPlaying, state.room?.title);
      updateNowPlayingUI();
      break;

    case 'room:target-latency':
      if (state.room) state.room.targetLatencyMs = msg.targetLatencyMs;
      playerEngine.setTargetLatency(msg.targetLatencyMs);
      $('roomLatencyVal').textContent = `${msg.targetLatencyMs}ms`;
      $('roomLatencySlider').value = String(msg.targetLatencyMs);
      $('dockTiming').textContent = `${msg.targetLatencyMs}ms`;
      break;

    case 'room:master-volume':
      if (state.room) state.room.masterVolume = msg.masterVolume;
      applyRoomMasterVolume(msg.masterVolume);
      break;

    case 'host:stream-stop':
      if (state.room) {
        state.room.streamConfig.active = false;
        state.room.streamConfig.nowPlaying = '';
      }
      if (state.role !== 'host') {
        playerEngine.resetBuffer();
      }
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

function updateClockPill() {
  if (!clockSync.initialized || clockSync.rttMs === null) return;
  const pill = $('clockPill');
  pill.classList.toggle('hidden', !state.room);
  pill.textContent = `Ping ${Math.round(clockSync.rttMs)}ms`;
  const rttEl = $('telRtt');
  if (rttEl) rttEl.textContent = `${Math.round(clockSync.rttMs)}ms`;
}

function showBanner(message, kind = 'error') {
  const banner = $('alertBanner');
  banner.className = `alert-banner ${kind === 'info' ? 'info' : ''}`;
  $('alertText').textContent = message;
  banner.classList.remove('hidden');
}

function hideBanner() {
  $('alertBanner').classList.add('hidden');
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
  const squadCard = $('squadCard');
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
    // Receiver: keep Visualizer Stage first on left/top and Vibes & Notes (chat) at bottom of right column
    if (stageCard.parentElement !== stageCol) {
      hostDeck ? hostDeck.after(stageCard) : stageCol.appendChild(stageCard);
    }
    if (vibesCard.parentElement !== sideCol || (squadCard && squadCard.nextElementSibling !== vibesCard)) {
      sideCol.appendChild(vibesCard);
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

  playerEngine.setTargetLatency(state.room.targetLatencyMs || 120);
  $('roomLatencySlider').value = String(state.room.targetLatencyMs || 120);
  $('roomLatencyVal').textContent = `${state.room.targetLatencyMs || 120}ms`;
  $('autoLatencyBtn').classList.toggle('active', Boolean(state.autoLatencyMode));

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
      showBanner('Room ready! Click "Whole Device Audio" below to share Spotify / YouTube / PC speakers.', 'info');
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
  captureEngine.stop(null, { silentCallback: true });
  playerEngine.disable();
  state.role = null;
  state.room = null;
  state.hostMonitorEnabled = false;
  state.inRoomHistoryEntry = false;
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
  if (isHost && state.autoLatencyMode) {
    maybeAutoTuneRoomLatency();
  }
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
      </div>
      <div class="squad-name">${escapeHtml(m.name)}${isSelf ? ' •' : ''}</div>
      <div class="squad-meta">${escapeHtml(metaStr)}</div>
    `;
    roster.appendChild(li);
  }
}

function updateNowPlayingUI() {
  const cfg = state.room?.streamConfig;
  const active = Boolean(cfg?.active);
  const captureMuted = state.role === 'host' && captureEngine.isCapturing && captureEngine.captureMuted;
  const profile = getStreamProfile(cfg?.codec);
  const effectiveLabel = profile ? profile.label : 'ADPCM 398k';

  $('livePulse').classList.toggle('spinning', active && !captureMuted);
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
}

// Report listener stats every 2 seconds to update host roster
setInterval(() => {
  if (!state.room || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.role === 'listener' || state.hostMonitorEnabled) {
    const s = playerEngine.latestStats;
    sendJson({
      type: 'client:stats',
      rttMs: clockSync.rttMs,
      syncErrorMs: playerEngine.enabled ? s.syncErrorMs : null,
      bufferMs: playerEngine.enabled ? s.bufferedMs : null,
      trimMs: playerEngine.deviceTrimMs,
      status: playerEngine.enabled ? s.status : 'awaiting-tap',
    });
  } else if (state.role === 'host') {
    sendJson({
      type: 'client:stats',
      rttMs: clockSync.rttMs,
      status: captureEngine.isCapturing ? 'broadcasting' : 'ready',
    });
  }
}, 2000);

function computeRoomOptimalLatencyMs() {
  const members = state.room?.members || [];
  const listenerRtts = members
    .filter((m) => m.role !== 'host' && Number.isFinite(m.stats?.rttMs))
    .map((m) => m.stats.rttMs);
  return computeAutoTargetLatencyMs({
    hostRttMs: clockSync.rttMs ?? 0,
    listenerRtts,
    jitterMs: clockSync.jitterMs || 10,
    isOnline: state.networkMode === 'online',
  });
}

function maybeAutoTuneRoomLatency({ force = false } = {}) {
  if (state.role !== 'host' || !state.autoLatencyMode || !state.room) return;
  const optimalMs = computeRoomOptimalLatencyMs();
  const currentMs = state.room.targetLatencyMs || Number($('roomLatencySlider').value) || 120;
  const now = Date.now();
  const diff = optimalMs - currentMs;

  const shouldRaise = diff >= 40;
  const shouldLower = diff <= -40 && now - state.lastAutoLatencyBumpAt >= 6500;

  if (!force && !shouldRaise && !shouldLower) return;
  if (optimalMs === currentMs) return;

  if (diff > 0) {
    state.lastAutoLatencyBumpAt = now;
  }
  state.room.targetLatencyMs = optimalMs;
  $('roomLatencyVal').textContent = `${optimalMs}ms`;
  $('roomLatencySlider').value = String(optimalMs);
  playerEngine.setTargetLatency(optimalMs);
  if (state.desiredSession) {
    state.desiredSession.targetLatencyMs = optimalMs;
    state.desiredSession.autoLatencyMode = true;
    persistActiveSession(state.desiredSession);
  }
  sendJson({ type: 'host:target-latency', targetLatencyMs: optimalMs });
}

function resolveInitialCodecChoice(selection) {
  state.autoAdaptMode = selection === 'auto';
  if (selection !== 'auto') {
    return selection;
  }
  const rtt = clockSync.rttMs || 0;
  if (rtt >= 260) return 'adpcm-low';
  if (state.networkMode === 'online' || rtt >= 130) return 'adpcm-eco';
  return 'adpcm';
}

function broadcastCurrentStreamConfig() {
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
  sendJson({
    type: 'host:stream-config',
    generation: meta.generation,
    codec: meta.codec,
    sampleRate: meta.sampleRate,
    channels: meta.channels,
    sourceType: meta.sourceType,
    nowPlaying: meta.nowPlaying,
    targetLatencyMs: Number($('roomLatencySlider').value),
  });
  updateNowPlayingUI();
}

function maybeAdaptStreamQuality(quality, suggestedCodec) {
  if (!state.autoAdaptMode || !captureEngine.isCapturing) return;
  const now = Date.now();
  const currentIdx = ADAPTIVE_PROFILE_LADDER.indexOf(captureEngine.codec);
  const idx = currentIdx >= 0 ? currentIdx : 0;

  if (quality === 'poor' || quality === 'moderate') {
    state.lastPoorNetworkAt = now;
    if (now - state.lastAdaptAt < 4000) return;

    let nextIdx = Math.min(ADAPTIVE_PROFILE_LADDER.length - 1, idx + 1);
    if (quality === 'poor' && suggestedCodec) {
      const sugIdx = ADAPTIVE_PROFILE_LADDER.indexOf(suggestedCodec);
      if (sugIdx > idx) nextIdx = Math.min(ADAPTIVE_PROFILE_LADDER.length - 1, idx + 2, sugIdx);
    }
    if (nextIdx > idx) {
      state.lastAdaptAt = now;
      const targetProfile = ADAPTIVE_PROFILE_LADDER[nextIdx];
      const meta = captureEngine.setCodec(targetProfile);
      broadcastCurrentStreamConfig();
      showBanner(`Slow connection detected — switched audio to ${meta.label} to prevent drops.`, 'info');
    }
  } else if (quality === 'good' && idx > 0) {
    if (now - state.lastPoorNetworkAt > 18000 && now - state.lastAdaptAt > 12000) {
      state.lastAdaptAt = now;
      const targetProfile = ADAPTIVE_PROFILE_LADDER[idx - 1];
      const meta = captureEngine.setCodec(targetProfile);
      broadcastCurrentStreamConfig();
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
  playerEngine.updateMediaSession(state.room?.streamConfig?.nowPlaying, state.room?.title);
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
  showBanner(
    muted
      ? 'Broadcast audio muted — screen sharing is still running. Press ▶ to resume sound.'
      : 'Broadcast audio resumed.',
    'info'
  );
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
  const isOnline = state.networkMode === 'online';

  $('modeWifiBtn').classList.toggle('active', !isOnline);
  $('modeOnlineBtn').classList.toggle('active', isOnline);
  $('qrWifiBtn').classList.toggle('active', !isOnline);
  $('qrOnlineBtn').classList.toggle('active', isOnline);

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
      'Automatically creates a shareable 4G/5G public link when you launch your room.';
  }
}

function updateHostGuides(isOnline) {
  if (isOnline) {
    $('hostGuideBadge').textContent = 'Online Anywhere (4G/5G)';
    $('hostGuideTitle').innerHTML = '<strong>Online</strong> broadcast setup';
    $('hostGuideList').innerHTML = `
      <li><strong>No Same Wi-Fi Needed:</strong> Listeners can join on 4G/5G mobile data or any remote Wi-Fi network.</li>
      <li><strong>Online Buffer &amp; Bitrate:</strong> Uses <code>Smart Auto</code> (206k→77k) and <code>400ms</code> buffer to absorb internet &amp; mobile ping cleanly.</li>
      <li><strong>Public Invite Link:</strong> Click <em>QR</em> inside your room to share the live <code>https://</code> invite link or QR code.</li>
    `;
    $('roomGuideTitle').textContent = 'Online Broadcast Setup (4G / 5G / Remote):';
    $('roomGuideList').innerHTML = `
      <li>Click <b>Whole Device Audio</b> or <b>Browser Tab (Echo-Free)</b> above to share audio.</li>
      <li>Open <b>QR</b> (bottom bar or header) and make sure <b>Online Anywhere</b> is active.</li>
      <li>If remote phones report >200ms ping, keep <b>Room Buffer</b> around <b>400ms–500ms</b> below.</li>
    `;
    $('roomGuideTip').innerHTML =
      'Online tip: Use <b>Browser Tab (Echo-Free)</b> or headphones if any listener is physically in the same room with you.';
  } else {
    $('hostGuideBadge').textContent = 'Same Wi-Fi Setup';
    $('hostGuideTitle').innerHTML = '<strong>Before</strong> you broadcast';
    $('hostGuideList').innerHTML = `
      <li><strong>Same Wi-Fi Network:</strong> Keep your laptop and listener phones on the same Wi-Fi or mobile hotspot (<code>120ms</code> tight sync).</li>
      <li><strong>Whole Device / Tab Audio:</strong> Use Chrome or Edge on PC, choose <em>Entire Screen + Share System Audio</em>, or <em>Browser Tab (Echo-Free)</em> in the same room.</li>
      <li><strong>Master Volume Key:</strong> Once live, control volume across every connected phone and speaker together from Host Studio.</li>
    `;
    $('roomGuideTitle').textContent = 'How to capture Whole Device Audio (Windows Chrome / Edge):';
    $('roomGuideList').innerHTML = `
      <li>Click <b>Whole Device Audio</b> above.</li>
      <li>Choose <b>Entire Screen</b> in the browser popup.</li>
      <li>Turn ON <b>"Also share system audio"</b> at the bottom, then click <b>Share</b>.</li>
    `;
    $('roomGuideTip').innerHTML =
      'Same-room speaker tip: Keep Windows volume high (70–100%) and use headphones or <b>Browser Tab (Echo-Free)</b> for YT Music / YouTube / Spotify Web so even the host laptop syncs cleanly.';
  }
}

function setNetworkMode(mode, { applyPresets = true, manageTunnel = false } = {}) {
  state.networkMode = mode === 'online' ? 'online' : 'wifi';
  const isOnline = state.networkMode === 'online';

  $('onlineSetupBox').classList.toggle('hidden', !isOnline);
  updateHostGuides(isOnline);

  if (applyPresets) {
    const codec = isOnline ? 'auto' : 'adpcm';
    const lat = 'auto';
    state.autoLatencyMode = true;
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

  if (manageTunnel && isLocalLoopbackOrigin(location.origin)) {
    if (isOnline && !state.onlineStatus?.publicUrl) {
      startPublicOnlineTunnel();
    } else if (!isOnline && state.onlineStatus?.publicUrl) {
      stopPublicOnlineTunnel();
    }
  }

  if (isOnline) {
    fetchOnlineStatus();
  }
  updateOnlineUI();
  populateLanSelect();
}

async function startPublicOnlineTunnel() {
  const qrBtn = $('qrOnlineBtn');
  qrBtn.disabled = true;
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
    showBanner(`${err.message} (Tip: Use Render for permanent online links, or Same Wi-Fi locally.)`);
  } finally {
    qrBtn.disabled = false;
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
  $('qrModeBadge').textContent = isPublic ? 'Online Anywhere • Works on 4G/5G' : 'Same Wi-Fi Only';
  $('qrModeBadge').className = `pill ${isPublic ? 'pill-green' : 'pill-muted'}`;
  $('qrModeHelp').textContent = isPublic
    ? 'Works on mobile data (4G/5G) or any Wi-Fi — scan or copy link:'
    : 'Scan with any phone on the same Wi-Fi network (or tap Online Anywhere above):';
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
$('alertClose').addEventListener('click', hideBanner);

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
  const latChoice = $('hostInitLatency').value;
  state.autoLatencyMode = latChoice === 'auto';
  const initialLatencyMs = state.autoLatencyMode
    ? computeAutoTargetLatencyMs({
        hostRttMs: clockSync.rttMs ?? 0,
        jitterMs: clockSync.jitterMs || 10,
        isOnline: state.networkMode === 'online',
      })
    : Number(latChoice);

  sendJson({
    type: 'room:create',
    roomTitle,
    roomCode: $('hostCustomCode').value.trim() || undefined,
    name,
    deviceType: isMobile ? 'mobile' : 'desktop',
    codec,
    targetLatencyMs: initialLatencyMs,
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

$('hostLiveCodec').addEventListener('change', (e) => {
  const effectiveCodec = resolveInitialCodecChoice(e.target.value);
  captureEngine.setCodec(effectiveCodec);
  if (captureEngine.isCapturing) {
    broadcastCurrentStreamConfig();
  }
});

$('inputGainSlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  captureEngine.setInputGain(val);
  $('inputGainVal').textContent = `${val.toFixed(1)}x`;
});

$('autoLatencyBtn').addEventListener('click', () => {
  state.autoLatencyMode = !state.autoLatencyMode;
  $('autoLatencyBtn').classList.toggle('active', state.autoLatencyMode);
  if (state.autoLatencyMode) {
    maybeAutoTuneRoomLatency({ force: true });
    showBanner(`Auto Sync active — tuned buffer to ${$('roomLatencyVal').textContent} for current ping.`, 'info');
  }
  if (state.desiredSession) {
    state.desiredSession.autoLatencyMode = state.autoLatencyMode;
    persistActiveSession(state.desiredSession);
  }
});

$('roomLatencySlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  state.autoLatencyMode = false;
  $('autoLatencyBtn').classList.remove('active');
  $('roomLatencyVal').textContent = `${val}ms`;
  if (state.desiredSession) {
    state.desiredSession.targetLatencyMs = val;
    state.desiredSession.autoLatencyMode = false;
    persistActiveSession(state.desiredSession);
  }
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
  playerEngine.setMuted(!playerEngine.muted);
  syncPlayButtonUI();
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
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    localStorage.setItem('wavejam_listener_name', name);
    sendJson({
      type: 'room:join',
      roomCode: parsed.roomCode,
      name,
      deviceType: isMobile ? 'mobile' : 'desktop',
    });
  } else {
    $('joinCodeInput').focus();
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
  $('qrOnlineControls').classList.toggle('hidden', state.role !== 'host');
  $('qrOnlineBtn').disabled = false;
  fetchNetworkInfo();
  fetchOnlineStatus();
  updateQrUrl();
  $('qrModal').classList.remove('hidden');
}
$('showQrBtn').addEventListener('click', openQrModal);
$('dockQrBtn').addEventListener('click', openQrModal);
$('modeWifiBtn').addEventListener('click', () => setNetworkMode('wifi', { applyPresets: true }));
$('modeOnlineBtn').addEventListener('click', () => setNetworkMode('online', { applyPresets: true }));
$('qrWifiBtn').addEventListener('click', () => setNetworkMode('wifi', { applyPresets: false, manageTunnel: true }));
$('qrOnlineBtn').addEventListener('click', () => setNetworkMode('online', { applyPresets: false, manageTunnel: true }));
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
    state.autoLatencyMode = savedSession.autoLatencyMode !== undefined ? Boolean(savedSession.autoLatencyMode) : true;
    localStorage.removeItem('wavejam_trim');
    localStorage.removeItem('wavejam_volume');
    $('volSlider').value = '1.4';
    $('volVal').textContent = '140%';
    $('trimSlider').value = '0';
    $('trimVal').textContent = '0ms';
  }

  if (isPublicInternetUrl(location.origin)) {
    setNetworkMode('online', { applyPresets: true });
  } else {
    setNetworkMode('wifi', { applyPresets: true });
  }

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
