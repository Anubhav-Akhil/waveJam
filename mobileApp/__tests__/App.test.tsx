/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import App from '../App';
import { CircularSpectrum } from '../src/components/CircularSpectrum';
import { QrCodeSvg } from '../src/components/QrCodeSvg';
import { TouchSlider } from '../src/components/TouchSlider';
import { normalizeServerUrl, parseScannedQrPayload } from '../src/native/WaveJamNative';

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
  expect(parseScannedQrPayload('room:party99')?.roomCode).toBe('PARTY99');
  expect(parseScannedQrPayload('javascript:alert(1)')).toBeNull();

  expect(normalizeServerUrl('192.168.1.5')).toBe('http://192.168.1.5:3000');
  expect(normalizeServerUrl('10.112.124.151')).toBe('http://10.112.124.151:3000');
  expect(normalizeServerUrl('https://wavejam.onrender.com/')).toBe('https://wavejam.onrender.com');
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
    findPressableByText('Offline Hotspot / Wi-Fi').props.onPress();
  });

  const offlineJoinDump = JSON.stringify(tree!.toJSON());
  expect(offlineJoinDump).toContain('Broadcasted Offline Jams');
  expect(offlineJoinDump).toContain('Join Offline Jam on IP');
  expect(offlineJoinDump).not.toContain('Scan QR');
  expect(offlineJoinDump).not.toContain('"placeholder":"ABC123"');

  // Switch to Broadcast section: offline removes Custom Code & shows Host IP + Refresh IP
  await ReactTestRenderer.act(async () => {
    findPressableByText('Broadcast').props.onPress();
  });
  const offlineBroadcastDump = JSON.stringify(tree!.toJSON());
  expect(offlineBroadcastDump).toContain('Host Hotspot / Wi-Fi IP (No Internet)');
  expect(offlineBroadcastDump).toContain('Refresh IP');
  expect(offlineBroadcastDump).not.toContain('Custom Code (Optional)');

  // Switching back to Online Anywhere restores Custom Code without breaking online flow
  await ReactTestRenderer.act(async () => {
    findPressableByText('Online Anywhere').props.onPress();
  });
  const onlineBroadcastDump = JSON.stringify(tree!.toJSON());
  expect(onlineBroadcastDump).toContain('Start Online Jam Room');
  expect(onlineBroadcastDump).toContain('Custom Code (Optional)');

  await ReactTestRenderer.act(async () => {
    tree?.unmount();
  });
});
