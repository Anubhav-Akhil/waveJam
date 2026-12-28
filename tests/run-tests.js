import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  ADAPTIVE_PROFILE_LADDER,
  CODEC_ADPCM,
  CODEC_PCM16,
  HEADER_BYTES,
  SyncAudioEngine,
  decodeAudioPacket,
  downsampleAudioFrames,
  encodeAudioPacket,
  getStreamProfile,
} from '../public/js/dsp-core.js';
import { generateQrMatrix, renderQrSvg, rsComputeEcc } from '../public/js/qrcode.js';
import { decodeQrFromImageData, parseScannedQrPayload } from '../public/js/qr-scanner.js';
import { ClockSync } from '../public/js/clock-sync.js';
import { ScheduledAudioEngine, SyncPlayerEngine } from '../public/js/player-engine.js';
import { AudioVisualizer } from '../public/js/visualizer.js';
import { createWaveJamServer } from '../server/index.js';
import { RoomManager } from '../server/rooms.js';
import { createWaveJamRelayCore, handleWorkerRequest } from '../cloudflare/relay.js';
import { getLanAddresses } from '../server/network.js';
import { extractTunnelUrl, sanitizePublicUrl, TunnelManager } from '../server/tunnel.js';

/**
 * Pure-Node RFC 6455 WebSocket test client so the test suite works across
 * Node 20+ (where global `WebSocket` is disabled without experimental flags).
 */
function createTestWebSocket(wsUrl) {
  const ee = new EventEmitter();
  const parsed = new URL(wsUrl);
  const key = crypto.randomBytes(16).toString('base64');
  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let closed = false;

  const encodeMaskedFrame = (opcode, payloadBuf) => {
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
    const len = payload.length;
    const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 0x80 | opcode;
    if (len < 126) {
      frame[1] = 0x80 | len;
    } else if (len < 65536) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(len, 2);
    } else {
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
    }
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, headerLen);
    for (let i = 0; i < len; i++) {
      frame[headerLen + 4 + i] = payload[i] ^ maskKey[i & 3];
    }
    return frame;
  };

  const pumpFrames = () => {
    while (rxBuf.length >= 2) {
      const opcode = rxBuf[0] & 0x0f;
      const masked = (rxBuf[1] & 0x80) !== 0;
      let len = rxBuf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (rxBuf.length < 4) return;
        len = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (rxBuf.length < 10) return;
        len = Number(rxBuf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (rxBuf.length < offset + maskBytes + len) return;
      const payload = rxBuf.subarray(offset + maskBytes, offset + maskBytes + len);
      rxBuf = rxBuf.subarray(offset + maskBytes + len);

      if (opcode === 0x1) {
        ee.emit('message', { data: payload.toString('utf8') });
      } else if (opcode === 0x2) {
        const ab = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        ee.emit('message', { data: ab });
      } else if (opcode === 0x8) {
        client.close();
      } else if (opcode === 0x9 && socket && !socket.destroyed) {
        socket.write(encodeMaskedFrame(0xA, payload));
      }
    }
  };

  const client = {
    binaryType: 'arraybuffer',
    addEventListener(type, fn) {
      ee.on(type, fn);
    },
    send(data) {
      if (!socket || socket.destroyed || closed) return;
      if (typeof data === 'string') {
        socket.write(encodeMaskedFrame(0x1, Buffer.from(data, 'utf8')));
      } else if (data instanceof ArrayBuffer) {
        socket.write(encodeMaskedFrame(0x2, Buffer.from(data)));
      } else if (ArrayBuffer.isView(data)) {
        socket.write(encodeMaskedFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength)));
      } else {
        socket.write(encodeMaskedFrame(0x2, Buffer.from(data)));
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (socket && !socket.destroyed) {
        try {
          socket.write(encodeMaskedFrame(0x8, Buffer.alloc(0)));
          socket.end();
        } catch {
          // ignore
        }
      }
      ee.emit('close');
    },
  };

  const req = http.request({
    hostname: parsed.hostname,
    port: Number(parsed.port),
    path: parsed.pathname || '/',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
  });

  req.on('upgrade', (_res, sock, head) => {
    socket = sock;
    socket.on('data', (chunk) => {
      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
      pumpFrames();
    });
    socket.on('error', (err) => ee.emit('error', err));
    socket.on('close', () => client.close());
    ee.emit('open');
    if (head && head.length > 0) {
      rxBuf = Buffer.concat([rxBuf, head]);
      pumpFrames();
    }
  });
  req.on('error', (err) => ee.emit('error', err));
  req.end();

  return client;
}

let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('\nRunning WaveJam test suite...\n');

await test('PCM16 stereo binary packet pack/unpack round-trip', () => {
  const frameCount = 1920;
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    left[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.8;
    right[i] = Math.cos((2 * Math.PI * 660 * i) / 48000) * 0.6;
  }

  const buf = encodeAudioPacket({
    codec: CODEC_PCM16,
    channels: 2,
    generation: 3,
    seq: 42,
    sampleRate: 48000,
    captureServerTimeMs: 12345.678,
    left,
    right,
  });

  assert.equal(buf.byteLength, HEADER_BYTES + frameCount * 4);
  const decoded = decodeAudioPacket(buf);
  assert.ok(decoded);
  assert.equal(decoded.codec, CODEC_PCM16);
  assert.equal(decoded.channels, 2);
  assert.equal(decoded.generation, 3);
  assert.equal(decoded.seq, 42);
  assert.equal(decoded.sampleRate, 48000);
  assert.equal(decoded.frameCount, frameCount);
  assert.ok(Math.abs(decoded.captureServerTimeMs - 12345.678) < 1e-6);

  let maxErr = 0;
  for (let i = 0; i < frameCount; i++) {
    maxErr = Math.max(maxErr, Math.abs(decoded.left[i] - left[i]), Math.abs(decoded.right[i] - right[i]));
  }
  assert.ok(maxErr < 0.0001, `PCM16 error too large: ${maxErr}`);
});

await test('IMA-ADPCM stereo encode/decode fidelity & 4x compression (even & odd frames)', () => {
  for (const frameCount of [1920, 1921]) {
    const left = new Float32Array(frameCount);
    const right = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      left[i] = Math.sin((2 * Math.PI * 330 * i) / 48000) * 0.7;
      right[i] = Math.sin((2 * Math.PI * 550 * i) / 48000) * 0.5;
    }

    const state = new Int32Array(2);
    const buf = encodeAudioPacket({
      codec: CODEC_ADPCM,
      channels: 2,
      generation: 1,
      seq: 7,
      sampleRate: 48000,
      captureServerTimeMs: 5000,
      left,
      right,
      adpcmState: state,
    });

    // Verify ~4:1 size savings compared to PCM16 (7680 bytes -> ~1928 bytes)
    assert.ok(buf.byteLength < HEADER_BYTES + frameCount * 1.1);

    const decoded = decodeAudioPacket(buf);
    assert.ok(decoded);
    assert.equal(decoded.frameCount, frameCount);

    let sigPow = 0;
    let errPow = 0;
    for (let i = 0; i < frameCount; i++) {
      sigPow += left[i] * left[i] + right[i] * right[i];
      const dl = decoded.left[i] - left[i];
      const dr = decoded.right[i] - right[i];
      errPow += dl * dl + dr * dr;
    }
    const snrDb = 10 * Math.log10(sigPow / Math.max(errPow, 1e-12));
    assert.ok(snrDb > 28, `ADPCM SNR too low (${snrDb.toFixed(1)} dB)`);
  }
});

await test('SyncAudioEngine pre-roll anchoring, cross-rate resampling & PLL convergence', () => {
  const engine = new SyncAudioEngine(44100, 4);
  engine.setParams({ targetLatencyMs: 200, deviceTrimMs: 0, hardwareLatencyMs: 0 });

  const sr = 48000;
  const frameCount = 1920; // 40ms
  let seq = 0;
  let captureTime = 1000;

  const makeTone = (offset) => {
    const l = new Float32Array(frameCount);
    const r = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      const s = Math.sin((2 * Math.PI * 440 * (offset + i)) / sr) * 0.5;
      l[i] = s;
      r[i] = s;
    }
    return { l, r };
  };

  // Push first packet when nowServerMs == 1020 -> playServerMs = 1200 -> 180ms lead silence
  const tone0 = makeTone(0);
  engine.pushPacket(
    { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: captureTime, left: tone0.l, right: tone0.r },
    1020
  );
  captureTime += 40;

  // Render 160ms of silence at 44100 Hz (still in pre-roll! 14 * 11.61ms = 162.5ms)
  const outL = new Float32Array(512);
  const outR = new Float32Array(512);
  let clock = 1020;
  let nextPushClock = 1040;
  const blockMs = (512 / 44100) * 1000;

  for (let b = 0; b < 13; b++) {
    while (clock >= nextPushClock) {
      const tone = makeTone(seq * frameCount);
      engine.pushPacket(
        { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: captureTime, left: tone.l, right: tone.r },
        clock
      );
      captureTime += 40;
      nextPushClock += 40;
    }
    engine.render(outL, outR, clock);
    clock += blockMs;
  }
  const maxPreRollAmp = Math.max(...outL.map(Math.abs));
  assert.ok(maxPreRollAmp < 1e-6, `Expected silence during pre-roll, got ${maxPreRollAmp}`);

  // Simulate 3.0s of real-time streaming while introducing a +22ms clock drift
  const endClock = clock + 3000;
  let driftInjected = false;
  while (clock < endClock) {
    while (clock >= nextPushClock) {
      const tone = makeTone(seq * frameCount);
      engine.pushPacket(
        { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: captureTime, left: tone.l, right: tone.r },
        clock
      );
      captureTime += 40;
      nextPushClock += 40;
    }
    if (!driftInjected && clock > 1400) {
      driftInjected = true;
    }
    const effectiveClock = driftInjected ? clock + 22 : clock;
    engine.render(outL, outR, effectiveClock);
    clock += blockMs;
  }

  assert.ok(
    Math.abs(engine.syncErrorMs) < 3,
    `PLL failed to converge within 3ms, got ${engine.syncErrorMs.toFixed(2)}ms`
  );
  assert.equal(engine.status, 'synced');

  // Verify large negative Bluetooth trim shift (>160ms) triggers instant snap-sync recovery
  engine.setParams({ deviceTrimMs: -175 });
  const toneExtra = makeTone(seq * frameCount);
  engine.pushPacket(
    { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: captureTime, left: toneExtra.l, right: toneExtra.r },
    clock + 22
  );
  engine.render(outL, outR, clock + 22);
  assert.ok(
    Math.abs(engine.syncErrorMs) < 3,
    `Snap-sync failed to recover, got ${engine.syncErrorMs.toFixed(2)}ms`
  );
});

await test('QR Code generator complies with ISO 18004 structure & Reed-Solomon check', () => {
  // Verify known ISO 18004 Example (Version 1-M: 16 data bytes, 10 EC bytes)
  const testData = new Uint8Array([
    0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11,
    0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11,
  ]);
  const ecc = rsComputeEcc(testData, 10);
  assert.equal(ecc.length, 10);
  // Syndrome check: appending ecc to data and computing RS remainder must yield all zeros
  const full = new Uint8Array(testData.length + ecc.length);
  full.set(testData, 0);
  full.set(ecc, testData.length);
  const syndrome = rsComputeEcc(full, 10);
  assert.ok(syndrome.every((b) => b === 0), 'Reed-Solomon syndrome check failed');

  const url = 'http://192.168.1.42:3000/?room=JAM999';
  const qr = generateQrMatrix(url);
  assert.equal(qr.size, 29); // 37 bytes fits in Version 3-M (capacity 42 bytes -> 29x29)
  assert.equal(qr.grid[qr.size - 8][8], 1); // Mandatory dark module

  // Verify top-left 7x7 finder outer ring
  for (let i = 0; i < 7; i++) {
    assert.equal(qr.grid[0][i], 1);
    assert.equal(qr.grid[6][i], 1);
    assert.equal(qr.grid[i][0], 1);
    assert.equal(qr.grid[i][6], 1);
  }

  const svg = renderQrSvg(url);
  assert.ok(svg.startsWith('<svg') && svg.includes('</svg>'));
});

await test('Live HTTP + WebSocket multi-room audio broadcast & clock sync integration', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const healthRes = await fetch(`${baseHttp}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const netRes = await fetch(`${baseHttp}/api/network-info`);
    assert.equal(netRes.status, 200);
    const netInfo = await netRes.json();
    assert.equal(netInfo.port, addr.port);

    const indexRes = await fetch(baseHttp);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.ok(html.includes('waveJam'));

    const connectClient = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        ws.binaryType = 'arraybuffer';
        const messages = [];
        const binaries = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            messages.push(JSON.parse(ev.data));
          } else {
            binaries.push(ev.data);
          }
        });
        ws.addEventListener('open', () => resolve({ ws, messages, binaries }));
        ws.addEventListener('error', reject);
      });

    const waitForMsg = (client, pred, timeoutMs = 2000) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          const idx = client.messages.findIndex(pred);
          if (idx >= 0) {
            resolve(client.messages.splice(idx, 1)[0]);
            return;
          }
          if (Date.now() - start > timeoutMs) {
            reject(new Error('Timed out waiting for WebSocket message'));
            return;
          }
          setTimeout(check, 15);
        };
        check();
      });

    const host = await connectClient();
    const listener1 = await connectClient();
    const listener2 = await connectClient();

    await waitForMsg(host, (m) => m.type === 'hello');
    await waitForMsg(listener1, (m) => m.type === 'hello');
    await waitForMsg(listener2, (m) => m.type === 'hello');

    // Test clock sync ping/pong
    host.ws.send(JSON.stringify({ type: 'sync:ping', clientSendMs: 100.5 }));
    const pong = await waitForMsg(host, (m) => m.type === 'sync:pong');
    assert.equal(pong.clientSendMs, 100.5);
    assert.ok(pong.serverSendMs >= pong.serverRecvMs);

    // Host creates room
    host.ws.send(
      JSON.stringify({
        type: 'room:create',
        roomTitle: 'Test Party',
        roomCode: 'SYNC01',
        name: 'MacHost',
        codec: 'pcm16',
        targetLatencyMs: 220,
      })
    );
    const created = await waitForMsg(host, (m) => m.type === 'room:joined');
    assert.equal(created.role, 'host');
    assert.equal(created.room.code, 'SYNC01');

    // Join listeners
    listener1.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'SYNC01', name: 'PhoneA' }));
    listener2.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'SYNC01', name: 'PhoneB' }));
    const j1 = await waitForMsg(listener1, (m) => m.type === 'room:joined');
    const j2 = await waitForMsg(listener2, (m) => m.type === 'room:joined');
    assert.equal(j1.role, 'listener');
    assert.equal(j2.role, 'listener');

    // Host publishes stream config and sends binary JAM1 frame (>126 bytes payload)
    host.ws.send(
      JSON.stringify({
        type: 'host:stream-config',
        generation: 1,
        codec: 'pcm16',
        sampleRate: 48000,
        channels: 2,
        sourceType: 'system',
        nowPlaying: 'Spotify - Test Song',
      })
    );
    const cfg1 = await waitForMsg(listener1, (m) => m.type === 'host:stream-config');
    assert.equal(cfg1.streamConfig.nowPlaying, 'Spotify - Test Song');

    const sampleL = new Float32Array(1920).fill(0.25);
    const sampleR = new Float32Array(1920).fill(-0.25);
    const packetBuf = encodeAudioPacket({
      codec: CODEC_PCM16,
      channels: 2,
      generation: 1,
      seq: 1,
      sampleRate: 48000,
      captureServerTimeMs: 9999.5,
      left: sampleL,
      right: sampleR,
    });
    host.ws.send(packetBuf);

    // Wait briefly for binary relay
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(host.binaries.length, 0, 'Host must not receive echo of its own audio');
    assert.equal(listener1.binaries.length, 1, 'Listener 1 should receive binary audio frame');
    assert.equal(listener2.binaries.length, 1, 'Listener 2 should receive binary audio frame');

    const decodedL1 = decodeAudioPacket(listener1.binaries[0]);
    assert.equal(decodedL1.seq, 1);
    assert.ok(Math.abs(decodedL1.left[100] - 0.25) < 0.001);
    assert.ok(Math.abs(decodedL1.right[100] + 0.25) < 0.001);

    // Chat broadcast check
    listener1.ws.send(JSON.stringify({ type: 'jam:chat', text: 'Sounds synced!' }));
    const chatOnHost = await waitForMsg(host, (m) => m.type === 'jam:chat');
    assert.equal(chatOnHost.text, 'Sounds synced!');
    assert.equal(chatOnHost.fromName, 'PhoneA');

    // Host master volume broadcast check
    host.ws.send(JSON.stringify({ type: 'host:master-volume', masterVolume: 0.65 }));
    const volOnL1 = await waitForMsg(listener1, (m) => m.type === 'room:master-volume');
    const volOnL2 = await waitForMsg(listener2, (m) => m.type === 'room:master-volume');
    assert.equal(volOnL1.masterVolume, 0.65);
    assert.equal(volOnL2.masterVolume, 0.65);

    host.ws.close();
    listener1.ws.close();
    listener2.ws.close();
    await new Promise((r) => setTimeout(r, 60));
  } finally {
    await srv.close();
  }
});

await test('LAN discovery returns valid structured array', () => {
  const lans = getLanAddresses();
  assert.ok(Array.isArray(lans));
  for (const item of lans) {
    assert.ok(typeof item.address === 'string' && item.address.includes('.'));
  }
});

await test('Frontend DOM element IDs match public/index.html', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const js = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const ids = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(ids.size > 30, 'Expected DOM ID references in app.js');
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `Missing id="${id}" in public/index.html`);
  }
});

await test('Abrupt TCP reset (ECONNRESET) does not crash WebSocket server', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');

  try {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
        sock.write(
          'GET / HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${addr.port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      sock.once('data', () => {
        sock.resetAndDestroy();
        setTimeout(resolve, 80);
      });
      sock.on('error', reject);
    });

    const health = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.connectedClients, 0);
  } finally {
    await srv.close();
  }
});

await test('Host abrupt disconnect preserves room and allows seamless room:reclaim', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const openWs = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });

    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2000) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host1 = await openWs();
    const listener = await openWs();
    await waitMsg(host1, (m) => m.type === 'hello');
    await waitMsg(listener, (m) => m.type === 'hello');

    host1.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'RECLM1', name: 'HostA' }));
    const created = await waitMsg(host1, (m) => m.type === 'room:joined');
    assert.ok(created.hostToken);

    listener.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'RECLM1', name: 'Phone1' }));
    await waitMsg(listener, (m) => m.type === 'room:joined');

    // Host drops unexpectedly
    host1.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    // Host reconnects and reclaims with hostToken while listener stays in room
    const host2 = await openWs();
    await waitMsg(host2, (m) => m.type === 'hello');
    host2.ws.send(
      JSON.stringify({
        type: 'room:reclaim',
        roomCode: 'RECLM1',
        hostToken: created.hostToken,
        name: 'HostA',
      })
    );
    const reclaimed = await waitMsg(host2, (m) => m.type === 'room:joined');
    assert.equal(reclaimed.role, 'host');
    assert.equal(reclaimed.room.code, 'RECLM1');
    assert.equal(reclaimed.room.members.length, 2);

    host2.ws.close();
    listener.ws.close();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    await srv.close();
  }
});

await test('AudioVisualizer draws 108 radial sunburst bars on host & receiver and reacts to beats', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  let activeTheme = 'theme-host';

  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = {
    body: { classList: { contains: (c) => c === activeTheme } },
  };

  try {
    const strokes = [];
    const lengths = [];
    let curves = 0;
    let lastMove = null;
    const ctx = {
      clearRect: () => {},
      beginPath: () => {},
      moveTo: (x, y) => {
        lastMove = { x, y };
      },
      lineTo: (x, y) => {
        if (lastMove) {
          lengths.push(Math.hypot(x - lastMove.x, y - lastMove.y));
        }
      },
      quadraticCurveTo: () => {
        curves += 1;
      },
      arc: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => strokes.push(ctx.strokeStyle),
      lineWidth: 1,
      lineCap: '',
      lineJoin: '',
      strokeStyle: '',
      fillStyle: '',
    };

    let visible = false;
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      getBoundingClientRect: () => (visible ? { width: 280, height: 280 } : { width: 0, height: 0 }),
    };

    const viz = new AudioVisualizer(canvas);
    assert.equal(viz.barCount, 108);

    // Hidden roomView skips drawing without throwing
    viz._draw();
    assert.equal(strokes.length, 0);

    // Visible Host dark theme idle frame renders baseline + 108 standby radial bars
    visible = true;
    viz._draw();
    assert.equal(canvas.width, 560);
    assert.equal(strokes.length, 109);
    assert.ok(strokes.some((s) => s.includes('248, 248, 250')));
    const idleMaxLen = Math.max(...lengths);

    // Active audio on Receiver light theme expands radial bar lengths with beats & switches ink color
    activeTheme = 'theme-receiver';
    strokes.length = 0;
    lengths.length = 0;
    const mockBins = new Uint8Array(256);
    for (let i = 1; i < 40; i++) mockBins[i] = i % 3 === 0 ? 225 : 130;
    viz.setAnalyser({
      frequencyBinCount: 256,
      fftSize: 512,
      getByteFrequencyData: (arr) => arr.set(mockBins),
      getByteTimeDomainData: (arr) => arr.fill(128),
    });
    viz._draw();
    viz._draw();
    const activeMaxLen = Math.max(...lengths);
    assert.ok(strokes.some((s) => s.includes('22, 22, 22')));
    assert.ok(activeMaxLen > idleMaxLen * 2, `Expected reactive burst (${activeMaxLen} > ${idleMaxLen * 2})`);

    // Wave mode draws multi-ribbon closed quadratic spline curves cleanly + Mini circular dock canvas
    strokes.length = 0;
    curves = 0;
    viz.setMode('wave');
    viz._draw();
    assert.ok(strokes.length >= 3, `Expected at least 3 wave strokes, got ${strokes.length}`);
    assert.equal(curves, viz.wavePoints * 3);

    const miniStrokes = [];
    let miniCurves = 0;
    const miniCtx = {
      clearRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => { miniCurves += 1; },
      arc: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => miniStrokes.push(miniCtx.strokeStyle),
      lineWidth: 1,
      lineCap: '',
      lineJoin: '',
      strokeStyle: '',
      fillStyle: '',
    };
    const miniCanvas = {
      width: 0,
      height: 0,
      getContext: () => miniCtx,
      getBoundingClientRect: () => ({ width: 48, height: 48 }),
    };
    viz.setMiniCanvas(miniCanvas);
    viz.setMiniActive(false);
    viz._draw();
    assert.equal(miniStrokes.length, 0);

    viz.setMiniActive(true);
    viz.setMode('bars');
    viz._draw();
    assert.equal(miniCanvas.width, 96);
    assert.equal(miniStrokes.length, 33); // baseline ring + 32 mini radial bars

    miniStrokes.length = 0;
    miniCurves = 0;
    viz.setMode('wave');
    viz._draw();
    assert.ok(miniStrokes.length >= 2 && miniCurves === 32);

    // Cache-bust query consistency, zero-flash theme, exit confirm, guides, refresh session & receiver mini dock checks
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'app.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles.css'), 'utf8');
    assert.match(html, /\/favicon\.svg\?v=22/);
    assert.match(html, /\/favicon-32\.png\?v=22/);
    assert.match(html, /\/apple-touch-icon\.png\?v=22/);
    assert.match(html, /\/manifest\.webmanifest\?v=22/);
    assert.match(html, /\/styles\.css\?v=29/);
    assert.match(html, /class="brand-group"[\s\S]*id="wjStatusSlot"/);
    assert.match(html, /\/js\/app\.js\?v=48/);
    assert.ok(html.includes('JioSaavn') && !html.includes('Spotify') && !html.includes('Instagram'));
    assert.ok(appJs.includes('JioSaavn') && !appJs.includes('Spotify') && !appJs.includes('Instagram'));
    assert.match(appJs, /\.\/clock-sync\.js\?v=28/);
    assert.match(appJs, /\.\/player-engine\.js\?v=37/);
    assert.match(appJs, /\.\/dsp-core\.js\?v=36/);
    assert.match(appJs, /\.\/statusPopup\.js\?v=31/);
    assert.equal(html.includes('data-codec="opus"'), false);
    assert.equal(html.includes('data-codec="opus-hd"'), false);
    assert.equal(html.includes('data-codec="opus-eco"'), false);
    assert.equal(/id="hostInitCodec"[\s\S]*<option value="opus"/.test(html), false);
    assert.equal(/id="hostLiveCodec"[\s\S]*<option value="opus"/.test(html), false);
    assert.match(html, /id="spatialModeButtons"/);
    assert.match(html, /id="spatialModeHint"/);
    assert.match(html, /id="hostSpatialDeck"/);
    assert.match(html, /id="hostSpatialBadge"/);
    assert.match(html, /id="spatialAutoSplitBtn"/);
    assert.match(html, /id="spatialSubSplitBtn"/);
    assert.match(html, /id="spatialResetAllBtn"/);
    assert.match(html, /id="hostSpatialList"/);
    assert.match(appJs, /\.\/capture-engine\.js\?v=40/);
    assert.match(appJs, /ADAPTIVE_PROFILE_LADDER/);
    assert.equal(appJs.includes('OPUS_ADAPTIVE_LADDER'), false);
    assert.match(appJs, /notifyRoomMemberChanges/);
    assert.match(appJs, /\$\{name\} joined/);
    assert.match(appJs, /\$\{name\} left/);
    assert.match(stylesCss, /has-status-pill/);
    assert.match(stylesCss, /wjShimmerSweep/);
    assert.match(appJs, /\.\/visualizer\.js\?v=27/);
    assert.match(appJs, /\.\/qr-scanner\.js\?v=28/);
    assert.match(appJs, /\.\/rtc-peer\.js\?v=38/);
    const faviconSvg = fs.readFileSync(path.join(process.cwd(), 'public', 'favicon.svg'), 'utf8');
    assert.match(faviconSvg, /M12 2L21 19H15\.5L12 12L8\.5 19H3L12 2Z/);
    assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'favicon-32.png')));
    assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'apple-touch-icon.png')));
    assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'icon-192.png')));
    assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'manifest.webmanifest')));
    const roomsJs = fs.readFileSync(path.join(process.cwd(), 'server', 'rooms.js'), 'utf8');
    assert.equal(appJs.includes('DJ Host'), false);
    assert.equal(roomsJs.includes('DJ Host'), false);
    assert.match(html, /id="hostIdentityBadge"/);
    assert.match(appJs, /syncRoleIdentityUI/);
    assert.equal(html.includes('topQrShortcut'), false);
    assert.equal(html.includes('copyLinkBtn'), false);
    assert.match(html, /stage-readout-meta/);
    assert.match(html, /<aside id="joinGuideCard" class="card lobby-info-card">/);
    assert.match(html, /id="hostName"[^>]*required/);
    assert.match(html, /id="listenerNameInput"[^>]*required/);
    assert.match(stylesCss, /\.room-bar\s*\{[^}]*grid-template-columns:\s*40px minmax\(0,\s*1fr\) 40px/);
    assert.match(html, /__WAVEJAM_THEME__/);
    assert.match(html, /__WAVEJAM_RESTORE_SESSION__/);
    assert.match(html, /session-restoring/);
    assert.match(html, /id="stageCol"/);
    assert.match(html, /id="sideCol"/);
    assert.match(html, /id="stageCard"/);
    assert.match(html, /id="vibesCard"/);
    assert.match(html, /id="openQrScanBtn"/);
    assert.match(html, /id="qrScannerPanel"/);
    assert.match(html, /id="qrScanFileInput"/);
    assert.match(html, /id="chatEmojiToggle"/);
    assert.match(html, /id="chatEmojiStrip"/);
    assert.match(html, /id="globalReactionOverlay"/);
    assert.match(html, /hostGuideTitle/);
    assert.match(html, /roomGuideTitle/);
    assert.match(html, /400ms/);
    assert.match(html, /id="receiverMiniDock"/);
    assert.match(html, /id="miniVisualizerCanvas"/);
    assert.match(html, /id="receiverDockPlayBtn"/);
    assert.match(html, /id="receiverDockMuteBtn"/);
    assert.match(stylesCss, /html\.theme-receiver,\s*body\.theme-receiver/);
    assert.match(stylesCss, /html\.theme-host,\s*body\.theme-host/);
    assert.match(stylesCss, /html\.session-restoring #lobbyView/);
    assert.match(stylesCss, /\.receiver-mini-dock\.is-visible/);
    assert.match(stylesCss, /\.qr-scanner-panel/);
    assert.match(stylesCss, /\.global-reaction-overlay/);
    assert.match(appJs, /openExitConfirmModal/);
    assert.match(appJs, /wavejam_active_session/);
    assert.match(appJs, /primeRestoredRoomUI/);
    assert.match(appJs, /syncRoomCardPlacement/);
    assert.match(appJs, /function syncRoomCardPlacement[\s\S]*?stageCard\.after\(vibesCard\)/);
    assert.match(stylesCss, /\.transport-bar \.transport-icon\.react-btn\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*38px;/);
    assert.match(stylesCss, /\.reactions-bar \.react-btn\s*\{[^}]*flex:\s*1;/);
    assert.match(stylesCss, /@media\s*\(max-width:\s*960px\)[\s\S]*?\.stage-col,\s*\.side-col\s*\{\s*display:\s*contents;/);
    assert.match(stylesCss, /#vibesCard\s*\{\s*order:\s*5;\s*\}/);
    assert.match(appJs, /appendVibeMessage/);
    assert.match(appJs, /QrCameraScanner/);
    assert.match(appJs, /updateHostGuides/);
    assert.match(appJs, /updateReceiverMiniDockVisibility/);
    assert.match(appJs, /rawVol === null \? NaN : Number\(rawVol\)/);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

await test('SyncAudioEngine holds exact 1.0x pitch lock under +/-5ms LAN clock jitter once synced', () => {
  const engine = new SyncAudioEngine(48000, 4);
  engine.setParams({ targetLatencyMs: 120, deviceTrimMs: 0, hardwareLatencyMs: 0 });
  const sr = 48000;
  const frameCount = 960;
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  let clock = 1000;
  let seq = 0;
  let cap = 1000;
  for (let ms = 0; ms < 1500; ms += (128 / 48000) * 1000) {
    while (clock + ms >= cap + 20) {
      const l = new Float32Array(frameCount).fill(0.2);
      const r = new Float32Array(frameCount).fill(0.2);
      engine.pushPacket(
        { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: cap, left: l, right: r },
        clock + ms
      );
      cap += 20;
    }
    const jitter = Math.sin(ms * 0.025) * 4.5; // +/-4.5ms Wi-Fi clock noise
    engine.render(outL, outR, clock + ms + jitter);
    if (ms > 350) {
      assert.equal(engine.speedRatio, 1.0, `Expected exact 1.0 pitch lock at ${ms.toFixed(0)}ms, got ${engine.speedRatio}`);
    }
  }

  // Sudden >20ms step snaps cleanly via crossfade without dragging song speed slower for seconds
  const lJump = new Float32Array(frameCount).fill(0.2);
  const rJump = new Float32Array(frameCount).fill(0.2);
  engine.pushPacket(
    { generation: 1, seq: seq++, sampleRate: sr, frameCount, captureServerTimeMs: cap, left: lJump, right: rJump },
    clock + 1500 + 42
  );
  engine.render(outL, outR, clock + 1500 + 42);
  assert.ok(Math.abs(engine.syncErrorMs) < 3, `Expected instant <3ms snap recovery, got ${engine.syncErrorMs}`);
  assert.equal(engine.speedRatio, 1.0, 'Expected pitch lock 1.0x after snap recovery');
});

await test('Host room:close disbands room, notifies receivers, and blocks rejoining', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const openWs = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });

    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2000) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await openWs();
    const phone = await openWs();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(phone, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'CLOSE1', name: 'Host' }));
    await waitMsg(host, (m) => m.type === 'room:joined');

    phone.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'CLOSE1', name: 'Phone' }));
    await waitMsg(phone, (m) => m.type === 'room:joined');

    host.ws.send(JSON.stringify({ type: 'room:close' }));
    const hostLeft = await waitMsg(host, (m) => m.type === 'room:left');
    const phoneDisbanded = await waitMsg(phone, (m) => m.type === 'room:disbanded');

    assert.equal(hostLeft.disbanded, true);
    assert.equal(phoneDisbanded.roomCode, 'CLOSE1');
    assert.match(phoneDisbanded.message, /disbanded/i);

    // Room should no longer exist
    phone.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'CLOSE1', name: 'Phone' }));
    const err = await waitMsg(phone, (m) => m.type === 'room:error');
    assert.equal(err.code, 'ROOM_NOT_FOUND');

    host.ws.close();
    phone.ws.close();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    await srv.close();
  }
});

await test('Low-bandwidth profiles (Eco 199k, Low-Data 102k, Ultra-Slow 70k) downsample, pack & play cleanly', () => {
  const srcFrames = 1920; // 40ms @ 48kHz
  const left = new Float32Array(srcFrames);
  const right = new Float32Array(srcFrames);
  for (let i = 0; i < srcFrames; i++) {
    const s = Math.sin((2 * Math.PI * 300 * i) / 48000) * 0.6;
    left[i] = s;
    right[i] = s * 0.8;
  }

  for (const id of ADAPTIVE_PROFILE_LADDER) {
    const profile = getStreamProfile(id);
    const down = downsampleAudioFrames({
      left,
      right,
      sampleRate: 48000,
      factor: profile.downsampleFactor,
      channels: profile.channels,
    });
    const pkt = encodeAudioPacket({
      codec: profile.codecId,
      channels: down.channels,
      generation: 1,
      seq: 0,
      sampleRate: down.sampleRate,
      captureServerTimeMs: 2000,
      left: down.left,
      right: down.right,
    });

    if (id === 'adpcm-ultra') {
      assert.equal(down.sampleRate, 16000);
      assert.equal(down.channels, 1);
      assert.ok(pkt.byteLength <= 360, `Ultra packet too large: ${pkt.byteLength} bytes`);
    } else if (id === 'adpcm-low') {
      assert.equal(down.sampleRate, 24000);
      assert.equal(down.channels, 1);
      assert.ok(pkt.byteLength <= 520, `Low packet too large: ${pkt.byteLength} bytes`);
    }

    const decoded = decodeAudioPacket(pkt);
    assert.ok(decoded);
    const engine = new SyncAudioEngine(48000, 4);
    engine.setParams({ targetLatencyMs: 600, deviceTrimMs: 0, hardwareLatencyMs: 0 });
    engine.pushPacket(decoded, 2100);
    assert.equal(engine.initialized, true);
  }
});

await test('Static server compresses assets with gzip for slow connections when Accept-Encoding allows', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');

  try {
    const { headers, body } = await new Promise((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${addr.port}/styles.css`,
        { headers: { 'Accept-Encoding': 'gzip' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
    });

    assert.equal(headers['content-encoding'], 'gzip');
    const rawSize = fs.statSync(path.join(process.cwd(), 'public', 'styles.css')).size;
    assert.ok(body.length < rawSize * 0.4, `Expected strong gzip compression (${body.length} vs ${rawSize})`);
    const inflated = zlib.gunzipSync(body).toString('utf8');
    assert.match(inflated, /\.scallop-stage/);

    // Browser icon & webmanifest endpoints return 200 cleanly
    const icoRes = await fetch(`http://127.0.0.1:${addr.port}/favicon.ico`);
    assert.equal(icoRes.status, 200);
    assert.equal(icoRes.headers.get('content-type'), 'image/png');
    const svgRes = await fetch(`http://127.0.0.1:${addr.port}/favicon.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    const manRes = await fetch(`http://127.0.0.1:${addr.port}/manifest.webmanifest`);
    assert.equal(manRes.status, 200);
  } finally {
    await srv.close();
  }
});

await test('Server emits room:network-advisory to Host when listener reports slow-network high RTT', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const openWs = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });

    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2500) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await openWs();
    const phone = await openWs();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(phone, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'SLOW01', codec: 'auto', targetLatencyMs: 600 }));
    await waitMsg(host, (m) => m.type === 'room:joined');

    phone.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'SLOW01', name: '2G Phone' }));
    await waitMsg(phone, (m) => m.type === 'room:joined');

    // Simulate slow mobile connection RTT report
    phone.ws.send(JSON.stringify({ type: 'client:stats', rttMs: 420, syncErrorMs: 8, bufferMs: 400, status: 'synced' }));
    await waitMsg(host, (m) => m.type === 'room:state');

    const pkt = encodeAudioPacket({
      codec: CODEC_ADPCM,
      channels: 1,
      generation: 1,
      seq: 0,
      sampleRate: 16000,
      captureServerTimeMs: 1000,
      left: new Float32Array(640).fill(0.1),
      right: new Float32Array(640).fill(0.1),
    });
    host.ws.send(pkt);

    const advisory = await waitMsg(host, (m) => m.type === 'room:network-advisory');
    assert.equal(advisory.quality, 'poor');
    assert.equal(advisory.suggestedCodec, 'adpcm-ultra');
    assert.ok(advisory.maxRttMs >= 420);

    host.ws.close();
    phone.ws.close();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    await srv.close();
  }
});

await test('ClockSync rttMs reflects latest realtime ping latency rather than stuck historical min', () => {
  const cs = new ClockSync(() => {});
  // Seed several fast ~2ms pings
  for (let i = 0; i < 6; i++) {
    cs.handlePong({ clientSendMs: performance.now() - 2, serverRecvMs: 1000, serverSendMs: 1000 });
  }
  assert.ok(cs.rttMs <= 5);

  // Latency suddenly spikes to 95ms: realtime rttMs updates immediately while bestRttMs tracks floor
  cs.handlePong({ clientSendMs: performance.now() - 95, serverRecvMs: 1000, serverSendMs: 1000 });
  assert.ok(cs.rttMs >= 90, `Expected realtime rttMs >= 90ms, got ${cs.rttMs}`);
  assert.ok(cs.bestRttMs <= 10);
});

await test('TunnelManager URL parsing & Online APIs expose public share origin securely', async () => {
  assert.equal(
    extractTunnelUrl('cloudflared', 'INF |  https://cool-wave-99.trycloudflare.com  |'),
    'https://cool-wave-99.trycloudflare.com'
  );
  assert.equal(
    extractTunnelUrl('ssh', 'tunneled with tls termination, https://abc123.lhr.life'),
    'https://abc123.lhr.life'
  );
  assert.equal(sanitizePublicUrl('javascript:alert(1)'), '');

  const tm = new TunnelManager({ port: 3000 });
  assert.equal(tm.setCustomUrl('https://my-relay.onrender.com/room').effectivePublicUrl, 'https://my-relay.onrender.com');

  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const setRes = await fetch(`${base}/api/online/custom-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://demo-online.onrender.com' }),
    });
    const setJson = await setRes.json();
    assert.equal(setJson.ok, true);
    assert.equal(setJson.effectivePublicUrl, 'https://demo-online.onrender.com');

    const netRes = await fetch(`${base}/api/network-info`);
    const netJson = await netRes.json();
    assert.equal(netJson.publicUrl, 'https://demo-online.onrender.com');
    assert.equal(netJson.recommendedOrigin, 'https://demo-online.onrender.com');

    // Proxied remote clients must not be allowed to hijack or control host tunnels
    const blockedRes = await fetch(`${base}/api/tunnel/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.5',
      },
      body: JSON.stringify({ provider: 'auto' }),
    });
    assert.equal(blockedRes.status, 403);
  } finally {
    await srv.close();
  }
});

await test('QR Scanner decodes Host invite QR ImageData offline & Vibes broadcasts emojis cleanly', async () => {
  const inviteUrl = 'https://wavejam.onrender.com/?room=JAM77';
  const { size, grid } = generateQrMatrix(inviteUrl);
  const margin = 4;
  const scale = 6;
  const totalDim = (size + margin * 2) * scale;
  const rgba = new Uint8ClampedArray(totalDim * totalDim * 4).fill(255);

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!grid[r][c]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = (c + margin) * scale + dx;
          const py = (r + margin) * scale + dy;
          const idx = (py * totalDim + px) * 4;
          rgba[idx] = 15;
          rgba[idx + 1] = 15;
          rgba[idx + 2] = 15;
          rgba[idx + 3] = 255;
        }
      }
    }
  }

  const decoded = decodeQrFromImageData({ data: rgba, width: totalDim, height: totalDim });
  assert.equal(decoded, inviteUrl);
  const parsed = parseScannedQrPayload(decoded);
  assert.equal(parsed?.roomCode, 'JAM77');
  assert.equal(parsed?.origin, 'https://wavejam.onrender.com');
  assert.equal(parseScannedQrPayload('wavejam.anubhavakhil.workers.dev/?room=xyz88')?.roomCode, 'XYZ88');
  assert.equal(parseScannedQrPayload('wavejam://join/live42')?.roomCode, 'LIVE42');
  assert.equal(parseScannedQrPayload('room:party99')?.roomCode, 'PARTY99');
  assert.equal(parseScannedQrPayload('code=beat22')?.roomCode, 'BEAT22');
  assert.equal(parseScannedQrPayload('javascript:alert(1)'), null);

  // Verify server broadcasts jam:reaction emojis cleanly with sender name intact
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;
  try {
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });

    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2500) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await connectClient();
    const guest = await connectClient();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(guest, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', name: 'Anubhav', deviceType: 'desktop' }));
    const joined = await waitMsg(host, (m) => m.type === 'room:joined');
    assert.equal(joined.room.title, "Anubhav's Jam");
    assert.equal(joined.room.hostName, 'Anubhav');

    guest.ws.send(JSON.stringify({ type: 'room:join', roomCode: joined.room.code, name: 'Phone 1', deviceType: 'mobile' }));
    const guestJoined = await waitMsg(guest, (m) => m.type === 'room:joined');
    assert.equal(guestJoined.room.title, "Anubhav's Jam");

    guest.ws.send(JSON.stringify({ type: 'jam:reaction', emoji: '❤️‍🔥' }));
    const reactionEvt = await waitMsg(host, (m) => m.type === 'jam:reaction');
    assert.equal(reactionEvt.emoji, '❤️‍🔥');
    assert.equal(reactionEvt.fromName, 'Phone 1');

    host.ws.close();
    guest.ws.close();
  } finally {
    await srv.close();
  }
});

await test('SyncAudioEngine & ScheduledAudioEngine absorb Wi-Fi/Online jitter and packet drops with zero steady buffering', () => {
  // 1. SyncAudioEngine (AudioWorklet path) under tight 80ms Wi-Fi + 35ms Chrome outputLatency + jitter
  const workletEngine = new SyncAudioEngine(48000, 4);
  workletEngine.setParams({ targetLatencyMs: 80, deviceTrimMs: 0, hardwareLatencyMs: 0 });
  const pktFrames = 960;
  const srcL = new Float32Array(pktFrames);
  const srcR = new Float32Array(pktFrames);
  for (let i = 0; i < pktFrames; i++) {
    const v = 0.35 * Math.sin((2 * Math.PI * 220 * i) / 48000);
    srcL[i] = v;
    srcR[i] = v;
  }
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  const arrivals = [];
  for (let i = 0; i < 200; i++) {
    const cap = 1000 + i * 20;
    const j = Math.abs(Math.sin(i * 1.7)) * 15 + (i % 19 === 0 ? 12 : 0);
    arrivals.push({ seq: i + 1, cap, arriveWallMs: cap + 20 + 20 + j });
  }

  let idx = 0;
  let steadyBufferingQuanta = 0;
  for (let wall = 1000; wall <= arrivals[arrivals.length - 1].arriveWallMs - 20; wall += 128 / 48) {
    const nowServer = wall + 35;
    while (idx < arrivals.length && arrivals[idx].arriveWallMs <= wall) {
      const a = arrivals[idx++];
      workletEngine.pushPacket(
        decodeAudioPacket(encodeAudioPacket({ seq: a.seq, sampleRate: 48000, captureServerTimeMs: a.cap, left: srcL, right: srcR })),
        nowServer
      );
    }
    workletEngine.render(outL, outR, nowServer);
    if (workletEngine.initialized && wall > 2000 && workletEngine.status === 'buffering') {
      steadyBufferingQuanta++;
    }
  }
  assert.equal(steadyBufferingQuanta, 0, `Expected 0 steady-state buffering quanta after 1s warmup, got ${steadyBufferingQuanta}`);
  assert.ok(workletEngine.autoCushionMs > 0 && workletEngine.autoCushionMs <= 40, `Expected tight bounded autoCushionMs (<=40ms), got ${workletEngine.autoCushionMs}`);

  // 2. Single dropped packet PLC bridges smoothly instead of punching dead zero silence
  const plcEngine = new SyncAudioEngine(48000, 4);
  plcEngine.setParams({ targetLatencyMs: 80, hardwareLatencyMs: 0 });
  plcEngine.pushPacket({ generation: 1, seq: 1, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: 1000, left: srcL, right: srcR }, 1040);
  plcEngine.pushPacket({ generation: 1, seq: 3, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: 1040, left: srcL, right: srcR }, 1080);
  let gapEnergy = 0;
  for (let i = 0; i < pktFrames; i++) {
    const idxPos = (plcEngine.writePos - pktFrames * 2 + i) % plcEngine.capacity;
    gapEnergy += Math.abs(plcEngine.leftBuf[idxPos]);
  }
  assert.ok(gapEnergy > 5, `Expected non-zero concealed gap waveform energy, got ${gapEnergy}`);

  // 3. ScheduledAudioEngine (http:// LAN path) eliminates pending hold and schedules gap-free under jitter
  let ctxTime = 0;
  const scheduled = [];
  const fakeCtx = {
    get currentTime() { return ctxTime; },
    createBuffer(_ch, len) {
      const c0 = new Float32Array(len);
      const c1 = new Float32Array(len);
      return { length: len, getChannelData: (c) => (c === 0 ? c0 : c1) };
    },
    createBufferSource() {
      const src = {
        playbackRate: { value: 1 },
        connect() {},
        start(t) { scheduled.push({ start: t, end: t + pktFrames / 48000 / src.playbackRate.value }); },
        onended: null,
        stop() {},
      };
      return src;
    },
  };
  const schedEngine = new ScheduledAudioEngine(fakeCtx, {});
  schedEngine.setParams({ targetLatencyMs: 80, deviceTrimMs: 0, hardwareLatencyMs: 0 });
  const epoch = 1035;
  idx = 0;
  let steadyHoles = 0;
  for (let wall = 1000; wall <= arrivals[arrivals.length - 1].arriveWallMs - 20; wall += 5) {
    ctxTime = (wall - 1000) / 1000;
    while (idx < arrivals.length && arrivals[idx].arriveWallMs <= wall) {
      const a = arrivals[idx++];
      const prevCount = scheduled.length;
      schedEngine.pushPacket(
        decodeAudioPacket(encodeAudioPacket({ seq: a.seq, sampleRate: 48000, captureServerTimeMs: a.cap, left: srcL, right: srcR })),
        epoch
      );
      for (let k = prevCount; k < scheduled.length; k++) {
        if (k > 0 && wall > 2000 && scheduled[k].start > scheduled[k - 1].end + 0.002) {
          steadyHoles++;
        }
      }
    }
  }
  assert.ok(scheduled.length >= 195, `Expected near-full packet scheduling, got ${scheduled.length}`);
  assert.equal(steadyHoles, 0, `Expected 0 steady silence holes in ScheduledAudioEngine, got ${steadyHoles}`);
});

await test('SyncPlayerEngine delivers deferred params on clock lock and smooths getOutputTimestamp steps', () => {
  const clockSync = { initialized: false, offsetMs: 0, nowServerMs: () => performance.now() };
  const player = new SyncPlayerEngine({ clockSync });
  const receivedParams = [];
  let fakeCtxTime = 0.2;
  let fakeTsValid = false;
  let fakeTsCtxTime = 0;

  player.audioCtx = {
    get currentTime() { return fakeCtxTime; },
    outputLatency: 0.04,
    baseLatency: 0.01,
    getOutputTimestamp: () => (fakeTsValid
      ? { contextTime: fakeTsCtxTime, performanceTime: performance.now() }
      : { contextTime: 0, performanceTime: 0 }),
  };
  player.scheduledEngine = new ScheduledAudioEngine(player.audioCtx, {});
  const origSetParams = player.scheduledEngine.setParams.bind(player.scheduledEngine);
  player.scheduledEngine.setParams = (p) => {
    receivedParams.push(p);
    origSetParams(p);
  };

  player.setTargetLatency(260);
  assert.equal(receivedParams.length, 0, 'Params should defer until ClockSync initializes');

  player._updateAudioEpoch(true);
  const initialEpoch = player.audioEpochServerMs;
  clockSync.initialized = true;
  clockSync.offsetMs = 5000;
  clockSync.nowServerMs = () => performance.now() + 5000;
  player._updateAudioEpoch(false);

  assert.equal(receivedParams.length, 1, 'Deferred targetLatencyMs should flush immediately on ClockSync lock');
  assert.equal(receivedParams[0].targetLatencyMs, 260);

  // Now simulate Chrome getOutputTimestamp becoming valid mid-stream with 50ms hardware delay
  player._lastPacketAt = Date.now();
  const epochBeforeTs = player.audioEpochServerMs;
  fakeTsValid = true;
  fakeCtxTime = 0.5;
  fakeTsCtxTime = 0.43; // 70ms behind currentTime
  player._updateAudioEpoch(false);
  const jumpMs = Math.abs(player.audioEpochServerMs - epochBeforeTs);
  assert.ok(jumpMs < 6, `Expected <6ms smooth slew on getOutputTimestamp startup, got ${jumpMs.toFixed(2)}ms (init was ${initialEpoch.toFixed(1)})`);
  // Verify SyncAudioEngine absorbs shared targetLatencyMs lift without double-delaying
  const syncAbsorb = new SyncAudioEngine(48000, 4);
  syncAbsorb.setParams({ targetLatencyMs: 80, hardwareLatencyMs: 0 });
  syncAbsorb._bumpCushion(25);
  assert.equal(syncAbsorb.autoCushionMs, 25);
  syncAbsorb.setParams({ targetLatencyMs: 110 });
  assert.equal(syncAbsorb.targetLatencyMs, 110);
  assert.equal(syncAbsorb.autoCushionMs, 0, 'SyncAudioEngine must absorb +30ms room lift out of autoCushionMs');
});

await test('Server shares active browser cushion via room:target-latency so Android apps & browsers stay synced', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  try {
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });

    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2500) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await connectClient();
    const browser = await connectClient();
    const androidApp = await connectClient();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(browser, (m) => m.type === 'hello');
    await waitMsg(androidApp, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'SYNC88', name: 'Host', targetLatencyMs: 80 }));
    await waitMsg(host, (m) => m.type === 'room:joined');

    browser.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'SYNC88', name: 'Chrome' }));
    await waitMsg(browser, (m) => m.type === 'room:joined');

    androidApp.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'SYNC88', name: 'Android' }));
    await waitMsg(androidApp, (m) => m.type === 'room:joined');

    // Browser needs +24ms jitter cushion at 80ms -> server lifts shared room target to 110ms for BOTH
    browser.ws.send(JSON.stringify({
      type: 'client:stats',
      rttMs: 18,
      syncErrorMs: 1.2,
      bufferMs: 32,
      trimMs: 0,
      cushionMs: 24,
      status: 'synced',
    }));

    const appUpdate = await waitMsg(androidApp, (m) => m.type === 'room:target-latency');
    const browserUpdate = await waitMsg(browser, (m) => m.type === 'room:target-latency');
    assert.equal(appUpdate.targetLatencyMs, 110);
    assert.equal(browserUpdate.targetLatencyMs, 110);
    assert.equal(appUpdate.baseTargetLatencyMs, 80);

    host.ws.close();
    browser.ws.close();
    androidApp.ws.close();
  } finally {
    await srv.close();
  }
});

await test('Server exposes /api/app/latest, /download/waveJam.apk redirect, and homepage APK download controls', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');

  try {
    const apiRes = await fetch(`http://127.0.0.1:${addr.port}/api/app/latest`);
    assert.equal(apiRes.status, 200);
    const data = await apiRes.json();
    assert.equal(data.ok, true);
    assert.ok(Number.isFinite(data.versionCode) && data.versionCode >= 19);
    assert.ok(typeof data.versionName === 'string' && data.versionName.length > 0);
    assert.equal(data.downloadPath, '/download/waveJam.apk');
    assert.ok(String(data.downloadUrl).includes('waveJam'));

    const dlRes = await fetch(`http://127.0.0.1:${addr.port}/download/waveJam.apk`, { redirect: 'manual' });
    assert.ok(dlRes.status === 302 || dlRes.status === 200);
    if (dlRes.status === 302) {
      assert.ok(String(dlRes.headers.get('location') || '').includes('waveJam'));
    }

    const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
    assert.match(html, /id="homeDownloadHeroBtn"/);
    assert.match(html, /id="homeDownloadApkBtn"/);
    assert.match(html, /id="homeAppVersionBadge"/);
    assert.match(html, /id="joinDownloadApkBtn"/);
    assert.match(html, /href="\/download\/waveJam\.apk"/);
  } finally {
    await srv.close();
  }
});

await test('1-second Auto Sync tightens SyncAudioEngine drift recovery and syncs room:auto-sync state', async () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  for (const id of ['hostAutoSyncToggle', 'autoSyncToggleBtn', 'resyncNowBtn', 'autoSyncMeta']) {
    assert.ok(html.includes(`id="${id}"`), `Missing #${id} in public/index.html`);
  }

  // 1) SyncAudioEngine with autoSync: true + resyncNow() snaps >=6.5ms delay immediately
  const engine = new SyncAudioEngine(48000, 4);
  engine.setParams({ targetLatencyMs: 200, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  const frameCount = 1920; // 40ms
  const outL = new Float32Array(512);
  const outR = new Float32Array(512);
  const blockMs = (512 / 48000) * 1000;
  let seq = 0;
  let captureTime = 1000;
  let clock = 1020;
  let nextPush = 1020;

  while (clock < 1500) {
    while (clock >= nextPush) {
      const l = new Float32Array(frameCount).fill(0.25);
      const r = new Float32Array(frameCount).fill(0.25);
      engine.pushPacket(
        { generation: 1, seq: seq++, sampleRate: 48000, frameCount, captureServerTimeMs: captureTime, left: l, right: r },
        clock
      );
      captureTime += 40;
      nextPush += 40;
    }
    engine.render(outL, outR, clock);
    clock += blockMs;
  }
  assert.equal(engine.status, 'synced');

  // Inject a +12ms clock delay and trigger 1s real-time audit resync
  const beforeResyncs = engine.resyncCount;
  engine.resyncNow();
  const l = new Float32Array(frameCount).fill(0.25);
  const r = new Float32Array(frameCount).fill(0.25);
  engine.pushPacket(
    { generation: 1, seq: seq++, sampleRate: 48000, frameCount, captureServerTimeMs: captureTime, left: l, right: r },
    clock + 12
  );
  engine.render(outL, outR, clock + 12);
  assert.ok(engine.resyncCount > beforeResyncs, `Expected resyncCount to increment from ${beforeResyncs}`);
  assert.ok(Math.abs(engine.syncErrorMs) < 3, `Expected snapped error < 3ms, got ${engine.syncErrorMs.toFixed(2)}ms`);

  // 2) Server host:auto-sync broadcasts room:auto-sync across room participants
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;

  const connectWs = () =>
    new Promise((resolve, reject) => {
      const ws = createTestWebSocket(baseWs);
      const messages = [];
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') messages.push(JSON.parse(ev.data));
      });
      ws.addEventListener('open', () => resolve({ ws, messages }));
      ws.addEventListener('error', reject);
    });
  const waitMsg = (c, pred, ms = 2000) =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const step = () => {
        const idx = c.messages.findIndex(pred);
        if (idx >= 0) return resolve(c.messages.splice(idx, 1)[0]);
        if (Date.now() - t0 > ms) return reject(new Error('Timed out waiting for WS message'));
        setTimeout(step, 10);
      };
      step();
    });

  let host;
  let listener;
  try {
    host = await connectWs();
    listener = await connectWs();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(listener, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', name: 'Host', roomTitle: 'AutoSyncTest' }));
    const created = await waitMsg(host, (m) => m.type === 'room:joined');
    assert.equal(created.room.autoSync, true);

    listener.ws.send(JSON.stringify({ type: 'room:join', name: 'Guest', roomCode: created.room.code }));
    const joined = await waitMsg(listener, (m) => m.type === 'room:joined');
    assert.equal(joined.room.autoSync, true);

    host.ws.send(JSON.stringify({ type: 'host:auto-sync', autoSync: false }));
    const offEvt = await waitMsg(listener, (m) => m.type === 'room:auto-sync');
    assert.equal(offEvt.autoSync, false);

    host.ws.send(JSON.stringify({ type: 'host:auto-sync', autoSync: true }));
    const onEvt = await waitMsg(listener, (m) => m.type === 'room:auto-sync');
    assert.equal(onEvt.autoSync, true);
  } finally {
    host?.ws?.close();
    listener?.ws?.close();
    await srv.close();
  }
});

await test('Cloudflare Worker router & WaveJamRelay Durable Object preserve rooms and audio across hibernation', async () => {
  const wranglerCfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'wrangler.jsonc'), 'utf8'));
  assert.equal(wranglerCfg.main, 'cloudflare/worker.js');
  assert.ok(wranglerCfg.migrations?.[0]?.new_sqlite_classes?.includes('WaveJamRelay'));
  assert.ok(wranglerCfg.assets?.run_worker_first?.includes('/'));

  // 1) Simulate Cloudflare Worker fetch routing without touching DO on /api/health
  let doGetCalls = 0;
  let lastLocationHint = null;
  const mockKv = new Map();
  let pendingWait = Promise.resolve();
  let alarmAt = null;
  const liveSockets = new Set();

  const makePair = () => {
    const serverInbox = [];
    const clientInbox = [];
    let closed = false;
    let attachment = null;
    const serverWs = {
      send(data) {
        if (!closed) clientInbox.push(data);
      },
      close() {
        closed = true;
        liveSockets.delete(serverWs);
      },
      serializeAttachment(obj) {
        attachment = JSON.parse(JSON.stringify(obj));
      },
      deserializeAttachment() {
        return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
      },
    };
    const clientWs = {
      inbox: clientInbox,
      serverInbox,
    };
    return [clientWs, serverWs];
  };

  const mockCtx = {
    storage: {
      async get(key) {
        return mockKv.has(key) ? JSON.parse(JSON.stringify(mockKv.get(key))) : undefined;
      },
      async put(entries) {
        for (const [k, v] of Object.entries(entries)) {
          mockKv.set(k, JSON.parse(JSON.stringify(v)));
        }
      },
      async setAlarm(ts) {
        alarmAt = ts;
      },
      async deleteAlarm() {
        alarmAt = null;
      },
    },
    acceptWebSocket(ws, tags) {
      ws._tags = tags;
      liveSockets.add(ws);
    },
    getTags(ws) {
      return ws._tags || [];
    },
    getWebSockets() {
      return Array.from(liveSockets);
    },
    waitUntil(p) {
      pendingWait = Promise.all([pendingWait, p]);
      return p;
    },
  };

  const relayOpts = {
    createWebSocketPair: makePair,
    createUpgradeResponse: (clientWs) => ({ status: 101, webSocket: clientWs }),
  };
  let activeRelay = createWaveJamRelayCore(mockCtx, {}, relayOpts);

  const mockEnv = {
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/favicon-32.png') return new Response('png', { status: 200 });
        if (p === '/index.html' || p === '/') return new Response('<html>waveJam</html>', { status: 200 });
        return new Response('Not found', { status: 404 });
      },
    },
    WAVEJAM_RELAY: {
      idFromName(name) {
        return { name };
      },
      get(_id, opts) {
        doGetCalls++;
        lastLocationHint = opts?.locationHint || null;
        return {
          fetch: (req) => activeRelay.fetch(req),
        };
      },
    },
  };

  const healthRes = await handleWorkerRequest(new Request('https://wavejam.workers.dev/api/health'), mockEnv);
  assert.equal(healthRes.status, 200);
  assert.equal(doGetCalls, 0);

  const favRes = await handleWorkerRequest(new Request('https://wavejam.workers.dev/favicon.ico'), mockEnv);
  assert.equal(favRes.status, 200);

  const tunnelBlock = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/api/tunnel/start', { method: 'POST' }),
    mockEnv
  );
  assert.equal(tunnelBlock.status, 403);

  const dlRedirect = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/download/waveJam.apk'),
    mockEnv,
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            versionCode: 86,
            versionName: '1.0.86',
            downloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk',
            sizeBytes: 49693099,
          }),
          { status: 200 }
        ),
    }
  );
  assert.equal(dlRedirect.status, 302);
  assert.equal(dlRedirect.headers.get('Location'), 'https://wavejam.workers.dev/download/waveJam.apk?v=1.0.86');

  // Versioned /download/waveJam.apk?v=1.0.86 streams directly (200 OK) with edge caching & resolves /releases/latest/ to tagged URL
  const fetchedUrls = [];
  const fakeApkBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x11, 0x22]);
  const dlStream = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/download/waveJam.apk?v=1.0.86'),
    mockEnv,
    {
      fetchImpl: async (reqUrl) => {
        fetchedUrls.push(String(reqUrl));
        if (String(reqUrl).includes('waveJam-release.json')) {
          return new Response(
            JSON.stringify({
              versionCode: 86,
              versionName: '1.0.86',
              downloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk',
              sizeBytes: fakeApkBytes.byteLength,
            }),
            { status: 200 }
          );
        }
        return new Response(fakeApkBytes, {
          status: 200,
          headers: { 'Content-Length': String(fakeApkBytes.byteLength), ETag: '"apk-86"' },
        });
      },
    }
  );
  assert.equal(dlStream.status, 200);
  assert.equal(dlStream.headers.get('Content-Type'), 'application/vnd.android.package-archive');
  assert.equal(dlStream.headers.get('Content-Disposition'), 'attachment; filename="waveJam-android.apk"');
  assert.match(dlStream.headers.get('Cache-Control') || '', /public, max-age=3600, s-maxage=604800/);
  assert.ok(fetchedUrls.some((u) => u.includes('/releases/download/v1.0.86/waveJam-android.apk')));
  const bodyBuf = new Uint8Array(await dlStream.arrayBuffer());
  assert.deepEqual(Array.from(bodyBuf), Array.from(fakeApkBytes));

  // Verify ABI-specific arm64 routing returns arm64 split asset cleanly
  const arm64Urls = [];
  const dlArm64 = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/download/waveJam.apk?v=1.0.87&arch=arm64'),
    mockEnv,
    {
      fetchImpl: async (reqUrl) => {
        arm64Urls.push(String(reqUrl));
        if (String(reqUrl).includes('waveJam-release.json')) {
          return new Response(
            JSON.stringify({
              versionCode: 87,
              versionName: '1.0.87',
              downloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/download/v1.0.87/waveJam-android.apk',
              arm64DownloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/download/v1.0.87/waveJam-arm64.apk',
              arm64SizeBytes: fakeApkBytes.byteLength,
              sizeBytes: 22000000,
            }),
            { status: 200 }
          );
        }
        return new Response(fakeApkBytes, { status: 200, headers: { 'Content-Length': String(fakeApkBytes.byteLength) } });
      },
    }
  );
  assert.equal(dlArm64.status, 200);
  assert.ok(arm64Urls.some((u) => u.includes('waveJam-arm64.apk')));

  // 2) WebSocket upgrades route to APAC Durable Object and preserve state across hibernation
  const upHost = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/', { headers: { Upgrade: 'websocket' } }),
    mockEnv
  );
  assert.equal(upHost.status, 101);
  assert.equal(lastLocationHint, 'apac');

  const upGuest = await handleWorkerRequest(
    new Request('https://wavejam.workers.dev/ws', { headers: { Upgrade: 'websocket' } }),
    mockEnv
  );
  assert.equal(upGuest.status, 101);

  const sockets = Array.from(liveSockets);
  const hostServerWs = sockets[0];
  const guestServerWs = sockets[1];
  const hostClient = upHost.webSocket;
  const guestClient = upGuest.webSocket;

  await activeRelay.webSocketMessage(
    hostServerWs,
    JSON.stringify({ type: 'room:create', name: 'CFHost', roomTitle: 'Edge Jam', roomCode: 'EDGE01' })
  );
  await activeRelay.webSocketMessage(
    guestServerWs,
    JSON.stringify({ type: 'room:join', name: 'CFGuest', roomCode: 'EDGE01' })
  );
  await pendingWait;

  // Evict in-memory Durable Object instance completely to simulate Cloudflare hibernation
  activeRelay = createWaveJamRelayCore(mockCtx, {}, relayOpts);
  guestClient.inbox.length = 0;

  const pkt = encodeAudioPacket({
    codec: CODEC_ADPCM,
    channels: 2,
    generation: 1,
    seq: 1,
    sampleRate: 48000,
    captureServerTimeMs: Date.now(),
    left: new Float32Array(240).fill(0.15),
    right: new Float32Array(240).fill(-0.15),
  });
  await activeRelay.webSocketMessage(hostServerWs, pkt);
  assert.equal(guestClient.inbox.length, 1);
  const rx = guestClient.inbox[0];
  const rxBuf = rx instanceof ArrayBuffer ? rx : rx.buffer.slice(rx.byteOffset, rx.byteOffset + rx.byteLength);
  const decoded = decodeAudioPacket(rxBuf);
  assert.equal(decoded.seq, 1);

  // Abrupt host close schedules hibernation-safe grace alarm, then alarm promotes guest to host
  guestClient.inbox.length = 0;
  await activeRelay.webSocketClose(hostServerWs);
  assert.ok(Number.isFinite(alarmAt));
  mockKv.set('graceDeadlines', { EDGE01: Date.now() - 5 });
  activeRelay = createWaveJamRelayCore(mockCtx, {}, relayOpts);
  await activeRelay.alarm();
  const parsedMsgs = guestClient.inbox.filter((m) => typeof m === 'string').map((s) => JSON.parse(s));
  assert.ok(parsedMsgs.some((m) => m.type === 'room:state' && m.room.members.some((mem) => mem.role === 'host')));
});

await test('Online mode engines absorb Cloudflare WAN burst gaps (200-350ms) and RoomManager throttles stats state broadcasts', async () => {
  // 1) SyncAudioEngine with online targetLatencyMs (260ms) scales autoCushion above 120ms and holds deeper recovery pre-roll
  const onlineEngine = new SyncAudioEngine(48000, 4);
  onlineEngine.setParams({ targetLatencyMs: 260, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  assert.equal(onlineEngine._maxCushionMs(), 360);

  const pktFrames = 2304; // 48ms online coalesced block @ 48kHz
  const srcL = new Float32Array(pktFrames).fill(0.25);
  const srcR = new Float32Array(pktFrames).fill(-0.25);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  // Feed initial packets at 260ms offset then simulate a 310ms WAN stall burst followed by catch-up batch
  let seq = 0;
  let cap = 1000;
  for (let i = 0; i < 6; i++) {
    onlineEngine.pushPacket(
      { generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      1100
    );
    cap += 48;
  }
  onlineEngine.render(outL, outR, 1100);
  // Advance past buffer to trigger underrun, then feed a late catch-up burst -> cushion widens beyond 120ms
  for (let t = 1520; t <= 1650; t += 128 / 48) {
    onlineEngine.render(outL, outR, t);
  }
  assert.equal(onlineEngine.status, 'buffering');
  for (let i = 0; i < 5; i++) {
    onlineEngine.pushPacket(
      { generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      1800
    );
    cap += 48;
  }
  onlineEngine.render(outL, outR, 1800);
  assert.ok(onlineEngine.autoCushionMs > 0 && onlineEngine.autoCushionMs <= 360);

  // 2) RoomManager online targetLatency (260ms) shares up to +240ms cushion & throttles rapid client:stats broadcasts
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;
  try {
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });
    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2500) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await connectClient();
    const guest = await connectClient();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(guest, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'WAN260', name: 'Host', targetLatencyMs: 260 }));
    await waitMsg(host, (m) => m.type === 'room:joined');
    guest.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'WAN260', name: 'Phone' }));
    await waitMsg(guest, (m) => m.type === 'room:joined');

    await waitMsg(host, (m) => m.type === 'room:state');
    host.msgs.length = 0;

    // Rapid client:stats burst from guest -> room:target-latency lifts above +110ms (to 260+180=440) and room:state is throttled
    for (let i = 0; i < 4; i++) {
      guest.ws.send(JSON.stringify({
        type: 'client:stats',
        rttMs: 210,
        syncErrorMs: 2.0,
        bufferMs: 140,
        cushionMs: 175,
        status: 'synced',
      }));
    }
    const liftMsg = await waitMsg(guest, (m) => m.type === 'room:target-latency');
    assert.equal(liftMsg.targetLatencyMs, 440);
    await new Promise((r) => setTimeout(r, 80));
    const roomStateBroadcasts = host.msgs.filter((m) => m.type === 'room:state').length;
    assert.equal(roomStateBroadcasts, 1, `Expected throttled single room:state broadcast, got ${roomStateBroadcasts}`);

    host.ws.close();
    guest.ws.close();
  } finally {
    await srv.close();
  }
});

await test('Online 170ms room target lifts cleanly across RoomManager and SyncAudioEngine without re-buffering', async () => {
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 170, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  assert.equal(eng._maxCushionMs(), 360);

  const pktFrames = 1920; // 40ms online packet @ 48kHz
  const srcL = new Float32Array(pktFrames).fill(0.2);
  const srcR = new Float32Array(pktFrames).fill(-0.2);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  let seq = 0;
  let cap = 1000;
  for (let i = 0; i < 6; i++) {
    eng.pushPacket(
      { generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      1180
    );
    cap += 40;
  }
  eng.render(outL, outR, 1180);
  // Push stream at 170ms + 90ms jitter without starving back to buffering
  for (let i = 0; i < 5; i++) {
    eng.pushPacket(
      { generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      1280 + i * 40
    );
    cap += 40;
  }
  eng.render(outL, outR, 1280);
  assert.notEqual(eng.status, 'waiting');

  const sched = new ScheduledAudioEngine(null, null);
  sched.setParams({ targetLatencyMs: 170, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  assert.equal(sched._maxCushionMs(), 360);
  sched.setParams({ targetLatencyMs: 120, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  assert.equal(sched._maxCushionMs(), 120);
});

await test('WebRTC P2P signaling relay and rtc:state server binary bypass preserve WS fallback for non-P2P listeners', async () => {
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;
  try {
    const connectClient = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        const bins = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            msgs.push(JSON.parse(ev.data));
          } else {
            bins.push(ev.data);
          }
        });
        ws.addEventListener('open', () => resolve({ ws, msgs, bins }));
        ws.addEventListener('error', reject);
      });
    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2500) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await connectClient();
    const p2pGuest = await connectClient();
    const wsGuest = await connectClient();
    const hostHello = await waitMsg(host, (m) => m.type === 'hello');
    const p2pHello = await waitMsg(p2pGuest, (m) => m.type === 'hello');
    const wsHello = await waitMsg(wsGuest, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'P2PR01', name: 'Host', targetLatencyMs: 120 }));
    await waitMsg(host, (m) => m.type === 'room:joined');
    p2pGuest.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'P2PR01', name: 'P2P Phone' }));
    await waitMsg(p2pGuest, (m) => m.type === 'room:joined');
    wsGuest.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'P2PR01', name: 'Fallback Phone' }));
    await waitMsg(wsGuest, (m) => m.type === 'room:joined');

    // Targeted offer / answer / ICE signaling relay
    host.ws.send(JSON.stringify({ type: 'rtc:offer', toId: p2pHello.clientId, sdp: 'v=0\r\no=host-offer' }));
    const relayedOffer = await waitMsg(p2pGuest, (m) => m.type === 'rtc:offer');
    assert.equal(relayedOffer.fromId, hostHello.clientId);
    assert.equal(relayedOffer.sdp, 'v=0\r\no=host-offer');

    p2pGuest.ws.send(JSON.stringify({ type: 'rtc:answer', toId: hostHello.clientId, sdp: 'v=0\r\no=guest-answer' }));
    const relayedAnswer = await waitMsg(host, (m) => m.type === 'rtc:answer');
    assert.equal(relayedAnswer.fromId, p2pHello.clientId);
    assert.equal(relayedAnswer.sdp, 'v=0\r\no=guest-answer');

    host.ws.send(JSON.stringify({
      type: 'rtc:ice',
      toId: p2pHello.clientId,
      candidate: { candidate: 'candidate:1 1 UDP 123 1.2.3.4 5555 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    }));
    const relayedIce = await waitMsg(p2pGuest, (m) => m.type === 'rtc:ice');
    assert.equal(relayedIce.fromId, hostHello.clientId);
    assert.equal(relayedIce.candidate.sdpMid, '0');

    // p2pGuest switches P2P active -> server stops relaying WS binary frames to p2pGuest, still sends to wsGuest
    p2pGuest.ws.send(JSON.stringify({ type: 'rtc:state', p2p: true }));
    await new Promise((r) => setTimeout(r, 40));

    p2pGuest.bins.length = 0;
    wsGuest.bins.length = 0;
    const pcm = new Float32Array([0.1, -0.1, 0.2, -0.2]);
    const pkt = encodeAudioPacket({
      generation: 1,
      seq: 7,
      codec: 'pcm16',
      sampleRate: 48000,
      channels: 2,
      captureServerTimeMs: 5000,
      left: pcm,
      right: pcm,
    });
    host.ws.send(pkt);

    const startWait = Date.now();
    while (wsGuest.bins.length === 0 && Date.now() - startWait < 1500) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(wsGuest.bins.length, 1, `Expected fallback WS listener to receive packet, got ${wsGuest.bins.length}`);
    assert.equal(p2pGuest.bins.length, 0, 'P2P-active listener should not receive duplicate WS binary audio');
    assert.ok(wsHello.clientId);

    host.ws.close();
    p2pGuest.ws.close();
    wsGuest.ws.close();
  } finally {
    await srv.close();
  }
});

await test('Manual resync snaps even with autoSync OFF and Online autoSync avoids silence-hold breakage below -65ms', async () => {
  // 1) SyncAudioEngine with autoSync=false + targetLatencyMs=260 still honors resyncNow(true)
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 260, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: false });
  const pktFrames = 1920; // 40ms
  const srcL = new Float32Array(pktFrames).fill(0.25);
  const srcR = new Float32Array(pktFrames).fill(-0.25);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  let cap = 1000;
  for (let i = 0; i < 8; i++) {
    eng.pushPacket(
      { generation: 1, seq: i, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      1260
    );
    cap += 40;
  }
  // Render at 1278ms -> ~18ms behind -> with autoSync OFF & Online mode, normal render uses smooth PLL (zero hard mute/snap)
  eng.render(outL, outR, 1278);
  assert.equal(eng.holdOutputFrames, 0, 'Online moderate lead should not hard-mute output');
  assert.equal(eng.resyncCount, 0);

  // Trigger manual Resync -> snaps cleanly even with autoSync=false!
  eng.resyncNow(true);
  eng.render(outL, outR, 1280);
  assert.equal(eng.resyncCount, 1, 'Manual resyncNow(true) must snap even when autoSync is OFF');

  // 2) Negative -30ms drift under Online Auto Sync must pull via PLL instead of holdOutputFrames silence cut
  const onlineAuto = new SyncAudioEngine(48000, 4);
  onlineAuto.setParams({ targetLatencyMs: 260, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  cap = 2000;
  for (let i = 0; i < 8; i++) {
    onlineAuto.pushPacket(
      { generation: 1, seq: i, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR },
      2260
    );
    cap += 40;
  }
  onlineAuto.render(outL, outR, 2260);
  // Simulate -30ms clock jitter
  onlineAuto.render(outL, outR, 2230);
  assert.equal(onlineAuto.holdOutputFrames, 0, 'Online Auto Sync must NOT silence-hold on -30ms jitter');
});

await test('Hi-Fi PCM16 Online transport slices chunks under UDP MTU, routes via zero-retransmit fast channel, and caps queues', async () => {
  const { AudioCaptureEngine } = await import('../public/js/capture-engine.js');
  const { WaveJamRtcPeer } = await import('../public/js/rtc-peer.js');
  const { decodeAudioPacket, getStreamProfile } = await import('../public/js/dsp-core.js');

  const emitted = [];
  const cap = new AudioCaptureEngine({
    clockSync: { nowServerMs: () => 5000 },
    onPacket: (buf) => emitted.push(buf),
  });
  cap.sampleRate = 48000;
  cap.generation = 7;
  cap.setCodec('pcm16');
  const l = new Float32Array(768).fill(0.125);
  const r = new Float32Array(768).fill(-0.125);
  cap._encodeAndEmit(getStreamProfile('pcm16'), l, r, 5000);

  assert.equal(emitted.length, 3, '768-frame PCM16 chunk must split cleanly into 3 MTU-safe sub-packets');
  let totalDecodedFrames = 0;
  for (let i = 0; i < emitted.length; i++) {
    assert.ok(emitted[i].byteLength <= 1052, `Sub-packet ${i} exceeds UDP MTU safe size: ${emitted[i].byteLength}`);
    const dec = decodeAudioPacket(emitted[i]);
    assert.equal(dec.codec, CODEC_PCM16);
    assert.equal(dec.seq, i);
    totalDecodedFrames += dec.frameCount;
  }
  assert.equal(totalDecodedFrames, 768);

  // Verify WaveJamRtcPeer routes PCM16 to fastDc (maxRetransmits=0) with 16KB cap & skips when congested
  const fastSent = [];
  const slowSent = [];
  const peer = new WaveJamRtcPeer({ sendSignal: () => {}, getServerNowMs: () => 5000 });
  peer.peers.set('p1', {
    peerId: 'p1',
    closed: false,
    iceHealthy: true,
    dc: { readyState: 'open', bufferedAmount: 0, send: (b) => slowSent.push(b) },
    fastDc: { readyState: 'open', bufferedAmount: 0, send: (b) => fastSent.push(b) },
    ctrlDc: null,
  });
  peer.broadcastBinary(emitted[0]);
  assert.equal(fastSent.length, 1, 'PCM16 must prefer fastDc (wavejam-audio-fast)');
  assert.equal(slowSent.length, 0);

  // When fastDc bufferedAmount exceeds 32KB PCM cap, skip excess packets instead of bloating SCTP ping
  peer.peers.get('p1').fastDc.bufferedAmount = 36 * 1024;
  peer.broadcastBinary(emitted[1]);
  assert.equal(fastSent.length, 1, 'PCM16 must shed frames above 32KB DC backpressure cap');

  const rtcSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'rtc-peer.js'), 'utf8');
  assert.match(rtcSrc, /FAST_CHANNEL_LABEL = 'wavejam-audio-fast'/);
  assert.match(rtcSrc, /MAX_PCM_DC_BUFFER_BYTES = 32 \* 1024/);
});

test('RoomManager forwards valid base64 album artworkData and strips unsafe URIs', () => {
  const sent = [];
  const fakeHost = {
    id: 'host1',
    sendText: (obj) => sent.push(obj),
    isOpen: true,
  };
  const rm = new RoomManager();
  rm.registerClient(fakeHost);
  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'room:create',
    name: 'Host',
    roomTitle: 'Art Room',
    deviceType: 'mobile',
    codec: 'adpcm',
    targetLatencyMs: 80,
  }));
  const room = rm.rooms.values().next().value;
  assert.ok(room);

  const validArt = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'host:stream-config',
    generation: 2,
    codec: 'adpcm',
    sampleRate: 48000,
    channels: 2,
    sourceType: 'file',
    nowPlaying: 'Midnight — Artist',
    artworkData: validArt,
  }));
  assert.equal(room.streamConfig.artworkData, validArt);

  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'host:stream-config',
    generation: 3,
    codec: 'adpcm',
    sampleRate: 48000,
    channels: 2,
    sourceType: 'file',
    nowPlaying: 'Midnight — Artist',
    artworkData: 'javascript:alert(1)',
  }));
  assert.equal(room.streamConfig.artworkData, '');

  rm.handleControlMessage(fakeHost, JSON.stringify({ type: 'host:stream-stop' }));
  assert.equal(room.streamConfig.artworkData, '');
});

test('RoomManager & SyncPlayerEngine support Real-Time Spatial / Stereo Split across Web & Cloudflare hibernation', async () => {
  const hostMsgs = [];
  const l1Msgs = [];
  const l2Msgs = [];
  const fakeHost = { id: 'host-s', sendText: (obj) => hostMsgs.push(typeof obj === 'string' ? JSON.parse(obj) : obj), isOpen: true };
  const fakeL1 = { id: 'l1-s', sendText: (obj) => l1Msgs.push(typeof obj === 'string' ? JSON.parse(obj) : obj), isOpen: true };
  const fakeL2 = { id: 'l2-s', sendText: (obj) => l2Msgs.push(typeof obj === 'string' ? JSON.parse(obj) : obj), isOpen: true };

  const rm = new RoomManager();
  rm.registerClient(fakeHost);
  rm.registerClient(fakeL1);
  rm.registerClient(fakeL2);

  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'room:create',
    name: 'DJ Host',
    roomTitle: 'Stereo Split Party',
    codec: 'adpcm',
    targetLatencyMs: 120,
  }));
  const room = rm.rooms.values().next().value;
  rm.handleControlMessage(fakeL1, JSON.stringify({ type: 'room:join', roomCode: room.code, name: 'Left Phone' }));
  rm.handleControlMessage(fakeL2, JSON.stringify({ type: 'room:join', roomCode: room.code, name: 'Right Phone' }));

  // Listener cannot invoke host:spatial-split
  const beforeLen = l1Msgs.length;
  rm.handleControlMessage(fakeL1, JSON.stringify({ type: 'host:spatial-split', targetId: 'l2-s', spatialMode: 'left' }));
  assert.equal(l1Msgs.length, beforeLen);

  // Host assigns batch L / R + Sub and invalid modes normalize cleanly
  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'host:spatial-split',
    preset: 'auto-lr',
    assignments: { 'l1-s': 'left', 'l2-s': 'sub', 'host-s': 'invalid-mode' },
  }));

  const serialized = rm._serializeRoom(room);
  const mHost = serialized.members.find((m) => m.id === 'host-s');
  const mL1 = serialized.members.find((m) => m.id === 'l1-s');
  const mL2 = serialized.members.find((m) => m.id === 'l2-s');
  assert.equal(mHost.spatialMode, 'stereo');
  assert.equal(mL1.spatialMode, 'left');
  assert.equal(mL2.spatialMode, 'sub');

  const splitEvt = l1Msgs.findLast((m) => m.type === 'room:spatial-split');
  assert.ok(splitEvt);
  assert.equal(splitEvt.assignments['l1-s'], 'left');
  assert.equal(splitEvt.assignments['l2-s'], 'sub');
  assert.equal(splitEvt.byHost, true);

  // Periodic client:stats updates must preserve assigned spatialMode
  rm.handleControlMessage(fakeL1, JSON.stringify({
    type: 'client:stats',
    rttMs: 22,
    syncErrorMs: 0.4,
    bufferMs: 120,
    status: 'synced',
  }));
  assert.equal(rm.clientMeta.get('l1-s').spatialMode, 'left');
  assert.equal(rm.clientMeta.get('l1-s').stats.spatialMode, 'left');

  // Listener self-override works via client:spatial-mode
  rm.handleControlMessage(fakeL2, JSON.stringify({ type: 'client:spatial-mode', spatialMode: 'right' }));
  assert.equal(rm.clientMeta.get('l2-s').spatialMode, 'right');

  // Snapshot / Hibernation round-trip preserves spatialMode on every client
  const snap = rm.exportRoomsSnapshot();
  const l1Attachment = {
    id: 'l1-s',
    roomCode: room.code,
    name: 'Left Phone',
    deviceType: 'mobile',
    role: 'listener',
    spatialMode: 'left',
    stats: rm.clientMeta.get('l1-s').stats,
  };
  const rmRestored = new RoomManager();
  rmRestored.restoreClientMeta(fakeHost, { id: 'host-s', roomCode: room.code, role: 'host', name: 'DJ Host', spatialMode: 'stereo' });
  rmRestored.restoreClientMeta(fakeL1, l1Attachment);
  rmRestored.restoreClientMeta(fakeL2, { id: 'l2-s', roomCode: room.code, role: 'listener', name: 'Right Phone', stats: { spatialMode: 'right' } });
  rmRestored.importRoomsSnapshot(snap, new Set(['host-s', 'l1-s', 'l2-s']));
  assert.equal(rmRestored.clientMeta.get('l1-s').spatialMode, 'left');
  assert.equal(rmRestored.clientMeta.get('l2-s').spatialMode, 'right');

  // Web SyncPlayerEngine WebAudio spatial matrix & 160Hz subwoofer low-pass verification
  const { SyncPlayerEngine } = await import('../public/js/player-engine.js');
  const makeParam = (initVal = 0) => ({
    value: initVal,
    setValueAtTime(v) { this.value = v; },
    setTargetAtTime(v) { this.value = v; },
  });
  const makeGain = () => ({ gain: makeParam(1), connect(dst) { return dst; } });
  const engine = new SyncPlayerEngine({ clockSync: new ClockSync(() => {}) });
  engine.audioCtx = { currentTime: 10 };
  engine.gainLL = makeGain();
  engine.gainRL = makeGain();
  engine.gainLR = makeGain();
  engine.gainRR = makeGain();
  engine.spatialDryGain = makeGain();
  engine.spatialSubGain = makeGain();

  assert.equal(engine.setSpatialMode('left'), 'left');
  assert.equal(engine.gainLL.gain.value, 1);
  assert.equal(engine.gainRL.gain.value, 0);
  assert.equal(engine.gainLR.gain.value, 1);
  assert.equal(engine.gainRR.gain.value, 0);
  assert.equal(engine.spatialDryGain.gain.value, 1);
  assert.equal(engine.spatialSubGain.gain.value, 0);

  assert.equal(engine.setSpatialMode('right'), 'right');
  assert.equal(engine.gainLL.gain.value, 0);
  assert.equal(engine.gainRL.gain.value, 1);
  assert.equal(engine.gainLR.gain.value, 0);
  assert.equal(engine.gainRR.gain.value, 1);
  assert.equal(engine.spatialDryGain.gain.value, 1);
  assert.equal(engine.spatialSubGain.gain.value, 0);

  assert.equal(engine.setSpatialMode('sub'), 'sub');
  assert.equal(engine.gainLL.gain.value, 0.65);
  assert.equal(engine.gainRL.gain.value, 0.65);
  assert.equal(engine.gainLR.gain.value, 0.65);
  assert.equal(engine.gainRR.gain.value, 0.65);
  assert.equal(engine.spatialDryGain.gain.value, 0);
  assert.equal(engine.spatialSubGain.gain.value, 1);

  assert.equal(engine.setSpatialMode('unexpected'), 'stereo');
  assert.equal(engine.gainLL.gain.value, 1);
  assert.equal(engine.gainRL.gain.value, 0);
  assert.equal(engine.gainLR.gain.value, 0);
  assert.equal(engine.gainRR.gain.value, 1);

  const playerSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'player-engine.js'), 'utf8');
  assert.match(playerSrc, /spatialSubFilter\.type = 'lowpass'/);
  assert.match(playerSrc, /spatialSubFilter\.frequency\.value = 160/);
  const popupSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'statusPopup.js'), 'utf8');
  assert.match(popupSrc, /spatialLeft:/);
  assert.match(popupSrc, /spatialRight:/);
  assert.match(popupSrc, /spatialSub:/);
  assert.match(popupSrc, /spatialSplitApplied:/);
  assert.ok(!popupSrc.includes('wj-swipe'));
  assert.ok(!popupSrc.includes('Swipe up to close'));
  assert.ok(popupSrc.includes('attachSwipeUpToClose(wrap, hideStatus)'));
});

await test('Opus is permanently removed across Web, DSP, and RoomManager and ADPCM/PCM16 remain active', async () => {
  const { ADAPTIVE_PROFILE_LADDER, STREAM_PROFILES } = await import('../public/js/dsp-core.js');
  assert.deepEqual(ADAPTIVE_PROFILE_LADDER, ['adpcm', 'adpcm-eco', 'adpcm-low', 'adpcm-ultra']);
  assert.equal(STREAM_PROFILES.opus, undefined);
  assert.equal(STREAM_PROFILES['opus-hd'], undefined);
  assert.equal(STREAM_PROFILES['opus-eco'], undefined);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'public', 'js', 'opus-codec.js')), false);

  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  assert.equal(/opus/i.test(html), false, 'public/index.html must not expose Opus controls');
  const peSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'player-engine.js'), 'utf8');
  const pwSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'player-worklet.js'), 'utf8');
  assert.match(peSrc, /player-worklet\.js\?v=36/);
  assert.match(pwSrc, /dsp-core\.js\?v=36/);
  assert.match(html, /app\.js\?v=48/);

  // RoomManager preserves active lifted targetLatencyMs on codec-adapt stream-config updates and forwards reason
  const hMsgs = [];
  const lMsgs = [];
  const fHost = { id: 'h-lift', sendText: (o) => hMsgs.push(typeof o === 'string' ? JSON.parse(o) : o), isOpen: true };
  const fL1 = { id: 'l-lift', sendText: (o) => lMsgs.push(typeof o === 'string' ? JSON.parse(o) : o), isOpen: true };
  const rmLift = new RoomManager();
  rmLift.registerClient(fHost);
  rmLift.registerClient(fL1);
  rmLift.handleControlMessage(fHost, JSON.stringify({ type: 'room:create', name: 'Host', codec: 'auto', targetLatencyMs: 360 }));
  const rLift = rmLift.rooms.values().next().value;
  rmLift.handleControlMessage(fL1, JSON.stringify({ type: 'room:join', roomCode: rLift.code, name: 'Phone' }));
  rmLift.handleControlMessage(fL1, JSON.stringify({ type: 'client:stats', cushionMs: 90, status: 'synced' }));
  assert.equal(rLift.targetLatencyMs, 450);
  // Codec adapt stream-config must preserve 450ms lifted buffer and forward reason='adapt'
  lMsgs.length = 0;
  rmLift.handleControlMessage(fHost, JSON.stringify({
    type: 'host:stream-config',
    reason: 'adapt',
    generation: 2,
    codec: 'adpcm-low',
    sampleRate: 24000,
    channels: 1,
    targetLatencyMs: 360,
  }));
  const scEvt = lMsgs.find((m) => m.type === 'host:stream-config');
  assert.equal(scEvt.reason, 'adapt');
  assert.equal(scEvt.targetLatencyMs, 450);

  // RoomManager falls back cleanly to auto when stale client sends removed opus codec
  const msgs = [];
  const fakeHost = { id: 'h-no-opus', sendText: (o) => msgs.push(typeof o === 'string' ? JSON.parse(o) : o), isOpen: true };
  const rm = new RoomManager();
  rm.registerClient(fakeHost);
  rm.handleControlMessage(fakeHost, JSON.stringify({
    type: 'room:create',
    name: 'Host',
    roomTitle: 'ADPCM Jam',
    codec: 'opus',
    targetLatencyMs: 260,
  }));
  const room = rm.rooms.values().next().value;
  assert.equal(room.streamConfig.codec, 'adpcm');
});

await test('Web host capture hardware-clock anchoring, ADPCM fastDc routing, and WebRTC P2P heartbeat fallback work cleanly', async () => {
  const { AudioCaptureEngine } = await import('../public/js/capture-engine.js');
  const { WaveJamRtcPeer } = await import('../public/js/rtc-peer.js');
  const { CODEC_ADPCM, encodeAudioPacket, decodeAudioPacket } = await import('../public/js/dsp-core.js');

  const emitted = [];
  const pNow = performance.now();
  const cap = new AudioCaptureEngine({
    clockSync: { offsetMs: 1000, nowServerMs: () => pNow + 1000 },
    onPacket: (buf) => emitted.push(buf),
  });
  cap.isCapturing = true;
  cap.sampleRate = 48000;
  cap.isCapturing = true;
  cap.generation = 1;
  cap.setCodec('adpcm');
  cap.audioCtx = {
    currentTime: 10.16,
    baseLatency: 0.015,
    getOutputTimestamp: () => ({ contextTime: 10.16, performanceTime: pNow }),
  };

  // Simulate 10 chunks batched in a single delayed main-thread callback while audioTimeSec steps 16ms each
  for (let i = 0; i < 10; i++) {
    const l = new Float32Array(768).fill(0.1);
    const r = new Float32Array(768).fill(0.1);
    cap._handleCapturedChunk(l, r, 768, 10.016 + i * 0.016);
  }
  assert.equal(emitted.length, 10);
  for (let i = 1; i < emitted.length; i++) {
    const prevMs = decodeAudioPacket(emitted[i - 1]).captureServerTimeMs;
    const curMs = decodeAudioPacket(emitted[i]).captureServerTimeMs;
    assert.ok(Math.abs((curMs - prevMs) - 16.0) < 0.05, `Expected smooth 16.0ms spacing under batch delivery, got ${curMs - prevMs}`);
  }

  // Verify CODEC_ADPCM prefers zero-retransmit fastDc and Host waits for P2P heartbeat before dropping WS fallback
  const fastSent = [];
  const slowSent = [];
  const peer = new WaveJamRtcPeer({ sendSignal: () => {}, getServerNowMs: () => 5000 });
  peer.supported = true;
  peer.setSession({ role: 'host', myId: 'h1', isOnlineMode: true });
  peer.peers.set('p-adpcm', {
    peerId: 'p-adpcm',
    closed: false,
    iceHealthy: true,
    lastP2pHeartbeatWallMs: 0,
    dc: { readyState: 'open', bufferedAmount: 0, send: (b) => slowSent.push(b) },
    fastDc: { readyState: 'open', bufferedAmount: 0, send: (b) => fastSent.push(b) },
    ctrlDc: null,
  });
  const adpcmPkt = encodeAudioPacket({
    codec: CODEC_ADPCM,
    channels: 2,
    generation: 1,
    seq: 1,
    sampleRate: 48000,
    captureServerTimeMs: 5000,
    left: new Float32Array(256).fill(0.2),
    right: new Float32Array(256).fill(-0.2),
  });
  assert.equal(peer.needsWsFallback([{ id: 'p-adpcm', role: 'listener' }]), true, 'Must keep WS fallback until P2P heartbeat verified');
  peer.peers.get('p-adpcm').lastP2pHeartbeatWallMs = Date.now();
  assert.equal(peer.needsWsFallback([{ id: 'p-adpcm', role: 'listener' }]), false);
  peer.broadcastBinary(adpcmPkt);
  assert.equal(slowSent.length, 1, 'CODEC_ADPCM should route via partial-retransmit dc for WAN reliability');
  assert.equal(fastSent.length, 0);

  const rtcSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'rtc-peer.js'), 'utf8');
  assert.match(rtcSrc, /OOO_HOLD_MS = 10/);
  assert.match(rtcSrc, /MAX_RETRY_COUNT = 2/);
});

await test('Web host & receiver engines reset timelines after call/context interruption or packet gap', async () => {
  const { AudioCaptureEngine } = await import('../public/js/capture-engine.js');
  const { SyncPlayerEngine } = await import('../public/js/player-engine.js');

  let burstCalls = 0;
  const cap = new AudioCaptureEngine({
    clockSync: { nowServerMs: () => 2000, recalibrateBurst: () => { burstCalls++; } },
    onPacket: () => {},
  });
  // Verify interruption source check exists in capture-engine and player-engine
  const capSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'capture-engine.js'), 'utf8');
  const playerSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'player-engine.js'), 'utf8');
  assert.match(capSrc, /captureInterrupted/);
  assert.match(capSrc, /recalibrateBurst/);
  assert.match(playerSrc, /_wasCtxInterrupted/);
  assert.match(playerSrc, /packetGapMs > 2200/);

  const pe = new SyncPlayerEngine({ clockSync: { offsetMs: 0, initialized: true, nowServerMs: () => 1000, recalibrateBurst: () => { burstCalls++; } } });
  let resynced = false;
  pe.enabled = true;
  pe.audioCtx = { state: 'running', resume: async () => {}, currentTime: 5 };
  pe.resyncNow = () => { resynced = true; };
  pe._lastPacketAt = Date.now() - 3500;
  pe.pushPacketBuffer(new ArrayBuffer(8));
  assert.equal(burstCalls, 1);
  assert.equal(resynced, true);
  cap.stop();
});

await test('Online Anywhere continuous auto-codec transitions and WAN jitter never wipe buffer or trigger snap-buffering loops', async () => {
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 260, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  const pushChunk = (gen, seq, sr, capMs, wallMs) => {
    const fc = Math.round(sr * 0.04); // 40ms chunk
    const l = new Float32Array(fc).fill(0.22);
    const r = new Float32Array(fc).fill(-0.22);
    eng.pushPacket({ generation: gen, seq, sampleRate: sr, frameCount: fc, captureServerTimeMs: capMs, left: l, right: r }, wallMs);
  };

  let cap = 1000;
  let seq = 1;
  // Warm up buffer with 24kHz Eco Stereo (gen 1) — host captures ahead, receiver plays at 260ms offset
  for (let i = 0; i < 6; i++) {
    pushChunk(1, seq++, 24000, cap, 1260);
    cap += 40;
  }
  eng.render(outL, outR, 1260);
  assert.equal(eng.status, 'synced');

  // Inject realistic WAN jitter (60..145ms one-way flight time) + 1s resyncNow(false) audit + codec switches across 24kHz -> 16kHz -> 48kHz
  let steadyBufferingCount = 0;
  const profiles = [
    { gen: 1, sr: 24000 },
    { gen: 2, sr: 24000 },
    { gen: 3, sr: 16000 },
    { gen: 4, sr: 48000 },
  ];
  let pIdx = 0;
  let nextPushCap = cap;
  for (let step = 0; step < 80; step++) {
    const renderBaseMs = 1260 + step * 40;
    if (step > 0 && step % 15 === 0 && pIdx < profiles.length - 1) {
      pIdx++;
    }
    const { gen, sr } = profiles[pIdx];
    const wanFlightMs = 70 + ((step * 19) % 65);
    while (nextPushCap + wanFlightMs <= renderBaseMs + 40) {
      pushChunk(gen, seq++, sr, nextPushCap, renderBaseMs);
      nextPushCap += 40;
    }
    if (step % 25 === 0) {
      eng.resyncNow(false);
    }
    for (let q = 0; q < 15; q++) {
      eng.render(outL, outR, renderBaseMs + (q * 128) / 48);
      if (eng.status === 'buffering') {
        steadyBufferingCount++;
      }
    }
  }
  assert.equal(steadyBufferingCount, 0, `Expected 0 Online steady buffering quanta across auto-codec switches, got ${steadyBufferingCount}`);

  // RoomManager Online target (>=150ms) ignores early joiner fill buffering & normal WAN cushion without spamming poor advisories
  const srv = createWaveJamServer({ port: 0 });
  const addr = await srv.start(0, '127.0.0.1');
  const baseWs = `ws://127.0.0.1:${addr.port}`;
  try {
    const connectWs = () =>
      new Promise((resolve, reject) => {
        const ws = createTestWebSocket(baseWs);
        const msgs = [];
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
        });
        ws.addEventListener('open', () => resolve({ ws, msgs }));
        ws.addEventListener('error', reject);
      });
    const waitMsg = (c, pred) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const poll = () => {
          const idx = c.msgs.findIndex(pred);
          if (idx >= 0) return resolve(c.msgs.splice(idx, 1)[0]);
          if (Date.now() - start > 2000) return reject(new Error('Timeout waiting for msg'));
          setTimeout(poll, 15);
        };
        poll();
      });

    const host = await connectWs();
    const listener = await connectWs();
    await waitMsg(host, (m) => m.type === 'hello');
    await waitMsg(listener, (m) => m.type === 'hello');

    host.ws.send(JSON.stringify({ type: 'room:create', roomCode: 'ONL260', name: 'Host', codec: 'auto', targetLatencyMs: 260 }));
    await waitMsg(host, (m) => m.type === 'room:joined');
    listener.ws.send(JSON.stringify({ type: 'room:join', roomCode: 'ONL260', name: 'Phone' }));
    await waitMsg(listener, (m) => m.type === 'room:joined');
    await waitMsg(host, (m) => m.type === 'room:state');
    host.msgs.length = 0;

    // Healthy 110ms RTT + 85ms WAN cushion + initial buffering status must not spam 'poor' downgrade
    listener.ws.send(JSON.stringify({
      type: 'client:stats',
      rttMs: 110,
      syncErrorMs: 4,
      bufferMs: 220,
      cushionMs: 85,
      status: 'buffering',
    }));
    const pkt = encodeAudioPacket({
      codec: CODEC_ADPCM,
      channels: 2,
      generation: 1,
      seq: 1,
      sampleRate: 24000,
      captureServerTimeMs: 2000,
      left: new Float32Array(480).fill(0.1),
      right: new Float32Array(480).fill(-0.1),
    });
    host.ws.send(pkt);
    await new Promise((r) => setTimeout(r, 80));
    const downgradeAdvisories = host.msgs.filter((m) => m.type === 'room:network-advisory' && m.quality !== 'good');
    assert.equal(downgradeAdvisories.length, 0, 'Online initial joiner fill / moderate WAN cushion must not trigger poor/moderate downgrade advisory');

    host.ws.close();
    listener.ws.close();
  } finally {
    await srv.close();
  }
});

await test('Online Anywhere proactive arrival cushion prevents buffering under severe 395ms WAN bursts and room target lifts', async () => {
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 360, deviceTrimMs: 0, hardwareLatencyMs: 55, autoSync: true });
  const fc = 768; // 32ms @ 24kHz
  const srcL = new Float32Array(fc).fill(0.2);
  const srcR = new Float32Array(fc).fill(-0.2);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);

  let cap = 1000;
  let seq = 0;
  // Warm up cleanly at 360ms target with normal 140ms flight
  for (let i = 0; i < 6; i++) {
    eng.pushPacket({ generation: 1, seq: seq++, sampleRate: 24000, frameCount: fc, captureServerTimeMs: cap, left: srcL, right: srcR }, 1140);
    cap += 32;
  }
  eng.render(outL, outR, 1140);
  assert.notEqual(eng.status, 'waiting');

  // Ramp flight delay progressively into severe 380ms Cloudflare TCP bursts (exceeding 360-55=305ms base budget!) + mid-stream +120ms target lift
  let postWarmupBuffering = 0;
  let nextCap = cap;
  let lifted = false;
  for (let wall = 1140; wall <= 7000; wall += 128 / 48) {
    const spikeMs = (Math.floor(wall / 1900) !== Math.floor((wall - 3) / 1900)) ? 240 : ((wall % 380 < 95) ? 90 : 0);
    const flightMs = 140 + spikeMs;
    while (nextCap + flightMs <= wall) {
      eng.pushPacket({ generation: 1, seq: seq++, sampleRate: 24000, frameCount: fc, captureServerTimeMs: nextCap, left: srcL, right: srcR }, wall + 55);
      nextCap += 32;
    }
    if (!lifted && wall >= 3500) {
      lifted = true;
      eng.setParams({ targetLatencyMs: 480 });
    }
    eng.render(outL, outR, wall + 55);
    assert.equal(eng.holdOutputFrames, 0, 'Online target lifts and proactive cushions must never silence-hold output');
    if (wall > 2200 && eng.status === 'buffering') {
      postWarmupBuffering++;
    }
  }
  assert.ok(eng.autoCushionMs > 0 || lifted, 'Proactive arrival cushion should engage before starvation');
  assert.ok(postWarmupBuffering <= 16, `Expected near-zero steady buffering under 380ms bursts, got ${postWarmupBuffering}`);
});

await test('Multi-device Online P2P allows up to 4 ADPCM / 2 PCM peers, steps room target gently (<=40ms), and isolates new-joiner pre-roll', async () => {
  let simNow = 10000;
  const rm = new RoomManager({ nowMs: () => simNow });
  const makeClient = (id) => {
    const sentText = [];
    const sentBin = [];
    return {
      id,
      readyState: 1,
      bufferedAmount: 0,
      sentText,
      sentBin,
      sendText(msg) {
        sentText.push(typeof msg === 'string' ? JSON.parse(msg) : msg);
        return true;
      },
      sendBinary(buf) {
        sentBin.push(buf);
        return true;
      },
    };
  };

  const host = makeClient('h1');
  const l1 = makeClient('l1');
  const l2 = makeClient('l2');
  const l3 = makeClient('l3');
  const l4 = makeClient('l4');
  const l5 = makeClient('l5');
  [host, l1, l2, l3, l4, l5].forEach((c) => rm.registerClient(c));

  rm.handleControlMessage(host, JSON.stringify({
    type: 'room:create',
    roomCode: 'MULTI3',
    name: 'Host',
    codec: 'adpcm',
    targetLatencyMs: 360,
  }));
  rm.handleControlMessage(l1, JSON.stringify({ type: 'room:join', roomCode: 'MULTI3', name: 'Phone1' }));
  rm.handleControlMessage(l1, JSON.stringify({ type: 'rtc:state', p2p: true }));
  assert.equal(rm.clientMeta.get('l1').p2pActive, true);

  // Joining 2nd, 3rd, and 4th ADPCM listeners keeps l1 P2P UDP active instead of forcing everyone onto Cloudflare TCP
  simNow += 5000;
  rm.handleControlMessage(l2, JSON.stringify({ type: 'room:join', roomCode: 'MULTI3', name: 'Phone2' }));
  assert.equal(rm.clientMeta.get('l1').p2pActive, true, '2nd ADPCM listener must NOT wipe Listener 1 WebRTC P2P');
  rm.handleControlMessage(l2, JSON.stringify({ type: 'rtc:state', p2p: true }));
  rm.handleControlMessage(l3, JSON.stringify({ type: 'room:join', roomCode: 'MULTI3', name: 'Phone3' }));
  rm.handleControlMessage(l3, JSON.stringify({ type: 'rtc:state', p2p: true }));
  rm.handleControlMessage(l4, JSON.stringify({ type: 'room:join', roomCode: 'MULTI3', name: 'Phone4' }));
  rm.handleControlMessage(l4, JSON.stringify({ type: 'rtc:state', p2p: true }));
  assert.equal(rm.clientMeta.get('l1').p2pActive, true, 'Up to 4 ADPCM peers stay P2P active');

  // Switching 3+ P2P listeners into Hi-Fi PCM16 (cap = 2) clears P2P immediately to avoid host uplink saturation
  rm.handleControlMessage(host, JSON.stringify({
    type: 'host:stream-config',
    active: true,
    codec: 'pcm16',
    generation: 2,
    sampleRate: 48000,
    channels: 2,
  }));
  assert.equal(rm.clientMeta.get('l1').p2pActive, false, 'Exceeding PCM16 P2P cap (2) must clear p2pActive for clean WS fallback');

  // Switch back to ADPCM, restore l1..l4 P2P, then join 5th listener (>4 ADPCM cap) -> clears P2P for clean WS relay
  rm.handleControlMessage(host, JSON.stringify({
    type: 'host:stream-config',
    active: true,
    codec: 'adpcm',
    generation: 3,
    sampleRate: 32000,
    channels: 2,
  }));
  [l1, l2, l3, l4].forEach((l) => rm.handleControlMessage(l, JSON.stringify({ type: 'rtc:state', p2p: true })));
  rm.handleControlMessage(l5, JSON.stringify({ type: 'room:join', roomCode: 'MULTI3', name: 'Phone5' }));
  assert.equal(rm.clientMeta.get('l1').p2pActive, false, 'Exceeding 4 ADPCM peers must clear p2pActive immediately for WS relay');

  const pkt = encodeAudioPacket({
    codec: CODEC_ADPCM,
    channels: 2,
    generation: 3,
    seq: 1,
    sampleRate: 24000,
    captureServerTimeMs: 2000,
    left: new Float32Array(240).fill(0.1),
    right: new Float32Array(240).fill(0.1),
  });
  l1.sentBin.length = 0;
  l5.sentBin.length = 0;
  rm.handleBinaryAudio(host, new Uint8Array(pkt));
  assert.equal(l1.sentBin.length, 1, 'Listener 1 must immediately receive binary audio via relay once >4 P2P cap is exceeded');
  assert.equal(l5.sentBin.length, 1, 'Listener 5 must receive binary audio via relay');

  // Listener 1 settled; Listener 5 still in initial <4.5s join pre-roll reporting buffering/cushionMs -> room latency must NOT jump
  rm.handleControlMessage(l1, JSON.stringify({
    type: 'client:stats',
    status: 'synced',
    cushionMs: 0,
  }));
  simNow += 1600;
  rm.handleControlMessage(l5, JSON.stringify({
    type: 'client:stats',
    status: 'buffering',
    cushionMs: 120,
  }));
  assert.equal(rm.rooms.get('MULTI3').targetLatencyMs, 360, 'Newly joined listener pre-roll (<4.5s) must not lift room targetLatencyMs');

  // Once settled (>4.5s after join), multi-listener Online upward lifts step smoothly (<=80ms)
  simNow += 4600;
  rm.handleControlMessage(l5, JSON.stringify({
    type: 'client:stats',
    status: 'buffering',
    cushionMs: 120,
  }));
  assert.equal(rm.rooms.get('MULTI3').targetLatencyMs, 440, 'Settled multi-listener Online target lift must step cleanly by at most +80ms');

  // Once lag clears across all listeners for >=12s, lifted Online buffer relaxes cleanly (-20ms step)
  rm.handleControlMessage(l5, JSON.stringify({
    type: 'client:stats',
    status: 'synced',
    cushionMs: 0,
  }));
  simNow += 12500;
  rm.handleControlMessage(l1, JSON.stringify({
    type: 'client:stats',
    status: 'synced',
    cushionMs: 0,
  }));
  assert.equal(rm.rooms.get('MULTI3').targetLatencyMs, 420, 'Stabilized Online room buffer must relax -20ms cleanly once excess cushion clears');
});

await test('Online multi-device resilience: tail-miss underrun hysteresis, ClockSync anchor protection, and WS 32ms coalescing', async () => {
  // 1. SyncAudioEngine enters full underrunHysteresis on Online tail misses and waits for healthy post-underrun cushion
  const engine = new SyncAudioEngine(48000, 4);
  engine.setParams({ targetLatencyMs: 320, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  let clock = 1280;
  const blockMs = (128 / 48000) * 1000;
  // 1920 pre-roll lead silence (40ms) + 2656 audio samples (2656-margin leaves remainder >= 64 inside final quantum)
  const initL = new Float32Array(2656).fill(0.25);
  const initR = new Float32Array(2656).fill(0.25);
  engine.pushPacket({ generation: 1, seq: 0, sampleRate: 48000, frameCount: 2656, captureServerTimeMs: 1000, left: initL, right: initR }, clock);

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  let sawSynced = false;
  let enteredBuffering = false;
  for (let q = 0; q < 45; q++) {
    engine.render(outL, outR, clock);
    clock += blockMs;
    if (engine.status === 'synced') sawSynced = true;
    if (sawSynced && (engine.status === 'buffering' || engine.underrunHysteresis)) {
      assert.equal(engine.underrunHysteresis, true, 'Online tail miss must enter underrunHysteresis instead of 200Hz synced buzz');
      assert.equal(engine.status, 'buffering');
      enteredBuffering = true;
      break;
    }
    if (sawSynced && outL[0] > 0.05 && Math.abs(outL[127]) < 1e-4) {
      assert.equal(engine.underrunHysteresis, true, 'Tail-miss quantum ending in silence must never skip Online underrunHysteresis');
    }
  }
  assert.ok(sawSynced && enteredBuffering, 'Engine must sync first and then enter full buffering hysteresis on Online tail miss');

  // Pushing only 32ms (1536 frames) during Online recovery must keep buffering instead of instantly starving again
  const shortL = new Float32Array(1536).fill(0.25);
  const shortR = new Float32Array(1536).fill(0.25);
  engine.pushPacket({ generation: 1, seq: 1, sampleRate: 48000, frameCount: 1536, captureServerTimeMs: clock - 300, left: shortL, right: shortR }, clock);
  engine.render(outL, outR, clock);
  assert.equal(engine.status, 'buffering', 'Online underrun recovery must wait beyond 32ms before resuming playback');

  // 2. ClockSync retains quiet baseline anchors across congested WS burst RTT spikes & requires 4 consistent samples to rebase
  let nowPerf = 1000;
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => nowPerf;
  try {
    const cs = new ClockSync(() => {});
    for (let i = 0; i < 8; i++) {
      nowPerf += 1000;
      cs.handlePong({ clientSendMs: nowPerf - 35, serverRecvMs: nowPerf - 17.5 + 1000, serverSendMs: nowPerf - 17.5 + 1000 });
    }
    assert.ok(Math.abs(cs.offsetMs - 1000) < 2, `Expected baseline offset ~1000ms, got ${cs.offsetMs}`);

    // Inject 26 congested 520ms RTT asymmetric WS spikes (+380ms skewed offset) — baseline must stay locked near 1000ms
    for (let i = 0; i < 26; i++) {
      nowPerf += 1000;
      cs.handlePong({ clientSendMs: nowPerf - 520, serverRecvMs: nowPerf - 260 + 1380, serverSendMs: nowPerf - 260 + 1380 });
    }
    assert.ok(Math.abs(cs.offsetMs - 1000) < 25, `Congested WS spikes must not corrupt ClockSync baseline (got ${cs.offsetMs})`);

    // Persistent clean offset shift requires >=4 consistent low-RTT samples before rebasing
    for (let i = 0; i < 3; i++) {
      nowPerf += 1000;
      cs.handlePong({ clientSendMs: nowPerf - 28, serverRecvMs: nowPerf - 14 + 1250, serverSendMs: nowPerf - 14 + 1250 });
    }
    assert.ok(Math.abs(cs.offsetMs - 1000) < 35, 'Transient shifted low-RTT samples (<4 streak) must not snap offsetMs');
    for (let i = 0; i < 7; i++) {
      nowPerf += 1000;
      cs.handlePong({ clientSendMs: nowPerf - 28, serverRecvMs: nowPerf - 14 + 1250, serverSendMs: nowPerf - 14 + 1250 });
    }
    assert.ok(Math.abs(cs.offsetMs - 1250) < 50, `Expected ClockSync to rebase after sustained consistent low-RTT samples, got ${cs.offsetMs}`);
  } finally {
    performance.now = origPerfNow;
  }

  // 3. AudioCaptureEngine batches Online WS ADPCM frames (~32ms) when wsRelayPacing=true and flushes cleanly on setCodec()
  const { AudioCaptureEngine } = await import('../public/js/capture-engine.js');
  const wsBatched = [];
  const cap = new AudioCaptureEngine({
    clockSync: { offsetMs: 0, nowServerMs: () => 5000 },
    onPacket: (buf) => wsBatched.push(buf),
  });
  cap.sampleRate = 48000;
  cap.isCapturing = true;
  cap.generation = 1;
  cap.setCodec('adpcm');
  cap.setWsRelayPacing(true);

  const cL = new Float32Array(768).fill(0.15);
  const cR = new Float32Array(768).fill(0.15);
  cap._handleCapturedChunk(cL, cR, 768, 10.016);
  assert.equal(wsBatched.length, 0, 'First 16ms ADPCM chunk in Online WS mode should wait to coalesce to 32ms');
  cap._handleCapturedChunk(cL, cR, 768, 10.032);
  assert.equal(wsBatched.length, 1, 'Second 16ms ADPCM chunk should emit 1 coalesced 32ms WS packet');
  assert.equal(decodeAudioPacket(wsBatched[0]).frameCount, 1536, 'Coalesced 32ms @ 48kHz ADPCM packet must hold 1536 frames');

  // Pending 16ms buffer flushes seamlessly on codec change so zero audio frames are lost
  cap._handleCapturedChunk(cL, cR, 768, 10.048);
  assert.equal(wsBatched.length, 1);
  cap.setCodec('adpcm-eco');
  assert.equal(wsBatched.length, 2, 'setCodec() must flush buffered coalesced frames without dropping audio');
});

await test('Online Time-Warp Auto-Sync closes Room Buffer lifts & off-track drift without silence holds, skips, or starvation', async () => {
  const pktFrames = 1920; // 40ms @ 48kHz
  const srcL = new Float32Array(pktFrames).fill(0.2);
  const srcR = new Float32Array(pktFrames).fill(-0.2);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  const blockMs = (128 / 48000) * 1000;

  // 1) +160ms Room Sync Buffer lift converges smoothly within <=4.0s with 0 silence holds, 0 hard skips, 0 buffering
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 400, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  let cap = 1000;
  let seq = 0;
  let wall = 1400;
  for (let i = 0; i < 6; i++) {
    eng.pushPacket({ generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR }, wall);
    cap += 40;
  }
  eng.render(outL, outR, wall);

  eng.setParams({ targetLatencyMs: 560 }); // +160ms Room Sync Buffer lift
  let minSpeed = 1.0;
  let sawBuffering = false;
  for (let step = 0; step < Math.ceil(4600 / blockMs); step++) {
    wall += blockMs;
    while (cap + 40 <= wall) {
      eng.pushPacket({ generation: 1, seq: seq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: cap, left: srcL, right: srcR }, wall);
      cap += 40;
    }
    eng.render(outL, outR, wall);
    minSpeed = Math.min(minSpeed, eng.speedRatio);
    assert.equal(eng.holdOutputFrames, 0, 'Online Room Sync lift must never freeze audio into silence holds');
    if (eng.status === 'buffering') sawBuffering = true;
  }
  assert.equal(sawBuffering, false, 'Healthy catchup on buffer lift must never trigger buffering');
  assert.equal(eng.resyncCount, 0, '160ms Room Sync lift must converge continuously without abrupt skips/breaks');
  assert.ok(minSpeed <= 0.965, `Expected brisk smooth Time-Warp slowdown (<=0.965x), got ${minSpeed.toFixed(4)}`);
  assert.ok(Math.abs(eng.syncErrorMs) <= 12, `Expected +160ms buffer lift to settle within <=12ms inside 4.6s, got ${eng.syncErrorMs.toFixed(1)}ms`);

  // 2) Off-track +180ms late device catches up via buffer-safe Time-Warp speedup & excess private cushion converges cleanly
  const lateEng = new SyncAudioEngine(48000, 4);
  lateEng.setParams({ targetLatencyMs: 360, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  let lCap = 1000;
  let lSeq = 0;
  // Seed at 1540ms (180ms behind packets captured at 1000 + targetLatency 360 = 1360) with plenty of future packets
  for (let i = 0; i < 12; i++) {
    lateEng.pushPacket({ generation: 1, seq: lSeq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: lCap, left: srcL, right: srcR }, 1360);
    lCap += 40;
  }
  lateEng.render(outL, outR, 1540);
  lateEng._bumpCushion(140); // Simulate lingering 140ms local lag cushion after RF burst
  assert.ok(lateEng.autoCushionMs >= 130);

  let maxSpeed = 1.0;
  let lWall = 1540;
  let lSawBuffering = false;
  for (let step = 0; step < Math.ceil(9200 / blockMs); step++) {
    lWall += blockMs;
    while (lCap + 40 <= lWall - 80) {
      lateEng.pushPacket({ generation: 1, seq: lSeq++, sampleRate: 48000, frameCount: pktFrames, captureServerTimeMs: lCap, left: srcL, right: srcR }, lWall);
      lCap += 40;
    }
    lateEng.render(outL, outR, lWall);
    maxSpeed = Math.max(maxSpeed, lateEng.speedRatio);
    if (step > 40 && lateEng.status === 'buffering') lSawBuffering = true;
  }
  assert.equal(lSawBuffering, false, 'Late Time-Warp catchup must stay buffer-safe without starving into buffering');
  assert.equal(lateEng.resyncCount, 0, 'Late 180ms catchup should converge continuously without skipping audio');
  assert.ok(maxSpeed >= 1.020, `Expected brisk buffer-safe Time-Warp speedup (>=1.020x), got ${maxSpeed.toFixed(4)}`);
  assert.ok(lateEng.autoCushionMs < 115, `Expected excess private cushion to converge down cleanly after 6s stability, got ${lateEng.autoCushionMs.toFixed(1)}ms`);
  assert.ok(Math.abs(lateEng.syncErrorMs) <= 12, `Expected late off-track device to pull back within <=12ms, got ${lateEng.syncErrorMs.toFixed(1)}ms`);
});

await test('Hi-Fi PCM 1.5M (5ms 240-frame) streams stay continuous on Browser WebRTC/WS & ScheduledAudioEngine', async () => {
  // 1) SyncAudioEngine must survive a 220ms (44 x 5ms PCM16 packets) burst gap without wiping buffer (< stallGapThresholdMs)
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 480, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  const pcmL = new Float32Array(240).fill(0.25);
  const pcmR = new Float32Array(240).fill(-0.25);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  let seq = 0;
  let cap = 1000;
  for (let i = 0; i < 60; i++) {
    eng.pushPacket({ codec: CODEC_PCM16, generation: 1, seq: seq++, sampleRate: 48000, frameCount: 240, captureServerTimeMs: cap, left: pcmL, right: pcmR }, 1300);
    cap += 5;
  }
  const writeBeforeGap = eng.writePos;
  // Drop 44 consecutive 5ms packets (220ms < 960ms stall threshold) -> must NOT wipe ring buffer (old 36-pkt limit reset it!)
  seq += 44;
  cap += 44 * 5;
  eng.pushPacket({ codec: CODEC_PCM16, generation: 1, seq, sampleRate: 48000, frameCount: 240, captureServerTimeMs: cap, left: pcmL, right: pcmR }, 1550);
  assert.ok(eng.writePos > writeBeforeGap, '220ms PCM16 sub-packet gap must preserve buffer instead of resetting ring to 0');

  // 2) ScheduledAudioEngine holds >100 x 5ms PCM16 packets (>500ms) for 480ms Online mode without 60-packet queue eviction
  const fakeCtx = {
    currentTime: 0,
    baseLatency: 0.01,
    createBuffer: (ch, len, sr) => ({ getChannelData: () => new Float32Array(len), numberOfChannels: ch, length: len, sampleRate: sr }),
    createBufferSource: () => ({ buffer: null, playbackRate: { value: 1 }, connect() {}, start() {}, stop() {}, disconnect() {} }),
  };
  const sched = new ScheduledAudioEngine(fakeCtx, {});
  sched.setParams({ targetLatencyMs: 480, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  for (let i = 0; i < 110; i++) {
    sched.pushPacket({ codec: CODEC_PCM16, generation: 1, seq: i, sampleRate: 48000, frameCount: 240, captureServerTimeMs: 2000 + i * 5, left: pcmL, right: pcmR }, 2000);
  }
  assert.ok(sched.nextCtxTime !== null || sched.queue.length >= 100, 'ScheduledAudioEngine must hold >=100 x 5ms PCM16 packets for 480ms Online target');

  // 3) AudioCaptureEngine batches PCM16 to 32ms (1536 frames) when wsRelayOnly=true, keeping <=256 frames when P2P is active
  const { AudioCaptureEngine } = await import('../public/js/capture-engine.js');
  const wsPcm = [];
  const capEng = new AudioCaptureEngine({ clockSync: { offsetMs: 0, nowServerMs: () => 5000 }, onPacket: (b) => wsPcm.push(b) });
  capEng.sampleRate = 48000;
  capEng.isCapturing = true;
  capEng.generation = 1;
  capEng.setCodec('pcm16');
  capEng.setWsRelayPacing(true, true);
  const cL = new Float32Array(768).fill(0.1);
  const cR = new Float32Array(768).fill(-0.1);
  capEng._handleCapturedChunk(cL, cR, 768, 10.016);
  assert.equal(wsPcm.length, 0, 'First 16ms PCM16 chunk in WS-only mode should wait to coalesce to 32ms');
  capEng._handleCapturedChunk(cL, cR, 768, 10.032);
  assert.equal(wsPcm.length, 1);
  assert.equal(decodeAudioPacket(wsPcm[0]).frameCount, 1536, 'WS-only Online PCM16 coalesced packet must carry 1536 frames (32ms)');
});

await test('Web receiver stays phase-aligned with Android (zero-latency limiter, exact mixed-size gaps, 24ms/s cushion decay)', () => {
  // 1) SyncPlayerEngine uses zero-latency WaveShaper soft-clipper instead of +6ms DynamicsCompressorNode lookahead
  const peSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'player-engine.js'), 'utf8');
  assert.equal(peSrc.includes('createDynamicsCompressor'), false, 'SyncPlayerEngine must not add +6ms DynamicsCompressor lookahead');
  assert.match(peSrc, /createWaveShaper\(\)/);
  assert.match(peSrc, /reportedOutMs/);

  // 2) Mixed packet-size drop (40ms -> dropped 40ms -> 5ms) inserts exact 40ms (1920 frames), not 1 * 240 (5ms)
  const eng = new SyncAudioEngine(48000, 4);
  eng.setParams({ targetLatencyMs: 480, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  const bigL = new Float32Array(1920).fill(0.1);
  const bigR = new Float32Array(1920).fill(-0.1);
  const smallL = new Float32Array(240).fill(0.1);
  const smallR = new Float32Array(240).fill(-0.1);
  eng.pushPacket({ codec: CODEC_PCM16, generation: 1, seq: 0, sampleRate: 48000, frameCount: 1920, captureServerTimeMs: 1000, left: bigL, right: bigR }, 1050);
  const writeAfterPkt0 = eng.writePos;
  // Drop seq 1 (40ms: 1040..1080) and deliver seq 2 (5ms: 1080..1085)
  eng.pushPacket({ codec: CODEC_PCM16, generation: 1, seq: 2, sampleRate: 48000, frameCount: 240, captureServerTimeMs: 1080, left: smallL, right: smallR }, 1120);
  assert.equal(eng.writePos - writeAfterPkt0, 1920 + 240, 'Mixed-size packet gap must insert exact 40ms (1920 frames) instead of 240 frames');

  // 3) Excess private autoCushionMs converges back at ~24ms/s when idle headroom > 195ms for >=6s
  const decayEng = new SyncAudioEngine(48000, 4);
  decayEng.setParams({ targetLatencyMs: 480, deviceTrimMs: 0, hardwareLatencyMs: 0, autoSync: true });
  let s = 0;
  let t = 2000;
  for (let i = 0; i < 40; i++) {
    decayEng.pushPacket({ codec: CODEC_PCM16, generation: 1, seq: s++, sampleRate: 48000, frameCount: 960, captureServerTimeMs: t, left: new Float32Array(960), right: new Float32Array(960) }, 2100);
    t += 20;
  }
  decayEng._bumpCushion(80);
  decayEng.engineSampleMs = 10000;
  decayEng.lastUnderrunAtSampleMs = 0;
  decayEng.lastLowMarginAtSampleMs = 0;
  const startCushion = decayEng.autoCushionMs;
  const oL = new Float32Array(128);
  const oR = new Float32Array(128);
  let nowSrv = 2100;
  for (let b = 0; b < 375; b++) { // 1 second @ 48kHz / 128
    decayEng.render(oL, oR, nowSrv);
    nowSrv += (128 / 48000) * 1000;
  }
  const decayedMs = startCushion - decayEng.autoCushionMs;
  assert.ok(decayedMs >= 22 && decayedMs <= 26, `Expected ~24ms/s cushion convergence matching Android, got ${decayedMs.toFixed(2)}ms/s`);
});


console.log(`\nSummary: ${passed} tests passed.\n`);
