import os from 'node:os';

const VIRTUAL_NAME_RE = /(vethernet|wsl|docker|vmware|virtualbox|vbox|hyper-v|loopback|tailscale|zerotier|hamachi|tun|tap)/i;
const WIFI_NAME_RE = /(wi-fi|wifi|wlan|wireless|airport|en0|wlp)/i;
const ETHERNET_NAME_RE = /(ethernet|lan|eth|enp)/i;

function scoreInterface(name, address) {
  let score = 0;

  if (WIFI_NAME_RE.test(name)) score += 50;
  else if (ETHERNET_NAME_RE.test(name)) score += 35;

  if (address.startsWith('192.168.')) score += 30;
  else if (address.startsWith('10.')) score += 20;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) score += 10;

  // VirtualBox host-only default subnet
  if (address.startsWith('192.168.56.')) score -= 40;
  if (VIRTUAL_NAME_RE.test(name)) score -= 60;

  return score;
}

/**
 * Discovers active non-internal IPv4 interfaces, ranked so real Wi-Fi/LAN
 * addresses appear ahead of virtual adapters (WSL, Docker, Hyper-V, etc.).
 */
export function getLanAddresses() {
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const [name, list] of Object.entries(nets)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      const isV4 = info.family === 'IPv4' || info.family === 4;
      if (!isV4 || info.internal || !info.address) continue;
      if (info.address.startsWith('169.254.')) continue; // link-local APIPA
      candidates.push({
        name,
        address: info.address,
        netmask: info.netmask || '',
        score: scoreInterface(name, info.address),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return candidates;
}
