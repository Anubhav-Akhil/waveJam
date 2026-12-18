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

function getCardPortal() {
  return document.getElementById('wjStatusCardPortal');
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

function animateOutAndHide() {
  clearTimers();
  const pill = getSlot()?.firstElementChild;
  const card = getCardPortal()?.firstElementChild;
  if (pill) pill.classList.add('wj-leaving');
  if (card) card.classList.add('wj-leaving');
  leaveTimer = setTimeout(() => {
    hideStatus();
  }, 220);
}

function scheduleAutoHide(ms = 4400) {
  clearTimers();
  if (!currentState || currentState.expanded) return;
  autoHideTimer = setTimeout(() => {
    if (!currentState || currentState.expanded) return;
    animateOutAndHide();
  }, ms);
}

function attachSwipeUpToClose(el, onDismiss) {
  if (!el) return;
  let startY = null;
  let deltaY = 0;
  let dragging = false;

  const begin = (y) => {
    startY = y;
    deltaY = 0;
    dragging = false;
  };

  const move = (y, preventFn) => {
    if (startY === null) return;
    const dy = y - startY;
    if (dy < -6) {
      dragging = true;
      deltaY = Math.max(-72, dy);
      el.style.transition = 'none';
      el.style.transform = `translateY(${deltaY}px)`;
      el.style.opacity = String(Math.max(0.25, 1 + deltaY / 80));
      if (preventFn) preventFn();
    } else if (dragging) {
      deltaY = 0;
      el.style.transform = '';
      el.style.opacity = '';
    }
  };

  const end = () => {
    if (startY === null) return;
    startY = null;
    if (dragging && deltaY < -22) {
      el.dataset.wjSwiped = '1';
      onDismiss();
      return;
    }
    el.style.transition = 'transform 0.2s cubic-bezier(0.2, 1.15, 0.4, 1), opacity 0.2s ease';
    el.style.transform = '';
    el.style.opacity = '';
    if (dragging) {
      el.dataset.wjSwiped = '1';
      setTimeout(() => {
        if (el) delete el.dataset.wjSwiped;
      }, 120);
    }
  };

  const onPointerMove = (e) => {
    if (startY === null || e.pointerType === 'touch') return;
    move(e.clientY);
  };
  const onPointerUp = (e) => {
    if (startY === null || e.pointerType === 'touch') return;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    end();
  };

  el.addEventListener('touchstart', (e) => {
    if (e.touches?.[0]) begin(e.touches[0].clientY);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (e.touches?.[0]) move(e.touches[0].clientY, () => e.preventDefault());
  }, { passive: false });
  el.addEventListener('touchend', end, { passive: true });
  el.addEventListener('touchcancel', end, { passive: true });

  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    begin(e.clientY);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  });
}

function renderPill() {
  const slot = getSlot();
  const portal = getCardPortal();
  if (portal) portal.innerHTML = '';
  if (!slot || !currentState) return;
  currentState.expanded = false;
  const e = currentState;
  const dangerCls = e.kind === 'error' ? ' wj-danger' : '';
  slot.innerHTML =
    `<button class="wj-island-pill${dangerCls}" type="button" aria-label="Open status details: ${esc(e.pill)}">` +
    `<span class="wj-island-i">${e.icon}</span>` +
    `<span class="wj-island-label">${esc(e.pill)}</span>` +
    `</button>`;
  const pillBtn = slot.firstElementChild;
  pillBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (pillBtn.dataset.wjSwiped === '1') return;
    renderCard();
  });
  attachSwipeUpToClose(pillBtn, animateOutAndHide);
  scheduleAutoHide(4400);
}

function renderCard() {
  const slot = getSlot();
  const portal = getCardPortal();
  if (!portal || !currentState) return;
  clearTimers();
  currentState.expanded = true;
  if (slot) slot.innerHTML = '';
  const e = currentState;
  const dangerCls = e.kind === 'error' ? ' wj-danger' : '';
  portal.innerHTML =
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
  const wrap = portal.firstElementChild;
  const btn = portal.querySelector('.wj-island-btn');
  if (wrap) {
    wrap.addEventListener('click', (ev) => ev.stopPropagation());
    attachSwipeUpToClose(wrap, animateOutAndHide);
  }
  if (btn) {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      renderPill();
    });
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
  const portal = getCardPortal();
  if (slot) slot.innerHTML = '';
  if (portal) portal.innerHTML = '';
}

document.addEventListener('click', (e) => {
  if (!currentState?.expanded) return;
  const slot = getSlot();
  const portal = getCardPortal();
  if (
    (!slot || !slot.contains(e.target)) &&
    (!portal || !portal.contains(e.target))
  ) {
    renderPill();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentState?.expanded) {
    renderPill();
  }
});
