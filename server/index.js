import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { getLanAddresses } from './network.js';
import { RoomManager } from './rooms.js';
import { TunnelManager } from './tunnel.js';
import { attachWebSocketServer } from './ws.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const MOBILE_VERSION_FILE = path.resolve(__dirname, '../mobileApp/version.json');
const LOCAL_APK_FILE = path.resolve(PUBLIC_DIR, 'downloads/waveJam-android.apk');
const DEFAULT_RELEASE_MANIFEST_URL =
  process.env.WAVEJAM_RELEASE_MANIFEST_URL ||
  'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-release.json';
const DEFAULT_APK_DOWNLOAD_URL =
  process.env.WAVEJAM_APK_DOWNLOAD_URL ||
  'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function readLocalAppVersionFallback() {
  try {
    if (fs.existsSync(MOBILE_VERSION_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MOBILE_VERSION_FILE, 'utf8'));
      const code = Number(parsed?.versionCode);
      const name = String(parsed?.versionName || '').trim();
      if (Number.isFinite(code) && code > 0 && name) {
        return {
          versionCode: code,
          versionName: name,
          notes: String(parsed?.notes || '').trim(),
        };
      }
    }
  } catch {
    // ignore invalid local version file
  }
  return {
    versionCode: 19,
    versionName: '1.0.19',
    notes: 'WaveJam Android app with Offline Hotspot & Online Anywhere audio sync.',
  };
}

let cachedAppRelease = null;
let cachedAppReleaseAt = 0;

async function getLatestAppRelease({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedAppRelease && now - cachedAppReleaseAt < 5 * 60 * 1000) {
    return cachedAppRelease;
  }
  const fallback = readLocalAppVersionFallback();
  let nextRelease = {
    versionCode: fallback.versionCode,
    versionName: fallback.versionName,
    downloadUrl: DEFAULT_APK_DOWNLOAD_URL,
    sizeBytes: null,
    publishedAt: null,
    notes: fallback.notes,
    source: 'fallback',
  };

  try {
    const res = await fetch(DEFAULT_RELEASE_MANIFEST_URL, {
      redirect: 'follow',
      headers: { Accept: 'application/json', 'User-Agent': 'waveJam-Server' },
      signal: AbortSignal.timeout(4500),
    });
    if (res.ok) {
      const json = await res.json();
      const remoteCode = Number(json?.versionCode);
      const remoteName = String(json?.versionName || '').trim();
      if (Number.isFinite(remoteCode) && remoteCode > 0 && remoteName) {
        const rawDl = String(json?.downloadUrl || DEFAULT_APK_DOWNLOAD_URL).trim();
        const taggedDl =
          rawDl.includes('/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk') &&
          /^\d+\.\d+\.\d+/.test(remoteName)
            ? `https://github.com/Anubhav-Akhil/waveJam/releases/download/v${remoteName.replace(/^v/i, '')}/waveJam-android.apk`
            : rawDl;
        nextRelease = {
          versionCode: remoteCode,
          versionName: remoteName,
          downloadUrl: taggedDl,
          sizeBytes: Number.isFinite(Number(json?.sizeBytes)) ? Number(json.sizeBytes) : null,
          publishedAt: json?.publishedAt ? String(json.publishedAt) : null,
          notes: String(json?.notes || fallback.notes),
          source: 'github-release',
        };
      }
    }
  } catch {
    // Keep fallback metadata cleanly when offline or pre-release
  }

  cachedAppRelease = nextRelease;
  cachedAppReleaseAt = now;
  return nextRelease;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function isLocalControlRequest(req) {
  const remote = req.socket?.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers.forwarded);
  return isLoopback && !proxied;
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let len = 0;
    req.on('data', (chunk) => {
      len += chunk.length;
      if (len > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, pathname) {
  let cleanPath = pathname === '/' ? '/index.html' : pathname;
  if (cleanPath === '/favicon.ico') cleanPath = '/favicon-32.png';
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(resolved, (err, stats) => {
    if (err || !stats.isFile()) {
      // Fallback to index.html for unknown page routes without an extension
      if (!path.extname(cleanPath)) {
        const indexPath = path.join(PUBLIC_DIR, 'index.html');
        fs.readFile(indexPath, (idxErr, content) => {
          if (idxErr) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
          res.end(content);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const compressible = ext === '.html' || ext === '.css' || ext === '.js' || ext === '.svg' || ext === '.json';
    const acceptsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');

    if (compressible && acceptsGzip && stats.size >= 1024) {
      fs.readFile(resolved, (readErr, rawBuf) => {
        if (readErr) {
          res.writeHead(500);
          res.end('Internal Error');
          return;
        }
        zlib.gzip(rawBuf, { level: 6 }, (gzErr, gzBuf) => {
          if (gzErr) {
            res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
            res.end(rawBuf);
            return;
          }
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Encoding': 'gzip',
            'Vary': 'Accept-Encoding',
            'Cache-Control': 'no-store',
          });
          res.end(gzBuf);
        });
      });
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(resolved).pipe(res);
  });
}

export function createWaveJamServer({ port = Number(process.env.PORT) || 3000, sslCert, sslKey } = {}) {
  const roomManager = new RoomManager();
  const tunnelManager = new TunnelManager({ port });

  const requestHandler = async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS' && reqUrl.pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      sendJson(res, 200, { ok: true, ...roomManager.getSummary() });
      return;
    }

    if (reqUrl.pathname === '/api/app/latest') {
      const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
      const rel = await getLatestAppRelease({ forceRefresh });
      const versionedDownloadPath = rel.versionName
        ? `/download/waveJam.apk?v=${encodeURIComponent(rel.versionName)}`
        : '/download/waveJam.apk';
      sendJson(res, 200, {
        ok: true,
        available: true,
        versionCode: rel.versionCode,
        versionName: rel.versionName,
        downloadPath: '/download/waveJam.apk',
        versionedDownloadPath,
        downloadUrl: rel.downloadUrl,
        sizeBytes: rel.sizeBytes,
        publishedAt: rel.publishedAt,
        notes: rel.notes,
        source: rel.source,
      });
      return;
    }

    if (reqUrl.pathname === '/download/waveJam.apk') {
      if (fs.existsSync(LOCAL_APK_FILE)) {
        const st = fs.statSync(LOCAL_APK_FILE);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES['.apk'],
          'Content-Length': st.size,
          'Content-Disposition': 'attachment; filename="waveJam-android.apk"',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(LOCAL_APK_FILE).pipe(res);
        return;
      }
      const rel = await getLatestAppRelease();
      res.writeHead(302, {
        Location: rel.downloadUrl || DEFAULT_APK_DOWNLOAD_URL,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/api/online-status') {
      sendJson(res, 200, { ok: true, ...tunnelManager.getStatus() });
      return;
    }

    if (reqUrl.pathname === '/api/tunnel/start' && req.method === 'POST') {
      if (!isLocalControlRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'Tunnel control is restricted to local Host access.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const status = await tunnelManager.start(body.provider || 'auto');
        sendJson(res, 200, { ok: true, ...status });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message, ...tunnelManager.getStatus() });
      }
      return;
    }

    if (reqUrl.pathname === '/api/tunnel/stop' && req.method === 'POST') {
      if (!isLocalControlRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'Tunnel control is restricted to local Host access.' });
        return;
      }
      const status = tunnelManager.stop();
      sendJson(res, 200, { ok: true, ...status });
      return;
    }

    if (reqUrl.pathname === '/api/online/custom-url' && req.method === 'POST') {
      if (!isLocalControlRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'Custom relay setting is restricted to local Host access.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const status = tunnelManager.setCustomUrl(body.url || '');
        sendJson(res, 200, { ok: true, ...status });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (reqUrl.pathname === '/api/network-info') {
      const addr = server.address();
      const activePort = typeof addr === 'object' && addr ? addr.port : port;
      const protocol = useHttps ? 'https' : 'http';
      const lanAddresses = getLanAddresses();
      const tunnel = tunnelManager.getStatus();
      sendJson(res, 200, {
        protocol,
        port: activePort,
        lanAddresses,
        publicUrl: tunnel.effectivePublicUrl,
        tunnel,
        recommendedOrigin: tunnel.effectivePublicUrl
          || (lanAddresses[0]
            ? `${protocol}://${lanAddresses[0].address}:${activePort}`
            : `${protocol}://localhost:${activePort}`),
      });
      return;
    }

    serveStaticFile(req, res, reqUrl.pathname);
  };

  const certPath = sslCert || process.env.SSL_CERT;
  const keyPath = sslKey || process.env.SSL_KEY;
  const useHttps = Boolean(certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath));

  const server = useHttps
    ? https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, requestHandler)
    : http.createServer(requestHandler);

  const wsServer = attachWebSocketServer(server, (client) => {
    roomManager.handleConnection(client);
  });

  return {
    server,
    roomManager,
    tunnelManager,
    wsServer,
    useHttps,
    start(listenPort = port, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, host, () => {
          server.off('error', reject);
          const addr = server.address();
          if (typeof addr === 'object' && addr?.port) {
            tunnelManager.setPort(addr.port);
          }
          resolve(addr);
        });
      });
    },
    close() {
      tunnelManager.stop();
      wsServer.closeAll();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const app = createWaveJamServer();
  const addr = await app.start();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  const proto = app.useHttps ? 'https' : 'http';
  const lans = getLanAddresses();

  console.log('\n  WaveJam — Multi-Device Synced Audio Server');
  console.log('  ──────────────────────────────────────────');
  console.log(`  Host Browser (Capture):  ${proto}://localhost:${port}`);
  if (lans.length > 0) {
    console.log(`  LAN Join (Phones/PCs):   ${proto}://${lans[0].address}:${port}  (${lans[0].name})`);
    for (const extra of lans.slice(1)) {
      console.log(`  Alt Network Interface:   ${proto}://${extra.address}:${port}  (${extra.name})`);
    }
  } else {
    console.log('  LAN Join:                No external IPv4 detected');
  }
  console.log('');
}
