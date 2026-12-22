import { RoomManager, generateClientId } from '../server/rooms.js';

export const DEFAULT_RELEASE_MANIFEST_URL =
  'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-release.json';
export const DEFAULT_APK_DOWNLOAD_URL =
  'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk';

export function resolveTaggedApkUrl(rawUrl, versionName) {
  const cleanUrl = String(rawUrl || '').trim();
  const ver = String(versionName || '').trim().replace(/^v/i, '');
  if (
    /^\d+\.\d+\.\d+(?:[-+.\w]*)?$/.test(ver) &&
    (!cleanUrl || cleanUrl.includes('/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk'))
  ) {
    return `https://github.com/Anubhav-Akhil/waveJam/releases/download/v${ver}/waveJam-android.apk`;
  }
  return cleanUrl || DEFAULT_APK_DOWNLOAD_URL;
}

const FALLBACK_APP_RELEASE = {
  versionCode: 37,
  versionName: '1.0.37',
  downloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/download/v1.0.37/waveJam-android.apk',
  arm64DownloadUrl: null,
  arm64SizeBytes: null,
  armv7DownloadUrl: null,
  armv7SizeBytes: null,
  sizeBytes: null,
  publishedAt: null,
  notes: 'WaveJam Android app with Online Anywhere, Offline Hotspot jam mode, and in-app updates.',
  source: 'fallback',
};

let cachedAppRelease = null;
let cachedAppReleaseAt = 0;
let inflightAppReleasePromise = null;

export async function fetchLatestAppRelease({ forceRefresh = false, fetchImpl = globalThis.fetch } = {}) {
  const now = Date.now();
  const useMemCache = !forceRefresh && fetchImpl === globalThis.fetch;
  if (useMemCache && cachedAppRelease && now - cachedAppReleaseAt < 5 * 60 * 1000) {
    return cachedAppRelease;
  }
  if (useMemCache && inflightAppReleasePromise) {
    return inflightAppReleasePromise;
  }

  const task = (async () => {
    let next = { ...FALLBACK_APP_RELEASE };
    try {
      const res = await fetchImpl(DEFAULT_RELEASE_MANIFEST_URL, {
        redirect: 'follow',
        headers: { Accept: 'application/json', 'User-Agent': 'waveJam-Worker' },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(4500) : undefined,
      });
      if (res.ok) {
        const json = await res.json();
        const code = Number(json?.versionCode);
        const name = String(json?.versionName || '').trim();
        if (Number.isFinite(code) && code > 0 && name) {
          next = {
            versionCode: code,
            versionName: name,
            downloadUrl: resolveTaggedApkUrl(json?.downloadUrl, name),
            arm64DownloadUrl: json?.arm64DownloadUrl ? String(json.arm64DownloadUrl) : null,
            arm64SizeBytes: Number.isFinite(Number(json?.arm64SizeBytes)) ? Number(json.arm64SizeBytes) : null,
            armv7DownloadUrl: json?.armv7DownloadUrl ? String(json.armv7DownloadUrl) : null,
            armv7SizeBytes: Number.isFinite(Number(json?.armv7SizeBytes)) ? Number(json.armv7SizeBytes) : null,
            sizeBytes: Number.isFinite(Number(json?.sizeBytes)) ? Number(json.sizeBytes) : null,
            publishedAt: json?.publishedAt ? String(json.publishedAt) : null,
            notes: String(json?.notes || FALLBACK_APP_RELEASE.notes),
            source: 'github-release',
          };
        }
      }
    } catch {
      // Keep safe fallback if GitHub Releases is momentarily unreachable
    }

    if (fetchImpl === globalThis.fetch || !cachedAppRelease) {
      cachedAppRelease = next;
      cachedAppReleaseAt = Date.now();
    }
    return next;
  })();

  if (useMemCache) {
    inflightAppReleasePromise = task;
  }
  try {
    return await task;
  } finally {
    if (inflightAppReleasePromise === task) {
      inflightAppReleasePromise = null;
    }
  }
}

function jsonResponse(status, data, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      ...extraHeaders,
    },
  });
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * Runtime-portable WaveJam Worker request router shared between Cloudflare Workers
 * and Node.js unit/integration tests.
 */
export async function handleWorkerRequest(request, env, options = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();

  if (upgrade === 'websocket' && (path === '/' || path === '/ws')) {
    const locationHint = options.locationHint || 'apac';
    const relayId = env.WAVEJAM_RELAY.idFromName('wavejam-relay-v1');
    const stub = env.WAVEJAM_RELAY.get(relayId, { locationHint });
    return stub.fetch(request);
  }

  if (request.method === 'OPTIONS' && path.startsWith('/api/')) {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    });
  }

  if (path === '/api/health') {
    if (url.searchParams.get('stats') === '1' && env.WAVEJAM_RELAY) {
      const relayId = env.WAVEJAM_RELAY.idFromName('wavejam-relay-v1');
      const stub = env.WAVEJAM_RELAY.get(relayId, { locationHint: options.locationHint || 'apac' });
      return stub.fetch(request);
    }
    return jsonResponse(200, {
      ok: true,
      mode: 'cloudflare-workers',
      activeRooms: 0,
      connectedClients: 0,
    });
  }

  if (path === '/api/app/latest') {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const rel = await fetchLatestAppRelease({ forceRefresh, fetchImpl: options.fetchImpl });
    const verEnc = rel.versionName ? encodeURIComponent(rel.versionName) : '';
    const versionedDownloadPath = verEnc ? `/download/waveJam.apk?v=${verEnc}` : '/download/waveJam.apk';
    const arm64DownloadPath = rel.arm64DownloadUrl && verEnc
      ? `/download/waveJam.apk?v=${verEnc}&arch=arm64`
      : null;
    const armv7DownloadPath = rel.armv7DownloadUrl && verEnc
      ? `/download/waveJam.apk?v=${verEnc}&arch=armv7`
      : null;
    return jsonResponse(
      200,
      {
        ok: true,
        available: true,
        versionCode: rel.versionCode,
        versionName: rel.versionName,
        downloadPath: '/download/waveJam.apk',
        versionedDownloadPath,
        arm64DownloadPath,
        arm64SizeBytes: rel.arm64SizeBytes,
        arm64DownloadUrl: arm64DownloadPath ? `${url.origin}${arm64DownloadPath}` : null,
        armv7DownloadPath,
        armv7SizeBytes: rel.armv7SizeBytes,
        armv7DownloadUrl: armv7DownloadPath ? `${url.origin}${armv7DownloadPath}` : null,
        downloadUrl: `${url.origin}${versionedDownloadPath}`,
        upstreamUrl: rel.downloadUrl,
        sizeBytes: rel.sizeBytes,
        publishedAt: rel.publishedAt,
        notes: rel.notes,
        source: rel.source,
      },
      forceRefresh ? {} : { 'Cache-Control': 'public, max-age=30, s-maxage=120' }
    );
  }

  if (path === '/download/waveJam.apk') {
    const rel = await fetchLatestAppRelease({ fetchImpl: options.fetchImpl });
    const vParam = (url.searchParams.get('v') || '').trim();
    const archParam = (url.searchParams.get('arch') || '').trim().toLowerCase();

    // Redirect unversioned requests to the same-origin immutable versioned URL so Cloudflare Edge caches cleanly
    if (!vParam && rel.versionName) {
      const archSuffix = archParam === 'arm64' || archParam === 'armv7' ? `&arch=${archParam}` : '';
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${url.origin}/download/waveJam.apk?v=${encodeURIComponent(rel.versionName)}${archSuffix}`,
          'Cache-Control': 'public, max-age=30, s-maxage=60',
        },
      });
    }

    const cleanTagVer = vParam.replace(/^v/i, '');
    const wantArm64 = archParam === 'arm64' && Boolean(rel.arm64DownloadUrl);
    const wantArmv7 = archParam === 'armv7' && Boolean(rel.armv7DownloadUrl);
    const expectedSize = wantArm64
      ? rel.arm64SizeBytes
      : wantArmv7
        ? rel.armv7SizeBytes
        : rel.sizeBytes;
    let targetUrl;
    if (vParam && cleanTagVer !== rel.versionName && /^\d+\.\d+\.\d+(?:[-+.\w]*)?$/.test(cleanTagVer)) {
      const assetName =
        archParam === 'arm64'
          ? 'waveJam-arm64.apk'
          : archParam === 'armv7'
            ? 'waveJam-armv7.apk'
            : 'waveJam-android.apk';
      targetUrl = `https://github.com/Anubhav-Akhil/waveJam/releases/download/v${cleanTagVer}/${assetName}`;
    } else if (wantArm64) {
      targetUrl = rel.arm64DownloadUrl;
    } else if (wantArmv7) {
      targetUrl = rel.armv7DownloadUrl;
    } else {
      targetUrl = resolveTaggedApkUrl(rel.downloadUrl, rel.versionName);
    }

    if (request.method === 'HEAD' && Number.isFinite(expectedSize) && expectedSize > 0 && cleanTagVer === rel.versionName) {
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(expectedSize),
          'Content-Disposition': 'attachment; filename="waveJam-android.apk"',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600, s-maxage=604800, immutable',
        },
      });
    }

    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const rangeHeader = request.headers.get('Range');
    const upstreamHeaders = {
      'User-Agent': 'waveJam-Worker',
      'Accept-Encoding': 'identity',
    };
    if (rangeHeader) {
      upstreamHeaders.Range = rangeHeader;
    }

    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const connectTimer = ac ? setTimeout(() => ac.abort(), 8000) : null;
    try {
      const upstream = await fetchImpl(targetUrl, {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        redirect: 'follow',
        headers: upstreamHeaders,
        cf: { cacheEverything: true, cacheTtl: 604800 },
        ...(ac ? { signal: ac.signal } : {}),
      });
      if (connectTimer !== null) clearTimeout(connectTimer);

      if (upstream.ok && (request.method === 'HEAD' || upstream.body)) {
        const outHeaders = new Headers();
        outHeaders.set('Content-Type', 'application/vnd.android.package-archive');
        outHeaders.set('Content-Disposition', 'attachment; filename="waveJam-android.apk"');
        outHeaders.set('Accept-Ranges', 'bytes');

        const len = upstream.headers.get('Content-Length');
        if (len) {
          outHeaders.set('Content-Length', len);
        } else if (!rangeHeader && Number.isFinite(expectedSize) && expectedSize > 0 && cleanTagVer === rel.versionName) {
          outHeaders.set('Content-Length', String(expectedSize));
        }
        const contentRange = upstream.headers.get('Content-Range');
        if (upstream.status === 206 && contentRange) {
          outHeaders.set('Content-Range', contentRange);
        }
        const etag = upstream.headers.get('ETag');
        if (etag) {
          outHeaders.set('ETag', etag);
        } else if (vParam) {
          outHeaders.set('ETag', `"wavejam-${vParam}-${archParam || 'univ'}"`);
        }
        outHeaders.set(
          'Cache-Control',
          upstream.status === 206 || rangeHeader
            ? 'no-store'
            : 'public, max-age=3600, s-maxage=604800, immutable'
        );
        return new Response(request.method === 'HEAD' ? null : upstream.body, {
          status: upstream.status,
          headers: outHeaders,
        });
      }
    } catch {
      if (connectTimer !== null) clearTimeout(connectTimer);
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: targetUrl,
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path === '/api/online-status') {
    return jsonResponse(200, {
      ok: true,
      status: 'online',
      activeProvider: 'cloudflare',
      publicUrl: url.origin,
      effectivePublicUrl: url.origin,
      customUrl: '',
      error: '',
      engines: { cloudflared: false, ngrok: false, ssh: false },
    });
  }

  if (path === '/api/network-info') {
    const tunnel = {
      status: 'online',
      activeProvider: 'cloudflare',
      publicUrl: url.origin,
      effectivePublicUrl: url.origin,
      customUrl: '',
      error: '',
      engines: { cloudflared: false, ngrok: false, ssh: false },
    };
    return jsonResponse(200, {
      protocol: 'https',
      port: 443,
      lanAddresses: [],
      publicUrl: url.origin,
      tunnel,
      recommendedOrigin: url.origin,
    });
  }

  if (
    (path === '/api/tunnel/start' || path === '/api/tunnel/stop' || path === '/api/online/custom-url') &&
    request.method === 'POST'
  ) {
    return jsonResponse(403, {
      ok: false,
      error: 'Tunnel control is restricted to local Host access.',
    });
  }

  if (!env.ASSETS) {
    return new Response('Not Found', { status: 404 });
  }

  if (path === '/favicon.ico') {
    const iconUrl = new URL('/favicon-32.png', url.origin);
    return env.ASSETS.fetch(new Request(iconUrl.toString(), request));
  }

  const assetRes = await env.ASSETS.fetch(request);
  if (assetRes.status === 404 && !path.includes('.', path.lastIndexOf('/'))) {
    const indexUrl = new URL('/index.html', url.origin);
    return env.ASSETS.fetch(new Request(indexUrl.toString(), request));
  }
  return assetRes;
}

/**
 * Hibernation-capable Durable Object core wrapping RoomManager for sub-30ms
 * multi-device audio relay on Cloudflare Workers without credit card or egress caps.
 */
export function createWaveJamRelayCore(ctx, env, options = {}) {
  const createPair = options.createWebSocketPair || (() => new WebSocketPair());
  const createUpgradeResponse =
    options.createUpgradeResponse || ((client) => new Response(null, { status: 101, webSocket: client }));

  const socketsById = new Map();
  const lastMetaPersistAt = new Map();
  let graceDeadlines = {};
  let persistChain = Promise.resolve();
  let hydrated = false;
  let hydratePromise = null;

  function queueStorageWork(workFn) {
    persistChain = persistChain.then(workFn).catch(() => {});
    if (typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(persistChain);
    }
    return persistChain;
  }

  function schedulePersistRooms() {
    const roomsSnapshot = roomManager.exportRoomsSnapshot();
    const deadlinesSnapshot = { ...graceDeadlines };
    return queueStorageWork(() =>
      ctx.storage.put({
        rooms: roomsSnapshot,
        graceDeadlines: deadlinesSnapshot,
      })
    );
  }

  function scheduleNextAlarmLocked() {
    const times = Object.values(graceDeadlines).filter((ts) => Number.isFinite(ts));
    if (times.length === 0) {
      return queueStorageWork(() => ctx.storage.deleteAlarm?.());
    }
    const nextAt = Math.min(...times);
    return queueStorageWork(() => ctx.storage.setAlarm(nextAt));
  }

  function makeClientProxy(ws, id) {
    return {
      id,
      readyState: 1,
      bufferedAmount: 0,
      sendText(data) {
        try {
          const str = typeof data === 'string' ? data : JSON.stringify(data);
          ws.send(str);
          return true;
        } catch {
          return false;
        }
      },
      sendBinary(buffer) {
        try {
          const u8 = toUint8Array(buffer);
          if (!u8) return false;
          ws.send(u8);
          return true;
        } catch {
          return false;
        }
      },
      close(code = 1000, reason = '') {
        this.readyState = 3;
        try {
          ws.close(code, reason);
        } catch {
          // ignore already closed socket
        }
      },
    };
  }

  const roomManager = new RoomManager({
    nowMs: () => Date.now(),
    onClientMetaMutation(clientId, meta, _mgr, opts) {
      const ws = socketsById.get(clientId);
      if (!ws || !meta) return;
      const now = Date.now();
      if (opts?.statsOnly && now - (lastMetaPersistAt.get(clientId) || 0) < 10000) {
        return;
      }
      lastMetaPersistAt.set(clientId, now);
      try {
        ws.serializeAttachment({
          id: clientId,
          roomCode: meta.roomCode,
          name: meta.name,
          deviceType: meta.deviceType,
          role: meta.role,
          spatialMode: meta.spatialMode || 'stereo',
          stats: meta.stats,
        });
      } catch {
        // ignore closed socket attachment updates
      }
    },
    onRoomMutation() {
      schedulePersistRooms();
    },
    scheduleHostGrace(roomCode, delayMs) {
      graceDeadlines[roomCode] = Date.now() + delayMs;
      schedulePersistRooms();
      scheduleNextAlarmLocked();
    },
    cancelHostGrace(roomCode) {
      if (roomCode in graceDeadlines) {
        delete graceDeadlines[roomCode];
        schedulePersistRooms();
        scheduleNextAlarmLocked();
      }
    },
  });

  async function ensureHydrated() {
    if (hydrated) return;
    if (!hydratePromise) {
      hydratePromise = (async () => {
        const storedRooms = await ctx.storage.get('rooms');
        const storedDeadlines = await ctx.storage.get('graceDeadlines');
        if (storedDeadlines && typeof storedDeadlines === 'object') {
          graceDeadlines = { ...storedDeadlines };
        }

        const activeIds = new Set();
        const openSockets = typeof ctx.getWebSockets === 'function' ? ctx.getWebSockets() : [];
        for (const ws of openSockets) {
          let att = null;
          try {
            att = ws.deserializeAttachment();
          } catch {
            att = null;
          }
          const tags = typeof ctx.getTags === 'function' ? ctx.getTags(ws) : [];
          const id = att?.id || tags?.[0] || generateClientId();
          activeIds.add(id);
          socketsById.set(id, ws);
          const proxy = makeClientProxy(ws, id);
          roomManager.restoreClientMeta(proxy, att);
        }

        roomManager.importRoomsSnapshot(storedRooms, activeIds);
        hydrated = true;
      })();
    }
    await hydratePromise;
  }

  function resolveClientProxy(ws) {
    let att = null;
    try {
      att = ws.deserializeAttachment();
    } catch {
      att = null;
    }
    const id = att?.id || (typeof ctx.getTags === 'function' ? ctx.getTags(ws)?.[0] : null);
    if (!id) return null;
    const existing = roomManager.clientMeta.get(id)?.client;
    if (existing) return existing;
    socketsById.set(id, ws);
    const proxy = makeClientProxy(ws, id);
    roomManager.restoreClientMeta(proxy, att);
    return proxy;
  }

  return {
    roomManager,

    async fetch(request) {
      await ensureHydrated();
      const url = new URL(request.url);
      if (url.pathname === '/api/health') {
        return jsonResponse(200, {
          ok: true,
          mode: 'cloudflare-workers',
          ...roomManager.getSummary(),
        });
      }

      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket Upgrade', { status: 426 });
      }

      const pair = createPair();
      const [client, server] = Array.isArray(pair) ? pair : [pair[0] || pair.client, pair[1] || pair.server];
      const clientId = generateClientId();

      ctx.acceptWebSocket(server, [clientId]);
      socketsById.set(clientId, server);
      const proxy = makeClientProxy(server, clientId);
      roomManager.registerClient(proxy);
      return createUpgradeResponse(client);
    },

    async webSocketMessage(ws, message) {
      await ensureHydrated();
      const proxy = resolveClientProxy(ws);
      if (!proxy) return;

      if (typeof message === 'string') {
        roomManager.handleControlMessage(proxy, message);
      } else {
        const bytes = toUint8Array(message);
        if (bytes) {
          roomManager.handleBinaryAudio(proxy, bytes);
        }
      }
    },

    async webSocketClose(ws) {
      await ensureHydrated();
      const proxy = resolveClientProxy(ws);
      if (!proxy) return;
      proxy.readyState = 3;
      roomManager.handleDisconnect(proxy);
      socketsById.delete(proxy.id);
      lastMetaPersistAt.delete(proxy.id);
      await persistChain;
    },

    async webSocketError(ws) {
      await ensureHydrated();
      const proxy = resolveClientProxy(ws);
      if (!proxy) return;
      proxy.readyState = 3;
      roomManager.handleDisconnect(proxy);
      socketsById.delete(proxy.id);
      try {
        ws.close(1011, 'WebSocket error');
      } catch {
        // ignore
      }
      await persistChain;
    },

    async alarm() {
      await ensureHydrated();
      const now = Date.now();
      const expired = [];
      for (const [code, ts] of Object.entries(graceDeadlines)) {
        if (!Number.isFinite(ts) || ts <= now + 25) {
          expired.push(code);
        }
      }
      for (const code of expired) {
        delete graceDeadlines[code];
        roomManager.expireHostGrace(code);
      }
      await schedulePersistRooms();
      await scheduleNextAlarmLocked();
    },
  };
}
