const hasHrtime = typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function';
const SERVER_START_NS = hasHrtime ? process.hrtime.bigint() : 0n;

export function getServerTimeMs() {
  if (hasHrtime) {
    return Number(process.hrtime.bigint() - SERVER_START_NS) / 1e6;
  }
  return Date.now();
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ALLOWED_CODECS = new Set([
  'auto',
  'pcm16',
  'adpcm',
  'adpcm-eco',
  'adpcm-low',
  'adpcm-ultra',
]);
const ALLOWED_SPATIAL_MODES = new Set(['stereo', 'left', 'right', 'sub']);
export const MAX_ONLINE_P2P_ADPCM_PEERS = 4;
export const MAX_ONLINE_P2P_PCM_PEERS = 2;

function sanitizeArtworkData(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 24000) return '';
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function randomBytesPortable(length) {
  const arr = new Uint8Array(length);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < length; i++) {
      arr[i] = Math.floor(Math.random() * 256);
    }
  }
  return arr;
}

export function generateClientId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const b = randomBytesPortable(16);
  return Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
}

function generateHostToken() {
  const b = randomBytesPortable(12);
  return Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
}

function readUInt32LE(rawBytes) {
  const u8 = rawBytes instanceof Uint8Array
    ? rawBytes
    : rawBytes instanceof ArrayBuffer
      ? new Uint8Array(rawBytes)
      : ArrayBuffer.isView(rawBytes)
        ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
        : null;
  if (!u8 || u8.byteLength < 4) return 0;
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true);
}

function byteLengthOf(rawBytes) {
  if (!rawBytes) return 0;
  if (typeof rawBytes.byteLength === 'number') return rawBytes.byteLength;
  if (typeof rawBytes.length === 'number') return rawBytes.length;
  return 0;
}

function sanitizeCodec(raw, fallback = 'adpcm') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().toLowerCase();
  return ALLOWED_CODECS.has(cleaned) ? cleaned : fallback;
}

function sanitizeSpatialMode(raw, fallback = 'stereo') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().toLowerCase();
  return ALLOWED_SPATIAL_MODES.has(cleaned) ? cleaned : fallback;
}

function generateRoomCode(existingRooms) {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    const bytes = randomBytesPortable(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_CHARS[bytes[i] % CODE_CHARS.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  const b = randomBytesPortable(3);
  return Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function sanitizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

function sanitizeText(raw, maxLen = 40, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/[\u0000-\u001f]/g, '').slice(0, maxLen);
  return cleaned || fallback;
}

export class RoomManager {
  constructor(options = {}) {
    this.rooms = new Map();
    this.clientMeta = new Map(); // clientId -> { client, roomCode, name, deviceType, role, stats }
    this._nowMs = typeof options.nowMs === 'function' ? options.nowMs : getServerTimeMs;
    this._onRoomMutation = typeof options.onRoomMutation === 'function' ? options.onRoomMutation : null;
    this._onClientMetaMutation = typeof options.onClientMetaMutation === 'function' ? options.onClientMetaMutation : null;
    this._scheduleHostGrace = typeof options.scheduleHostGrace === 'function' ? options.scheduleHostGrace : null;
    this._cancelHostGrace = typeof options.cancelHostGrace === 'function' ? options.cancelHostGrace : null;
  }

  _notifyRoomMutation(roomCode) {
    if (this._onRoomMutation) this._onRoomMutation(roomCode, this);
  }

  _notifyClientMeta(clientId, opts = {}) {
    if (this._onClientMetaMutation) {
      this._onClientMetaMutation(clientId, this.clientMeta.get(clientId) || null, this, opts);
    }
  }

  exportRoomsSnapshot() {
    const out = [];
    for (const room of this.rooms.values()) {
      out.push({
        code: room.code,
        title: room.title,
        hostName: room.hostName,
        hostId: room.hostId,
        hostToken: room.hostToken,
        members: Array.from(room.members),
        createdAt: room.createdAt,
        targetLatencyMs: room.targetLatencyMs,
        baseTargetLatencyMs: room.baseTargetLatencyMs,
        lastLatencyAdjustAt: room.lastLatencyAdjustAt,
        autoSync: room.autoSync !== false,
        masterVolume: room.masterVolume,
        streamConfig: { ...room.streamConfig },
        lastQuality: room.lastQuality || 'good',
        hostGracePending: Boolean(room.hostGracePending),
      });
    }
    return out;
  }

  importRoomsSnapshot(snapshot, activeClientIds = null) {
    this.rooms.clear();
    if (!Array.isArray(snapshot)) return;
    for (const raw of snapshot) {
      if (!raw || !raw.code) continue;
      const memberList = Array.isArray(raw.members) ? raw.members : [];
      const filteredMembers = activeClientIds
        ? memberList.filter((id) => activeClientIds.has(id))
        : memberList;
      if (filteredMembers.length === 0 && activeClientIds && !raw.hostGracePending) {
        continue;
      }
      this.rooms.set(raw.code, {
        code: raw.code,
        title: raw.title || `Jam ${raw.code}`,
        hostName: raw.hostName || 'Host',
        hostId: raw.hostId,
        hostToken: raw.hostToken,
        hostGraceTimer: null,
        hostGracePending: Boolean(raw.hostGracePending),
        members: new Set(filteredMembers),
        createdAt: raw.createdAt || Date.now(),
        targetLatencyMs: Number(raw.targetLatencyMs) || 120,
        baseTargetLatencyMs: Number(raw.baseTargetLatencyMs ?? raw.targetLatencyMs) || 120,
        lastLatencyAdjustAt: Number(raw.lastLatencyAdjustAt) || 0,
        lastStateBroadcastAt: 0,
        autoSync: raw.autoSync !== false,
        masterVolume: clampNumber(raw.masterVolume, 0, 2.0, 1.0),
        streamConfig: raw.streamConfig || {
          active: false,
          generation: 0,
          codec: 'adpcm',
          sampleRate: 48000,
          channels: 2,
          sourceType: 'none',
          nowPlaying: '',
        },
        packetCount: 0,
        bytesRelayed: 0,
        droppedPackets: 0,
        droppedInWindow: 0,
        lastAdvisoryAt: -2500,
        lastQuality: raw.lastQuality || 'good',
      });
    }
  }

  restoreClientMeta(client, metaSnapshot = null) {
    const spatialMode = sanitizeSpatialMode(
      metaSnapshot?.spatialMode || metaSnapshot?.stats?.spatialMode,
      'stereo'
    );
    const baseStats = metaSnapshot?.stats && typeof metaSnapshot.stats === 'object'
      ? { ...metaSnapshot.stats }
      : {
          rttMs: null,
          syncErrorMs: null,
          bufferMs: null,
          trimMs: 0,
          status: 'idle',
          autoSync: true,
          resyncCount: 0,
          p2pActive: false,
        };
    baseStats.spatialMode = spatialMode;
    this.clientMeta.set(client.id, {
      client,
      roomCode: metaSnapshot?.roomCode || null,
      name: metaSnapshot?.name || 'Listener',
      deviceType: metaSnapshot?.deviceType || 'browser',
      role: metaSnapshot?.role || null,
      p2pActive: Boolean(metaSnapshot?.p2pActive),
      joinedAt: Number(metaSnapshot?.joinedAt) || this._nowMs(),
      spatialMode,
      stats: baseStats,
    });
  }

  registerClient(client) {
    this.restoreClientMeta(client, null);
    this._notifyClientMeta(client.id);
    client.sendText({
      type: 'hello',
      clientId: client.id,
      serverTimeMs: this._nowMs(),
    });
  }

  handleBinaryAudio(client, buffer) {
    this._handleBinaryAudio(client, buffer);
  }

  handleControlMessage(client, rawText) {
    this._handleControlMessage(client, rawText);
  }

  handleDisconnect(client) {
    this._leaveRoom(client, { abrupt: true });
    this.clientMeta.delete(client.id);
  }

  expireHostGrace(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    room.hostGraceTimer = null;
    room.hostGracePending = false;
    if (room.members.size === 0) {
      this.rooms.delete(code);
      this._notifyRoomMutation(code);
      return;
    }
    const nextHostId = room.members.values().next().value;
    room.hostId = nextHostId;
    room.streamConfig.active = false;
    const nextMeta = this.clientMeta.get(nextHostId);
    if (nextMeta) {
      nextMeta.role = 'host';
      this._notifyClientMeta(nextHostId);
    }
    this._broadcastToRoom(room, {
      type: 'host:stream-stop',
      reason: 'Host disconnected',
    });
    this._broadcastRoomState(room);
    this._notifyRoomMutation(code);
  }

  handleConnection(client) {
    this.registerClient(client);

    client.on('message', (data, isBinary) => {
      if (isBinary) {
        this._handleBinaryAudio(client, data);
      } else {
        this._handleControlMessage(client, data);
      }
    });

    client.on('error', () => {});

    client.on('close', () => {
      this.handleDisconnect(client);
    });
  }

  _handleBinaryAudio(client, buffer) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode || meta.role !== 'host') return;
    const room = this.rooms.get(meta.roomCode);
    if (!room || room.hostId !== client.id) return;

    // Validate minimum 28-byte JAM1 header
    const pktLen = byteLengthOf(buffer);
    if (pktLen < 28 || readUInt32LE(buffer) !== 0x4a414d31) return;

    room.packetCount += 1;
    room.bytesRelayed += pktLen * Math.max(0, room.members.size - 1);

    let maxBufferedBytes = 0;
    for (const memberId of room.members) {
      if (memberId === client.id) continue;
      const memberMeta = this.clientMeta.get(memberId);
      if (memberMeta) {
        if (memberMeta.p2pActive) {
          continue;
        }
        const bufAmt = Number(memberMeta.client.bufferedAmount) || 0;
        if (bufAmt > maxBufferedBytes) {
          maxBufferedBytes = bufAmt;
        }
        const ok = memberMeta.client.sendBinary(buffer, { dropIfCongested: true });
        if (!ok && memberMeta.client.readyState === 1) {
          room.droppedPackets += 1;
          room.droppedInWindow += 1;
        }
      }
    }

    const nowMs = this._nowMs();
    if (nowMs - room.lastAdvisoryAt >= 2000 && room.members.size > 1) {
      room.lastAdvisoryAt = nowMs;
      const isOnlineTarget = (room.targetLatencyMs || 0) >= 150 || (room.baseTargetLatencyMs || 0) >= 150;
      let maxRttMs = 0;
      let maxCushionMs = 0;
      let anyBuffering = false;
      for (const memberId of room.members) {
        if (memberId === client.id) continue;
        const m = this.clientMeta.get(memberId);
        if (!m) continue;
        if (Number.isFinite(m.stats?.rttMs) && m.stats.rttMs > maxRttMs) {
          maxRttMs = m.stats.rttMs;
        }
        if (!m._onlineAdvisoryInitAt) {
          m._onlineAdvisoryInitAt = nowMs;
        }
        const statsFresh = !m.stats?.updatedAt || (nowMs - m.stats.updatedAt <= (isOnlineTarget ? 2800 : 6000));
        const pastJoinPreroll = (nowMs - m._onlineAdvisoryInitAt) >= 3500;
        if (statsFresh) {
          if (Number.isFinite(m.stats?.cushionMs) && m.stats.cushionMs > maxCushionMs) {
            maxCushionMs = m.stats.cushionMs;
          }
          if (m.stats?.status === 'buffering' && (!isOnlineTarget || pastJoinPreroll)) {
            anyBuffering = true;
          }
        }
      }

      const drops = room.droppedInWindow;
      room.droppedInWindow = 0;
      let quality = 'good';
      let suggestedCodec = null;
      if (isOnlineTarget) {
        if (drops >= 6 || maxRttMs >= 420 || maxCushionMs >= 260 || (anyBuffering && maxCushionMs >= 160)) {
          quality = 'poor';
          suggestedCodec = 'adpcm-ultra';
        } else if (drops >= 3 || maxRttMs >= 300 || maxBufferedBytes > 48 * 1024 || maxCushionMs >= 200) {
          quality = 'moderate';
          suggestedCodec = 'adpcm-low';
        }
      } else if (drops >= 4 || maxRttMs >= 380 || maxCushionMs >= 90 || anyBuffering) {
        quality = 'poor';
        suggestedCodec = 'adpcm-ultra';
      } else if (drops >= 2 || maxRttMs >= 260 || maxBufferedBytes > 24576 || maxCushionMs >= 65) {
        quality = 'moderate';
        suggestedCodec = 'adpcm-low';
      }

      if (quality !== 'good' || room.lastQuality !== 'good') {
        room.lastQuality = quality;
        client.sendText({
          type: 'room:network-advisory',
          quality,
          droppedPackets: drops,
          maxRttMs: Math.round(maxRttMs),
          maxBufferedBytes,
          suggestedCodec,
        });
      }
    }
  }

  _handleControlMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'sync:ping': {
        const serverRecvMs = this._nowMs();
        client.sendText({
          type: 'sync:pong',
          clientSendMs: msg.clientSendMs,
          serverRecvMs,
          serverSendMs: this._nowMs(),
        });
        break;
      }

      case 'room:create':
        this._createRoom(client, msg);
        break;

      case 'room:reclaim':
        this._reclaimRoom(client, msg);
        break;

      case 'room:join':
        this._joinRoom(client, msg);
        break;

      case 'room:leave':
        this._leaveRoom(client, { abrupt: false });
        client.sendText({ type: 'room:left' });
        break;

      case 'room:close':
        this._closeRoom(client);
        break;

      case 'host:stream-config':
        this._updateStreamConfig(client, msg);
        break;

      case 'host:stream-stop':
        this._stopStream(client);
        break;

      case 'host:target-latency':
        this._updateTargetLatency(client, msg);
        break;

      case 'host:auto-sync':
        this._updateAutoSync(client, msg);
        break;

      case 'host:master-volume':
        this._updateMasterVolume(client, msg);
        break;

      case 'host:spatial-split':
        this._updateSpatialSplit(client, msg);
        break;

      case 'client:spatial-mode':
        this._updateClientSpatialMode(client, msg);
        break;

      case 'client:stats':
        this._updateClientStats(client, msg);
        break;

      case 'client:rename':
        this._renameClient(client, msg);
        break;

      case 'rtc:offer':
      case 'rtc:answer':
      case 'rtc:ice':
        this._relaySignaling(client, msg);
        break;

      case 'rtc:state':
        this._updateRtcState(client, msg);
        break;

      case 'jam:reaction':
        this._broadcastRoomEvent(client, {
          type: 'jam:reaction',
          emoji: sanitizeText(msg.emoji, 12, '🔥'),
          fromId: client.id,
        });
        break;

      case 'jam:chat': {
        const text = sanitizeText(msg.text, 240, '');
        if (!text) return;
        this._broadcastRoomEvent(client, {
          type: 'jam:chat',
          text,
          fromId: client.id,
          sentAtMs: this._nowMs(),
        });
        break;
      }

      default:
        break;
    }
  }

  _createRoom(client, msg) {
    this._leaveRoom(client);

    const requested = sanitizeRoomCode(msg.roomCode);
    const code = requested && !this.rooms.has(requested)
      ? requested
      : requested && this.rooms.has(requested)
        ? null
        : generateRoomCode(this.rooms);

    if (!code) {
      client.sendText({
        type: 'room:error',
        code: 'ROOM_EXISTS',
        message: `Room "${requested}" is already active. Join it or pick another code.`,
      });
      return;
    }

    const targetLatencyMs = clampNumber(msg.targetLatencyMs, 60, 2000, 120);
    const hostName = sanitizeText(msg.name, 28, 'Host');
    const hasCustomName = typeof msg.name === 'string' && Boolean(sanitizeText(msg.name, 28, ''));
    const defaultTitle = hasCustomName ? `${hostName}'s Jam` : `Jam ${code}`;
    const hostToken = generateHostToken();
    const room = {
      code,
      title: sanitizeText(msg.roomTitle, 48, defaultTitle),
      hostName,
      hostId: client.id,
      hostToken,
      hostGraceTimer: null,
      hostGracePending: false,
      members: new Set([client.id]),
      createdAt: Date.now(),
      targetLatencyMs,
      baseTargetLatencyMs: targetLatencyMs,
      lastLatencyAdjustAt: 0,
      lastStateBroadcastAt: 0,
      autoSync: msg.autoSync !== false,
      masterVolume: clampNumber(msg.masterVolume, 0, 2.0, 1.0),
      streamConfig: {
        active: false,
        generation: 0,
        codec: sanitizeCodec(msg.codec, 'adpcm'),
        sampleRate: 48000,
        channels: 2,
        sourceType: 'none',
        nowPlaying: '',
      },
      packetCount: 0,
      bytesRelayed: 0,
      droppedPackets: 0,
      droppedInWindow: 0,
      lastAdvisoryAt: -2500,
      lastQuality: 'good',
    };

    this.rooms.set(code, room);
    const meta = this.clientMeta.get(client.id);
    meta.roomCode = code;
    meta.role = 'host';
    meta.name = hostName;
    meta.joinedAt = this._nowMs();
    meta.deviceType = sanitizeText(msg.deviceType, 16, 'desktop');
    meta.spatialMode = 'stereo';
    meta.stats.status = 'ready';
    meta.stats.spatialMode = 'stereo';
    this._notifyClientMeta(client.id);
    this._notifyRoomMutation(code);

    client.sendText({
      type: 'room:joined',
      role: 'host',
      hostToken,
      room: this._serializeRoom(room),
    });
  }

  _reclaimRoom(client, msg) {
    const code = sanitizeRoomCode(msg.roomCode);
    const room = this.rooms.get(code);

    if (room && msg.hostToken && room.hostToken === msg.hostToken) {
      this._leaveRoom(client, { abrupt: false });
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }
      room.hostGracePending = false;
      this._cancelHostGrace?.(code);
      room.hostId = client.id;
      room.members.add(client.id);

      const meta = this.clientMeta.get(client.id);
      meta.roomCode = code;
      meta.role = 'host';
      meta.joinedAt = this._nowMs();
      meta.name = sanitizeText(msg.name, 28, 'Host');
      meta.deviceType = sanitizeText(msg.deviceType, 16, 'desktop');
      meta.stats.status = room.streamConfig.active ? 'broadcasting' : 'ready';
      this._notifyClientMeta(client.id);
      this._notifyRoomMutation(code);

      client.sendText({
        type: 'room:joined',
        role: 'host',
        hostToken: room.hostToken,
        room: this._serializeRoom(room),
      });
      this._broadcastRoomState(room);
      return;
    }

    // Room expired or host already changed; recreate under the same code if free
    this._createRoom(client, { ...msg, roomCode: room ? undefined : code });
  }

  _joinRoom(client, msg) {
    const code = sanitizeRoomCode(msg.roomCode);
    const room = this.rooms.get(code);

    if (!room) {
      client.sendText({
        type: 'room:error',
        code: 'ROOM_NOT_FOUND',
        message: `No active jam room found for code "${code || '(empty)'}".`,
      });
      return;
    }

    this._leaveRoom(client);

    const joinedNow = this._nowMs();
    room.members.add(client.id);
    const meta = this.clientMeta.get(client.id);
    meta.roomCode = code;
    meta.role = 'listener';
    meta.p2pActive = false;
    meta.joinedAt = joinedNow;
    meta.spatialMode = 'stereo';
    meta.name = sanitizeText(msg.name, 28, `Jammer-${client.id.slice(0, 4).toUpperCase()}`);
    meta.deviceType = sanitizeText(msg.deviceType, 16, 'mobile');
    meta.stats = {
      rttMs: null,
      syncErrorMs: null,
      bufferMs: null,
      trimMs: 0,
      status: room.streamConfig.active ? 'awaiting-tap' : 'waiting',
      autoSync: true,
      resyncCount: 0,
      p2pActive: false,
      spatialMode: 'stereo',
    };
    this._notifyClientMeta(client.id);

    // Allow multi-peer direct P2P mesh up to 4 ADPCM listeners (2 for Hi-Fi PCM16); only clear
    // existing p2pActive flags when exceeding the P2P fanout cap so WebSocket relay fans out cleanly.
    const maxP2pPeers = this._maxOnlineP2pPeers(room);
    if (this._countNonHostListeners(room) > maxP2pPeers) {
      for (const memberId of room.members) {
        const m = this.clientMeta.get(memberId);
        if (m && m.p2pActive) {
          m.p2pActive = false;
          if (m.stats) m.stats.p2pActive = false;
          this._notifyClientMeta(memberId);
        }
      }
    }
    this._notifyRoomMutation(code);

    client.sendText({
      type: 'room:joined',
      role: 'listener',
      room: this._serializeRoom(room),
    });

    this._broadcastRoomState(room);
  }

  _leaveRoom(client, { abrupt = false } = {}) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;

    const code = meta.roomCode;
    const room = this.rooms.get(code);
    meta.roomCode = null;
    meta.role = null;
    meta.spatialMode = 'stereo';
    if (meta.stats) meta.stats.spatialMode = 'stereo';
    this._notifyClientMeta(client.id);
    if (!room) return;

    room.members.delete(client.id);

    if (room.hostId === client.id && abrupt) {
      // Allow 45s for host Wi-Fi / 4G reconnect before promoting another member or closing
      if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
      room.hostGracePending = true;
      if (this._scheduleHostGrace) {
        this._scheduleHostGrace(code, 45000);
      } else {
        room.hostGraceTimer = setTimeout(() => this.expireHostGrace(code), 45000);
        room.hostGraceTimer.unref?.();
      }
      this._notifyRoomMutation(code);
      this._broadcastRoomState(room);
      return;
    }

    if (room.members.size === 0) {
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }
      room.hostGracePending = false;
      this._cancelHostGrace?.(code);
      this.rooms.delete(code);
      this._notifyRoomMutation(code);
      return;
    }

    if (room.hostId === client.id) {
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }
      room.hostGracePending = false;
      this._cancelHostGrace?.(code);
      const nextHostId = room.members.values().next().value;
      room.hostId = nextHostId;
      room.streamConfig.active = false;
      const nextMeta = this.clientMeta.get(nextHostId);
      if (nextMeta) {
        nextMeta.role = 'host';
        this._notifyClientMeta(nextHostId);
      }
      this._broadcastToRoom(room, {
        type: 'host:stream-stop',
        reason: 'Host left the room',
      });
    }

    this._notifyRoomMutation(code);
    this._broadcastRoomState(room);
  }

  _closeRoom(client) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) {
      client.sendText({ type: 'room:left', disbanded: false });
      return;
    }

    const room = this.rooms.get(meta.roomCode);
    if (!room) {
      meta.roomCode = null;
      meta.role = null;
      this._notifyClientMeta(client.id);
      client.sendText({ type: 'room:left', disbanded: false });
      return;
    }

    if (room.hostId !== client.id) {
      // Non-hosts cannot disband the room; treat as normal leave
      this._leaveRoom(client, { abrupt: false });
      client.sendText({ type: 'room:left', disbanded: false });
      return;
    }

    if (room.hostGraceTimer) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }
    room.hostGracePending = false;
    this._cancelHostGrace?.(room.code);
    room.streamConfig.active = false;
    room.streamConfig.nowPlaying = '';

    for (const memberId of room.members) {
      if (memberId === client.id) continue;
      const memberMeta = this.clientMeta.get(memberId);
      if (memberMeta) {
        memberMeta.roomCode = null;
        memberMeta.role = null;
        memberMeta.spatialMode = 'stereo';
        memberMeta.stats.status = 'idle';
        memberMeta.stats.spatialMode = 'stereo';
        this._notifyClientMeta(memberId);
        memberMeta.client.sendText({
          type: 'room:disbanded',
          roomCode: room.code,
          roomTitle: room.title,
          message: `Room "${room.title}" (${room.code}) has been disbanded by the host.`,
        });
      }
    }

    room.members.clear();
    this.rooms.delete(room.code);
    meta.roomCode = null;
    meta.role = null;
    meta.spatialMode = 'stereo';
    meta.stats.status = 'idle';
    meta.stats.spatialMode = 'stereo';
    this._notifyClientMeta(client.id);
    this._notifyRoomMutation(room.code);
    client.sendText({ type: 'room:left', disbanded: true, roomCode: room.code });
  }

  _updateStreamConfig(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;

    const cfgReason = sanitizeText(msg.reason, 24, '');
    room.streamConfig = {
      active: true,
      generation: Number(msg.generation) || room.streamConfig.generation + 1,
      codec: sanitizeCodec(msg.codec, room.streamConfig.codec || 'adpcm'),
      sampleRate: clampNumber(msg.sampleRate, 8000, 192000, 48000),
      channels: msg.channels === 1 ? 1 : 2,
      sourceType: sanitizeText(msg.sourceType, 24, 'system'),
      nowPlaying: sanitizeText(msg.nowPlaying, 96, 'Live Device Audio'),
      artworkData: sanitizeArtworkData(msg.artworkData),
    };
    if (msg.targetLatencyMs !== undefined && cfgReason !== 'adapt' && cfgReason !== 'metadata') {
      const nextBase = clampNumber(msg.targetLatencyMs, 60, 2000, room.baseTargetLatencyMs || room.targetLatencyMs);
      const keepActiveLift = room.targetLatencyMs > room.baseTargetLatencyMs && nextBase === room.baseTargetLatencyMs;
      if (!keepActiveLift) {
        room.baseTargetLatencyMs = nextBase;
        room.targetLatencyMs = nextBase;
        room.lastLatencyAdjustAt = Date.now();
      }
    }

    const maxP2pPeers = this._maxOnlineP2pPeers(room);
    if (this._countNonHostListeners(room) > maxP2pPeers) {
      for (const memberId of room.members) {
        const m = this.clientMeta.get(memberId);
        if (m && m.p2pActive) {
          m.p2pActive = false;
          if (m.stats) m.stats.p2pActive = false;
          this._notifyClientMeta(memberId);
        }
      }
    }

    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'host:stream-config',
      reason: cfgReason,
      streamConfig: room.streamConfig,
      targetLatencyMs: room.targetLatencyMs,
    });
    this._broadcastRoomState(room);
  }

  _stopStream(client) {
    const room = this._getHostRoom(client);
    if (!room) return;
    room.streamConfig.active = false;
    room.streamConfig.nowPlaying = '';
    room.streamConfig.artworkData = '';
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'host:stream-stop',
      reason: 'Host stopped audio capture',
    });
    this._broadcastRoomState(room);
  }

  _updateTargetLatency(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;
    const nextBase = clampNumber(msg.targetLatencyMs, 60, 2000, room.targetLatencyMs);
    room.baseTargetLatencyMs = nextBase;
    room.targetLatencyMs = nextBase;
    room.lastLatencyAdjustAt = Date.now();
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'room:target-latency',
      targetLatencyMs: room.targetLatencyMs,
      baseTargetLatencyMs: room.baseTargetLatencyMs,
      autoAdjusted: false,
    });
    this._broadcastRoomState(room);
  }

  _updateAutoSync(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;
    room.autoSync = Boolean(msg.autoSync);
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'room:auto-sync',
      autoSync: room.autoSync,
      serverTimeMs: this._nowMs(),
    });
    this._broadcastRoomState(room);
  }

  _updateMasterVolume(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;
    room.masterVolume = clampNumber(msg.masterVolume, 0, 2.0, room.masterVolume);
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'room:master-volume',
      masterVolume: room.masterVolume,
    });
  }

  _updateSpatialSplit(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;

    const applied = {};
    if (msg.assignments && typeof msg.assignments === 'object' && !Array.isArray(msg.assignments)) {
      for (const [rawId, rawMode] of Object.entries(msg.assignments)) {
        const targetId = typeof rawId === 'string' ? rawId.trim() : '';
        if (!targetId || !room.members.has(targetId)) continue;
        const m = this.clientMeta.get(targetId);
        if (!m) continue;
        const mode = sanitizeSpatialMode(rawMode, 'stereo');
        m.spatialMode = mode;
        if (m.stats) m.stats.spatialMode = mode;
        applied[targetId] = mode;
        this._notifyClientMeta(targetId);
      }
    } else {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.trim() : '';
      if (!targetId || !room.members.has(targetId)) return;
      const m = this.clientMeta.get(targetId);
      if (!m) return;
      const mode = sanitizeSpatialMode(msg.spatialMode, 'stereo');
      m.spatialMode = mode;
      if (m.stats) m.stats.spatialMode = mode;
      applied[targetId] = mode;
      this._notifyClientMeta(targetId);
    }

    if (Object.keys(applied).length === 0) return;
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'room:spatial-split',
      targetId: typeof msg.targetId === 'string' ? msg.targetId.trim() : null,
      spatialMode: msg.spatialMode !== undefined ? sanitizeSpatialMode(msg.spatialMode, 'stereo') : null,
      assignments: applied,
      preset: sanitizeText(msg.preset, 24, ''),
      byHost: true,
    });
    this._broadcastRoomState(room);
  }

  _updateClientSpatialMode(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room || !room.members.has(client.id)) return;
    const mode = sanitizeSpatialMode(msg.spatialMode, 'stereo');
    meta.spatialMode = mode;
    if (meta.stats) meta.stats.spatialMode = mode;
    this._notifyClientMeta(client.id);
    this._notifyRoomMutation(room.code);
    this._broadcastToRoom(room, {
      type: 'room:spatial-split',
      targetId: client.id,
      spatialMode: mode,
      assignments: { [client.id]: mode },
      preset: '',
      byHost: false,
    });
    this._broadcastRoomState(room);
  }

  _updateClientStats(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room) return;

    const now = this._nowMs();
    const baseMs = Number.isFinite(room.baseTargetLatencyMs) ? room.baseTargetLatencyMs : room.targetLatencyMs;
    const cushionMs = clampNumber(msg.cushionMs, 0, baseMs >= 150 ? 360 : 120, 0);
    if (typeof msg.p2pActive === 'boolean') {
      meta.p2pActive = msg.p2pActive;
    }
    meta.stats = {
      rttMs: finiteOrNull(msg.rttMs),
      syncErrorMs: finiteOrNull(msg.syncErrorMs),
      bufferMs: finiteOrNull(msg.bufferMs),
      trimMs: clampNumber(msg.trimMs, -500, 500, meta.stats.trimMs || 0),
      status: sanitizeText(msg.status, 24, meta.stats.status),
      cushionMs,
      p2pActive: Boolean(meta.p2pActive),
      autoSync: msg.autoSync !== undefined ? Boolean(msg.autoSync) : (meta.stats.autoSync ?? true),
      resyncCount: clampNumber(msg.resyncCount, 0, 999999, meta.stats.resyncCount || 0),
      spatialMode: sanitizeSpatialMode(meta.spatialMode, 'stereo'),
      updatedAt: now,
    };
    this._notifyClientMeta(client.id, { statsOnly: true });

    this._syncSharedRoomLatency(room, now);
    if (now - (room.lastStateBroadcastAt || 0) >= 850) {
      room.lastStateBroadcastAt = now;
      this._broadcastRoomState(room, { omitArtwork: true });
    }
  }

  _maxOnlineP2pPeers(room) {
    return room?.streamConfig?.codec === 'pcm16'
      ? MAX_ONLINE_P2P_PCM_PEERS
      : MAX_ONLINE_P2P_ADPCM_PEERS;
  }

  _countNonHostListeners(room) {
    let count = 0;
    for (const id of room.members) {
      if (id === room.hostId) continue;
      const m = this.clientMeta.get(id);
      if (m && m.role !== 'host') count++;
    }
    return count;
  }

  _syncSharedRoomLatency(room, now = Date.now()) {
    const baseMs = Number.isFinite(room.baseTargetLatencyMs) ? room.baseTargetLatencyMs : room.targetLatencyMs;
    const isOnlineBase = baseMs >= 150;
    let hasSettledReceiver = false;
    for (const memberId of room.members) {
      const m = this.clientMeta.get(memberId);
      if (!m || !m.stats || m.role === 'host') continue;
      const st = m.stats.status;
      if (st !== 'synced' && st !== 'syncing' && st !== 'buffering') continue;
      if (m.stats.updatedAt && now - m.stats.updatedAt > 8000) continue;
      if (!Number.isFinite(m.joinedAt) || now - m.joinedAt >= 4500) {
        hasSettledReceiver = true;
        break;
      }
    }
    let maxNeededCushion = 0;
    let activeReceivers = 0;
    let anyBuffering = false;

    for (const memberId of room.members) {
      const m = this.clientMeta.get(memberId);
      if (!m || !m.stats) continue;
      const st = m.stats.status;
      if (st !== 'synced' && st !== 'syncing' && st !== 'buffering') continue;
      if (m.stats.updatedAt && now - m.stats.updatedAt > 8000) continue;
      // Do not let a late-joining listener's initial <4.5s buffering pre-roll lift latency for settled listeners
      if (hasSettledReceiver && m.role !== 'host' && st === 'buffering' && Number.isFinite(m.joinedAt) && now - m.joinedAt < 4500) {
        continue;
      }
      activeReceivers++;
      if (st === 'buffering') anyBuffering = true;
      if (Number.isFinite(m.stats.cushionMs) && m.stats.cushionMs > maxNeededCushion) {
        maxNeededCushion = m.stats.cushionMs;
      }
    }

    if (activeReceivers === 0) return;

    const maxLift = isOnlineBase ? 360 : 110;
    const minNeededForLift = isOnlineBase ? 18 : 8;
    const minLiftIntervalMs = isOnlineBase ? 900 : 800;
    if (maxNeededCushion >= minNeededForLift || anyBuffering) {
      room.lastLiftNeedAt = now;
    }
    const desiredLift = maxNeededCushion >= minNeededForLift ? Math.min(maxLift, Math.ceil(maxNeededCushion / 10) * 10) : 0;
    const desiredTarget = clampNumber(baseMs + desiredLift, 60, 2000, baseMs);
    const current = room.targetLatencyMs;
    const sinceAdjust = now - (room.lastLatencyAdjustAt || 0);
    const sinceNeed = now - (room.lastLiftNeedAt || room.lastLatencyAdjustAt || 0);

    let nextTarget = current;
    if (desiredTarget >= current + 10 && sinceAdjust >= minLiftIntervalMs) {
      // Smooth upward room-target lifts on settled multi-listener Online rooms (<=80ms per 900ms step)
      // so other listeners catch up via non-breaking -5.5% time-warp instead of sitting out of sync or cutting audio.
      const multiSettledOnline = isOnlineBase && hasSettledReceiver && this._countNonHostListeners(room) > 1;
      nextTarget = multiSettledOnline ? Math.min(desiredTarget, current + 80) : desiredTarget;
      room.lastLiftNeedAt = now;
    } else if (
      desiredLift === 0 &&
      !anyBuffering &&
      current > baseMs &&
      sinceAdjust >= (isOnlineBase ? 3500 : room.autoSync !== false ? 2000 : 6000) &&
      (!isOnlineBase || sinceNeed >= 12000)
    ) {
      // Hold lifted Online WAN buffer for 12s after the last spike, then relax cleanly so devices stay tight
      nextTarget = Math.max(baseMs, current - (isOnlineBase ? 20 : 10));
    }

    if (nextTarget !== current) {
      room.targetLatencyMs = nextTarget;
      room.lastLatencyAdjustAt = now;
      this._notifyRoomMutation(room.code);
      this._broadcastToRoom(room, {
        type: 'room:target-latency',
        targetLatencyMs: nextTarget,
        baseTargetLatencyMs: baseMs,
        autoAdjusted: nextTarget !== baseMs,
      });
    }
  }

  _relaySignaling(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room) return;

    const toId = typeof msg.toId === 'string' ? msg.toId.trim() : '';
    if (!toId || toId === client.id || !room.members.has(toId)) return;
    const targetMeta = this.clientMeta.get(toId);
    if (!targetMeta) return;

    if (msg.type === 'rtc:ice') {
      const cand = msg.candidate && typeof msg.candidate === 'object' ? msg.candidate : null;
      if (!cand || typeof cand.candidate !== 'string') return;
      targetMeta.client.sendText({
        type: 'rtc:ice',
        fromId: client.id,
        candidate: {
          candidate: cand.candidate.slice(0, 1024),
          sdpMid: typeof cand.sdpMid === 'string' ? cand.sdpMid.slice(0, 64) : null,
          sdpMLineIndex: Number.isFinite(Number(cand.sdpMLineIndex)) ? Number(cand.sdpMLineIndex) : 0,
        },
      });
      return;
    }

    const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
    if (!sdp || sdp.length > 32768) return;
    targetMeta.client.sendText({
      type: msg.type,
      fromId: client.id,
      sdp,
    });
  }

  _updateRtcState(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room) return;
    const next = Boolean(msg.p2p);
    if (meta.p2pActive === next) return;
    meta.p2pActive = next;
    if (meta.stats) meta.stats.p2pActive = next;
    this._notifyClientMeta(client.id, { statsOnly: true });
    this._broadcastRoomState(room, { omitArtwork: true });
  }

  _renameClient(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta) return;
    meta.name = sanitizeText(msg.name, 28, meta.name);
    this._notifyClientMeta(client.id);
    if (meta.roomCode) {
      const room = this.rooms.get(meta.roomCode);
      if (room) this._broadcastRoomState(room);
    }
  }

  _broadcastRoomEvent(client, eventPayload) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room) return;
    this._broadcastToRoom(room, {
      ...eventPayload,
      fromName: meta.name,
    });
  }

  _getHostRoom(client) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode || meta.role !== 'host') return null;
    const room = this.rooms.get(meta.roomCode);
    if (!room || room.hostId !== client.id) return null;
    return room;
  }

  _serializeRoom(room, { omitArtwork = false } = {}) {
    const members = [];
    for (const id of room.members) {
      const meta = this.clientMeta.get(id);
      if (!meta) continue;
      members.push({
        id,
        name: meta.name,
        role: meta.role,
        deviceType: meta.deviceType,
        spatialMode: sanitizeSpatialMode(meta.spatialMode, 'stereo'),
        stats: meta.stats,
      });
    }
    const streamConfig = omitArtwork && room.streamConfig
      ? {
          active: room.streamConfig.active,
          generation: room.streamConfig.generation,
          codec: room.streamConfig.codec,
          sampleRate: room.streamConfig.sampleRate,
          channels: room.streamConfig.channels,
          sourceType: room.streamConfig.sourceType,
          nowPlaying: room.streamConfig.nowPlaying,
          artworkUnchanged: true,
        }
      : room.streamConfig;
    return {
      code: room.code,
      title: room.title,
      hostName: room.hostName || 'Host',
      hostId: room.hostId,
      targetLatencyMs: room.targetLatencyMs,
      baseTargetLatencyMs: room.baseTargetLatencyMs ?? room.targetLatencyMs,
      autoSync: room.autoSync !== false,
      masterVolume: room.masterVolume,
      streamConfig,
      members,
    };
  }

  _broadcastRoomState(room, { omitArtwork = false } = {}) {
    this._broadcastToRoom(room, {
      type: 'room:state',
      room: this._serializeRoom(room, { omitArtwork }),
    });
  }

  _broadcastToRoom(room, payload) {
    const encoded = JSON.stringify(payload);
    for (const memberId of room.members) {
      const meta = this.clientMeta.get(memberId);
      if (meta) {
        meta.client.sendText(encoded);
      }
    }
  }

  getSummary() {
    return {
      activeRooms: this.rooms.size,
      connectedClients: this.clientMeta.size,
    };
  }
}

function clampNumber(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function finiteOrNull(val) {
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 10) / 10 : null;
}
