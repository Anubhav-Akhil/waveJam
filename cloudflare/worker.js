import { DurableObject } from 'cloudflare:workers';
import { createWaveJamRelayCore, handleWorkerRequest } from './relay.js';

export class WaveJamRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this._core = createWaveJamRelayCore(ctx, env);
  }

  async fetch(request) {
    return this._core.fetch(request);
  }

  async webSocketMessage(ws, message) {
    return this._core.webSocketMessage(ws, message);
  }

  async webSocketClose(ws, code, reason, wasClean) {
    return this._core.webSocketClose(ws, code, reason, wasClean);
  }

  async webSocketError(ws, error) {
    return this._core.webSocketError(ws, error);
  }

  async alarm() {
    return this._core.alarm();
  }
}

export default {
  async fetch(request, env) {
    return handleWorkerRequest(request, env);
  },
};
