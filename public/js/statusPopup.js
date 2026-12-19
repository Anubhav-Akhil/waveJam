export const EVENTS = {
  started: { pill: 'Broadcast live', icon: '▶', msg: 'Broadcast started', sub: 'Streaming live audio to room' },
  stopped: { pill: 'Broadcast off', icon: '■', msg: 'Broadcast stopped', sub: 'Audio sharing has ended' },
  exited: { pill: 'Room closed', icon: '⏏', msg: 'Room has been disbanded', sub: 'The host closed the jam' },
  created: { pill: 'Room live', icon: '✚', msg: 'Jam room created', sub: 'Share the code to invite friends' },
  joined: { pill: 'Joined', icon: '👤', msg: 'Joined the broadcast', sub: 'Syncing audio now' },
  left: { pill: 'Left', icon: '↪', msg: 'Left the broadcast', sub: 'Playback continues for others' },
  connected: { pill: 'In room', icon: '🔗', msg: 'Connected to the room', sub: 'Synced and ready to listen' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Connection lost, reconnecting', sub: 'Hang tight, retrying now' },
  reconnected: { pill: 'Back online', icon: '⚡', msg: 'Connection restored', sub: 'Session & clock sync resumed' },
  disconnected: { pill: 'Offline', icon: '📡', msg: 'Server disconnected', sub: 'Check your network connection' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'All devices in sync', sub: 'Playing tightly together' },
  resyncing: { pill: 'Resyncing', icon: '↻', msg: 'Aligning playback clock', sub: 'Locking audio beat with host' },
  autoSyncOn: { pill: 'Auto-Sync On', icon: '⚡', msg: 'Auto-Sync enabled', sub: 'Correcting drift every second' },
  autoSyncOff: { pill: 'Auto-Sync Off', icon: '❚❚', msg: 'Auto-Sync paused', sub: 'Manual resync stays available' },
  micOn: { pill: 'Mic live', icon: '🎙', msg: 'Live mic is broadcasting', sub: 'Your microphone audio is live' },
  micOff: { pill: 'Mic muted', icon: '🔇', msg: 'Broadcast audio muted', sub: 'Room stays connected while muted' },
  micUnmuted: { pill: 'Audio live', icon: '🔊', msg: 'Broadcast audio resumed', sub: 'Listeners can hear you again' },
  trackChanged: { pill: 'Now playing', icon: '🎵', msg: 'Track switched', sub: 'Streaming audio to room' },
  hostMuted: { pill: 'Host muted', icon: '🔇', msg: 'Master volume muted', sub: 'Host set room volume to 0%' },
  speakerMuted: { pill: 'Speaker muted', icon: '🔕', msg: 'Local speaker muted', sub: 'Tap Play or Unmute to listen' },
  speakerUnmuted: { pill: 'Sound on', icon: '🔊', msg: 'Local speaker unmuted', sub: 'Playing room audio stream' },
  offlineMode: { pill: 'Hotspot mode', icon: '📶', msg: 'Offline Wi-Fi / Hotspot active', sub: 'Zero-internet LAN sharing ready' },
  onlineMode: { pill: 'Online mode', icon: '🌐', msg: 'Online Anywhere active', sub: 'Global relay & room codes ready' },
  qualityAdapted: { pill: 'Quality tuned', icon: '📶', msg: 'Stream quality adapted', sub: 'Adjusted bitrate for smooth audio' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'Latency is higher than usual', sub: 'Move closer to your Wi-Fi router' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Broadcast has been paused', sub: 'The host paused the audio' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Broadcast has resumed', sub: 'Audio is live again' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'You have been muted', sub: 'The host muted your device' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'You were removed from the room', sub: 'The host removed your device' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'The host has changed', sub: 'A new host took over the room' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Room invite copied', sub: 'Paste it anywhere to invite friends' },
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

function setTopbarPillClass(active) {
  const topbar = document.querySelector('.topbar');
  if (topbar) topbar.classList.toggle('has-status-pill', Boolean(active));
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
  }, 240);
}

function scheduleAutoHide(ms = 4400) {
  clearTimers();
  if (!currentState || currentState.expanded) return;
  autoHideTimer = setTimeout(() => {
    if (!currentState || currentState.expanded) return;
    animateOutAndHide();
  }, ms);
}

function attachSwipeUpToClose(el, onImmediateDismiss) {
  if (!el) return;
  let startY = null;
  let lastY = 0;
  let lastTs = 0;
  let velocityY = 0;
  let deltaY = 0;
  let dragging = false;

  const currentMetrics = (dy) => {
    if (dy < 0) {
      const y = dy < -54 ? -54 + (dy + 54) * 0.35 : dy;
      const absY = Math.abs(y);
      const scale = Math.max(0.84, 1 - absY / 320);
      const rotX = Math.min(16, absY * 0.22);
      const opacity = Math.max(0.22, 1 - absY / 110);
      return {
        y,
        transform: `translateY(${y.toFixed(1)}px) scale(${scale.toFixed(3)}) perspective(640px) rotateX(${rotX.toFixed(1)}deg)`,
        opacity,
      };
    }
    // Subtle downward rubber-band resistance
    const pull = Math.min(14, dy * 0.2);
    const scale = 1 + pull * 0.0014;
    return {
      y: pull,
      transform: `translateY(${pull.toFixed(1)}px) scale(${scale.toFixed(3)})`,
      opacity: 1,
    };
  };

  const begin = (y) => {
    startY = y;
    lastY = y;
    lastTs = performance.now();
    velocityY = 0;
    deltaY = 0;
    dragging = false;
  };

  const move = (y, preventFn) => {
    if (startY === null) return;
    const now = performance.now();
    const dt = Math.max(1, now - lastTs);
    velocityY = (y - lastY) / dt;
    lastY = y;
    lastTs = now;

    const dy = y - startY;
    if (Math.abs(dy) > 5) {
      dragging = true;
    }
    if (!dragging) return;

    deltaY = dy;
    const m = currentMetrics(dy);
    el.style.animation = 'none';
    el.style.transition = 'none';
    el.style.transform = m.transform;
    el.style.opacity = String(m.opacity);
    if (dy < -4 && preventFn) preventFn();
  };

  const end = () => {
    if (startY === null) return;
    startY = null;
    if (dragging && (deltaY <= -24 || velocityY <= -0.32)) {
      el.dataset.wjSwiped = '1';
      el.style.pointerEvents = 'none';
      const from = currentMetrics(deltaY);
      const speedFactor = Math.min(1.6, Math.max(0.8, Math.abs(velocityY)));
      const flingDuration = Math.round(210 / speedFactor);
      const endTransform = 'translateY(-96px) scale(0.76) perspective(640px) rotateX(18deg)';

      clearTimers();
      if (typeof el.animate === 'function') {
        const anim = el.animate(
          [
            { transform: from.transform, opacity: from.opacity },
            { transform: endTransform, opacity: 0 },
          ],
          {
            duration: flingDuration,
            easing: 'cubic-bezier(0.22, 0.85, 0.36, 1)',
            fill: 'forwards',
          },
        );
        anim.onfinish = () => onImmediateDismiss();
      } else {
        onImmediateDismiss();
      }
      return;
    }

    el.style.transition = 'transform 0.32s cubic-bezier(0.22, 1.32, 0.36, 1), opacity 0.24s ease';
    el.style.transform = '';
    el.style.opacity = '';
    if (dragging) {
      el.dataset.wjSwiped = '1';
      setTimeout(() => {
        if (el) delete el.dataset.wjSwiped;
      }, 130);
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
  if (!slot || !currentState) {
    setTopbarPillClass(false);
    return;
  }
  currentState.expanded = false;
  setTopbarPillClass(true);
  const e = currentState;
  const dangerCls = e.kind === 'error' ? ' wj-danger' : '';
  slot.innerHTML =
    `<button class="wj-island-pill${dangerCls}" type="button" aria-label="Open status details: ${esc(e.pill)}">` +
    `<span class="wj-island-i" aria-hidden="true">${e.icon}</span>` +
    `<span class="wj-island-label">${esc(e.pill)}</span>` +
    `<span class="wj-island-pill-dot" aria-hidden="true"></span>` +
    `</button>`;
  const pillBtn = slot.firstElementChild;
  pillBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (pillBtn.dataset.wjSwiped === '1') return;
    renderCard();
  });
  attachSwipeUpToClose(pillBtn, hideStatus);
  scheduleAutoHide(4600);
}

function renderCard() {
  const slot = getSlot();
  const portal = getCardPortal();
  if (!portal || !currentState) return;
  clearTimers();
  currentState.expanded = true;
  if (slot) slot.innerHTML = '';
  setTopbarPillClass(false);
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
    `<div class="wj-island-status">Swipe up to close</div>` +
    `</div>`;
  const wrap = portal.firstElementChild;
  const btn = portal.querySelector('.wj-island-btn');
  if (wrap) {
    wrap.addEventListener('click', (ev) => ev.stopPropagation());
    attachSwipeUpToClose(wrap, hideStatus);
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
  setTopbarPillClass(false);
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
