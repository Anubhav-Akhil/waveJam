import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB frame safety limit
const MAX_BACKPRESSURE_BYTES = 64 * 1024; // 64 KB write queue cap absorbs Wi-Fi/internet bursts without multi-second TCP lag

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function unmaskPayload(masked, maskKey) {
  const out = Buffer.allocUnsafe(masked.length);
  for (let i = 0; i < masked.length; i++) {
    out[i] = masked[i] ^ maskKey[i & 3];
  }
  return out;
}

export class WsClient extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.id = crypto.randomUUID();
    this.readyState = 1; // OPEN
    this.missedPings = 0;
    this.droppedPackets = 0;
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragSize = 0;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose(1006, ''));
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._handleClose(1006, '');
      if (!socket.destroyed) socket.destroy();
    });
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  sendText(data) {
    if (this.readyState !== 1) return false;
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    return this._writeFrame(OPCODE.TEXT, Buffer.from(str, 'utf8'));
  }

  sendBinary(buffer, { dropIfCongested = false } = {}) {
    if (this.readyState !== 1) return false;
    if (dropIfCongested && this.bufferedAmount > MAX_BACKPRESSURE_BYTES) {
      this.droppedPackets += 1;
      return false;
    }
    return this._writeFrame(OPCODE.BINARY, buffer);
  }

  ping() {
    if (this.readyState !== 1) return;
    this._writeFrame(OPCODE.PING, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2; // CLOSING
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(encodeFrame(OPCODE.CLOSE, payload));
        this.socket.end();
      }
    } catch {
      // ignore socket errors during close
    }
    this._handleClose(code, reason);
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    try {
      const frame = encodeFrame(opcode, payload);
      return this.socket.write(frame);
    } catch {
      return false;
    }
  }

  _handleClose(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0 || !masked) {
        this.close(1002, 'Protocol error');
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Payload too large');
        return;
      }

      const totalLen = offset + 4 + payloadLen;
      if (this._buffer.length < totalLen) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      const rawPayload = this._buffer.subarray(offset + 4, totalLen);
      this._buffer = this._buffer.subarray(totalLen);

      const payload = unmaskPayload(rawPayload, maskKey);
      this._dispatchFrame(fin, opcode, payload);
    }
  }

  _dispatchFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      if (!fin) {
        this.close(1002, 'Fragmented control frame');
        return;
      }
      if (opcode === OPCODE.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
      } else if (opcode === OPCODE.PING) {
        this.missedPings = 0;
        this._writeFrame(OPCODE.PONG, payload);
      } else if (opcode === OPCODE.PONG) {
        this.missedPings = 0;
      }
      return;
    }

    if (opcode !== OPCODE.CONTINUATION) {
      if (this._fragOpcode !== null) {
        this.close(1002, 'Interleaved fragments');
        return;
      }
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragSize = payload.length;
      }
      return;
    }

    if (this._fragOpcode === null) {
      this.close(1002, 'Unexpected continuation');
      return;
    }

    this._fragSize += payload.length;
    if (this._fragSize > MAX_PAYLOAD_BYTES) {
      this.close(1009, 'Message too large');
      return;
    }
    this._fragChunks.push(payload);

    if (fin) {
      const full = Buffer.concat(this._fragChunks, this._fragSize);
      const finalOpcode = this._fragOpcode;
      this._fragOpcode = null;
      this._fragChunks = [];
      this._fragSize = 0;
      this._emitMessage(finalOpcode, full);
    }
  }

  _emitMessage(opcode, payload) {
    this.missedPings = 0;
    if (opcode === OPCODE.TEXT) {
      this.emit('message', payload.toString('utf8'), false);
    } else if (opcode === OPCODE.BINARY) {
      this.emit('message', payload, true);
    }
  }
}

/**
 * Attaches an RFC 6455 WebSocket upgrade handler to an HTTP/HTTPS server.
 */
export function attachWebSocketServer(server, onConnection) {
  const clients = new Set();

  server.on('upgrade', (req, socket, head) => {
    const upgrade = req.headers.upgrade?.toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const version = req.headers['sec-websocket-version'];

    if (upgrade !== 'websocket' || !key || version !== '13') {
      socket.on('error', () => {});
      if (socket.writable) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ];
    socket.write(headers.join('\r\n'));

    const client = new WsClient(socket, req);
    clients.add(client);
    client.on('close', () => clients.delete(client));

    if (head && head.length > 0) {
      client._onData(head);
    }

    onConnection(client, req);
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.missedPings >= 4) {
        client.close(1001, 'Heartbeat timeout');
        clients.delete(client);
        continue;
      }
      client.missedPings += 1;
      client.ping();
    }
  }, 15000);
  heartbeat.unref();

  return {
    clients,
    closeAll() {
      clearInterval(heartbeat);
      for (const client of clients) {
        client.close(1001, 'Server shutting down');
      }
      clients.clear();
    },
  };
}
