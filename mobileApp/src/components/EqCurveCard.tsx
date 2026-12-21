import React, { useMemo, useRef, useState } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Defs, Line, LinearGradient, Path, Stop, Text as SvgText } from 'react-native-svg';
import { EQ_PRESETS, ThemePalette } from '../types/jam';
import { TouchSlider } from './TouchSlider';

type EqPresetKey = keyof typeof EQ_PRESETS;

interface EqCurveCardProps {
  bass: number;
  mid: number;
  treble: number;
  preset: EqPresetKey | 'custom';
  onSelectPreset: (k: EqPresetKey) => void;
  onChangeBands: (bass: number, mid: number, treble: number) => void;
  accentColor: string;
  theme: ThemePalette;
  trackColor: string;
}

const MIN_DB = -8;
const MAX_DB = 10;
const GRAPH_HEIGHT = 104;
const PAD_TOP = 14;
const PAD_BOTTOM = 20;

function dbToY(db: number): number {
  const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
  const norm = (MAX_DB - clamped) / (MAX_DB - MIN_DB);
  return PAD_TOP + norm * (GRAPH_HEIGHT - PAD_TOP - PAD_BOTTOM);
}

function yToDb(y: number): number {
  const usable = GRAPH_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const norm = Math.max(0, Math.min(1, (y - PAD_TOP) / Math.max(1, usable)));
  const raw = MAX_DB - norm * (MAX_DB - MIN_DB);
  return Number((Math.round(raw * 2) / 2).toFixed(1));
}

// Evaluate combined 3-band biquad magnitude response matching WaveJamPlayerEngine.kt (lowShelf 110Hz, peak 1kHz, highShelf 5.5kHz)
function computeCurveGainDb(freqHz: number, bassDb: number, midDb: number, trebleDb: number): number {
  const evalBiquad = (
    b0: number, b1: number, b2: number,
    a0: number, a1: number, a2: number,
  ): number => {
    const w = (2 * Math.PI * freqHz) / 48000;
    const cw1 = Math.cos(w);
    const sw1 = Math.sin(w);
    const cw2 = Math.cos(2 * w);
    const sw2 = Math.sin(2 * w);
    const nr = b0 / a0 + (b1 / a0) * cw1 + (b2 / a0) * cw2;
    const ni = -(b1 / a0) * sw1 - (b2 / a0) * sw2;
    const dr = 1 + (a1 / a0) * cw1 + (a2 / a0) * cw2;
    const di = -(a1 / a0) * sw1 - (a2 / a0) * sw2;
    const magSq = (nr * nr + ni * ni) / Math.max(1e-12, dr * dr + di * di);
    return 10 * Math.log10(Math.max(1e-6, magSq));
  };

  let totalDb = 0;

  if (Math.abs(bassDb) > 0.01) {
    const A = Math.pow(10, bassDb / 40);
    const w0 = (2 * Math.PI * 110) / 48000;
    const cosW = Math.cos(w0);
    const alpha = (Math.sin(w0) / 2) * Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    totalDb += evalBiquad(
      A * (A + 1 - (A - 1) * cosW + twoSqrtAAlpha),
      2 * A * (A - 1 - (A + 1) * cosW),
      A * (A + 1 - (A - 1) * cosW - twoSqrtAAlpha),
      A + 1 + (A - 1) * cosW + twoSqrtAAlpha,
      -2 * (A - 1 + (A + 1) * cosW),
      A + 1 + (A - 1) * cosW - twoSqrtAAlpha,
    );
  }

  if (Math.abs(midDb) > 0.01) {
    const A = Math.pow(10, midDb / 40);
    const w0 = (2 * Math.PI * 1000) / 48000;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / 2.0;
    totalDb += evalBiquad(
      1 + alpha * A,
      -2 * cosW,
      1 - alpha * A,
      1 + alpha / A,
      -2 * cosW,
      1 - alpha / A,
    );
  }

  if (Math.abs(trebleDb) > 0.01) {
    const A = Math.pow(10, trebleDb / 40);
    const w0 = (2 * Math.PI * 5500) / 48000;
    const cosW = Math.cos(w0);
    const alpha = (Math.sin(w0) / 2) * Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    totalDb += evalBiquad(
      A * (A + 1 + (A - 1) * cosW + twoSqrtAAlpha),
      -2 * A * (A - 1 + (A + 1) * cosW),
      A * (A + 1 + (A - 1) * cosW - twoSqrtAAlpha),
      A + 1 - (A - 1) * cosW + twoSqrtAAlpha,
      2 * (A - 1 - (A + 1) * cosW),
      A + 1 - (A - 1) * cosW - twoSqrtAAlpha,
    );
  }

  return totalDb;
}

export function EqCurveCard({
  bass,
  mid,
  treble,
  preset,
  onSelectPreset,
  onChangeBands,
  accentColor,
  theme,
  trackColor,
}: EqCurveCardProps) {
  const [graphWidth, setGraphWidth] = useState(280);
  const [activeBand, setActiveBand] = useState<'bass' | 'mid' | 'treble' | null>(null);
  const widthRef = useRef(280);
  const bandRef = useRef<'bass' | 'mid' | 'treble'>('bass');
  const latestRef = useRef({ bass, mid, treble, onChangeBands });
  latestRef.current = { bass, mid, treble, onChangeBands };

  const pickBandForX = (locX: number): 'bass' | 'mid' | 'treble' => {
    const ratio = locX / Math.max(1, widthRef.current);
    if (ratio < 0.34) return 'bass';
    if (ratio < 0.67) return 'mid';
    return 'treble';
  };

  const applyBandY = (band: 'bass' | 'mid' | 'treble', locY: number) => {
    const nextDb = yToDb(locY);
    const cur = latestRef.current;
    if (band === 'bass') cur.onChangeBands(nextDb, cur.mid, cur.treble);
    else if (band === 'mid') cur.onChangeBands(cur.bass, nextDb, cur.treble);
    else cur.onChangeBands(cur.bass, cur.mid, nextDb);
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt) => {
        const chosen = pickBandForX(evt.nativeEvent.locationX);
        bandRef.current = chosen;
        setActiveBand(chosen);
        applyBandY(chosen, evt.nativeEvent.locationY);
      },
      onPanResponderMove: (evt) => {
        applyBandY(bandRef.current, evt.nativeEvent.locationY);
      },
      onPanResponderRelease: () => setActiveBand(null),
      onPanResponderTerminate: () => setActiveBand(null),
    }),
  ).current;

  const { linePath, areaPath, nodePoints, zeroY } = useMemo(() => {
    const w = Math.max(180, graphWidth);
    const minF = Math.log10(35);
    const maxF = Math.log10(16000);
    const steps = 28;
    const pts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= steps; i++) {
      const freq = Math.pow(10, minF + (i / steps) * (maxF - minF));
      const gDb = computeCurveGainDb(freq, bass, mid, treble);
      pts.push({
        x: 10 + (i / steps) * (w - 20),
        y: dbToY(gDb),
      });
    }

    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = (pts[i].x + pts[i + 1].x) / 2;
      const yc = (pts[i].y + pts[i + 1].y) / 2;
      d += ` Q ${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}, ${xc.toFixed(1)} ${yc.toFixed(1)}`;
    }
    const lastPt = pts[pts.length - 1];
    d += ` L ${lastPt.x.toFixed(1)} ${lastPt.y.toFixed(1)}`;

    const zY = dbToY(0);
    const baseY = GRAPH_HEIGHT - PAD_BOTTOM;
    const area = `${d} L ${lastPt.x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;

    const nodes = [
      { key: 'bass' as const, label: '60Hz', x: 10 + 0.16 * (w - 20), y: dbToY(computeCurveGainDb(90, bass, mid, treble)), val: bass },
      { key: 'mid' as const, label: '1kHz', x: 10 + 0.50 * (w - 20), y: dbToY(computeCurveGainDb(1000, bass, mid, treble)), val: mid },
      { key: 'treble' as const, label: '8kHz', x: 10 + 0.84 * (w - 20), y: dbToY(computeCurveGainDb(6500, bass, mid, treble)), val: treble },
    ];

    return { linePath: d, areaPath: area, nodePoints: nodes, zeroY: zY };
  }, [graphWidth, bass, mid, treble]);

  const fmtDb = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;

  return (
    <View
      style={[
        styles.box,
        { backgroundColor: theme.surfaceMuted, borderColor: theme.border },
      ]}
    >
      <View style={styles.headRow}>
        <Text style={[styles.title, { color: theme.ink }]}>Song EQ</Text>
        <View style={styles.headRight}>
          {preset === 'custom' && (
            <View style={[styles.customPill, { borderColor: accentColor }]}>
              <Text style={[styles.customText, { color: accentColor }]}>Custom</Text>
            </View>
          )}
          {(bass !== 0 || mid !== 0 || treble !== 0) && (
            <Pressable
              style={[styles.resetBtn, { borderColor: theme.borderStrong, backgroundColor: theme.inputBg }]}
              onPress={() => onSelectPreset('flat')}
            >
              <Text style={[styles.resetText, { color: theme.ink }]}>Reset</Text>
            </Pressable>
          )}
        </View>
      </View>

      <View style={styles.presetRow}>
        {(Object.keys(EQ_PRESETS) as EqPresetKey[]).map((k) => {
          const active = preset === k;
          return (
            <Pressable
              key={k}
              testID={`eq-preset-${k}`}
              style={[
                styles.presetChip,
                { borderColor: theme.borderStrong, backgroundColor: theme.inputBg },
                active && { backgroundColor: theme.ink, borderColor: theme.ink },
              ]}
              onPress={() => onSelectPreset(k)}
            >
              <Text
                style={[
                  styles.presetText,
                  { color: theme.ink },
                  active && { color: theme.onInk },
                ]}
              >
                {EQ_PRESETS[k].label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Interactive Live SVG Frequency Response Canvas */}
      <View
        testID="eq-curve-canvas"
        style={[
          styles.canvasWrap,
          { backgroundColor: theme.isDark ? '#07080c' : '#f7f6f1', borderColor: theme.border },
        ]}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 0) {
            widthRef.current = w;
            setGraphWidth(w);
          }
        }}
        {...panResponder.panHandlers}
      >
        <Svg width={graphWidth} height={GRAPH_HEIGHT}>
          <Defs>
            <LinearGradient id="eqCurveFill" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0%" stopColor={accentColor} stopOpacity={theme.isDark ? 0.36 : 0.24} />
              <Stop offset="100%" stopColor={accentColor} stopOpacity={0.02} />
            </LinearGradient>
          </Defs>

          {/* 0 dB center baseline & frequency guide ticks */}
          <Line
            x1={10}
            y1={zeroY}
            x2={graphWidth - 10}
            y2={zeroY}
            stroke={theme.muted}
            strokeOpacity={0.35}
            strokeDasharray="3 4"
            strokeWidth={1}
          />
          {nodePoints.map((n) => (
            <React.Fragment key={n.key}>
              <Line
                x1={n.x}
                y1={PAD_TOP}
                x2={n.x}
                y2={GRAPH_HEIGHT - PAD_BOTTOM}
                stroke={theme.muted}
                strokeOpacity={activeBand === n.key ? 0.45 : 0.16}
                strokeWidth={1}
              />
              <SvgText
                x={n.x}
                y={GRAPH_HEIGHT - 6}
                fill={theme.muted}
                fontSize={9.5}
                textAnchor="middle"
              >
                {n.label}
              </SvgText>
            </React.Fragment>
          ))}

          <Path d={areaPath} fill="url(#eqCurveFill)" />
          <Path d={linePath} fill="none" stroke={accentColor} strokeWidth={2.4} strokeLinecap="round" />

          {nodePoints.map((n) => {
            const focused = activeBand === n.key;
            return (
              <React.Fragment key={`node_${n.key}`}>
                {focused && (
                  <Circle cx={n.x} cy={n.y} r={10} fill={accentColor} fillOpacity={0.22} />
                )}
                <Circle
                  cx={n.x}
                  cy={n.y}
                  r={focused ? 6 : 4.8}
                  fill={theme.inputBg}
                  stroke={accentColor}
                  strokeWidth={2.2}
                />
              </React.Fragment>
            );
          })}
        </Svg>
      </View>

      {/* Compact 3-Band Fine Tuning Sliders */}
      <View style={styles.bandsStack}>
        <View style={styles.bandHead}>
          <Text style={[styles.bandLabel, { color: theme.muted }]}>Bass</Text>
          <Text style={[styles.bandVal, { color: theme.ink }]}>{fmtDb(bass)}</Text>
        </View>
        <TouchSlider
          value={bass}
          min={MIN_DB}
          max={MAX_DB}
          step={0.5}
          trackColor={trackColor}
          fillColor={accentColor}
          thumbColor={theme.ink}
          onChange={(b) => onChangeBands(b, mid, treble)}
        />
        <View style={styles.bandHead}>
          <Text style={[styles.bandLabel, { color: theme.muted }]}>Mid</Text>
          <Text style={[styles.bandVal, { color: theme.ink }]}>{fmtDb(mid)}</Text>
        </View>
        <TouchSlider
          value={mid}
          min={MIN_DB}
          max={MAX_DB}
          step={0.5}
          trackColor={trackColor}
          fillColor={accentColor}
          thumbColor={theme.ink}
          onChange={(m) => onChangeBands(bass, m, treble)}
        />
        <View style={styles.bandHead}>
          <Text style={[styles.bandLabel, { color: theme.muted }]}>Treble</Text>
          <Text style={[styles.bandVal, { color: theme.ink }]}>{fmtDb(treble)}</Text>
        </View>
        <TouchSlider
          value={treble}
          min={MIN_DB}
          max={MAX_DB}
          step={0.5}
          trackColor={trackColor}
          fillColor={accentColor}
          thumbColor={theme.ink}
          onChange={(t) => onChangeBands(bass, mid, t)}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 6,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
  },
  customPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  customText: {
    fontSize: 10.5,
    fontWeight: '700',
  },
  resetBtn: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  resetText: {
    fontSize: 11,
    fontWeight: '600',
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  presetChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  presetText: {
    fontSize: 12,
    fontWeight: '600',
  },
  canvasWrap: {
    height: GRAPH_HEIGHT,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  bandsStack: {
    gap: 1,
  },
  bandHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bandLabel: {
    fontSize: 11,
  },
  bandVal: {
    fontFamily: 'monospace',
    fontSize: 11,
    fontWeight: '600',
  },
});
