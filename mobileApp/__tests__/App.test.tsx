/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import { CircularSpectrum } from '../src/components/CircularSpectrum';
import { QrCodeSvg } from '../src/components/QrCodeSvg';
import { TouchSlider } from '../src/components/TouchSlider';
import { normalizeServerUrl, parseScannedQrPayload } from '../src/native/WaveJamNative';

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
  expect(normalizeServerUrl('https://wavejam.onrender.com/')).toBe('https://wavejam.onrender.com');
});
