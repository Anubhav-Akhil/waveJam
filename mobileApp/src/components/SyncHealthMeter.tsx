import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ThemePalette } from '../types/jam';

interface SyncHealthMeterProps {
  status: string;
  syncErrorMs: number;
  bufferMs: number;
  rttMs: number | null;
  engine: string;
  resyncCount: number;
  streamActive: boolean;
  theme: ThemePalette;
  accentColor: string;
  onResync: () => void;
}

export function SyncHealthMeter({
  status,
  syncErrorMs,
  bufferMs,
  rttMs,
  engine,
  resyncCount,
  streamActive,
  theme,
  accentColor,
  onResync,
}: SyncHealthMeterProps) {
  const [proOpen, setProOpen] = useState(false);

  const absErr = Math.abs(syncErrorMs || 0);
  const isWaiting = !streamActive || status === 'waiting';
  const isInLock = !isWaiting && status === 'synced' && absErr <= 4.5;
  const isBuffering = !isWaiting && status === 'buffering';

  const healthColor = isWaiting
    ? theme.muted
    : isInLock
      ? theme.green
      : isBuffering
        ? theme.amber
        : absErr <= 8.0
          ? accentColor
          : theme.amber;

  const healthTitle = isWaiting
    ? 'Waiting for Audio'
    : isInLock
      ? 'In Lock'
      : isBuffering
        ? 'Buffering'
        : 'Catching Up';

  const healthSubtitle = isWaiting
    ? 'Beat alignment activates as soon as the Host plays audio'
    : isInLock
      ? `Beat aligned cleanly (±${absErr.toFixed(1)}ms)`
      : isBuffering
        ? `Refilling queue (${Math.round(bufferMs)}ms buffered)`
        : syncErrorMs > 0
          ? `Trailing by ${absErr.toFixed(1)}ms — pulling onto beat`
          : `Ahead by ${absErr.toFixed(1)}ms — smoothing onto beat`;

  // Map signed error (-25ms..+25ms) onto phase track (6%..94%, center = 50%)
  const clamped = Math.max(-25, Math.min(25, syncErrorMs || 0));
  const markerPct = isWaiting ? 50 : 50 + (clamped / 25) * 44;

  return (
    <View
      testID="beat-alignment-meter"
      style={[
        styles.card,
        { backgroundColor: theme.surfaceMuted, borderColor: theme.border },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.statusLeft}>
          <View style={[styles.statusDot, { backgroundColor: healthColor }]} />
          <Text style={[styles.title, { color: theme.ink }]}>Beat Alignment</Text>
          <View
            style={[
              styles.badge,
              {
                backgroundColor: isWaiting ? theme.inputBg : isInLock ? theme.greenBg : theme.amberBg,
                borderColor: isWaiting ? theme.borderStrong : isInLock ? theme.greenBorder : theme.amberBorder,
              },
            ]}
          >
            <Text style={[styles.badgeText, { color: healthColor }]}>{healthTitle}</Text>
          </View>
        </View>

        <Pressable
          testID="pro-metrics-toggle"
          style={[styles.proBtn, { borderColor: theme.borderStrong, backgroundColor: theme.inputBg }]}
          onPress={() => setProOpen((v) => !v)}
        >
          <Text style={[styles.proBtnText, { color: theme.ink }]}>
            {proOpen ? 'Hide Metrics' : 'Pro Metrics'}
          </Text>
        </Pressable>
      </View>

      {/* Live Beat Phase Track */}
      <View style={styles.trackShell}>
        <View style={styles.axisRow}>
          <Text style={[styles.axisText, { color: theme.muted }]}>Early (-)</Text>
          <Text style={[styles.axisCenter, { color: isInLock ? theme.green : theme.muted }]}>
            0ms BEAT
          </Text>
          <Text style={[styles.axisText, { color: theme.muted }]}>Late (+)</Text>
        </View>

        <View style={[styles.phaseTrack, { backgroundColor: theme.progressTrack }]}>
          {/* ±4ms green lock zone */}
          <View
            style={[
              styles.lockZone,
              {
                backgroundColor: theme.greenBg,
                borderColor: theme.greenBorder,
              },
            ]}
          />
          <View style={[styles.centerTick, { backgroundColor: theme.borderStrong }]} />
          <View
            style={[
              styles.phaseDot,
              {
                left: `${markerPct}%`,
                backgroundColor: healthColor,
                borderColor: theme.inputBg,
              },
            ]}
          />
        </View>
      </View>

      <View style={styles.footerRow}>
        <Text style={[styles.subText, { color: theme.muted }]} numberOfLines={2}>
          {healthSubtitle}
        </Text>
        {!isWaiting && !isInLock && (
          <Pressable
            style={[styles.alignChip, { borderColor: theme.borderStrong, backgroundColor: theme.inputBg }]}
            onPress={onResync}
          >
            <Text style={[styles.alignChipText, { color: theme.ink }]}>Align</Text>
          </Pressable>
        )}
      </View>

      {proOpen && (
        <View testID="pro-metrics-panel" style={styles.metricsGrid}>
          <View style={[styles.cell, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <Text style={[styles.cellLabel, { color: theme.muted }]}>Sync Offset</Text>
            <Text style={[styles.cellVal, { color: theme.ink }]}>±{absErr.toFixed(1)}ms</Text>
          </View>
          <View style={[styles.cell, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <Text style={[styles.cellLabel, { color: theme.muted }]}>Buffer</Text>
            <Text style={[styles.cellVal, { color: theme.ink }]}>{Math.round(bufferMs)}ms</Text>
          </View>
          <View style={[styles.cell, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <Text style={[styles.cellLabel, { color: theme.muted }]}>Ping</Text>
            <Text style={[styles.cellVal, { color: theme.ink }]}>{rttMs !== null ? `${rttMs}ms` : '--'}</Text>
          </View>
          <View style={[styles.cell, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <Text style={[styles.cellLabel, { color: theme.muted }]}>Engine • Fixes</Text>
            <Text style={[styles.cellVal, { color: theme.ink }]}>
              {engine} • {resyncCount}x
            </Text>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 2,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  statusLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: 10.5,
    fontWeight: '700',
  },
  proBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    flexShrink: 0,
  },
  proBtnText: {
    fontSize: 11,
    fontWeight: '600',
  },
  trackShell: {
    gap: 4,
  },
  axisRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  axisText: {
    fontSize: 10,
    fontFamily: 'monospace',
  },
  axisCenter: {
    fontSize: 10,
    fontFamily: 'monospace',
    fontWeight: '700',
  },
  phaseTrack: {
    height: 16,
    borderRadius: 8,
    position: 'relative',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  lockZone: {
    position: 'absolute',
    left: '42%',
    width: '16%',
    top: 0,
    bottom: 0,
    borderLeftWidth: 1,
    borderRightWidth: 1,
  },
  centerTick: {
    position: 'absolute',
    left: '50%',
    marginLeft: -1,
    width: 2,
    top: 2,
    bottom: 2,
    borderRadius: 1,
  },
  phaseDot: {
    position: 'absolute',
    marginLeft: -7,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  subText: {
    flex: 1,
    fontSize: 11.5,
  },
  alignChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  alignChipText: {
    fontSize: 11,
    fontWeight: '700',
  },
  metricsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingTop: 2,
  },
  cell: {
    width: '48%',
    padding: 9,
    borderRadius: 10,
    borderWidth: 1,
  },
  cellLabel: {
    fontSize: 10.5,
  },
  cellVal: {
    fontFamily: 'monospace',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
});
