import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

const PROVIDER_PATTERNS = {
  cloudflared: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
  ngrok: /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|io|dev)/i,
  ssh: /https:\/\/[a-z0-9.-]+\.(?:lhr\.life|localhost\.run)/i,
};

function commandExists(bin) {
  const probeCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(probeCmd, [bin], { stdio: 'ignore', windowsHide: true });
  return res.status === 0;
}

export function sanitizePublicUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function extractTunnelUrl(provider, text) {
  if (!text) return '';
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '');
  const re = PROVIDER_PATTERNS[provider] || /https:\/\/[^\s"'<>]+/i;
  const match = clean.match(re);
  if (!match) return '';
  return sanitizePublicUrl(match[0]);
}

/**
 * Manages optional public HTTPS/WSS tunnels (`cloudflared`, `ngrok`, or built-in
 * OpenSSH reverse tunnel) so hosts on localhost can invite remote mobile-data
 * listeners without being on the same Wi-Fi network.
 */
export class TunnelManager extends EventEmitter {
  constructor({ port = 3000 } = {}) {
    super();
    this.port = port;
    this.proc = null;
    this.provider = null;
    this.publicUrl = '';
    this.customUrl = '';
    this.status = 'idle'; // 'idle' | 'starting' | 'online' | 'error'
    this.lastError = '';
    this._startingPromise = null;
    this.engines = this.detectEngines();
  }

  setPort(port) {
    if (Number.isFinite(port) && port > 0) {
      this.port = port;
    }
  }

  detectEngines() {
    this.engines = {
      cloudflared: commandExists('cloudflared'),
      ngrok: commandExists('ngrok'),
      ssh: commandExists('ssh'),
    };
    return { ...this.engines };
  }

  getPreferredProvider() {
    const engines = this.detectEngines();
    if (engines.cloudflared) return 'cloudflared';
    if (engines.ngrok) return 'ngrok';
    if (engines.ssh) return 'ssh';
    return null;
  }

  setCustomUrl(rawUrl) {
    if (!rawUrl || !String(rawUrl).trim()) {
      this.customUrl = '';
      return this.getStatus();
    }
    const clean = sanitizePublicUrl(rawUrl);
    if (!clean) {
      throw new Error('Invalid URL. Enter a full https:// or http:// server address.');
    }
    this.customUrl = clean;
    return this.getStatus();
  }

  getStatus() {
    const effectivePublicUrl = this.publicUrl || this.customUrl || '';
    return {
      status: this.publicUrl ? 'online' : this.customUrl ? 'custom' : this.status,
      provider: this.provider,
      publicUrl: this.publicUrl,
      customUrl: this.customUrl,
      effectivePublicUrl,
      lastError: this.lastError,
      engines: { ...this.engines },
      recommendedInstall:
        process.platform === 'win32'
          ? 'winget install Cloudflare.cloudflared'
          : 'brew install cloudflared',
    };
  }

  async start(requestedProvider = 'auto') {
    if (this.proc && this.publicUrl) {
      return this.getStatus();
    }
    if (this._startingPromise) {
      return this._startingPromise;
    }

    this.stop();
    const engines = this.detectEngines();
    let provider = requestedProvider === 'auto' ? this.getPreferredProvider() : requestedProvider;
    if (!provider || !engines[provider]) {
      this.status = 'error';
      this.lastError =
        'No tunnel CLI found (cloudflared, ngrok, or ssh). Install Cloudflare Tunnel or use a Cloud Relay URL.';
      throw new Error(this.lastError);
    }

    const args = this._buildArgs(provider);
    this.provider = provider;
    this.status = 'starting';
    this.lastError = '';
    this.publicUrl = '';

    this._startingPromise = new Promise((resolve, reject) => {
      let settled = false;
      let combinedLog = '';

      const child = spawn(provider, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.proc = child;

      const finishErr = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.status = 'error';
        this.lastError = msg;
        if (this.proc === child) {
          this.stop();
        }
        this._startingPromise = null;
        reject(new Error(msg));
      };

      const finishOk = (url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.publicUrl = url;
        this.status = 'online';
        this.lastError = '';
        this._startingPromise = null;
        this.emit('status', this.getStatus());
        resolve(this.getStatus());
      };

      const onOutput = (chunk) => {
        const str = chunk.toString('utf8');
        combinedLog = (combinedLog + str).slice(-4000);
        const found = extractTunnelUrl(provider, combinedLog);
        if (found) {
          finishOk(found);
        }
      };

      child.stdout?.on('data', onOutput);
      child.stderr?.on('data', onOutput);

      child.on('error', (err) => {
        finishErr(`Failed to start ${provider}: ${err.message}`);
      });

      child.on('exit', (code) => {
        if (!settled) {
          finishErr(`${provider} exited before opening a public link (code ${code ?? 'unknown'}).`);
        } else if (this.proc === child) {
          this.proc = null;
          this.publicUrl = '';
          this.status = 'idle';
          this.emit('status', this.getStatus());
        }
      });

      const timeout = setTimeout(() => {
        finishErr(
          `${provider} timed out waiting for a public URL. Check your internet connection or paste a Cloud Relay URL.`
        );
      }, 18000);
      timeout.unref?.();
    });

    return this._startingPromise;
  }

  _buildArgs(provider) {
    if (provider === 'cloudflared') {
      return ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`];
    }
    if (provider === 'ngrok') {
      return ['http', String(this.port), '--log=stdout', '--log-format=logfmt'];
    }
    // Built-in OpenSSH reverse tunnel via localhost.run (zero extra installs)
    return [
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'NumberOfPasswordPrompts=0',
      '-T',
      '-R',
      `80:127.0.0.1:${this.port}`,
      'nokey@localhost.run',
    ];
  }

  stop() {
    this._startingPromise = null;
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.publicUrl = '';
    this.provider = null;
    this.status = 'idle';
    this.emit('status', this.getStatus());
    return this.getStatus();
  }
}
