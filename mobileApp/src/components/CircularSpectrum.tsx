import React, { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, { Circle, Line, Path } from 'react-native-svg';
import { VizMode } from '../types/jam';

interface CircularSpectrumProps {
  size: number;
  bins: number[];
  peak: number;
  active: boolean;
  mode: VizMode;
  mini?: boolean;
  paused?: boolean;
  inkColor?: string;
  accentColor?: string;
}

export const CircularSpectrum = React.memo(function CircularSpectrum({
  size,
  bins,
  peak,
  active,
  mode,
  mini = false,
  paused = false,
  inkColor = '#141414',
  accentColor,
}: CircularSpectrumProps) {
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    if (paused) return;
    const step = active ? 0.34 : 0.16;
    const intervalMs = mini ? (active ? 110 : 160) : (active ? 85 : 140);
    const id = setInterval(() => {
      setPhase((p) => p + step);
    }, intervalMs);
    return () => clearInterval(id);
  }, [active, mini, paused]);

  const cx = size / 2;
  const cy = size / 2;
  const rBase = size * (mini ? 0.24 : 0.295) + (active ? peak * size * 0.012 : 0);
  const maxLen = size * (mini ? 0.21 : 0.175);
  const spokeCount = mini ? 28 : 56;
  const discDiameter = Math.round(size * (mini ? 0.34 : 0.48));

  const spokes: Array<{ x1: number; y1: number; x2: number; y2: number; opacity: number }> = [];
  for (let i = 0; i < spokeCount; i++) {
    const angle = (i / spokeCount) * Math.PI * 2 - Math.PI / 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const binIdx = Math.floor((i / spokeCount) * Math.max(1, bins.length));
    const binVal = bins[binIdx] || 0;
    const idleWave = 0.08 + 0.07 * (0.5 + 0.5 * Math.sin(phase + i * 0.45));
    const norm = active ? Math.max(0.12, Math.min(1, binVal * 0.85 + peak * 0.28)) : idleWave;
    const barLen = Math.max(mini ? 2.5 : 4, norm * maxLen);
    spokes.push({
      x1: cx + cos * rBase,
      y1: cy + sin * rBase,
      x2: cx + cos * (rBase + barLen),
      y2: cy + sin * (rBase + barLen),
      opacity: Math.min(0.95, 0.52 + norm * 0.42),
    });
  }

  let wavePath = '';
  if (mode === 'wave') {
    const pts = mini ? 24 : 44;
    const coords: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < pts; i++) {
      const theta = (i / pts) * Math.PI * 2;
      const binIdx = Math.floor((i / pts) * Math.max(1, bins.length));
      const energy = active ? bins[binIdx] || peak * 0.5 : 0.08;
      const offset =
        (Math.sin(theta * 2 + phase * 1.4) * 0.5 + Math.cos(theta * 3 - phase * 1.1) * 0.5) *
        maxLen *
        (0.22 + energy * 0.72);
      const r = Math.max(rBase + 2, rBase + maxLen * 0.36 + offset);
      const a = theta - Math.PI / 2;
      coords.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
    wavePath = coords
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(' ') + ' Z';
  }

  const strokeTone = active && accentColor ? accentColor : inkColor;

  return (
    <View style={[styles.wrap, { width: size, height: size }]}>
      <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <Circle
          cx={cx}
          cy={cy}
          r={rBase}
          fill="none"
          stroke={strokeTone}
          strokeOpacity={active ? 0.34 : 0.22}
          strokeWidth={1.2}
        />
        {mode === 'wave' ? (
          <Path
            d={wavePath}
            fill={strokeTone}
            fillOpacity={active ? 0.11 : 0.07}
            stroke={strokeTone}
            strokeWidth={mini ? 1.6 : 2.3}
            strokeLinejoin="round"
          />
        ) : (
          spokes.map((s, idx) => (
            <Line
              key={idx}
              x1={s.x1}
              y1={s.y1}
              x2={s.x2}
              y2={s.y2}
              stroke={strokeTone}
              strokeOpacity={s.opacity}
              strokeWidth={mini ? 1.7 : 2.3}
              strokeLinecap="round"
            />
          ))
        )}
      </Svg>

      <View
        style={[
          styles.vinylCore,
          {
            width: discDiameter,
            height: discDiameter,
            borderRadius: discDiameter / 2,
          },
          active && accentColor ? { borderColor: accentColor } : null,
        ]}
      >
        <View
          style={[
            styles.vinylInnerRing,
            {
              width: Math.round(discDiameter * 0.62),
              height: Math.round(discDiameter * 0.62),
              borderRadius: Math.round(discDiameter * 0.31),
            },
            active && accentColor ? { borderColor: accentColor, opacity: 0.65 } : null,
          ]}
        />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  vinylCore: {
    position: 'absolute',
    backgroundColor: '#161618',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  vinylInnerRing: {
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.34)',
  },
});
