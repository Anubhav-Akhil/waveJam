export const EVENTS = {
  started: { pill: 'Started', icon: '▶', msg: 'Started the broadcast', sub: 'Your audio is live' },
  stopped: { pill: 'Stopped', icon: '■', msg: 'Stopped the broadcast', sub: 'Audio sharing has ended' },
  exited: { pill: 'Exited', icon: '⏏', msg: 'Room has been disbanded', sub: 'The host left the room' },
  created: { pill: 'Room ready', icon: '✚', msg: 'Room has been created', sub: 'Share the code to invite others' },
  joined: { pill: 'Joined', icon: '👤', msg: 'A new device joined the room', sub: 'Syncing audio now' },
  left: { pill: 'Left', icon: '↪', msg: 'A device left the room', sub: 'Playback continues for others' },
  connected: { pill: 'Connected', icon: '🔗', msg: 'Connected to the room', sub: 'You are ready to listen' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Connection lost, reconnecting', sub: 'Hang tight, retrying now' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'All devices are in sync', sub: 'Playing together' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'Latency is higher than usual', sub: 'Move closer to your Wi-Fi router' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Broadcast has been paused', sub: 'The host paused the audio' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Broadcast has resumed', sub: 'Audio is live again' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'You have been muted', sub: 'The host muted your device' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'You were removed from the room', sub: 'The host removed your device' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'The host has changed', sub: 'A new host took over the room' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Room code copied', sub: 'Paste it to invite friends' },
};

let autoHideTimer = null;
let leaveTimer = null;
let currentState = null;

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  }[c]));
}

function getSlot() {
  return document.getElementById('wjStatusSlot');
}

function clearTimers() {
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }
  if (leaveTimer) {
    clearTimeout(leaveTimer);
    leaveTimer = null;
  }
}

function scheduleAutoHide(ms = 4400) {
  clearTimers();
  if (!currentState || currentState.expanded) return;
  autoHideTimer = setTimeout(() => {
    const slot = getSlot();
    if (!slot || !currentState || currentState.expanded) return;
    const node = slot.firstElementChild;
    if (node) node.classList.add('wj-leaving');
    leaveTimer = setTimeout(() => {
      hideStatus();
    }, 240);
  }, ms);
}

function renderPill() {
  const slot = getSlot();
  if (!slot || !currentState) return;
  currentState.expanded = false;
  const e = currentState;
  const dangerCls = e.kind === 'error' ? ' wj-danger' : '';
  slot.innerHTML =
    `<button class="wj-island-pill${dangerCls}" type="button" aria-label="Open status details: ${esc(e.pill)}">` +
    `<span class="wj-island-i">${e.icon}</span>` +
    `<span class="wj-island-label">${esc(e.pill)}</span>` +
    `</button>`;
  slot.firstElementChild.onclick = () => renderCard();
  scheduleAutoHide(4400);
}

function renderCard() {
  const slot = getSlot();
  if (!slot || !currentState) return;
  clearTimers();
  currentState.expanded = true;
  const e = currentState;
  const dangerCls = e.kind === 'error' ? ' wj-danger' : '';
  slot.innerHTML =
    `<div class="wj-island-wrap${dangerCls}">` +
    `<div class="wj-island-card">` +
    `<div class="wj-island-row"><span>WaveJam</span><span>now</span></div>` +
    `<div class="wj-island-who">` +
    `<div class="wj-island-ic">${e.icon}</div>` +
    `<div class="wj-island-text">` +
    `<p class="wj-island-msg">${esc(e.msg)}</p>` +
    `<div class="wj-island-sub"><span class="wj-island-dot"></span><span>${esc(e.sub)}</span></div>` +
    `</div>` +
    `</div>` +
    `<button class="wj-island-btn" type="button">Dismiss</button>` +
    `</div>` +
    `<div class="wj-island-status">WaveJam</div>` +
    `</div>`;
  const btn = slot.querySelector('.wj-island-btn');
  if (btn) {
    btn.onclick = () => renderPill();
    btn.focus();
  }
}

export function showStatus(key, override = null) {
  const base = EVENTS[key] || EVENTS.connected;
  currentState = {
    pill: override?.pill ?? base.pill,
    icon: override?.icon ?? base.icon,
    msg: override?.msg ?? base.msg,
    sub: override?.sub ?? base.sub,
    kind: override?.kind ?? (key === 'latency' || key === 'kicked' ? 'error' : 'info'),
    expanded: false,
  };
  renderPill();
}

export function showCustomStatus({ pill, icon, msg, sub, kind = 'info' }) {
  currentState = {
    pill: pill || (kind === 'error' ? 'Alert' : 'Notice'),
    icon: icon || (kind === 'error' ? '⚠' : '●'),
    msg: msg || '',
    sub: sub || (kind === 'error' ? 'Check room details' : 'WaveJam status'),
    kind,
    expanded: false,
  };
  renderPill();
}

export function hideStatus() {
  clearTimers();
  currentState = null;
  const slot = getSlot();
  if (slot) slot.innerHTML = '';
}

document.addEventListener('click', (e) => {
  if (!currentState?.expanded) return;
  const slot = getSlot();
  if (slot && !slot.contains(e.target)) {
    renderPill();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentState?.expanded) {
    renderPill();
  }
});
