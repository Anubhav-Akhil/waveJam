/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import App, { formatBytesMb, pickNextOfflineIndex } from '../App';
import { CircularSpectrum } from '../src/components/CircularSpectrum';
import { PlayingBars } from '../src/components/PlayingBars';
import {
  DownloadIcon,
  FolderMusicIcon,
  PauseIcon,
  PlayIcon,
  RepeatIcon,
  ShuffleIcon,
  SkipNextIcon,
  SkipPrevIcon,
  TrashIcon,
  UpdateArrowIcon,
} from '../src/components/Icons';
import { QrCodeSvg } from '../src/components/QrCodeSvg';
import { TouchSlider } from '../src/components/TouchSlider';
import { normalizeServerUrl, parseScannedQrPayload, WaveJamNative } from '../src/native/WaveJamNative';
import { HOST_OVERLAY_STYLES, RECEIVER_OVERLAY_STYLES, STATUS_EVENTS } from '../src/types/jam';

jest.setTimeout(15000);

test('renders App lobby cleanly', async () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<App />);
  });
  await ReactTestRenderer.act(async () => {
    tree?.unmount();
  });
});

test('renders CircularSpectrum (bars & wave) and QrCodeSvg cleanly', async () => {
  let trees: ReactTestRenderer.ReactTestRenderer[] = [];
  await ReactTestRenderer.act(async () => {
    trees = [
      ReactTestRenderer.create(
        <CircularSpectrum size={220} bins={new Array(32).fill(0.4)} peak={0.5} active mode="bars" />
      ),
      ReactTestRenderer.create(
        <CircularSpectrum size={44} bins={new Array(32).fill(0.2)} peak={0.2} active mode="wave" mini />
      ),
      ReactTestRenderer.create(<QrCodeSvg value="https://wavejam.onrender.com/?room=JAM77" size={180} />),
      ReactTestRenderer.create(<TouchSlider value={1.4} min={0} max={2.5} step={0.05} onChange={() => {}} />),
      ReactTestRenderer.create(
        <>
          <FolderMusicIcon />
          <ShuffleIcon />
          <RepeatIcon one />
          <SkipPrevIcon />
          <SkipNextIcon />
          <PlayIcon />
          <PauseIcon />
          <DownloadIcon />
          <UpdateArrowIcon />
        </>
      ),
    ];
  });
  await ReactTestRenderer.act(async () => {
    trees.forEach((t) => t.unmount());
  });
});

test('parseScannedQrPayload and normalizeServerUrl handle invite links and LAN IPs', () => {
  expect(parseScannedQrPayload('https://wavejam.onrender.com/?room=jam77')).toEqual({
    roomCode: 'JAM77',
    url: 'https://wavejam.onrender.com/?room=jam77',
    origin: 'https://wavejam.onrender.com',
  });
  expect(parseScannedQrPayload('wavejam.anubhavakhil.workers.dev/?room=xyz88')).toEqual({
    roomCode: 'XYZ88',
    url: 'https://wavejam.anubhavakhil.workers.dev/?room=xyz88',
    origin: 'https://wavejam.anubhavakhil.workers.dev',
  });
  expect(parseScannedQrPayload('wavejam://join/live42')).toEqual({
    roomCode: 'LIVE42',
    url: null,
    origin: null,
  });
  expect(parseScannedQrPayload('room:party99')?.roomCode).toBe('PARTY99');
  expect(parseScannedQrPayload('code=beat22')?.roomCode).toBe('BEAT22');
  expect(parseScannedQrPayload('javascript:alert(1)')).toBeNull();

  expect(normalizeServerUrl('192.168.1.5')).toBe('http://192.168.1.5:3000');
  expect(normalizeServerUrl('10.112.124.151')).toBe('http://10.112.124.151:3000');
  expect(normalizeServerUrl('https://wavejam.onrender.com/')).toBe('https://wavejam.onrender.com');
  expect(normalizeServerUrl('')).toBe('https://wavejam.anubhavakhil.workers.dev');
});

test('pickNextOfflineIndex handles shuffle, repeat-all, repeat-one, and end-of-list cleanly', () => {
  expect(pickNextOfflineIndex(4, 1, false, 'all', true)).toBe(2);
  expect(pickNextOfflineIndex(4, 3, false, 'all', true)).toBe(0);
  expect(pickNextOfflineIndex(4, 3, false, 'off', true)).toBeNull();
  expect(pickNextOfflineIndex(4, 3, false, 'off', false)).toBe(0);
  expect(pickNextOfflineIndex(4, 2, false, 'one', true)).toBe(2);
  const shuf = pickNextOfflineIndex(5, 2, true, 'all', true);
  expect(shuf).not.toBeNull();
  expect(shuf).not.toBe(2);
});

test('App switches cleanly between Online Anywhere and Offline Hotspot / Wi-Fi inside Join and Broadcast sections', async () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<App />);
  });

  const findPressableByText = (text: string) => {
    const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
    expect(labelNode).toBeDefined();
    let cur: any = labelNode;
    while (cur && typeof cur.props?.onPress !== 'function') {
      cur = cur.parent;
    }
    expect(cur).toBeTruthy();
    return cur;
  };

  // Join section should have Online Anywhere + Offline Hotspot / Wi-Fi mode toggle
  expect(JSON.stringify(tree!.toJSON())).toContain('Scan QR');
  await ReactTestRenderer.act(async () => {
    await findPressableByText('Offline Hotspot / Wi-Fi').props.onPress();
  });

  const offlineJoinDump = JSON.stringify(tree!.toJSON());
  expect(offlineJoinDump).toContain('Nearby Jams');
  expect(offlineJoinDump).toContain('Join Offline Jam on IP');
  expect(offlineJoinDump).not.toContain('192.168.43.1');
  expect(offlineJoinDump).not.toContain('Subnet Host');
  expect(offlineJoinDump).not.toContain('Scan QR');
  expect(offlineJoinDump).not.toContain('"placeholder":"ABC123"');

  // Switch to Broadcast section: offline removes Custom Code & shows Host IP + Refresh + clean offline codec labels
  await ReactTestRenderer.act(async () => {
    findPressableByText('Broadcast').props.onPress();
  });
  const offlineBroadcastDump = JSON.stringify(tree!.toJSON());
  expect(offlineBroadcastDump).toContain('Host IP');
  expect(offlineBroadcastDump).toContain('Refresh');
  expect(offlineBroadcastDump).toContain('ADPCM 398k');
  expect(offlineBroadcastDump).toContain('Smart Auto (77k–398k)');
  expect(offlineBroadcastDump).not.toContain('Opus');
  expect(offlineBroadcastDump).not.toContain('(Smooth Wi-Fi)');
  expect(offlineBroadcastDump).not.toContain('Custom Code (Optional)');

  // Switching back to Online Anywhere restores Custom Code & online codec labels without breaking online flow
  await ReactTestRenderer.act(async () => {
    await findPressableByText('Online Anywhere').props.onPress();
  });
  const onlineBroadcastDump = JSON.stringify(tree!.toJSON());
  expect(onlineBroadcastDump).toContain('Start Online Jam Room');
  expect(onlineBroadcastDump).toContain('Custom Code (Optional)');
  expect(onlineBroadcastDump).toContain('ADPCM 398k (Smooth Wi-Fi)');

  // Home tab displays App Updates section cleanly
  await ReactTestRenderer.act(async () => {
    findPressableByText('Home').props.onPress();
  });
  const homeDump = JSON.stringify(tree!.toJSON());
  expect(homeDump).toContain('App Updates');
  expect(homeDump).toContain('Check');
  expect(formatBytesMb(42 * 1024 * 1024)).toBe('42.0 MB');

  await ReactTestRenderer.act(async () => {
    tree?.unmount();
  });
});

test('App surfaces available update in header and prominently at top of Home without overflow', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origConnect = WaveJamNative.connect;

  WaveJamNative.isAvailable = true;
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 20,
    versionName: '1.0.20',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue({
    ok: true,
    hasUpdate: true,
    currentVersionCode: 20,
    currentVersionName: '1.0.20',
    latestVersionCode: 21,
    latestVersionName: '1.0.21',
    downloadUrl: 'https://github.com/Anubhav-Akhil/waveJam/releases/latest/download/waveJam-android.apk',
    sizeBytes: 31075421,
    notes: 'Header overflow & Home update visibility fix',
    publishedAt: '2026-12-14T17:00:00Z',
    canInstall: true,
  });

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const dump = JSON.stringify(tree!.toJSON());
    expect(dump).toContain('v1.0.21');
    // Launch detection announces update via 3D pill popup notification in centered topbar slot without cross sign
    const centerSlot = tree!.root.findByProps({ testID: 'topbar-center-pill-slot' });
    expect(centerSlot).toBeTruthy();
    const updatePillPopup = tree!.root.findByProps({ testID: 'update-pill-popup' });
    expect(updatePillPopup).toBeTruthy();
    expect(dump).not.toContain('✕');
    expect(() => tree!.root.findByProps({ testID: 'update-pill-close' })).toThrow();
    expect(() => tree!.root.findByProps({ testID: 'update-classic-modal' })).toThrow();

    // Tapping the pop-out update pill expands the Detailed Notification Card Popup
    await ReactTestRenderer.act(async () => {
      updatePillPopup.props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'detailed-notif-popup' })).toBeTruthy();
    expect(JSON.stringify(tree!.toJSON())).toContain('WaveJam v1.0.21 Ready');
    expect(JSON.stringify(tree!.toJSON())).toContain('MOBILE');
    expect(JSON.stringify(tree!.toJSON())).toContain('Dismiss');

    // Tapping Open Menu inside the Detailed Card opens the classic centered Update Menu
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'detailed-notif-action' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'update-classic-modal' })).toBeTruthy();
    expect(JSON.stringify(tree!.toJSON())).toContain('UPDATE AVAILABLE');

    // Dismiss classic update modal via "Later"
    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };
    await ReactTestRenderer.act(async () => {
      pressByText('Later').props.onPress();
    });
    expect(() => tree!.root.findByProps({ testID: 'update-classic-modal' })).toThrow();

    // Tapping Update pill in topbar re-opens the same classic centered Update Menu
    const topUpdatePill = tree!.root.findByProps({ testID: 'topbar-update-pill' });
    await ReactTestRenderer.act(async () => {
      topUpdatePill.props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'update-classic-modal' })).toBeTruthy();

    await ReactTestRenderer.act(async () => {
      pressByText('Later').props.onPress();
    });

    // Tapping topbar connection pill opens the classic inline server bar
    const connPill = tree!.root.findByProps({ testID: 'topbar-connection-pill' });
    await ReactTestRenderer.act(async () => {
      connPill.props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'topbar-server-bar' })).toBeTruthy();

    // Switch to "Home" tab to inspect Home App Updates card
    await ReactTestRenderer.act(async () => {
      pressByText('Home').props.onPress();
    });

    const homeDump = JSON.stringify(tree!.toJSON());
    expect(homeDump).toContain('App Updates');
    expect(homeDump).toContain('v1.0.21 New');
    expect(homeDump.indexOf('App Updates')).toBeLessThan(homeDump.indexOf('MOBILE ANDROID STUDIO'));

    // Trigger a validation banner toast, click to expand Detailed Card Popup, then Dismiss + swipe-up close
    await ReactTestRenderer.act(async () => {
      pressByText('Join Room').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      pressByText('Join & Sync Audio').props.onPress();
    });
    const toastPill = tree!.root.findByProps({ testID: 'toast-pill-popup' });
    expect(toastPill).toBeTruthy();
    expect(() => tree!.root.findByProps({ testID: 'toast-pill-close' })).toThrow();
    await ReactTestRenderer.act(async () => {
      toastPill.props.onPress();
    });
    const detailedCard = tree!.root.findByProps({ testID: 'detailed-notif-popup' });
    expect(detailedCard).toBeTruthy();
    expect(() => tree!.root.findByProps({ testID: 'detailed-notif-close' })).toThrow();
    const cardJson = JSON.stringify(tree!.toJSON());
    expect(cardJson).toContain('Please enter your name before joining.');
    expect(cardJson).not.toContain('Swipe up to close');
    expect(() => tree!.root.findByProps({ testID: 'swipe-close-handle' })).toThrow();
    expect(cardJson).toContain('Dismiss');

    // Tapping Dismiss collapses card back into the compact pill inside the topbar center slot
    await ReactTestRenderer.act(async () => {
      pressByText('Dismiss').props.onPress();
    });
    expect(() => tree!.root.findByProps({ testID: 'detailed-notif-popup' })).toThrow();
    expect(tree!.root.findByProps({ testID: 'toast-pill-popup' })).toBeTruthy();

    // Swiping up on the toast pill gesture handler closes it cleanly without any cross button
    const gestureHost = tree!.root.findByProps({ testID: 'toast-pill-gesture' });
    const touchDown = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1000,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 120, currentPageX: 180, currentPageY: 120, previousPageX: 180, previousPageY: 120, startTimeStamp: 1000, currentTimeStamp: 1000, previousTimeStamp: 1000 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 120 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 120 }] },
    };
    const touchMove = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1030,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 120, currentPageX: 180, currentPageY: 85, previousPageX: 180, previousPageY: 120, startTimeStamp: 1000, currentTimeStamp: 1030, previousTimeStamp: 1000 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 85 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 85 }] },
    };
    const touchMove2 = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1050,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 120, currentPageX: 180, currentPageY: 50, previousPageX: 180, previousPageY: 85, startTimeStamp: 1000, currentTimeStamp: 1050, previousTimeStamp: 1030 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 50 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 50 }] },
    };
    const touchUp = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1065,
        numberActiveTouches: 0,
        touchBank: [{ touchActive: false, startPageX: 180, startPageY: 120, currentPageX: 180, currentPageY: 50, previousPageX: 180, previousPageY: 50, startTimeStamp: 1000, currentTimeStamp: 1065, previousTimeStamp: 1050 }],
      },
      nativeEvent: { touches: [], changedTouches: [{ identifier: 1, pageX: 180, pageY: 50 }] },
    };
    expect(gestureHost.props.onStartShouldSetResponderCapture(touchDown)).toBe(false);
    expect(gestureHost.props.onStartShouldSetResponder(touchDown)).toBe(false);
    expect(gestureHost.props.onMoveShouldSetResponderCapture(touchMove)).toBe(false);
    expect(gestureHost.props.onMoveShouldSetResponder(touchMove)).toBe(true);
    await ReactTestRenderer.act(async () => {
      gestureHost.props.onResponderGrant(touchMove);
      gestureHost.props.onResponderMove(touchMove2);
      gestureHost.props.onResponderRelease(touchUp);
      await new Promise<void>((r) => setTimeout(() => r(), 260));
    });
    expect(() => tree!.root.findByProps({ testID: 'toast-pill-popup' })).toThrow();
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.connect = origConnect;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Auto Sync (Every 1s) controls toggle room auto-sync and trigger immediate resync', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origGetVer = WaveJamNative.getAppVersionInfo;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origSetAutoSync = WaveJamNative.setAutoSync;
  const origResyncNow = WaveJamNative.resyncNow;
  const origEnableRecv = WaveJamNative.enableReceiverAudio;
  const origSetLatency = WaveJamNative.setHostTargetLatency;
  const origSetPref = WaveJamNative.setPref;
  const origGetPref = WaveJamNative.getPref;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 34,
    versionName: '1.0.34',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.setHostTargetLatency = jest.fn();
  WaveJamNative.setAutoSync = jest.fn();
  WaveJamNative.resyncNow = jest.fn();
  WaveJamNative.enableReceiverAudio = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const baseRoom = {
      code: 'SYNC1',
      title: "Host's Jam",
      hostName: 'Host',
      hostId: 'h1',
      targetLatencyMs: 25,
      masterVolume: 1,
      autoSync: true,
      streamConfig: {
        active: true,
        generation: 1,
        codec: 'adpcm',
        sampleRate: 48000,
        channels: 2,
        sourceType: 'system',
        nowPlaying: 'Whole Device Audio',
      },
      members: [
        { id: 'h1', name: 'Host', role: 'host', deviceType: 'android' },
        { id: 'l1', name: 'Listener', role: 'listener', deviceType: 'android' },
      ],
    };

    // Host role view exposes Host Auto Sync (Every 1s) toggle
    await ReactTestRenderer.act(async () => {
      const msg = {
        type: 'room:joined',
        role: 'host',
        memberId: 'h1',
        room: baseRoom,
      };
      listeners['wj:room']?.({ ...msg, raw: JSON.stringify(msg), json: JSON.stringify(msg) });
    });

    const hostDump = JSON.stringify(tree!.toJSON());
    expect(hostDump).toContain('SYNC1');
    expect(hostDump).toContain('Auto Sync (Every 1s)');
    const hostToggle = tree!.root.findByProps({ testID: 'host-auto-sync-toggle' });
    await ReactTestRenderer.act(async () => {
      hostToggle.props.onPress();
    });
    expect(WaveJamNative.setAutoSync).toHaveBeenCalledWith(false, true);

    // Switch to Receiver role view and test local Auto Sync toggle + Resync Now
    await ReactTestRenderer.act(async () => {
      const listenerMsg = {
        type: 'room:joined',
        role: 'listener',
        memberId: 'l1',
        room: { ...baseRoom, autoSync: true },
      };
      listeners['wj:room']?.({
        ...listenerMsg,
        raw: JSON.stringify(listenerMsg),
        json: JSON.stringify(listenerMsg),
      });
    });

    if (tree!.root.findAllByProps({ testID: 'receiver-auto-sync-toggle' }).length === 0) {
      const unlockNode = tree!.root.findAll(
        (n) => typeof n.props?.children === 'string' && n.props.children.includes('Tap to Start Synced Audio'),
      )[0];
      let cur: any = unlockNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      await ReactTestRenderer.act(async () => {
        cur?.props.onPress();
      });
    }

    const recvToggle = tree!.root.findByProps({ testID: 'receiver-auto-sync-toggle' });
    const resyncBtn = tree!.root.findByProps({ testID: 'receiver-resync-now' });
    await ReactTestRenderer.act(async () => {
      recvToggle.props.onPress();
      resyncBtn.props.onPress();
    });

    expect(WaveJamNative.setAutoSync).toHaveBeenCalledWith(false, false);
    expect(WaveJamNative.resyncNow).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tree!.toJSON())).toContain('Auto Sync (Every 1s)');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.getAppVersionInfo = origGetVer;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.setAutoSync = origSetAutoSync;
    WaveJamNative.resyncNow = origResyncNow;
    WaveJamNative.enableReceiverAudio = origEnableRecv;
    WaveJamNative.setHostTargetLatency = origSetLatency;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.getPref = origGetPref;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Offline Host hides offline song controls when Whole Device Audio is selected', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origStartServer = WaveJamNative.startOfflineServer;
  const origLoadFolder = WaveJamNative.loadSavedOfflineFolder;
  const origGetVer = WaveJamNative.getAppVersionInfo;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origGetIps = WaveJamNative.getOfflineIps;
  const origStartDisc = WaveJamNative.startOfflineDiscovery;
  const origStopDisc = WaveJamNative.stopOfflineDiscovery;
  const origReqSys = WaveJamNative.requestSystemAudioCapture;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 22,
    versionName: '1.0.22',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getOfflineIps = jest.fn().mockResolvedValue([{ name: 'wlan0', address: '192.168.43.1' }]);
  WaveJamNative.startOfflineDiscovery = jest.fn();
  WaveJamNative.stopOfflineDiscovery = jest.fn();
  WaveJamNative.startOfflineServer = jest.fn().mockResolvedValue({
    port: 3000,
    ips: [{ name: 'wlan0', address: '192.168.43.1' }],
  });
  WaveJamNative.loadSavedOfflineFolder = jest.fn().mockResolvedValue({
    folderUri: 'content://folder/music',
    tracks: [
      { uri: 'content://song/1', name: 'Track One.mp3' },
      { uri: 'content://song/2', name: 'Track Two.mp3' },
    ],
  });
  WaveJamNative.requestSystemAudioCapture = jest.fn().mockImplementation(async () => {
    listeners['wj:capture']?.({ active: true, muted: false, sourceType: 'system', nowPlaying: 'Phone Device Audio' });
    return true;
  });

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };

    await ReactTestRenderer.act(async () => {
      pressByText('Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('0ms Zero-Delay Sync (Default)');

    // Enter Host Name and start Offline Broadcast
    const nameInput = tree!.root.findAll((n) => n.props?.placeholder === 'Enter your name (e.g. Anubhav)')[0];
    expect(nameInput).toBeDefined();
    await ReactTestRenderer.act(async () => {
      nameInput.props.onChangeText('Anubhav');
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Start Offline Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'H0T1',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            targetLatencyMs: 0,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Saved folder loaded in background, yet player panel stays hidden until Offline Songs is selected
    const initialStudioDump = JSON.stringify(tree!.toJSON());
    expect(initialStudioDump).toContain('Whole Device Audio');
    expect(initialStudioDump).toContain('0ms');
    expect(initialStudioDump).not.toContain('120ms');
    expect(initialStudioDump).not.toContain('Host Speaker: ON');

    // Missing targetLatencyMs in offline room events stays pinned at 0ms instead of falling back to 120ms
    await ReactTestRenderer.act(async () => {
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:state',
          room: {
            code: 'H0T1',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            offline: true,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('0ms');
    expect(JSON.stringify(tree!.toJSON())).not.toContain('120ms');

    // Selecting Offline Songs via "Play Loaded Playlist" reveals offline controls
    await ReactTestRenderer.act(async () => {
      pressByText('Offline Songs').props.onPress();
    });
    const modalDump = JSON.stringify(tree!.toJSON());
    expect(modalDump).toContain('Play Loaded Playlist');

    await ReactTestRenderer.act(async () => {
      listeners['wj:capture']?.({ active: true, muted: false, sourceType: 'file', nowPlaying: 'Track One.mp3' });
      await Promise.resolve();
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Host Speaker: ON');

    // Switching to Whole Device Audio hides the Offline Songs control panel cleanly
    await ReactTestRenderer.act(async () => {
      await pressByText('Whole Device Audio').props.onPress();
    });
    const systemActiveDump = JSON.stringify(tree!.toJSON());
    expect(systemActiveDump).not.toContain('Host Speaker: ON');
    expect(systemActiveDump).not.toContain('Host Speaker: Muted');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.startOfflineServer = origStartServer;
    WaveJamNative.loadSavedOfflineFolder = origLoadFolder;
    WaveJamNative.getAppVersionInfo = origGetVer;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getOfflineIps = origGetIps;
    WaveJamNative.startOfflineDiscovery = origStartDisc;
    WaveJamNative.stopOfflineDiscovery = origStopDisc;
    WaveJamNative.requestSystemAudioCapture = origReqSys;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('App automatically migrates saved legacy server URLs to wavejam.anubhavakhil.workers.dev', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origConnect = WaveJamNative.connect;
  const origGetVer = WaveJamNative.getAppVersionInfo;
  const origCheck = WaveJamNative.checkAppUpdate;

  try {
    for (const legacyUrl of [
      'https://wavejam.onrender.com',
      'https://wavejam.meanubhavakhil.workers.dev',
    ]) {
      WaveJamNative.isAvailable = true;
      WaveJamNative.getPref = jest.fn(async (key: string) =>
        key === 'wavejam_server_url' ? legacyUrl : '',
      );
      WaveJamNative.setPref = jest.fn();
      WaveJamNative.connect = jest.fn();
      WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
        versionCode: 38,
        versionName: '1.0.38',
        packageName: 'com.wavejammobile',
        canInstall: true,
      });
      WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);

      let tree: ReactTestRenderer.ReactTestRenderer | undefined;
      try {
        await ReactTestRenderer.act(async () => {
          tree = ReactTestRenderer.create(<App />);
        });
        await ReactTestRenderer.act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

    expect(WaveJamNative.setPref).toHaveBeenCalledWith(
      'wavejam_server_url',
      'https://wavejam.anubhavakhil.workers.dev',
    );
    expect(WaveJamNative.connect).toHaveBeenCalledWith('https://wavejam.anubhavakhil.workers.dev');
  } finally {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
}
} finally {
  WaveJamNative.isAvailable = prevAvailable;
  WaveJamNative.getPref = origGetPref;
  WaveJamNative.setPref = origSetPref;
  WaveJamNative.connect = origConnect;
  WaveJamNative.getAppVersionInfo = origGetVer;
  WaveJamNative.checkAppUpdate = origCheck;
}
});

test('App pauses visualizer work cleanly in background and persists active session recovery prefs', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origSetUiFg = WaveJamNative.setUiForeground;
  const origConnect = WaveJamNative.connect;
  const origGetVer = WaveJamNative.getAppVersionInfo;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origReclaim = WaveJamNative.reclaimRoom;

  const recentSession = JSON.stringify({
    role: 'host',
    code: 'KEEP99',
    title: 'Road Trip',
    name: 'Anubhav',
    hostToken: 'tok123',
    savedAt: Date.now() - 5000,
  });

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((ev, cb) => {
    listeners[ev] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.getPref = jest.fn(async (key: string) =>
    key === 'wavejam_active_session' ? recentSession : '',
  );
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.setUiForeground = jest.fn();
  WaveJamNative.connect = jest.fn();
  WaveJamNative.reclaimRoom = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 39,
    versionName: '1.0.39',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);

  let onAppStateChange: ((nextState: string) => void) | undefined;
  const appStateMod = require('react-native').AppState;
  const appStateSpy = jest.spyOn(appStateMod, 'addEventListener').mockImplementation(((ev: any, cb: any) => {
    if (ev === 'change') onAppStateChange = cb;
    return { remove: () => {} };
  }) as any);

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let pausedSpec: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      pausedSpec = ReactTestRenderer.create(
        <CircularSpectrum size={220} bins={new Array(32).fill(0.5)} peak={0.4} active mode="bars" paused />,
      );
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(WaveJamNative.setUiForeground).toHaveBeenCalledWith(true);

    // Background transition disables native level bridge traffic; returning active re-enables it
    await ReactTestRenderer.act(async () => {
      onAppStateChange?.('background');
    });
    expect(WaveJamNative.setUiForeground).toHaveBeenCalledWith(false);
    await ReactTestRenderer.act(async () => {
      onAppStateChange?.('active');
    });
    expect(WaveJamNative.setUiForeground).toHaveBeenLastCalledWith(true);

    // Connect hello restores saved room reclaim cleanly without losing session
    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'c1' });
    });
    expect(WaveJamNative.reclaimRoom).toHaveBeenCalledWith(
      expect.objectContaining({ roomCode: 'KEEP99', hostToken: 'tok123' }),
    );

    // Expired room on fresh restore clears pref quietly
    await ReactTestRenderer.act(async () => {
      listeners['wj:error']?.({ code: 'ROOM_NOT_FOUND', message: 'Not found' });
    });
    expect(WaveJamNative.setPref).toHaveBeenCalledWith('wavejam_active_session', '');
  } finally {
    appStateSpy.mockRestore();
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.setUiForeground = origSetUiFg;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getAppVersionInfo = origGetVer;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.reclaimRoom = origReclaim;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
      pausedSpec?.unmount();
    });
  }
});

test('Android native online transport prevents queue/deflate ping spikes and preserves buffering headroom', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const rootDir = fs.existsSync(path.resolve('android/app/src/main/java/com/wavejammobile'))
    ? path.resolve('.')
    : path.resolve('mobileApp');
  const androidJava = path.join(rootDir, 'android/app/src/main/java/com/wavejammobile');
  const coordinatorSrc = fs.readFileSync(path.join(androidJava, 'WaveJamCoordinator.kt'), 'utf8');
  const clockSrc = fs.readFileSync(path.join(androidJava, 'ClockSyncClient.kt'), 'utf8');
  const playerSrc = fs.readFileSync(path.join(androidJava, 'WaveJamPlayerEngine.kt'), 'utf8');
  const aaudioSrc = fs.readFileSync(
    path.join(rootDir, 'android/app/src/main/jni/wavejam/WaveJamAAudio.cpp'),
    'utf8',
  );

  expect(coordinatorSrc).toContain('onlineFastDns');
  expect(coordinatorSrc).toContain('removeHeader("Sec-WebSocket-Extensions")');
  expect(coordinatorSrc).toContain('tcpNoDelay = true');
  expect(coordinatorSrc).toContain('val candidates = if (v4.isNotEmpty()) v4.take(4) else v6.take(4)');
  expect(coordinatorSrc).toContain('!isOnlineMode -> 48 * 1024L');
  expect(coordinatorSrc).toContain('else -> 192 * 1024L');
  expect(coordinatorSrc).toContain('player.updateTargetLatency(targetLatencyMs.toDouble())');
  expect(coordinatorSrc).toContain('p2pClockSync.sampleCount() >= 4');
  expect(coordinatorSrc).toContain('msg.put("cushionMs", player.latestAutoCushionMs)');
  expect(coordinatorSrc).toContain('WaveJamRtcManager');
  expect(coordinatorSrc).toContain('"rtc:offer", "rtc:answer", "rtc:ice"');
  expect(coordinatorSrc).toContain('msg.put("p2pActive", isOnlineMode && p2pActive)');
  expect(coordinatorSrc).toContain('player.requestManualResync()');
  expect(clockSrc).toContain('backgroundIdleMode');
  expect(playerSrc).toContain('remAfterSkipMs < min(48.0, minResumeMs * 0.55)');
  expect(playerSrc).toContain('fun updateTargetLatency');
  expect(playerSrc).toContain('fun requestManualResync()');
  expect(playerSrc).toContain('else -> 360.0');
  expect(playerSrc).toContain('crossfadeBlend = true');
  expect(coordinatorSrc).toContain('private fun maxOnlineP2pPeers(): Int');
  expect(coordinatorSrc).toContain('shouldCoalesceOnlineWs');
  expect(coordinatorSrc).toContain('wsCongestedStreak >= 6');
  expect(coordinatorSrc).toContain('maybePushUrgentCushionStats');
  expect(playerSrc).toContain('!isOfflineDirect -> 850.0');
  expect(playerSrc).toContain('0.058');
  expect(playerSrc).toContain('else 120.0');
  expect(clockSrc).toContain('120_000.0');
  expect(clockSrc).toContain('largeDiffStreak >= 4');
  expect(playerSrc).toContain('smoothedOnlineHwDelayMs');
  expect(playerSrc).toContain('if (doAudit && isOfflineDirect && autoCushionMs > trimFloor');
  expect(aaudioSrc).toContain('actualRate / 55');
  expect(aaudioSrc).toContain('sampleRate / 65');
  expect(aaudioSrc).toContain('smoothedRingMs');
  expect(fs.existsSync(path.join(androidJava, 'WaveJamAcousticAligner.kt'))).toBe(false);
  expect(playerSrc).not.toContain('playingChirpNow');
  expect(coordinatorSrc).not.toContain('calibrateAcousticSync');

  // Offline Wi-Fi / Hotspot ultra-low-ping & break-free high-codec sync protections
  const localSrvSrc = fs.readFileSync(path.join(androidJava, 'WaveJamLocalServer.kt'), 'utf8');
  const captureSrc = fs.readFileSync(path.join(androidJava, 'WaveJamCaptureService.kt'), 'utf8');
  expect(captureSrc).toContain('OnlineCoalesceBuffer');
  expect(captureSrc).toContain('c.isOnlineMode -> 420.0');
  expect(clockSrc).toContain('lowLatencyLanMode -> 150L');
  expect(coordinatorSrc).toContain('sendUdpControlFast');
  expect(coordinatorSrc).toContain('emitClockSnapshotIfDue(force = true)');
  expect(coordinatorSrc).toContain('connectionGen');
  expect(localSrvSrc).toContain('prev2BinaryPayload');
  expect(localSrvSrc).toContain('0x33.toByte()');
  expect(localSrvSrc).toContain('payload.size <= 680');
  expect(captureSrc).toContain('isOfflineSystem -> 240');
  expect(captureSrc).toContain('clockNowMs - chunkDurMs');
  expect(captureSrc).toContain('isOfflineSystem -> 60.0');
  expect(playerSrc).toContain('offlineArrivalEnvelopeMs');
  expect(playerSrc).toContain('liveQueueFloorMs');
  expect(playerSrc).toContain('offlineTrimFloor');
  expect(playerSrc).toContain('ULTRA_LOW_BLOCK_FRAMES = 192');
  expect(playerSrc).toContain('hostSystemAlignMs');
  expect(playerSrc).toContain('isOfflineLive -> 32.0');
  expect(playerSrc).toContain('softClipDsp');
  expect(playerSrc).toContain('lastConsumedSeq');
  expect(playerSrc).toContain('concealGap(');
  expect(aaudioSrc).toContain('gState.sampleRate / 100');

  const gradleSrc = fs.readFileSync(path.join(rootDir, 'android/app/build.gradle'), 'utf8');
  const rtcMgrSrc = fs.readFileSync(path.join(androidJava, 'WaveJamRtcManager.kt'), 'utf8');
  expect(gradleSrc).toContain('io.getstream:stream-webrtc-android:1.3.10');
  expect(rtcMgrSrc).toContain('ordered = false');
  expect(rtcMgrSrc).toContain('maxRetransmits = 1');
  expect(rtcMgrSrc).toContain('FAST_CHANNEL_LABEL = "wavejam-audio-fast"');
  expect(rtcMgrSrc).toContain('offlineLocalOnly: Boolean = false');
  expect(localSrvSrc).toContain('relayRtcSignal');
  expect(localSrvSrc).toContain('isClientUdpConfirmed');
  expect(coordinatorSrc).toContain('offlineLocalOnly = !isOnlineMode');
  expect(coordinatorSrc).toContain('offlineP2pFallbackRunnable');
  expect(rtcMgrSrc).toContain('CTRL_CHANNEL_LABEL = "wavejam-ctrl"');
  expect(rtcMgrSrc).toContain('!entry.iceHealthy');
  expect(rtcMgrSrc).toContain('DataChannel.Observer');
  expect(rtcMgrSrc).toContain('"wjp"');
  expect(rtcMgrSrc).toContain('"wjq"');
  expect(rtcMgrSrc).toContain('hasAnyOpenAudioDc');
  expect(rtcMgrSrc).toContain('MAX_PCM_DC_BUFFER_BYTES = 32L * 1024L');
  expect(captureSrc).toContain('dispatchEncodedAudio');
  expect(captureSrc).toContain('profile.codecId == JamProtocol.CODEC_PCM16 && !coord.isWsOnlyOnline()) 240');
  expect(captureSrc).toContain('coord.shouldCoalesceOnlineWs() && profile.codecId != JamProtocol.CODEC_PCM16');
  expect(coordinatorSrc).toContain('isPcm16 -> 112 * 1024L');
  expect(coordinatorSrc).toContain('fun isWsOnlyOnline()');
  expect(localSrvSrc).toContain('MAX_BACKPRESSURE_BYTES = 64 * 1024');
});

test('3D pill notifications automatically animate out backwards when not dismissed manually', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origConnect = WaveJamNative.connect;

  WaveJamNative.isAvailable = true;
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({ versionCode: 20, versionName: '1.0.20' });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue({
    available: true,
    hasUpdate: true,
    currentVersionCode: 20,
    currentVersionName: '1.0.20',
    latestVersionCode: 21,
    latestVersionName: '1.0.21',
    downloadUrl: 'https://wavejam.anubhavakhil.workers.dev/download/waveJam.apk',
    sizeBytes: 42000000,
    notes: 'Auto dismiss test release',
    publishedAt: '2026-12-18T12:00:00Z',
  });

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <App updateNotificationTimeoutMs={40} notificationTimeoutMs={40} />,
      );
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    expect(tree!.root.findByProps({ testID: 'update-pill-popup' })).toBeTruthy();

    // Wait for 40ms timeout + 260ms backward exit animation cleanly on real timers
    await ReactTestRenderer.act(async () => {
      await new Promise<void>((r) => setTimeout(() => r(), 480));
    });

    expect(() => tree!.root.findByProps({ testID: 'update-pill-popup' })).toThrow();
    // Topbar badge still allows opening classic update menu on tap
    expect(tree!.root.findByProps({ testID: 'topbar-update-pill' })).toBeTruthy();
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.connect = origConnect;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Member join/leave notifications show exact user names and never fall back to generic text', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const listeners = new Map<string, Array<(p: any) => void>>();

  WaveJamNative.isAvailable = true;
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({ versionCode: 20, versionName: '1.0.20' });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue({ available: false, hasUpdate: false });
  WaveJamNative.addListener = jest.fn((event: string, cb: (p: any) => void) => {
    const list = listeners.get(event) || [];
    list.push(cb);
    listeners.set(event, list);
    return { remove: () => {} } as any;
  });

  const emit = (event: string, payload: any) => {
    (listeners.get(event) || []).forEach((fn) => fn(payload));
  };

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App notificationTimeoutMs={5000} />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const baseRoom = {
      code: 'JAM88',
      title: "Anubhav's Jam",
      hostName: 'Anubhav',
      hostId: 'h1',
      targetLatencyMs: 120,
      masterVolume: 1,
      autoSync: true,
      streamConfig: { active: false, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
      members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
    };

    await ReactTestRenderer.act(async () => {
      emit('wj:hello', { clientId: 'h1' });
      emit('wj:room', { json: JSON.stringify({ type: 'room:joined', role: 'host', room: baseRoom }) });
    });

    // Riya joins -> pill and expanded card display her exact name
    const roomWithRiya = {
      ...baseRoom,
      members: [
        ...baseRoom.members,
        { id: 'u2', name: 'Riya', role: 'listener', deviceType: 'mobile' },
      ],
    };
    await ReactTestRenderer.act(async () => {
      emit('wj:room', { json: JSON.stringify({ type: 'room:state', room: roomWithRiya }) });
    });

    const joinPill = tree!.root.findByProps({ testID: 'toast-pill-popup' });
    expect(JSON.stringify(tree!.toJSON())).toContain('Riya joined');
    await ReactTestRenderer.act(async () => {
      joinPill.props.onPress();
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Riya joined the broadcast');

    // Riya leaves -> pill displays "Riya left"
    await ReactTestRenderer.act(async () => {
      emit('wj:room', { json: JSON.stringify({ type: 'room:state', room: baseRoom }) });
    });
    const leavePill = tree!.root.findByProps({ testID: 'toast-pill-popup' });
    expect(JSON.stringify(tree!.toJSON())).toContain('Riya left');
    await ReactTestRenderer.act(async () => {
      leavePill.props.onPress();
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Riya left the broadcast');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('OLED Dark theme with adaptive accent and Segmented Room Deck work cleanly', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const listeners = new Map<string, Array<(p: any) => void>>();

  WaveJamNative.isAvailable = true;
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({ versionCode: 65, versionName: '1.0.65' });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue({ available: false, hasUpdate: false });
  WaveJamNative.addListener = jest.fn((event: string, cb: (p: any) => void) => {
    const list = listeners.get(event) || [];
    list.push(cb);
    listeners.set(event, list);
    return { remove: () => {} } as any;
  });

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let accentSpec: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      accentSpec = ReactTestRenderer.create(
        <CircularSpectrum size={208} bins={new Array(32).fill(0.6)} peak={0.7} active mode="bars" accentColor="#c8f33c" />,
      );
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    // Starts in light cream palette (#ecebe6) and toggles to true OLED black (#000000) via topbar button
    expect(JSON.stringify(tree!.toJSON())).toContain('#ecebe6');
    const themeToggle = tree!.root.findByProps({ testID: 'topbar-theme-toggle' });
    await ReactTestRenderer.act(async () => {
      themeToggle.props.onPress();
    });
    expect(WaveJamNative.setPref).toHaveBeenCalledWith('wavejam_theme_mode', 'dark');
    expect(JSON.stringify(tree!.toJSON())).toContain('#000000');

    // Join as Host and verify Segmented Room Deck switches cleanly without long stacked cards
    const activeRoom = {
      code: 'OLED1',
      title: "Anubhav's Night Jam",
      hostName: 'Anubhav',
      hostId: 'h1',
      targetLatencyMs: 120,
      masterVolume: 1,
      autoSync: true,
      streamConfig: { active: true, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'system', nowPlaying: 'Midnight Synth' },
      members: [
        { id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' },
        { id: 'u2', name: 'Riya', role: 'listener', deviceType: 'mobile' },
      ],
    };
    await ReactTestRenderer.act(async () => {
      (listeners.get('wj:hello') || []).forEach((fn) => fn({ clientId: 'h1' }));
      (listeners.get('wj:room') || []).forEach((fn) =>
        fn({ json: JSON.stringify({ type: 'room:joined', role: 'host', room: activeRoom }) }),
      );
    });

    expect(tree!.root.findByProps({ testID: 'room-deck-tabs' })).toBeTruthy();
    const studioViewDump = JSON.stringify(tree!.toJSON());
    expect(studioViewDump).toContain('MIDNIGHT SYNTH');
    expect(studioViewDump).toContain('Audio Capture Studio');
    expect(studioViewDump).not.toContain('Say hello or tap an emoji vibe!');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-squad' }).props.onPress();
    });
    const squadViewDump = JSON.stringify(tree!.toJSON());
    expect(squadViewDump).toContain('Jam Squad');
    expect(squadViewDump).toContain('Riya');
    expect(squadViewDump).not.toContain('Audio Capture Studio');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-vibes' }).props.onPress();
    });
    const vibesViewDump = JSON.stringify(tree!.toJSON());
    expect(vibesViewDump).toContain('Vibes & Notes');
    expect(vibesViewDump).toContain('Say hello or tap an emoji vibe!');
    expect(vibesViewDump).not.toContain('Jam Squad');

    // CircularSpectrum receives adaptive accent tint when active
    expect(JSON.stringify(accentSpec!.toJSON())).toContain('#c8f33c');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
      accentSpec?.unmount();
    });
  }
});

test('Receiver Sound & Sync Tuning renders interactive Visual EQ Curve, Beat Alignment meter, and Squad health summary', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origEnableRecv = WaveJamNative.enableReceiverAudio;
  const origSetEq = WaveJamNative.setEq;
  const origResync = WaveJamNative.resyncNow;
  const listeners = new Map<string, Array<(p: any) => void>>();

  WaveJamNative.isAvailable = true;
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.enableReceiverAudio = jest.fn();
  WaveJamNative.setEq = jest.fn();
  WaveJamNative.resyncNow = jest.fn();
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({ versionCode: 66, versionName: '1.0.66' });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue({ available: false, hasUpdate: false });
  WaveJamNative.addListener = jest.fn((event: string, cb: (p: any) => void) => {
    const list = listeners.get(event) || [];
    list.push(cb);
    listeners.set(event, list);
    return { remove: () => {} } as any;
  });

  const emit = (event: string, payload: any) => {
    (listeners.get(event) || []).forEach((fn) => fn(payload));
  };

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const syncedRoom = {
      code: 'BEAT1',
      title: "Anubhav's Jam",
      hostName: 'Anubhav',
      hostId: 'h1',
      targetLatencyMs: 0,
      masterVolume: 1,
      autoSync: true,
      streamConfig: { active: true, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'system', nowPlaying: 'Neon Pulse' },
      members: [
        { id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' },
        { id: 'u2', name: 'Riya', role: 'listener', deviceType: 'mobile', stats: { status: 'synced', syncErrorMs: 1.4 } },
      ],
    };

    await ReactTestRenderer.act(async () => {
      emit('wj:hello', { clientId: 'u2' });
      emit('wj:room', { json: JSON.stringify({ type: 'room:joined', role: 'listener', room: syncedRoom }) });
    });

    // Unlock audio on Receiver
    const unlockLabel = tree!.root.findAll(
      (n) => typeof n.props?.children === 'string' && n.props.children.includes('Tap to Start Synced Audio'),
    )[0];
    let cur: any = unlockLabel;
    while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
    await ReactTestRenderer.act(async () => {
      cur.props.onPress();
    });

    // Beat Alignment meter shows In Lock when telemetry is within ±4.5ms and hides raw Pro Metrics until expanded
    await ReactTestRenderer.act(async () => {
      emit('wj:telemetry', { status: 'synced', syncErrorMs: 1.2, bufferMs: 14, engine: 'AAudio', resyncCount: 2, autoSync: true, rttMs: 5 });
    });
    expect(tree!.root.findByProps({ testID: 'beat-alignment-meter' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'eq-curve-canvas' })).toBeTruthy();
    const lockedDump = JSON.stringify(tree!.toJSON());
    expect(lockedDump).toContain('In Lock');
    expect(lockedDump).toContain('0ms BEAT');
    expect(() => tree!.root.findByProps({ testID: 'pro-metrics-panel' })).toThrow();

    // Tapping Pro Metrics reveals Sync Offset / Buffer / Ping / Engine
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'pro-metrics-toggle' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'pro-metrics-panel' })).toBeTruthy();
    const proDump = JSON.stringify(tree!.toJSON());
    expect(proDump).toContain('Sync Offset');
    expect(proDump).toContain('Engine • Fixes');
    expect(proDump).toContain('AAudio');

    // Drifting telemetry switches badge to Catching Up with inline Align trigger
    await ReactTestRenderer.act(async () => {
      emit('wj:telemetry', { status: 'syncing', syncErrorMs: 11.4, bufferMs: 18, engine: 'AAudio', resyncCount: 3, autoSync: true });
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Catching Up');

    // Selecting EQ Bass preset and dragging SVG curve switches preset cleanly & pushes native EQ
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'eq-preset-bass' }).props.onPress();
    });
    expect(WaveJamNative.setEq).toHaveBeenCalledWith(6.5, -1, 1.5);

    const eqCanvas = tree!.root.findByProps({ testID: 'eq-curve-canvas' });
    const eqGrantEvt = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1000,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 140, startPageY: 20, currentPageX: 140, currentPageY: 20, previousPageX: 140, previousPageY: 20, startTimeStamp: 1000, currentTimeStamp: 1000, previousTimeStamp: 1000 }],
      },
      nativeEvent: { locationX: 140, locationY: 20, touches: [{ identifier: 1, pageX: 140, pageY: 20 }], changedTouches: [{ identifier: 1, pageX: 140, pageY: 20 }] },
    };
    const eqReleaseEvt = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1030,
        numberActiveTouches: 0,
        touchBank: [{ touchActive: false, startPageX: 140, startPageY: 20, currentPageX: 140, currentPageY: 20, previousPageX: 140, previousPageY: 20, startTimeStamp: 1000, currentTimeStamp: 1030, previousTimeStamp: 1000 }],
      },
      nativeEvent: { locationX: 140, locationY: 20, touches: [], changedTouches: [{ identifier: 1, pageX: 140, pageY: 20 }] },
    };
    await ReactTestRenderer.act(async () => {
      eqCanvas.props.onResponderGrant(eqGrantEvt);
      eqCanvas.props.onResponderRelease(eqReleaseEvt);
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Custom');

    // Squad tab shows "All In Lock" vs "1 adjusting" summary pill
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-squad' }).props.onPress();
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('All In Lock');

    await ReactTestRenderer.act(async () => {
      emit('wj:room', {
        json: JSON.stringify({
          type: 'room:state',
          room: {
            ...syncedRoom,
            members: [
              syncedRoom.members[0],
              { id: 'u2', name: 'Riya', role: 'listener', deviceType: 'mobile', stats: { status: 'syncing', syncErrorMs: 9.8 } },
            ],
          },
        }),
      });
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('1 adjusting');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.enableReceiverAudio = origEnableRecv;
    WaveJamNative.setEq = origSetEq;
    WaveJamNative.resyncNow = origResync;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('PlayingBars component renders cleanly in active and paused states', async () => {
  let trees: ReactTestRenderer.ReactTestRenderer[] = [];
  await ReactTestRenderer.act(async () => {
    trees = [
      ReactTestRenderer.create(<PlayingBars active color="#52b788" size={18} />),
      ReactTestRenderer.create(<PlayingBars active={false} color="#111111" size={14} />),
    ];
  });
  expect(trees[0].root.findByProps({ testID: 'playing-bars-indicator' })).toBeTruthy();
  expect(trees[1].root.findByProps({ testID: 'playing-bars-indicator' })).toBeTruthy();
  await ReactTestRenderer.act(async () => {
    trees.forEach((t) => t.unmount());
  });
});

test('Rich Offline Playlist Drawer supports duration hydration, Playing Bars, search, Swipe-to-Queue, and removal', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origGetVer = WaveJamNative.getAppVersionInfo;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origGetIps = WaveJamNative.getOfflineIps;
  const origStartDisc = WaveJamNative.startOfflineDiscovery;
  const origStopDisc = WaveJamNative.stopOfflineDiscovery;
  const origStartServer = WaveJamNative.startOfflineServer;
  const origLoadFolder = WaveJamNative.loadSavedOfflineFolder;
  const origGetDurations = WaveJamNative.getOfflineTrackDurations;
  const origStartFile = WaveJamNative.startOfflineFileStream;
  const origStopCapture = WaveJamNative.stopCapture;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 67,
    versionName: '1.0.67',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getOfflineIps = jest.fn().mockResolvedValue([{ name: 'wlan0', address: '192.168.43.1' }]);
  WaveJamNative.startOfflineDiscovery = jest.fn();
  WaveJamNative.stopOfflineDiscovery = jest.fn();
  WaveJamNative.startOfflineServer = jest.fn().mockResolvedValue({
    port: 3000,
    ips: [{ name: 'wlan0', address: '192.168.43.1' }],
  });
  WaveJamNative.loadSavedOfflineFolder = jest.fn().mockResolvedValue({
    folderUri: 'content://folder/music',
    tracks: [
      { uri: 'content://song/1', name: 'Midnight Drive.mp3' },
      { uri: 'content://song/2', name: 'Solar Echo.mp3' },
      { uri: 'content://song/3', name: 'Neon Lights.mp3' },
    ],
  });
  WaveJamNative.getOfflineTrackDurations = jest.fn().mockResolvedValue({
    'content://song/1': 222,
    'content://song/2': 185,
    'content://song/3': 245,
  });
  WaveJamNative.startOfflineFileStream = jest.fn().mockImplementation(async (_uri, name) => {
    listeners['wj:capture']?.({ active: true, muted: false, sourceType: 'file', nowPlaying: name });
  });
  WaveJamNative.stopCapture = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };

    await ReactTestRenderer.act(async () => {
      pressByText('Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    const nameInput = tree!.root.findAll((n) => n.props?.placeholder === 'Enter your name (e.g. Anubhav)')[0];
    await ReactTestRenderer.act(async () => {
      nameInput.props.onChangeText('Anubhav');
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Start Offline Broadcast').props.onPress();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'H0T2',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            offline: true,
            targetLatencyMs: 0,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Offline Songs picker and play loaded playlist
    await ReactTestRenderer.act(async () => {
      pressByText('Offline Songs').props.onPress();
    });
    const playLoadedNode = tree!.root.findAll(
      (n) => Array.isArray(n.props?.children) && n.props.children.join('').includes('Play Loaded Playlist'),
    )[0];
    let playCur: any = playLoadedNode;
    while (playCur && typeof playCur.props?.onPress !== 'function') playCur = playCur.parent;
    await ReactTestRenderer.act(async () => {
      await playCur.props.onPress();
      listeners['wj:file-progress']?.({
        title: 'Midnight Drive.mp3',
        positionSec: 12,
        durationSec: 222,
        playing: true,
      });
      await Promise.resolve();
    });

    expect(WaveJamNative.getOfflineTrackDurations).toHaveBeenCalled();
    expect(tree!.root.findAllByProps({ testID: 'playing-bars-indicator' }).length).toBeGreaterThanOrEqual(1);

    // No redundant horizontal track slider strip under player card when Queue holds the songs
    const preDrawerDump = JSON.stringify(tree!.toJSON());
    expect(preDrawerDump).not.toContain('Solar Echo.mp3');
    expect(preDrawerDump).not.toContain('Neon Lights.mp3');

    // Open Playlist Drawer from Queue button
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'open-playlist-drawer-btn' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'offline-playlist-drawer' })).toBeTruthy();

    const drawerDump = JSON.stringify(tree!.toJSON());
    expect(drawerDump).toContain('Midnight Drive.mp3');
    expect(drawerDump).toContain('Solar Echo.mp3');
    expect(drawerDump).toContain('Neon Lights.mp3');
    expect(drawerDump).toContain('3:42');
    expect(drawerDump).toContain('3:05');
    expect(drawerDump).toContain('4:05');
    expect(drawerDump).toContain('10:52');

    // Live search filtering inside drawer
    const drawerNode = tree!.root.findByProps({ testID: 'offline-playlist-drawer' });
    const searchInput = tree!.root.findByProps({ testID: 'playlist-search-input' });
    await ReactTestRenderer.act(async () => {
      searchInput.props.onChangeText('Solar');
    });
    expect(drawerNode.findAll((n) => n.props?.children === 'Solar Echo.mp3').length).toBeGreaterThanOrEqual(1);
    expect(drawerNode.findAll((n) => n.props?.children === 'Neon Lights.mp3').length).toBe(0);

    await ReactTestRenderer.act(async () => {
      searchInput.props.onChangeText('');
    });

    // Swipe right on track index 2 (Neon Lights.mp3) to queue it Play Next
    const swipeRow = tree!.root.findByProps({ testID: 'playlist-row-gesture-2' });
    const startEvt = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1000,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 40, startPageY: 200, currentPageX: 40, currentPageY: 200, previousPageX: 40, previousPageY: 200, startTimeStamp: 1000, currentTimeStamp: 1000, previousTimeStamp: 1000 }],
      },
      nativeEvent: { locationX: 40, locationY: 200, pageX: 40, pageY: 200, touches: [{ identifier: 1, pageX: 40, pageY: 200 }], changedTouches: [{ identifier: 1, pageX: 40, pageY: 200 }] },
    };
    const moveEvt = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1025,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 40, startPageY: 200, currentPageX: 130, currentPageY: 200, previousPageX: 40, previousPageY: 200, startTimeStamp: 1000, currentTimeStamp: 1025, previousTimeStamp: 1000 }],
      },
      nativeEvent: { locationX: 130, locationY: 200, pageX: 130, pageY: 200, touches: [{ identifier: 1, pageX: 130, pageY: 200 }], changedTouches: [{ identifier: 1, pageX: 130, pageY: 200 }] },
    };
    const endEvt = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1045,
        numberActiveTouches: 0,
        touchBank: [{ touchActive: false, startPageX: 40, startPageY: 200, currentPageX: 130, currentPageY: 200, previousPageX: 130, previousPageY: 200, startTimeStamp: 1000, currentTimeStamp: 1045, previousTimeStamp: 1025 }],
      },
      nativeEvent: { locationX: 130, locationY: 200, pageX: 130, pageY: 200, touches: [], changedTouches: [{ identifier: 1, pageX: 130, pageY: 200 }] },
    };
    await ReactTestRenderer.act(async () => {
      swipeRow.props.onResponderGrant(startEvt);
      swipeRow.props.onResponderMove(moveEvt);
      swipeRow.props.onResponderRelease(endEvt);
    });

    // After queuing Neon Lights.mp3 next, index 1 row is Neon Lights.mp3 and index 2 is Solar Echo.mp3
    expect(
      drawerNode
        .findByProps({ testID: 'playlist-row-gesture-1' })
        .findAll((n) => n.props?.children === 'Neon Lights.mp3').length,
    ).toBeGreaterThanOrEqual(1);

    // Remove track index 2 (Solar Echo.mp3)
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'remove-track-btn-2' }).props.onPress();
    });
    expect(drawerNode.findAll((n) => n.props?.children === 'Solar Echo.mp3').length).toBe(0);

    // Close drawer cleanly
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'close-playlist-drawer' }).props.onPress();
    });
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.getAppVersionInfo = origGetVer;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getOfflineIps = origGetIps;
    WaveJamNative.startOfflineDiscovery = origStartDisc;
    WaveJamNative.stopOfflineDiscovery = origStopDisc;
    WaveJamNative.startOfflineServer = origStartServer;
    WaveJamNative.loadSavedOfflineFolder = origLoadFolder;
    WaveJamNative.getOfflineTrackDurations = origGetDurations;
    WaveJamNative.startOfflineFileStream = origStartFile;
    WaveJamNative.stopCapture = origStopCapture;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Notification pills & expandable cards match Light and Dark palettes across all status events and swipe-up close', async () => {
  const keys = Object.keys(STATUS_EVENTS) as Array<keyof typeof STATUS_EVENTS>;
  expect(keys.length).toBe(38);
  keys.forEach((k) => {
    const ev = STATUS_EVENTS[k];
    expect(['good', 'warn', 'bad', 'neutral']).toContain(ev.tone);
    expect(ev.pill.length).toBeGreaterThan(0);
    expect(ev.msg.length).toBeGreaterThan(0);
    expect(ev.sub.length).toBeGreaterThan(0);
  });

  const prevAvailable = WaveJamNative.isAvailable;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  WaveJamNative.isAvailable = true;
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 68,
    versionName: '1.0.68',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };

    // Light theme: validation triggers 'bad' tone pill (#f3dcd8) -> card (#f9f8f5) + swipe handle
    await ReactTestRenderer.act(async () => {
      pressByText('Join Room').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      pressByText('Join & Sync Audio').props.onPress();
    });
    const lightPillStyle = JSON.stringify(tree!.root.findByProps({ testID: 'toast-pill-popup' }).props.style);
    expect(lightPillStyle).toContain('#f3dcd8');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).props.onPress();
    });
    const lightCardDump = JSON.stringify(tree!.toJSON());
    expect(lightCardDump).toContain('#f9f8f5');
    expect(lightCardDump).not.toContain('Swipe up to close');
    expect(() => tree!.root.findByProps({ testID: 'swipe-close-handle' })).toThrow();

    // Swiping up on the expanded card itself animates out smoothly & dismisses
    const cardHost = tree!.root.findByProps({ testID: 'detailed-notif-popup' });
    const cardTouchDown = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1000,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 160, currentPageX: 180, currentPageY: 160, previousPageX: 180, previousPageY: 160, startTimeStamp: 1000, currentTimeStamp: 1000, previousTimeStamp: 1000 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 160 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 160 }] },
    };
    const cardTouchMove = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1030,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 160, currentPageX: 180, currentPageY: 120, previousPageX: 180, previousPageY: 160, startTimeStamp: 1000, currentTimeStamp: 1030, previousTimeStamp: 1000 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 120 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 120 }] },
    };
    const cardTouchMove2 = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1050,
        numberActiveTouches: 1,
        touchBank: [{ touchActive: true, startPageX: 180, startPageY: 160, currentPageX: 180, currentPageY: 80, previousPageX: 180, previousPageY: 120, startTimeStamp: 1000, currentTimeStamp: 1050, previousTimeStamp: 1030 }],
      },
      nativeEvent: { touches: [{ identifier: 1, pageX: 180, pageY: 80 }], changedTouches: [{ identifier: 1, pageX: 180, pageY: 80 }] },
    };
    const cardTouchUp = {
      touchHistory: {
        indexOfSingleActiveTouch: 0,
        mostRecentTimeStamp: 1065,
        numberActiveTouches: 0,
        touchBank: [{ touchActive: false, startPageX: 180, startPageY: 160, currentPageX: 180, currentPageY: 80, previousPageX: 180, previousPageY: 80, startTimeStamp: 1000, currentTimeStamp: 1065, previousTimeStamp: 1050 }],
      },
      nativeEvent: { touches: [], changedTouches: [{ identifier: 1, pageX: 180, pageY: 80 }] },
    };
    expect(cardHost.props.onStartShouldSetResponderCapture(cardTouchDown)).toBe(false);
    expect(cardHost.props.onStartShouldSetResponder(cardTouchDown)).toBe(false);
    expect(cardHost.props.onMoveShouldSetResponderCapture(cardTouchMove)).toBe(false);
    expect(cardHost.props.onMoveShouldSetResponder(cardTouchMove)).toBe(true);
    await ReactTestRenderer.act(async () => {
      cardHost.props.onResponderGrant(cardTouchMove);
      cardHost.props.onResponderMove(cardTouchMove2);
      cardHost.props.onResponderRelease(cardTouchUp);
      await new Promise<void>((r) => setTimeout(() => r(), 240));
    });
    expect(() => tree!.root.findByProps({ testID: 'detailed-notif-popup' })).toThrow();

    // Switch to OLED Dark theme and trigger Offline Hotspot mode ('warn' tone) + Online mode ('good' tone)
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'topbar-theme-toggle' }).props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    const darkWarnPill = JSON.stringify(tree!.root.findByProps({ testID: 'toast-pill-popup' }).props.style);
    expect(darkWarnPill).toContain('rgba(255,184,77,0.13)');

    await ReactTestRenderer.act(async () => {
      pressByText('Online Anywhere').props.onPress();
    });
    const darkGoodPill = JSON.stringify(tree!.root.findByProps({ testID: 'toast-pill-popup' }).props.style);
    expect(darkGoodPill).toContain('rgba(200,243,60,0.13)');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).props.onPress();
    });
    const darkCardDump = JSON.stringify(tree!.toJSON());
    expect(darkCardDump).toContain('#1c1c1c');
    expect(darkCardDump).toContain('#c8f33c');
    expect(darkCardDump).toContain('MOBILE');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Whole-device media listener detection and Lock-Screen media actions sync Host and Receiver cleanly', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origGetMeta = WaveJamNative.getDetectedMediaMetadata;
  const origOpenMeta = WaveJamNative.openMediaListenerSettings;
  const origOpenAppInfo = WaveJamNative.openAppInfoSettings;
  const origStartServer = WaveJamNative.startOfflineServer;
  const origLoadFolder = WaveJamNative.loadSavedOfflineFolder;
  const origStartFile = WaveJamNative.startOfflineFileStream;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((ev, cb) => {
    listeners[ev] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 70,
    versionName: '1.0.70',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.getDetectedMediaMetadata = jest.fn().mockResolvedValue({
    enabled: false,
    title: '',
    artist: '',
    sourceApp: '',
    playing: false,
    formatted: '',
  });
  WaveJamNative.openMediaListenerSettings = jest.fn().mockResolvedValue(true);
  WaveJamNative.openAppInfoSettings = jest.fn().mockResolvedValue(true);
  WaveJamNative.startOfflineServer = jest.fn().mockResolvedValue({
    port: 3000,
    ips: [{ name: 'wlan0', address: '192.168.43.1' }],
  });
  WaveJamNative.loadSavedOfflineFolder = jest.fn().mockResolvedValue({
    folderUri: 'content://folder/music',
    tracks: [
      { uri: 'content://song/1', name: 'Midnight Drive.mp3' },
      { uri: 'content://song/2', name: 'Solar Echo.mp3' },
    ],
  });
  WaveJamNative.startOfflineFileStream = jest.fn().mockResolvedValue(true);

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };

    await ReactTestRenderer.act(async () => {
      pressByText('Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    const nameInput = tree!.root.findAll((n) => n.props?.placeholder === 'Enter your name (e.g. Anubhav)')[0];
    await ReactTestRenderer.act(async () => {
      nameInput.props.onChangeText('Anubhav');
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Start Offline Broadcast').props.onPress();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'LOCK1',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            offline: true,
            targetLatencyMs: 0,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
      await Promise.resolve();
    });

    // Shows professional metadata setup notice below Whole Device Audio (no LIVE badge), opening guided popup on tap
    const noticeCard = tree!.root.findByProps({ testID: 'media-listener-card' });
    expect(JSON.stringify(tree!.toJSON())).toContain('Display Real Song & Artist');
    expect(JSON.stringify(tree!.toJSON())).toContain('Set Up');

    await ReactTestRenderer.act(async () => {
      noticeCard.props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'media-access-guide-modal' })).toBeTruthy();

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'open-app-info-btn' }).props.onPress();
    });
    expect(WaveJamNative.openAppInfoSettings).toHaveBeenCalled();

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'open-notif-access-btn' }).props.onPress();
    });
    expect(WaveJamNative.openMediaListenerSettings).toHaveBeenCalled();

    // Once user grants permission, notice banner disappears cleanly and real Spotify song + artist streams to stage
    await ReactTestRenderer.act(async () => {
      listeners['wj:media-metadata']?.({
        enabled: true,
        title: 'Kesariya',
        artist: 'Arijit Singh',
        sourceApp: 'Spotify',
        playing: true,
        formatted: 'Kesariya — Arijit Singh',
      });
      listeners['wj:capture']?.({
        active: true,
        muted: false,
        sourceType: 'system',
        nowPlaying: 'Kesariya — Arijit Singh',
      });
    });

    expect(() => tree!.root.findByProps({ testID: 'media-listener-card' })).toThrow();
    const liveDump = JSON.stringify(tree!.toJSON());
    expect(liveDump).toContain('KESARIYA — ARIJIT SINGH');

    // Lock-Screen Next / Previous actions advance offline playlist cleanly
    await ReactTestRenderer.act(async () => {
      listeners['wj:media-action']?.({ action: 'next' });
      await Promise.resolve();
    });
    expect(WaveJamNative.startOfflineFileStream).toHaveBeenCalledWith(
      'content://song/2',
      'Solar Echo.mp3',
      expect.any(String),
      true,
    );

    await ReactTestRenderer.act(async () => {
      listeners['wj:media-action']?.({ action: 'prev' });
      await Promise.resolve();
    });
    expect(WaveJamNative.startOfflineFileStream).toHaveBeenCalledWith(
      'content://song/1',
      'Midnight Drive.mp3',
      expect.any(String),
      true,
    );

    // Lock-Screen Resync triggers Resyncing pill
    await ReactTestRenderer.act(async () => {
      listeners['wj:media-action']?.({ action: 'resync' });
    });
    expect(JSON.stringify(tree!.toJSON())).toContain('Resyncing');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.getDetectedMediaMetadata = origGetMeta;
    WaveJamNative.openMediaListenerSettings = origOpenMeta;
    WaveJamNative.openAppInfoSettings = origOpenAppInfo;
    WaveJamNative.startOfflineServer = origStartServer;
    WaveJamNative.loadSavedOfflineFolder = origLoadFolder;
    WaveJamNative.startOfflineFileStream = origStartFile;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Album Art & ID3 metadata extraction and Floating Mini Controller Overlay work cleanly on Host', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origStartServer = WaveJamNative.startOfflineServer;
  const origLoadFolder = WaveJamNative.loadSavedOfflineFolder;
  const origGetMeta = WaveJamNative.getOfflineTrackMetadata;
  const origCanDraw = WaveJamNative.canDrawFloatingOverlay;
  const origOpenOverlay = WaveJamNative.openOverlaySettings;
  const origSetOverlay = WaveJamNative.setFloatingOverlayEnabled;
  const origStartFile = WaveJamNative.startOfflineFileStream;

  const sampleArt = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  let overlayPerm = false;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((ev, cb) => {
    listeners[ev] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 72,
    versionName: '1.0.72',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.startOfflineServer = jest.fn().mockResolvedValue({
    port: 3000,
    ips: [{ name: 'wlan0', address: '192.168.43.1' }],
  });
  WaveJamNative.loadSavedOfflineFolder = jest.fn().mockResolvedValue({
    folderUri: 'content://folder/music',
    tracks: [{ uri: 'content://song/1', name: 'track_01' }],
  });
  WaveJamNative.getOfflineTrackMetadata = jest.fn().mockResolvedValue({
    'content://song/1': {
      durationSec: 215,
      title: 'Midnight Horizon',
      artist: 'Nova Pulse',
      album: 'Afterglow EP',
      artworkUri: sampleArt,
    },
  });
  WaveJamNative.canDrawFloatingOverlay = jest.fn().mockImplementation(async () => overlayPerm);
  WaveJamNative.openOverlaySettings = jest.fn().mockResolvedValue(true);
  WaveJamNative.setFloatingOverlayEnabled = jest.fn();
  WaveJamNative.startOfflineFileStream = jest.fn().mockImplementation(async () => {
    listeners['wj:capture']?.({
      active: true,
      muted: false,
      sourceType: 'file',
      nowPlaying: 'Midnight Horizon — Nova Pulse',
      artworkData: sampleArt,
    });
    return true;
  });

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const pressByText = (text: string) => {
      const labelNode = tree!.root.findAll((n) => n.props?.children === text)[0];
      let cur: any = labelNode;
      while (cur && typeof cur.props?.onPress !== 'function') cur = cur.parent;
      return cur;
    };

    await ReactTestRenderer.act(async () => {
      pressByText('Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    const nameInput = tree!.root.findAll((n) => n.props?.placeholder === 'Enter your name (e.g. Anubhav)')[0];
    await ReactTestRenderer.act(async () => {
      nameInput.props.onChangeText('Anubhav');
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Start Offline Broadcast').props.onPress();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'ART72',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            offline: true,
            targetLatencyMs: 0,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Tapping Floating Mini Controller without permission opens Android Overlay Settings
    const overlayBtn = tree!.root.findByProps({ testID: 'floating-overlay-toggle' });
    await ReactTestRenderer.act(async () => {
      overlayBtn.props.onPress();
    });
    expect(WaveJamNative.openOverlaySettings).toHaveBeenCalled();

    // Grant permission, return to Host Studio (or re-trigger canDrawFloatingOverlay) -> toggle turns ON
    overlayPerm = true;
    await ReactTestRenderer.act(async () => {
      tree!.unmount();
    });
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });
    await ReactTestRenderer.act(async () => {
      pressByText('Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Offline Hotspot / Wi-Fi').props.onPress();
    });
    const nameInput2 = tree!.root.findAll((n) => n.props?.placeholder === 'Enter your name (e.g. Anubhav)')[0];
    await ReactTestRenderer.act(async () => {
      nameInput2.props.onChangeText('Anubhav');
    });
    await ReactTestRenderer.act(async () => {
      await pressByText('Start Offline Broadcast').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'ART72',
            title: "Anubhav's Jam",
            hostName: 'Anubhav',
            hostId: 'h1',
            offline: true,
            targetLatencyMs: 0,
            masterVolume: 1.0,
            streamConfig: { active: false, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h1', name: 'Anubhav', role: 'host', deviceType: 'mobile' }],
          },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'floating-overlay-toggle' }).props.onPress();
    });
    expect(WaveJamNative.setFloatingOverlayEnabled).toHaveBeenCalledWith(true);
    expect(WaveJamNative.setPref).toHaveBeenCalledWith('wavejam_floating_overlay', '1');

    // Play Offline Song with ID3 metadata & Album Art
    await ReactTestRenderer.act(async () => {
      pressByText('Offline Songs').props.onPress();
    });
    const playLoadedNode = tree!.root.findAll(
      (n) => Array.isArray(n.props?.children) && n.props.children.join('').includes('Play Loaded Playlist'),
    )[0];
    let playCur: any = playLoadedNode;
    while (playCur && typeof playCur.props?.onPress !== 'function') playCur = playCur.parent;
    await ReactTestRenderer.act(async () => {
      await playCur.props.onPress();
      await Promise.resolve();
    });

    expect(WaveJamNative.getOfflineTrackMetadata).toHaveBeenCalled();
    expect(tree!.root.findByProps({ testID: 'stage-album-art' }).props.source).toEqual({ uri: sampleArt });
    expect(tree!.root.findByProps({ testID: 'player-album-art' }).props.source).toEqual({ uri: sampleArt });
    const dump = JSON.stringify(tree!.toJSON());
    expect(dump).toContain('Midnight Horizon');
    expect(dump).toContain('Nova Pulse');

    // Open Queue Drawer and confirm ID3 Artist/Album & Search by Artist work cleanly
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'open-playlist-drawer-btn' }).props.onPress();
    });
    const searchInput = tree!.root.findByProps({ testID: 'playlist-search-input' });
    await ReactTestRenderer.act(async () => {
      searchInput.props.onChangeText('Nova');
    });
    const drawerNode = tree!.root.findByProps({ testID: 'offline-playlist-drawer' });
    expect(drawerNode.findAll((n) => n.props?.children === 'Midnight Horizon').length).toBeGreaterThanOrEqual(1);
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.startOfflineServer = origStartServer;
    WaveJamNative.loadSavedOfflineFolder = origLoadFolder;
    WaveJamNative.getOfflineTrackMetadata = origGetMeta;
    WaveJamNative.canDrawFloatingOverlay = origCanDraw;
    WaveJamNative.openOverlaySettings = origOpenOverlay;
    WaveJamNative.setFloatingOverlayEnabled = origSetOverlay;
    WaveJamNative.startOfflineFileStream = origStartFile;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Party Mode opens settings dropdown when turned ON and configures Beat-Synced Flashlight & Haptic Pulse', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origGetPartyCaps = WaveJamNative.getPartyCapabilities;
  const origSetParty = WaveJamNative.setPartyConfig;
  const origEnableRecv = WaveJamNative.enableReceiverAudio;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 74,
    versionName: '1.0.74',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.getPartyCapabilities = jest.fn().mockResolvedValue({
    hasFlash: true,
    hasHaptics: true,
    hasAmplitudeControl: true,
  });
  WaveJamNative.setPartyConfig = jest.fn();
  WaveJamNative.enableReceiverAudio = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'listener',
          room: {
            code: 'PARTY1',
            title: 'Bass Club',
            hostId: 'host-1',
            targetLatencyMs: 80,
            masterVolume: 1,
            streamConfig: {
              active: true,
              generation: 1,
              codec: 'adpcm',
              sampleRate: 48000,
              channels: 2,
              sourceType: 'system',
              nowPlaying: 'Club Anthem — DJ Pulse',
            },
            members: [
              { id: 'host-1', name: 'Host', role: 'host', deviceType: 'android' },
              { id: 'user-2', name: 'Anubhav', role: 'listener', deviceType: 'android' },
            ],
          },
        }),
      });
    });

    // Party Mode is NOT on Studio tab; it lives inside Vibes & Notes below chat
    expect(tree!.root.findAllByProps({ testID: 'party-mode-card' }).length).toBe(0);
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-vibes' }).props.onPress();
    });

    // Starts OFF with settings dropdown closed, clean layout without standby/glow clutter
    const partyCard = tree!.root.findByProps({ testID: 'party-mode-card' });
    expect(partyCard).toBeDefined();
    expect(tree!.root.findAllByProps({ testID: 'party-mode-dropdown' }).length).toBe(0);
    const offTreeJson = JSON.stringify(tree!.toJSON());
    expect(offTreeJson).toContain('"Off"');
    expect(offTreeJson).not.toContain('STANDBY');

    // Turn Party Mode ON -> dropdown automatically opens and updates native bridge
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-mode-toggle' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'party-mode-dropdown' })).toBeDefined();
    expect(tree!.root.findAllByProps({ testID: 'party-glow-toggle' }).length).toBe(0);
    expect(JSON.stringify(tree!.toJSON())).toContain('"On"');
    expect(WaveJamNative.setPartyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        torchEnabled: true,
        hapticsEnabled: true,
        pattern: 'beat',
      }),
    );

    // Switch pattern to Drop Surge & change sensitivity + toggle Flashlight
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-pattern-drop' }).props.onPress();
      tree!.root.findByProps({ testID: 'party-sensitivity-slider' }).props.onChange(85);
      tree!.root.findByProps({ testID: 'party-haptic-slider' }).props.onChange(95);
    });
    expect(WaveJamNative.setPartyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        pattern: 'drop',
        sensitivity: 85,
        hapticStrength: 95,
      }),
    );

    // Trigger live beat animation event cleanly
    await ReactTestRenderer.act(async () => {
      listeners['wj:party-beat']?.({ intensity: 0.92, isDrop: true, torchFired: true, hapticFired: true });
    });

    // Collapse & re-expand settings dropdown while keeping Party Mode ON
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-settings-dropdown-toggle' }).props.onPress();
    });
    expect(tree!.root.findAllByProps({ testID: 'party-mode-dropdown' }).length).toBe(0);
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-settings-dropdown-toggle' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'party-mode-dropdown' })).toBeDefined();

    // Toggle Flashlight off inside dropdown, then turn Party Mode OFF -> dropdown hides
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-torch-toggle' }).props.onPress();
    });
    expect(WaveJamNative.setPartyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, torchEnabled: false }),
    );
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-mode-toggle' }).props.onPress();
    });
    expect(tree!.root.findAllByProps({ testID: 'party-mode-dropdown' }).length).toBe(0);
    expect(WaveJamNative.setPartyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.getPartyCapabilities = origGetPartyCaps;
    WaveJamNative.setPartyConfig = origSetParty;
    WaveJamNative.enableReceiverAudio = origEnableRecv;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Mic off, codec changed, and mute broadcast trigger pills; Capture Boost is 0.5x; Online copy card & monochrome UI work', async () => {
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origSetCodec = WaveJamNative.setCodec;
  const origSetCaptureMuted = WaveJamNative.setCaptureMuted;
  const origCopyText = WaveJamNative.copyText;
  const origSetInputGain = WaveJamNative.setInputGain;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 80,
    versionName: '1.0.80',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.setCodec = jest.fn();
  WaveJamNative.setCaptureMuted = jest.fn();
  WaveJamNative.copyText = jest.fn();
  WaveJamNative.setInputGain = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Home shows 'Dark' label (not 'OLED Dark') and capture boost defaults to 0.5x
    expect(WaveJamNative.setInputGain).toHaveBeenCalledWith(0.5);
    expect(JSON.stringify(tree!.toJSON())).not.toContain('OLED Dark');
    const homeLabel = tree!.root.findAll((n) => n.props?.children === 'Home')[0];
    let homeBtn: any = homeLabel;
    while (homeBtn && typeof homeBtn.props?.onPress !== 'function') homeBtn = homeBtn.parent;
    await ReactTestRenderer.act(async () => {
      homeBtn.props.onPress();
    });
    const darkThemeBtn = tree!.root.findByProps({ testID: 'home-theme-dark' });
    expect(darkThemeBtn.findAll((n) => n.props?.children === 'Dark').length).toBeGreaterThanOrEqual(1);

    await ReactTestRenderer.act(async () => {
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'HOST9',
            title: 'Studio Live',
            hostId: 'h-1',
            targetLatencyMs: 260,
            masterVolume: 1,
            streamConfig: {
              active: false,
              generation: 1,
              codec: 'adpcm',
              sampleRate: 48000,
              channels: 2,
              sourceType: 'none',
              nowPlaying: '',
            },
            members: [{ id: 'h-1', name: 'Anubhav', role: 'host', deviceType: 'android' }],
          },
        }),
      });
    });

    // Online Room Share & Copy card present in Studio + Ready to Share badge + 0.5x Capture Boost
    expect(tree!.root.findByProps({ testID: 'online-share-copy-card' })).toBeDefined();
    const roomJson = JSON.stringify(tree!.toJSON());
    expect(roomJson).toContain('Ready to Share');
    expect(roomJson).toContain('0.5x');
    expect(roomJson).not.toContain('Live (system)');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'online-copy-code-btn' }).props.onPress();
    });
    expect(WaveJamNative.copyText).toHaveBeenCalledWith('HOST9');
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Copied HOST9').length,
    ).toBeGreaterThanOrEqual(1);

    // Changing codec triggers notification pill
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'codec-chip-pcm16' }).props.onPress();
    });
    expect(WaveJamNative.setCodec).toHaveBeenCalledWith('pcm16', true);
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Hi-Fi PCM 1.5M').length,
    ).toBeGreaterThanOrEqual(1);

    // Whole Device broadcast mute -> notification pill pops
    await ReactTestRenderer.act(async () => {
      listeners['wj:capture']?.({ active: true, muted: false, sourceType: 'system', nowPlaying: 'Track' });
    });
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'host-mute-broadcast-btn' }).props.onPress();
    });
    expect(WaveJamNative.setCaptureMuted).toHaveBeenCalledWith(true);
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Broadcast muted').length,
    ).toBeGreaterThanOrEqual(1);

    // Mic on -> mic muted -> mic off triggers notification pills
    await ReactTestRenderer.act(async () => {
      listeners['wj:capture']?.({ active: true, muted: false, sourceType: 'mic', nowPlaying: 'Live Microphone' });
    });
    await ReactTestRenderer.act(async () => {
      listeners['wj:capture']?.({ active: true, muted: true, sourceType: 'mic', nowPlaying: 'Live Microphone' });
    });
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Mic muted').length,
    ).toBeGreaterThanOrEqual(1);
    await ReactTestRenderer.act(async () => {
      listeners['wj:capture']?.({ active: false, muted: false, sourceType: 'none', nowPlaying: '' });
    });
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Mic off').length,
    ).toBeGreaterThanOrEqual(1);

    // Monochrome Party Mode contains zero purple hex (#9333EA / #7E22CE)
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-vibes' }).props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'party-mode-toggle' }).props.onPress();
    });
    const fullPartyDump = JSON.stringify(tree!.toJSON());
    expect(fullPartyDump.toLowerCase()).not.toContain('#9333ea');
    expect(fullPartyDump.toLowerCase()).not.toContain('#7e22ce');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.setCodec = origSetCodec;
    WaveJamNative.setCaptureMuted = origSetCaptureMuted;
    WaveJamNative.copyText = origCopyText;
    WaveJamNative.setInputGain = origSetInputGain;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Real-Time Spatial / Stereo Split (Party Left/Right Mode) works on Receiver, Host Squad & Native DSP', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { buildAutoSpatialAssignments, detectSpatialPreset, normalizeSpatialMode } = require('../src/types/jam');

  // Helper auto-assignment & preset detection matrix across 2, 3, and 4 devices
  expect(normalizeSpatialMode('RIGHT')).toBe('right');
  expect(normalizeSpatialMode('invalid')).toBe('stereo');
  expect(
    detectSpatialPreset([
      { id: 'h', name: 'Host', role: 'host', deviceType: 'android', spatialMode: 'stereo' },
      { id: 'l1', name: 'Phone A', role: 'listener', deviceType: 'android', spatialMode: 'stereo' },
    ]),
  ).toBe('all-stereo');
  expect(
    detectSpatialPreset([
      { id: 'h', name: 'Host', role: 'host', deviceType: 'android', spatialMode: 'left' },
      { id: 'l1', name: 'Phone A', role: 'listener', deviceType: 'android', spatialMode: 'right' },
    ]),
  ).toBe('auto-lr');
  expect(
    detectSpatialPreset([
      { id: 'h', name: 'Host', role: 'host', deviceType: 'android', spatialMode: 'stereo' },
      { id: 'l1', name: 'Phone A', role: 'listener', deviceType: 'android', spatialMode: 'left' },
      { id: 'l2', name: 'Phone B', role: 'listener', deviceType: 'android', spatialMode: 'right' },
      { id: 'l3', name: 'Phone C', role: 'listener', deviceType: 'android', spatialMode: 'sub' },
    ]),
  ).toBe('lr-sub');
  expect(
    buildAutoSpatialAssignments(
      [
        { id: 'h', name: 'Host', role: 'host', deviceType: 'android' },
        { id: 'l1', name: 'Phone A', role: 'listener', deviceType: 'android' },
      ],
      false,
    ),
  ).toEqual({ h: 'left', l1: 'right' });

  expect(
    buildAutoSpatialAssignments(
      [
        { id: 'h', name: 'Host', role: 'host', deviceType: 'android' },
        { id: 'l1', name: 'Phone A', role: 'listener', deviceType: 'android' },
        { id: 'l2', name: 'Phone B', role: 'listener', deviceType: 'android' },
        { id: 'l3', name: 'Phone C', role: 'listener', deviceType: 'android' },
      ],
      true,
    ),
  ).toEqual({ h: 'stereo', l1: 'left', l2: 'right', l3: 'sub' });

  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origEnableRecv = WaveJamNative.enableReceiverAudio;
  const origSetMySpatial = WaveJamNative.setMySpatialMode;
  const origSetHostMemberSpatial = WaveJamNative.setHostMemberSpatialMode;
  const origSetHostSpatialBatch = WaveJamNative.setHostSpatialBatch;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 82,
    versionName: '1.0.82',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.enableReceiverAudio = jest.fn();
  WaveJamNative.setMySpatialMode = jest.fn();
  WaveJamNative.setHostMemberSpatialMode = jest.fn();
  WaveJamNative.setHostSpatialBatch = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Receiver flow: local channel selector & Host remote assignment event
    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'r-2' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'listener',
          room: {
            code: 'SPAT1',
            title: 'Party Split Room',
            hostId: 'h-1',
            targetLatencyMs: 80,
            masterVolume: 1,
            streamConfig: {
              active: true,
              generation: 1,
              codec: 'adpcm',
              sampleRate: 48000,
              channels: 2,
              sourceType: 'system',
              nowPlaying: 'Stereo Track',
            },
            members: [
              { id: 'h-1', name: 'Host', role: 'host', deviceType: 'android', spatialMode: 'stereo' },
              { id: 'r-2', name: 'Receiver', role: 'listener', deviceType: 'android', spatialMode: 'stereo' },
            ],
          },
        }),
      });
    });

    const tapAudioBtn = tree!.root.findAll((n) => n.props?.children === 'Tap to Start Synced Audio')[0];
    let tapBtn: any = tapAudioBtn;
    while (tapBtn && typeof tapBtn.props?.onPress !== 'function') tapBtn = tapBtn.parent;
    await ReactTestRenderer.act(async () => {
      tapBtn.props.onPress();
    });

    expect(tree!.root.findByProps({ testID: 'receiver-spatial-box' })).toBeDefined();
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'receiver-spatial-btn-left' }).props.onPress();
    });
    expect(WaveJamNative.setMySpatialMode).toHaveBeenCalledWith('left');
    expect(tree!.root.findByProps({ testID: 'receiver-spatial-value' }).props.children).toBe('Left (L)');
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Left (L)').length,
    ).toBeGreaterThanOrEqual(1);

    // Host switches receiver to Right via wj:spatial
    await ReactTestRenderer.act(async () => {
      listeners['wj:spatial']?.({
        json: JSON.stringify({
          type: 'room:spatial-split',
          targetId: 'r-2',
          spatialMode: 'right',
          assignments: { 'r-2': 'right' },
          byHost: true,
        }),
        mySpatialMode: 'right',
        updatedMe: true,
        byHost: true,
        preset: '',
      });
    });
    expect(tree!.root.findByProps({ testID: 'receiver-spatial-value' }).props.children).toBe('Right (R)');
    expect(
      tree!.root.findByProps({ testID: 'toast-pill-popup' }).findAll((n) => n.props?.children === 'Right (R)').length,
    ).toBeGreaterThanOrEqual(1);

    // 2. Host Squad flow: Auto L/R split & per-device Sub assignment
    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h-1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'HOSTSP',
            title: 'Host Split Jam',
            hostId: 'h-1',
            targetLatencyMs: 0,
            masterVolume: 1,
            streamConfig: { active: true, generation: 1, codec: 'adpcm', sampleRate: 48000, channels: 2, sourceType: 'file', nowPlaying: 'Track' },
            members: [
              { id: 'h-1', name: 'Anubhav', role: 'host', deviceType: 'android', spatialMode: 'stereo' },
              { id: 'p-2', name: 'Phone L', role: 'listener', deviceType: 'android', spatialMode: 'stereo' },
              { id: 'p-3', name: 'Phone R', role: 'listener', deviceType: 'android', spatialMode: 'stereo' },
            ],
          },
        }),
      });
    });

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'room-tab-squad' }).props.onPress();
    });
    expect(tree!.root.findByProps({ testID: 'host-spatial-deck' })).toBeDefined();
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'host-spatial-auto-btn' }).props.onPress();
    });
    expect(WaveJamNative.setHostSpatialBatch).toHaveBeenCalledWith(
      { 'h-1': 'stereo', 'p-2': 'left', 'p-3': 'right' },
      'auto-lr',
    );
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'host-member-spatial-p-3-sub' }).props.onPress();
    });
    expect(WaveJamNative.setHostMemberSpatialMode).toHaveBeenCalledWith('p-3', 'sub');

    // 3. Verify Kotlin Native DSP & LocalServer & Coordinator spatial wiring
    const rootDir = fs.existsSync(path.resolve('android/app/src/main/java/com/wavejammobile'))
      ? path.resolve('.')
      : path.resolve('mobileApp');
    const androidDir = path.join(rootDir, 'android/app/src/main/java/com/wavejammobile');
    const engineKt = fs.readFileSync(path.join(androidDir, 'WaveJamPlayerEngine.kt'), 'utf8');
    const coordKt = fs.readFileSync(path.join(androidDir, 'WaveJamCoordinator.kt'), 'utf8');
    const serverKt = fs.readFileSync(path.join(androidDir, 'WaveJamLocalServer.kt'), 'utf8');
    expect(engineKt).toContain('var spatialMode: String = "stereo"');
    expect(engineKt).toContain('fun configureLowPass(fs: Double, f0: Double, q: Double = 0.70710678)');
    expect(engineKt).toContain('subLowPass.configureLowPass(fs, 160.0, 0.70710678)');
    expect(coordKt).toContain('"room:spatial-split"');
    expect(coordKt).toContain('fun setHostMemberSpatialMode');
    expect(coordKt).toContain('fun setHostSpatialBatch');
    expect(coordKt).toContain('fun setMySpatialMode');
    expect(serverKt).toContain('"host:spatial-split"');
    expect(serverKt).toContain('"client:spatial-mode"');
    expect(serverKt).toContain('.put("spatialMode", m.spatialMode)');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.enableReceiverAudio = origEnableRecv;
    WaveJamNative.setMySpatialMode = origSetMySpatial;
    WaveJamNative.setHostMemberSpatialMode = origSetHostMemberSpatial;
    WaveJamNative.setHostSpatialBatch = origSetHostSpatialBatch;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

it('permanently removes Opus from CODEC_OPTIONS and native files, and wires Online anti-buffering & obstacle recovery', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { CODEC_OPTIONS, OFFLINE_CODEC_OPTIONS } = require('../src/types/jam');
  expect(CODEC_OPTIONS.map((c: any) => c.id)).not.toContain('opus');
  expect(CODEC_OPTIONS.map((c: any) => c.id)).not.toContain('opus-hd');
  expect(CODEC_OPTIONS.map((c: any) => c.id)).not.toContain('opus-eco');
  expect(CODEC_OPTIONS.map((c: any) => c.id)).toEqual(expect.arrayContaining(['adpcm', 'auto', 'pcm16']));
  expect(OFFLINE_CODEC_OPTIONS.map((c: any) => c.id)).not.toContain('opus');
  expect(OFFLINE_CODEC_OPTIONS.map((c: any) => c.id)).toEqual(expect.arrayContaining(['adpcm', 'auto', 'pcm16']));

  const listeners: Record<string, (payload: any) => void> = {};
  const prevAvailable = WaveJamNative.isAvailable;
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origSetCodec = WaveJamNative.setCodec;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 98,
    versionName: '1.0.98',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.setCodec = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'h-adpcm' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'host',
          room: {
            code: 'ADPCM1',
            title: 'ADPCM Jam',
            hostId: 'h-adpcm',
            targetLatencyMs: 260,
            masterVolume: 1,
            streamConfig: { active: false, generation: 0, codec: 'auto', sampleRate: 24000, channels: 2, sourceType: 'none', nowPlaying: '' },
            members: [{ id: 'h-adpcm', name: 'Anubhav', role: 'host', deviceType: 'android', spatialMode: 'stereo' }],
          },
        }),
      });
    });

    expect(tree!.root.findAllByProps({ testID: 'codec-chip-opus' }).length).toBe(0);
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'codec-chip-adpcm' }).props.onPress();
    });
    expect(WaveJamNative.setCodec).toHaveBeenCalledWith('adpcm', true);

    const rootDir = fs.existsSync(path.resolve('android/app/src/main/java/com/wavejammobile'))
      ? path.resolve('.')
      : path.resolve('mobileApp');
    const androidDir = path.join(rootDir, 'android/app/src/main/java/com/wavejammobile');
    const jamProtoKt = fs.readFileSync(path.join(androidDir, 'JamProtocol.kt'), 'utf8');
    const captureKt = fs.readFileSync(path.join(androidDir, 'WaveJamCaptureService.kt'), 'utf8');
    const engineKt = fs.readFileSync(path.join(androidDir, 'WaveJamPlayerEngine.kt'), 'utf8');
    const coordKt = fs.readFileSync(path.join(androidDir, 'WaveJamCoordinator.kt'), 'utf8');
    const qrScannerKt = fs.readFileSync(path.join(androidDir, 'WaveJamQrScannerActivity.kt'), 'utf8');
    const moduleKt = fs.readFileSync(path.join(androidDir, 'WaveJamModule.kt'), 'utf8');
    const manifestXml = fs.readFileSync(path.join(rootDir, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    const buildGradle = fs.readFileSync(path.join(rootDir, 'android/app/build.gradle'), 'utf8');

    expect(manifestXml).toContain('android.permission.CAMERA');
    expect(manifestXml).toContain('.WaveJamQrScannerActivity');
    expect(buildGradle).toContain('com.google.zxing:core');
    expect(moduleKt).toContain('WaveJamQrScannerActivity::class.java');
    expect(qrScannerKt).toContain('CameraManager');
    expect(qrScannerKt).toContain('MultiFormatReader');

    expect(fs.existsSync(path.join(androidDir, 'WaveJamOpusCodec.kt'))).toBe(false);
    expect(jamProtoKt).not.toContain('CODEC_OPUS');
    expect(jamProtoKt).not.toContain('OPUS_ADAPTIVE_LADDER');
    expect(captureKt).not.toContain('WaveJamOpusEncoder');
    expect(engineKt).not.toContain('opusDecoder');
    expect(engineKt).toContain('onlineMinWanMargin');
    expect(engineKt).toContain('minResumeMs + 32.0');
    expect(engineKt).toContain('25000L');
    const rtcKt = fs.readFileSync(path.join(androidDir, 'WaveJamRtcManager.kt'), 'utf8');
    expect(engineKt).toContain('fun recoverAfterObstacle');
    expect(engineKt).toContain('AudioDeviceCallback');
    expect(engineKt).toContain('AUDIOFOCUS_GAIN');
    expect(engineKt).not.toContain('highHalThresh');
    expect(engineKt).toContain('loopGapMs > 450.0');
    expect(captureKt).toContain('onHostObstacleRecovered()');
    expect(captureKt).toContain('val fastBurstThreshold = if (isOfflineSystem) 28 else 55');
    expect(coordKt).toContain('fun onHostObstacleRecovered(');
    expect(coordKt).not.toContain('fallbackFromUnsupportedOpus');
    expect(rtcKt).toContain('val preferFast = isPcm16');
    expect(rtcKt).toContain('MAX_RETRY_COUNT = 2');
    expect(rtcKt).toContain('fun isListenerP2pHealthy');
    expect(rtcKt).toContain('lastP2pHeartbeatWallMs');
    expect(engineKt).toContain('lastOnlineBumpAtMs');
    expect(engineKt).toContain('continuousGenChange');
    expect(engineKt).toContain('!isOfflineDirect -> if (autoSyncEnabled) 320.0 else 340.0');
    expect(coordKt).toContain('clearCushion = !isOnlineMode');
    expect(coordKt).toContain('onlineWsFallbackListenerIds');
    expect(coordKt).toContain('p2pSuppressedUntilWallMs');
    const appTsx = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');
    expect(appTsx).toContain('JioSaavn');
    expect(appTsx).toContain('YT Music');
    expect(appTsx).not.toContain('Spotify');
    expect(appTsx).not.toContain('Instagram');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.setCodec = origSetCodec;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Receiver Dynamic Island overlay toggles in Sound & Sync and syncs volume, play/pause, artwork, and native files', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const prevAvailable = WaveJamNative.isAvailable;
  const listeners: Record<string, (p: any) => void> = {};
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origCanOverlay = WaveJamNative.canDrawFloatingOverlay;
  const origSetOverlay = WaveJamNative.setFloatingOverlayEnabled;
  const origEnableRecv = WaveJamNative.enableReceiverAudio;

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event, cb) => {
    listeners[event] = cb;
    return { remove: () => {} };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue(null);
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 101,
    versionName: '1.0.101',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.canDrawFloatingOverlay = jest.fn().mockResolvedValue(true);
  WaveJamNative.setFloatingOverlayEnabled = jest.fn();
  WaveJamNative.enableReceiverAudio = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await ReactTestRenderer.act(async () => {
      listeners['wj:hello']?.({ clientId: 'recv-1' });
      listeners['wj:room']?.({
        json: JSON.stringify({
          type: 'room:joined',
          role: 'listener',
          room: {
            code: 'ISL12',
            title: 'Car Jam',
            hostId: 'host-1',
            targetLatencyMs: 480,
            masterVolume: 1,
            streamConfig: {
              active: true,
              generation: 1,
              codec: 'adpcm',
              sampleRate: 48000,
              channels: 2,
              sourceType: 'system',
              nowPlaying: 'Sprint — Navaan Sandhu',
              artworkData: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
            },
            members: [
              { id: 'host-1', name: 'Host', role: 'host', deviceType: 'android', spatialMode: 'stereo' },
              { id: 'recv-1', name: 'Listener', role: 'listener', deviceType: 'android', spatialMode: 'stereo' },
            ],
          },
        }),
      });
    });

    const toggle = tree!.root.findByProps({ testID: 'receiver-floating-island-toggle' });
    expect(toggle).toBeDefined();
    expect(toggle.findAll((n) => n.props?.children === 'OFF').length).toBeGreaterThanOrEqual(1);

    await ReactTestRenderer.act(async () => {
      toggle.props.onPress();
    });
    expect(WaveJamNative.setPref).toHaveBeenCalledWith('wavejam_floating_overlay', '1');
    expect(WaveJamNative.setFloatingOverlayEnabled).toHaveBeenCalledWith(true);
    expect(
      tree!.root
        .findByProps({ testID: 'receiver-floating-island-toggle' })
        .findAll((n) => n.props?.children === 'ON').length,
    ).toBeGreaterThanOrEqual(1);

    // Enabling audio & adjusting receiver volume from the Dynamic Island syncs React Native state cleanly
    await ReactTestRenderer.act(async () => {
      listeners['wj:media-action']?.({ action: 'enable-receiver-audio', muted: false });
      listeners['wj:receiver-volume']?.({ volume: 0.85 });
    });
    expect(
      tree!.root.findAll(
        (n) => Array.isArray(n.props?.children) && n.props.children.join('') === '85%',
      ).length,
    ).toBeGreaterThanOrEqual(1);

    const rootDir = fs.existsSync(path.resolve('android/app/src/main/java/com/wavejammobile'))
      ? path.resolve('.')
      : path.resolve('mobileApp');
    const androidDir = path.join(rootDir, 'android/app/src/main/java/com/wavejammobile');
    const islandKt = fs.readFileSync(path.join(androidDir, 'WaveJamReceiverIsland.kt'), 'utf8');
    const hostOverlayKt = fs.readFileSync(path.join(androidDir, 'WaveJamFloatingOverlay.kt'), 'utf8');
    const coordKt = fs.readFileSync(path.join(androidDir, 'WaveJamCoordinator.kt'), 'utf8');
    const engineKt = fs.readFileSync(path.join(androidDir, 'WaveJamPlayerEngine.kt'), 'utf8');
    const moduleKt = fs.readFileSync(path.join(androidDir, 'WaveJamModule.kt'), 'utf8');

    expect(islandKt).toContain('class WaveJamReceiverIsland');
    expect(islandKt).toContain('#FF9168');
    expect(islandKt).toContain('150f');
    expect(islandKt).toContain('Minimize receiver island');
    expect(islandKt).toContain('Close receiver island');
    expect(islandKt).toContain('findCenterPunchCutout');
    expect(islandKt).toContain('equalWingW');
    expect(islandKt).toContain('onTap = null');
    expect(islandKt).toContain('lp.width = targetW');
    expect(islandKt).toContain('42f');
    expect(islandKt).toContain('Volume ${pct}%');
    expect(hostOverlayKt).toContain('class WaveJamFloatingOverlay');
    expect(hostOverlayKt).toContain('class SmokedVolumeBar');
    expect(hostOverlayKt).toContain('class HostWaveBarsView');
    expect(hostOverlayKt).toContain('listening');
    expect(hostOverlayKt).toContain('#B9F24A');
    expect(hostOverlayKt).toContain('32f');
    expect(hostOverlayKt).toContain('canvas.translate(bounds.left.toFloat(), bounds.top.toFloat())');
    expect(coordKt).toContain('private val receiverIsland by lazy { WaveJamReceiverIsland(appContext) }');
    expect(coordKt).toContain('fun setReceiverVolumeFromOverlay');
    expect(coordKt).toContain('fun shouldFeedReceiverIslandLevels');
    expect(coordKt).toContain('fun shouldFeedHostFloatingLevels');
    expect(coordKt).toContain('remoteArtworkBitmap');
    expect(engineKt).toContain('coord.shouldFeedReceiverIslandLevels()');
    expect(engineKt).toContain('kickRatio');
    expect(moduleKt).toContain('coordinator.syncFloatingOverlay()');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.canDrawFloatingOverlay = origCanOverlay;
    WaveJamNative.setFloatingOverlayEnabled = origSetOverlay;
    WaveJamNative.enableReceiverAudio = origEnableRecv;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});

test('Floating style pickers, Island calibration, Demo setup & native style builders wire cleanly', async () => {
  const fs = require('fs');
  const path = require('path');

  expect(HOST_OVERLAY_STYLES.map((s) => s.id)).toEqual(['smoked-glass', 'cover-colour', 'hardware']);
  expect(RECEIVER_OVERLAY_STYLES.map((s) => s.id)).toEqual(['island', 'clear-bar']);

  const prevAvailable = WaveJamNative.isAvailable;
  const origAddListener = WaveJamNative.addListener;
  const origConnect = WaveJamNative.connect;
  const origGetPref = WaveJamNative.getPref;
  const origSetPref = WaveJamNative.setPref;
  const origCheck = WaveJamNative.checkAppUpdate;
  const origVer = WaveJamNative.getAppVersionInfo;
  const origCanOverlay = WaveJamNative.canDrawFloatingOverlay;
  const origGetCfg = WaveJamNative.getOverlayConfig;
  const origSetHostStyle = WaveJamNative.setHostOverlayStyle;
  const origSetRecvStyle = WaveJamNative.setReceiverOverlayStyle;
  const origSetCalib = WaveJamNative.setIslandCalibration;
  const origStartDemo = WaveJamNative.startOverlayDemo;
  const origStopDemo = WaveJamNative.stopOverlayDemo;

  const listeners: Record<string, (p: any) => void> = {};

  WaveJamNative.isAvailable = true;
  WaveJamNative.addListener = jest.fn((event: string, cb: (p: any) => void) => {
    listeners[event] = cb;
    return { remove: jest.fn() };
  });
  WaveJamNative.connect = jest.fn();
  WaveJamNative.getPref = jest.fn().mockResolvedValue('');
  WaveJamNative.setPref = jest.fn();
  WaveJamNative.checkAppUpdate = jest.fn().mockResolvedValue(null);
  WaveJamNative.getAppVersionInfo = jest.fn().mockResolvedValue({
    versionCode: 106,
    versionName: '1.0.106',
    packageName: 'com.wavejammobile',
    canInstall: true,
  });
  WaveJamNative.canDrawFloatingOverlay = jest.fn().mockResolvedValue(true);
  WaveJamNative.getOverlayConfig = jest.fn().mockResolvedValue({
    hostStyle: 'smoked-glass',
    receiverStyle: 'island',
    preset: 'auto',
    offsetXdp: 0,
    offsetYdp: 0,
    widthDp: 148,
    hasPunchHole: false,
    cutoutWidthDp: 0,
    cutoutHeightDp: 0,
    statusBarDp: 32,
  });
  WaveJamNative.setHostOverlayStyle = jest.fn();
  WaveJamNative.setReceiverOverlayStyle = jest.fn();
  WaveJamNative.setIslandCalibration = jest.fn();
  WaveJamNative.startOverlayDemo = jest.fn().mockResolvedValue(true);
  WaveJamNative.stopOverlayDemo = jest.fn();

  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const homeLabel = tree!.root.findAll((n) => n.props?.children === 'Home')[0];
    let homeBtn: any = homeLabel;
    while (homeBtn && typeof homeBtn.props?.onPress !== 'function') homeBtn = homeBtn.parent;
    await ReactTestRenderer.act(async () => {
      homeBtn.props.onPress();
    });

    const customizeBtn = tree!.root.findByProps({ testID: 'home-open-overlay-customizer' });
    await ReactTestRenderer.act(async () => {
      customizeBtn.props.onPress();
      await Promise.resolve();
    });

    expect(tree!.root.findByProps({ testID: 'overlay-customizer-modal' })).toBeTruthy();

    // Felt Tile & Ring Dial must be removed; Clear Bar & Dynamic Island present
    expect(tree!.root.findAllByProps({ testID: 'modal-receiver-style-ring' })).toHaveLength(0);
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'modal-receiver-style-clear-bar' }).props.onPress();
    });
    expect(WaveJamNative.setReceiverOverlayStyle).toHaveBeenCalledWith('clear-bar');

    // Switch back to Island & test Calibration + Interactive Demo toggle & Trash hide button
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'modal-receiver-style-island' }).props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'island-preset-below' }).props.onPress();
    });
    expect(WaveJamNative.setIslandCalibration).toHaveBeenCalledWith('below', 0, 0, expect.any(Number));

    const isChipSelected = (node: any) =>
      Array.isArray(node.props.style) && Boolean(node.props.style[1]);

    // Click Show Expanded -> highlights Show Expanded, shows Trash hide button beside it
    await ReactTestRenderer.act(async () => {
      await tree!.root.findByProps({ testID: 'overlay-demo-expanded' }).props.onPress();
    });
    expect(WaveJamNative.startOverlayDemo).toHaveBeenCalledWith('receiver', false);
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-expanded' }))).toBe(true);
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-collapsed' }))).toBe(false);

    const stopBtn = tree!.root.findByProps({ testID: 'overlay-demo-stop' });
    expect(stopBtn.findByType(TrashIcon)).toBeTruthy();
    const rowChildren = stopBtn.parent!.children as any[];
    const expandedIdx = rowChildren.findIndex((c) => c?.props?.testID === 'overlay-demo-expanded');
    const stopIdx = rowChildren.findIndex((c) => c?.props?.testID === 'overlay-demo-stop');
    expect(expandedIdx).toBeGreaterThanOrEqual(0);
    expect(stopIdx).toBe(expandedIdx + 1);

    // Click Show Mini Pill -> deselects Show Expanded & highlights only Show Mini Pill
    await ReactTestRenderer.act(async () => {
      await tree!.root.findByProps({ testID: 'overlay-demo-collapsed' }).props.onPress();
    });
    expect(WaveJamNative.startOverlayDemo).toHaveBeenCalledWith('receiver', true);
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-collapsed' }))).toBe(true);
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-expanded' }))).toBe(false);

    // Click Show Mini Pill again while selected -> deselects & stops Demo
    await ReactTestRenderer.act(async () => {
      await tree!.root.findByProps({ testID: 'overlay-demo-collapsed' }).props.onPress();
    });
    expect(WaveJamNative.stopOverlayDemo).toHaveBeenCalledTimes(1);
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-collapsed' }))).toBe(false);
    expect(tree!.root.findAllByProps({ testID: 'overlay-demo-stop' })).toHaveLength(0);

    // Native wj:demo-state event syncs Expanded highlight & Trash button
    await ReactTestRenderer.act(async () => {
      listeners['wj:demo-state']?.({ active: true, collapsed: false, role: 'receiver' });
    });
    expect(isChipSelected(tree!.root.findByProps({ testID: 'overlay-demo-expanded' }))).toBe(true);
    expect(tree!.root.findByProps({ testID: 'overlay-demo-stop' })).toBeTruthy();

    // Switch to Host tab inside Customizer: Felt Tile removed; Color Cover & Hardware Knob work
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'customizer-tab-host' }).props.onPress();
    });
    expect(tree!.root.findAllByProps({ testID: 'modal-host-style-felt-tile' })).toHaveLength(0);
    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'modal-host-style-hardware' }).props.onPress();
      tree!.root.findByProps({ testID: 'modal-host-style-cover-colour' }).props.onPress();
    });
    expect(WaveJamNative.setHostOverlayStyle).toHaveBeenCalledWith('hardware');
    expect(WaveJamNative.setHostOverlayStyle).toHaveBeenCalledWith('cover-colour');

    await ReactTestRenderer.act(async () => {
      tree!.root.findByProps({ testID: 'overlay-customizer-close' }).props.onPress();
    });
    expect(WaveJamNative.stopOverlayDemo).toHaveBeenCalledTimes(2);

    const rootDir = fs.existsSync(path.resolve('android/app/src/main/java/com/wavejammobile'))
      ? path.resolve('.')
      : path.resolve('mobileApp');
    const androidDir = path.join(rootDir, 'android/app/src/main/java/com/wavejammobile');
    const helpersKt = fs.readFileSync(path.join(androidDir, 'WaveJamOverlayHelpers.kt'), 'utf8');
    const islandKt = fs.readFileSync(path.join(androidDir, 'WaveJamReceiverIsland.kt'), 'utf8');
    const hostOverlayKt = fs.readFileSync(path.join(androidDir, 'WaveJamFloatingOverlay.kt'), 'utf8');

    expect(helpersKt).toContain('class WjHardwareKnobView');
    expect(helpersKt).not.toContain('WjRingDialView');
    expect(helpersKt).toContain('class WjClearBarFillView');
    expect(helpersKt).toContain('class WjClearMiniVolumeRingView');
    expect(helpersKt).toContain('class WjSpeakerMutedDrawable');
    expect(helpersKt).not.toContain('WjFeltBedDrawable');
    expect(helpersKt).toContain('object WjCoverPalette');
    expect(islandKt).toContain('STYLE_CLEAR_BAR');
    expect(islandKt).toContain('clearMiniRingView');
    expect(islandKt).not.toContain('STYLE_RING');
    expect(islandKt).toContain('FLAG_NOT_TOUCH_MODAL');
    expect(islandKt).toContain('fun applyCalibration');
    expect(islandKt).toContain('onDemoStateChanged');
    expect(hostOverlayKt).toContain('STYLE_COVER_COLOUR');
    expect(hostOverlayKt).toContain('STYLE_HARDWARE');
    expect(hostOverlayKt).not.toContain('STYLE_FELT_TILE');
    expect(hostOverlayKt).toContain('onDemoStateChanged');
  } finally {
    WaveJamNative.isAvailable = prevAvailable;
    WaveJamNative.addListener = origAddListener;
    WaveJamNative.connect = origConnect;
    WaveJamNative.getPref = origGetPref;
    WaveJamNative.setPref = origSetPref;
    WaveJamNative.checkAppUpdate = origCheck;
    WaveJamNative.getAppVersionInfo = origVer;
    WaveJamNative.canDrawFloatingOverlay = origCanOverlay;
    WaveJamNative.getOverlayConfig = origGetCfg;
    WaveJamNative.setHostOverlayStyle = origSetHostStyle;
    WaveJamNative.setReceiverOverlayStyle = origSetRecvStyle;
    WaveJamNative.setIslandCalibration = origSetCalib;
    WaveJamNative.startOverlayDemo = origStartDemo;
    WaveJamNative.stopOverlayDemo = origStopDemo;
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
  }
});
