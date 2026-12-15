import crypto from 'node:crypto';

const SERVER_START_NS = process.hrtime.bigint();

export function getServerTimeMs() {
  return Number(process.hrtime.bigint() - SERVER_START_NS) / 1e6;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ALLOWED_CODECS = new Set(['auto', 'pcm16', 'adpcm', 'adpcm-eco', 'adpcm-low', 'adpcm-ultra']);

function sanitizeCodec(raw, fallback = 'adpcm') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().toLowerCase();
  return ALLOWED_CODECS.has(cleaned) ? cleaned : fallback;
}

function generateRoomCode(existingRooms) {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_CHARS[bytes[i] % CODE_CHARS.length];
    }
    if (!existingRooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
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
  constructor() {
    this.rooms = new Map();
    this.clientMeta = new Map(); // clientId -> { client, roomCode, name, deviceType, role, stats }
  }

  handleConnection(client) {
    this.clientMeta.set(client.id, {
      client,
      roomCode: null,
      name: 'Listener',
      deviceType: 'browser',
      role: null,
      stats: {
        rttMs: null,
        syncErrorMs: null,
        bufferMs: null,
        trimMs: 0,
        status: 'idle',
        autoSync: true,
        resyncCount: 0,
      },
    });

    client.sendText({
      type: 'hello',
      clientId: client.id,
      serverTimeMs: getServerTimeMs(),
    });

    client.on('message', (data, isBinary) => {
      if (isBinary) {
        this._handleBinaryAudio(client, data);
      } else {
        this._handleControlMessage(client, data);
      }
    });

    client.on('error', () => {});

    client.on('close', () => {
      this._leaveRoom(client, { abrupt: true });
      this.clientMeta.delete(client.id);
    });
  }

  _handleBinaryAudio(client, buffer) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode || meta.role !== 'host') return;
    const room = this.rooms.get(meta.roomCode);
    if (!room || room.hostId !== client.id) return;

    // Validate minimum 28-byte JAM1 header
    if (buffer.length < 28 || buffer.readUInt32LE(0) !== 0x4a414d31) return;

    room.packetCount += 1;
    room.bytesRelayed += buffer.length * Math.max(0, room.members.size - 1);

    let maxBufferedBytes = 0;
    for (const memberId of room.members) {
      if (memberId === client.id) continue;
      const memberMeta = this.clientMeta.get(memberId);
      if (memberMeta) {
        if (memberMeta.client.bufferedAmount > maxBufferedBytes) {
          maxBufferedBytes = memberMeta.client.bufferedAmount;
        }
        const ok = memberMeta.client.sendBinary(buffer, { dropIfCongested: true });
        if (!ok && memberMeta.client.readyState === 1) {
          room.droppedPackets += 1;
          room.droppedInWindow += 1;
        }
      }
    }

    const nowMs = getServerTimeMs();
    if (nowMs - room.lastAdvisoryAt >= 2000 && room.members.size > 1) {
      room.lastAdvisoryAt = nowMs;
      let maxRttMs = 0;
      for (const memberId of room.members) {
        if (memberId === client.id) continue;
        const m = this.clientMeta.get(memberId);
        if (m && Number.isFinite(m.stats?.rttMs) && m.stats.rttMs > maxRttMs) {
          maxRttMs = m.stats.rttMs;
        }
      }

      const drops = room.droppedInWindow;
      room.droppedInWindow = 0;
      let quality = 'good';
      let suggestedCodec = null;
      if (drops >= 4 || maxRttMs >= 380) {
        quality = 'poor';
        suggestedCodec = 'adpcm-ultra';
      } else if (drops >= 1 || maxRttMs >= 190 || maxBufferedBytes > 16384) {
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
        const serverRecvMs = getServerTimeMs();
        client.sendText({
          type: 'sync:pong',
          clientSendMs: msg.clientSendMs,
          serverRecvMs,
          serverSendMs: getServerTimeMs(),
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

      case 'client:stats':
        this._updateClientStats(client, msg);
        break;

      case 'client:rename':
        this._renameClient(client, msg);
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
          sentAtMs: getServerTimeMs(),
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
    const hostToken = crypto.randomBytes(12).toString('hex');
    const room = {
      code,
      title: sanitizeText(msg.roomTitle, 48, defaultTitle),
      hostName,
      hostId: client.id,
      hostToken,
      hostGraceTimer: null,
      members: new Set([client.id]),
      createdAt: Date.now(),
      targetLatencyMs,
      baseTargetLatencyMs: targetLatencyMs,
      lastLatencyAdjustAt: 0,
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
    meta.deviceType = sanitizeText(msg.deviceType, 16, 'desktop');
    meta.stats.status = 'ready';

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
      room.hostId = client.id;
      room.members.add(client.id);

      const meta = this.clientMeta.get(client.id);
      meta.roomCode = code;
      meta.role = 'host';
      meta.name = sanitizeText(msg.name, 28, 'Host');
      meta.deviceType = sanitizeText(msg.deviceType, 16, 'desktop');
      meta.stats.status = room.streamConfig.active ? 'broadcasting' : 'ready';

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

    room.members.add(client.id);
    const meta = this.clientMeta.get(client.id);
    meta.roomCode = code;
    meta.role = 'listener';
    meta.name = sanitizeText(msg.name, 28, `Jammer-${client.id.slice(0, 4).toUpperCase()}`);
    meta.deviceType = sanitizeText(msg.deviceType, 16, 'mobile');
    meta.stats = {
      rttMs: null,
      syncErrorMs: null,
      bufferMs: null,
      trimMs: 0,
      status: room.streamConfig.active ? 'awaiting-tap' : 'waiting',
    };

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

    const room = this.rooms.get(meta.roomCode);
    meta.roomCode = null;
    meta.role = null;
    if (!room) return;

    room.members.delete(client.id);

    if (room.hostId === client.id && abrupt) {
      // Allow 20s for host Wi-Fi reconnect before promoting another member or closing
      if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = setTimeout(() => {
        room.hostGraceTimer = null;
        if (!this.rooms.has(room.code)) return;
        if (room.members.size === 0) {
          this.rooms.delete(room.code);
          return;
        }
        const nextHostId = room.members.values().next().value;
        room.hostId = nextHostId;
        room.streamConfig.active = false;
        const nextMeta = this.clientMeta.get(nextHostId);
        if (nextMeta) {
          nextMeta.role = 'host';
        }
        this._broadcastToRoom(room, {
          type: 'host:stream-stop',
          reason: 'Host disconnected',
        });
        this._broadcastRoomState(room);
      }, 20000);
      room.hostGraceTimer.unref?.();
      this._broadcastRoomState(room);
      return;
    }

    if (room.members.size === 0) {
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }
      this.rooms.delete(room.code);
      return;
    }

    if (room.hostId === client.id) {
      if (room.hostGraceTimer) {
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = null;
      }
      const nextHostId = room.members.values().next().value;
      room.hostId = nextHostId;
      room.streamConfig.active = false;
      const nextMeta = this.clientMeta.get(nextHostId);
      if (nextMeta) {
        nextMeta.role = 'host';
      }
      this._broadcastToRoom(room, {
        type: 'host:stream-stop',
        reason: 'Host left the room',
      });
    }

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
    room.streamConfig.active = false;
    room.streamConfig.nowPlaying = '';

    for (const memberId of room.members) {
      if (memberId === client.id) continue;
      const memberMeta = this.clientMeta.get(memberId);
      if (memberMeta) {
        memberMeta.roomCode = null;
        memberMeta.role = null;
        memberMeta.stats.status = 'idle';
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
    meta.stats.status = 'idle';
    client.sendText({ type: 'room:left', disbanded: true, roomCode: room.code });
  }

  _updateStreamConfig(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;

    room.streamConfig = {
      active: true,
      generation: Number(msg.generation) || room.streamConfig.generation + 1,
      codec: sanitizeCodec(msg.codec, room.streamConfig.codec || 'adpcm'),
      sampleRate: clampNumber(msg.sampleRate, 8000, 192000, 48000),
      channels: msg.channels === 1 ? 1 : 2,
      sourceType: sanitizeText(msg.sourceType, 24, 'system'),
      nowPlaying: sanitizeText(msg.nowPlaying, 96, 'Live Device Audio'),
    };
    if (msg.targetLatencyMs !== undefined) {
      const nextBase = clampNumber(msg.targetLatencyMs, 60, 2000, room.baseTargetLatencyMs || room.targetLatencyMs);
      room.baseTargetLatencyMs = nextBase;
      room.targetLatencyMs = nextBase;
      room.lastLatencyAdjustAt = Date.now();
    }

    this._broadcastToRoom(room, {
      type: 'host:stream-config',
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
    this._broadcastToRoom(room, {
      type: 'room:auto-sync',
      autoSync: room.autoSync,
      serverTimeMs: getServerTimeMs(),
    });
    this._broadcastRoomState(room);
  }

  _updateMasterVolume(client, msg) {
    const room = this._getHostRoom(client);
    if (!room) return;
    room.masterVolume = clampNumber(msg.masterVolume, 0, 2.0, room.masterVolume);
    this._broadcastToRoom(room, {
      type: 'room:master-volume',
      masterVolume: room.masterVolume,
    });
  }

  _updateClientStats(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta || !meta.roomCode) return;
    const room = this.rooms.get(meta.roomCode);
    if (!room) return;

    const now = Date.now();
    const cushionMs = clampNumber(msg.cushionMs, 0, 120, 0);
    meta.stats = {
      rttMs: finiteOrNull(msg.rttMs),
      syncErrorMs: finiteOrNull(msg.syncErrorMs),
      bufferMs: finiteOrNull(msg.bufferMs),
      trimMs: clampNumber(msg.trimMs, -500, 500, meta.stats.trimMs || 0),
      status: sanitizeText(msg.status, 24, meta.stats.status),
      cushionMs,
      autoSync: msg.autoSync !== undefined ? Boolean(msg.autoSync) : (meta.stats.autoSync ?? true),
      resyncCount: clampNumber(msg.resyncCount, 0, 999999, meta.stats.resyncCount || 0),
      updatedAt: now,
    };

    this._syncSharedRoomLatency(room, now);
    this._broadcastRoomState(room);
  }

  _syncSharedRoomLatency(room, now = Date.now()) {
    const baseMs = Number.isFinite(room.baseTargetLatencyMs) ? room.baseTargetLatencyMs : room.targetLatencyMs;
    let maxNeededCushion = 0;
    let activeReceivers = 0;

    for (const memberId of room.members) {
      const m = this.clientMeta.get(memberId);
      if (!m || !m.stats) continue;
      const st = m.stats.status;
      if (st !== 'synced' && st !== 'syncing' && st !== 'buffering') continue;
      if (m.stats.updatedAt && now - m.stats.updatedAt > 8000) continue;
      activeReceivers++;
      if (Number.isFinite(m.stats.cushionMs) && m.stats.cushionMs > maxNeededCushion) {
        maxNeededCushion = m.stats.cushionMs;
      }
    }

    if (activeReceivers === 0) return;

    const desiredLift = maxNeededCushion >= 8 ? Math.min(110, Math.ceil(maxNeededCushion / 10) * 10) : 0;
    const desiredTarget = clampNumber(baseMs + desiredLift, 60, 2000, baseMs);
    const current = room.targetLatencyMs;
    const sinceAdjust = now - (room.lastLatencyAdjustAt || 0);

    let nextTarget = current;
    if (desiredTarget >= current + 10 && sinceAdjust >= 800) {
      // Lift shared room target to match the highest active browser cushion so phones + browsers stay locked together
      nextTarget = desiredTarget;
    } else if (desiredLift === 0 && current > baseMs && sinceAdjust >= (room.autoSync !== false ? 2000 : 6000)) {
      // Relax gently (-10ms steps) back to the host's base setting once every receiver has 0 cushion
      nextTarget = Math.max(baseMs, current - 10);
    }

    if (nextTarget !== current) {
      room.targetLatencyMs = nextTarget;
      room.lastLatencyAdjustAt = now;
      this._broadcastToRoom(room, {
        type: 'room:target-latency',
        targetLatencyMs: nextTarget,
        baseTargetLatencyMs: baseMs,
        autoAdjusted: nextTarget !== baseMs,
      });
    }
  }

  _renameClient(client, msg) {
    const meta = this.clientMeta.get(client.id);
    if (!meta) return;
    meta.name = sanitizeText(msg.name, 28, meta.name);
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

  _serializeRoom(room) {
    const members = [];
    for (const id of room.members) {
      const meta = this.clientMeta.get(id);
      if (!meta) continue;
      members.push({
        id,
        name: meta.name,
        role: meta.role,
        deviceType: meta.deviceType,
        stats: meta.stats,
      });
    }
    return {
      code: room.code,
      title: room.title,
      hostName: room.hostName || 'Host',
      hostId: room.hostId,
      targetLatencyMs: room.targetLatencyMs,
      baseTargetLatencyMs: room.baseTargetLatencyMs ?? room.targetLatencyMs,
      autoSync: room.autoSync !== false,
      masterVolume: room.masterVolume,
      streamConfig: room.streamConfig,
      members,
    };
  }

  _broadcastRoomState(room) {
    this._broadcastToRoom(room, {
      type: 'room:state',
      room: this._serializeRoom(room),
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
