export const EVENTS = {
  created: { pill: 'Room live', icon: '✚', msg: 'Room live', sub: 'Host created a jam room', tone: 'good', platform: '' },
  connected: { pill: 'In room', icon: '🔗', msg: 'In room', sub: 'Receiver connected and joined the room', tone: 'good', platform: '' },
  joined: { pill: 'Joined', icon: '👤', msg: 'Joined the broadcast', sub: 'A member joined the broadcast', tone: 'good', platform: '' },
  left: { pill: 'Left', icon: '↪', msg: 'Left the broadcast', sub: 'A member left the broadcast', tone: 'neutral', platform: '' },
  hostchanged: { pill: 'New host', icon: '👑', msg: 'New host', sub: 'Host role transferred to another member', tone: 'warn', platform: '' },
  exited: { pill: 'Room closed', icon: '⏏', msg: 'Room closed', sub: 'Host disbanded the room', tone: 'bad', platform: '' },
  started: { pill: 'Broadcast live', icon: '▶', msg: 'Broadcast live', sub: 'Host started audio broadcast', tone: 'good', platform: '' },
  stopped: { pill: 'Broadcast off', icon: '■', msg: 'Broadcast off', sub: 'Host stopped audio broadcast', tone: 'neutral', platform: '' },
  micOn: { pill: 'Mic live', icon: '🎙', msg: 'Mic live', sub: 'Host started live microphone sharing', tone: 'good', platform: '' },
  micOff: { pill: 'Mic muted', icon: '🔇', msg: 'Mic muted', sub: 'Host muted broadcast audio', tone: 'warn', platform: 'Web' },
  micUnmuted: { pill: 'Audio live', icon: '🔊', msg: 'Audio live', sub: 'Host unmuted broadcast audio', tone: 'good', platform: 'Web' },
  trackChanged: { pill: 'Now playing', icon: '♫', msg: 'Now playing', sub: 'Host started or switched a local song', tone: 'good', platform: '' },
  hostMuted: { pill: 'Host muted', icon: '🔇', msg: 'Host muted', sub: 'Host set master room volume to 0%', tone: 'warn', platform: '' },
  speakerMuted: { pill: 'Speaker muted', icon: '🔇', msg: 'Speaker muted', sub: 'Receiver muted local playback speaker', tone: 'warn', platform: '' },
  speakerUnmuted: { pill: 'Sound on', icon: '🔊', msg: 'Sound on', sub: 'Receiver unmuted local playback speaker', tone: 'good', platform: '' },
  synced: { pill: 'Synced', icon: '⏱', msg: 'Synced', sub: 'Playback locked in sync with host', tone: 'good', platform: '' },
  resyncing: { pill: 'Resyncing', icon: '⟳', msg: 'Resyncing', sub: 'Manual resync aligning clock offset', tone: 'warn', platform: '' },
  autoSyncOn: { pill: 'Auto-Sync On', icon: '⟳', msg: 'Auto-Sync On', sub: '1-second Auto-Sync enabled', tone: 'good', platform: '' },
  autoSyncOff: { pill: 'Auto-Sync Off', icon: '⏸', msg: 'Auto-Sync Off', sub: '1-second Auto-Sync paused', tone: 'neutral', platform: '' },
  reconnecting: { pill: 'Reconnecting', icon: '⟳', msg: 'Reconnecting', sub: 'Connection lost, retrying automatically', tone: 'warn', platform: '' },
  reconnected: { pill: 'Back online', icon: '✓', msg: 'Back online', sub: 'Connection and session restored', tone: 'good', platform: '' },
  qualityAdapted: { pill: 'Quality tuned', icon: '⚙', msg: 'Quality tuned', sub: 'Smart Auto adjusted stream bitrate', tone: 'good', platform: 'Web' },
  offlineMode: { pill: 'Hotspot mode', icon: '📶', msg: 'Hotspot mode', sub: 'Switched to Offline Hotspot / Wi-Fi mode', tone: 'warn', platform: 'Mobile' },
  onlineMode: { pill: 'Online mode', icon: '🌐', msg: 'Online mode', sub: 'Switched to Online Anywhere mode', tone: 'good', platform: 'Mobile' },
  copied: { pill: 'Copied', icon: '⧉', msg: 'Copied', sub: 'Room invite / QR link copied', tone: 'neutral', platform: '' },
  disconnected: { pill: 'Offline', icon: '✕', msg: 'Offline', sub: 'Server disconnected', tone: 'bad', platform: '' },
  latency: { pill: 'High latency', icon: '⚠', msg: 'High latency', sub: 'High network latency warning', tone: 'bad', platform: '' },
  paused: { pill: 'Paused', icon: '❚❚', msg: 'Paused', sub: 'Host paused broadcast', tone: 'neutral', platform: '' },
  resumed: { pill: 'Resumed', icon: '▶', msg: 'Resumed', sub: 'Host resumed broadcast', tone: 'good', platform: '' },
  muted: { pill: 'Muted', icon: '🔇', msg: 'Muted', sub: 'Receiver muted by host', tone: 'warn', platform: '' },
  kicked: { pill: 'Removed', icon: '⛔', msg: 'Removed', sub: 'Receiver removed by host', tone: 'bad', platform: '' },
  spatialLeft: { pill: 'Left (L)', icon: '◀', msg: 'Left Channel (L)', sub: 'Playing Left stereo stem on this speaker', tone: 'good', platform: '' },
  spatialRight: { pill: 'Right (R)', icon: '▶', msg: 'Right Channel (R)', sub: 'Playing Right stereo stem on this speaker', tone: 'good', platform: '' },
  spatialSub: { pill: 'Sub Bass', icon: '🔉', msg: 'Subwoofer (<160Hz)', sub: 'Deep sub-bass crossover active on this speaker', tone: 'good', platform: '' },
  spatialStereo: { pill: 'Full Stereo', icon: '🎧', msg: 'Full Stereo Restored', sub: 'Playing full Left & Right channels', tone: 'neutral', platform: '' },
  spatialSplitApplied: { pill: 'Party Split', icon: '🎛', msg: 'Party Left/Right Active', sub: 'Assigned L/R speaker channels across squad', tone: 'good', platform: '' },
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
    const clamped = Math.min(0, dy);
    const scale = Math.max(0.92, 1 + clamped / 1400);
    const opacity = Math.max(0.2, 1 + clamped / 200);
    return {
      y: clamped,
      transform: `translateY(${clamped.toFixed(1)}px) scale(${scale.toFixed(3)})`,
      opacity,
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
    if (dy < -4) {
      dragging = true;
    }
    if (!dragging) return;

    deltaY = Math.min(0, dy);
    const m = currentMetrics(deltaY);
    el.style.animation = 'none';
    el.style.transition = 'none';
    el.style.transform = m.transform;
    el.style.opacity = String(m.opacity);
    if (deltaY < -4 && preventFn) preventFn();
  };

  const flingUpAndDismiss = () => {
    el.dataset.wjSwiped = '1';
    el.style.pointerEvents = 'none';
    const from = currentMetrics(deltaY);
    const speedFactor = Math.min(1.5, Math.max(0.85, Math.abs(velocityY)));
    const flingDuration = Math.round(190 / speedFactor);
    clearTimers();
    if (typeof el.animate === 'function') {
      const anim = el.animate(
        [
          { transform: from.transform, opacity: from.opacity },
          { transform: 'translateY(-120px) scale(0.92)', opacity: 0 },
        ],
        {
          duration: flingDuration,
          easing: 'cubic-bezier(0.22, 0.85, 0.36, 1)',
          fill: 'forwards',
        },
      );
      anim.onfinish = () => onImmediateDismiss();
    } else {
      el.style.transition = 'transform 0.2s cubic-bezier(0.22, 0.85, 0.36, 1), opacity 0.2s ease';
      el.style.transform = 'translateY(-120px) scale(0.92)';
      el.style.opacity = '0';
      setTimeout(() => onImmediateDismiss(), 190);
    }
  };

  const end = () => {
    if (startY === null) return;
    startY = null;
    if (dragging && (deltaY <= -45 || velocityY <= -0.28)) {
      flingUpAndDismiss();
      return;
    }

    el.style.transition = 'transform 0.24s cubic-bezier(0.22, 1.24, 0.36, 1), opacity 0.2s ease';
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
  const toneCls = ` wj-tone-${e.tone || 'neutral'}`;
  slot.innerHTML =
    `<button class="wj-island-pill${toneCls}" type="button" aria-label="Open details: ${esc(e.pill)}">` +
    `<span class="wj-island-pill-dot" aria-hidden="true"></span>` +
    `<span class="wj-island-label">${esc(e.pill)}</span>` +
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
  const toneCls = ` wj-tone-${e.tone || 'neutral'}`;
  const tagHtml = e.platform ? `<span class="wj-island-tag">${esc(e.platform)}</span>` : '';
  portal.innerHTML =
    `<div class="wj-island-wrap${toneCls}">` +
    `<div class="wj-island-card" role="status" aria-live="polite">` +
    `<div class="wj-island-top">` +
    `<div class="wj-island-brand"><span class="wj-island-logo" aria-hidden="true">▲</span><span>wave<b>Jam</b></span></div>` +
    tagHtml +
    `</div>` +
    `<div class="wj-island-who">` +
    `<div class="wj-island-ic" aria-hidden="true">${e.icon}</div>` +
    `<div class="wj-island-text">` +
    `<p class="wj-island-msg">${esc(e.msg)}</p>` +
    `<p class="wj-island-sub">${esc(e.sub)}</p>` +
    `</div>` +
    `</div>` +
    `<button class="wj-island-btn" type="button">Dismiss</button>` +
    `</div>` +
    `<div class="wj-swipe" role="button" tabindex="0" aria-label="Swipe up to close">` +
    `<span class="wj-swipe-bar" aria-hidden="true"></span>` +
    `<span>↑ Swipe up to close</span>` +
    `</div>` +
    `</div>`;
  const wrap = portal.firstElementChild;
  const btn = portal.querySelector('.wj-island-btn');
  const swipeEl = portal.querySelector('.wj-swipe');
  if (wrap) {
    wrap.addEventListener('click', (ev) => ev.stopPropagation());
    attachSwipeUpToClose(wrap, hideStatus);
  }
  if (swipeEl && wrap) {
    swipeEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (wrap.dataset.wjSwiped === '1') return;
      if (typeof wrap.animate === 'function') {
        const anim = wrap.animate(
          [
            { transform: 'translateY(0) scale(1)', opacity: 1 },
            { transform: 'translateY(-120px) scale(0.92)', opacity: 0 },
          ],
          { duration: 190, easing: 'cubic-bezier(0.22, 0.85, 0.36, 1)', fill: 'forwards' },
        );
        anim.onfinish = () => hideStatus();
      } else {
        hideStatus();
      }
    });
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
    tone: override?.tone ?? base.tone ?? 'neutral',
    platform: override?.platform ?? base.platform ?? 'Web',
    expanded: false,
  };
  renderPill();
}

export function showCustomStatus({ pill, icon, msg, sub, kind = 'info', tone, platform = 'Web' }) {
  const resolvedTone = tone || (kind === 'error' ? 'bad' : 'good');
  currentState = {
    pill: pill || (resolvedTone === 'bad' ? 'Alert' : resolvedTone === 'warn' ? 'Notice' : 'Status'),
    icon: icon || (resolvedTone === 'bad' ? '⚠' : resolvedTone === 'warn' ? '⏳' : '✓'),
    msg: msg || '',
    sub: sub || (resolvedTone === 'bad' ? 'Check room details' : 'WaveJam Web'),
    tone: resolvedTone,
    platform,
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
