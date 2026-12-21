import React from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  PartyCapabilities,
  PartyConfig,
  PartyPattern,
  ThemePalette,
} from '../types/jam';
import { BoltIcon, ChevronDownIcon } from './Icons';
import { TouchSlider } from './TouchSlider';

interface PartyModeCardProps {
  config: PartyConfig;
  capabilities: PartyCapabilities;
  dropdownOpen: boolean;
  onToggleDropdown: () => void;
  onToggleParty: () => void;
  onUpdateConfig: (patch: Partial<PartyConfig>) => void;
  beatAnim: Animated.Value;
  isAudioLive: boolean;
  accentColor: string;
  theme: ThemePalette;
  trackColor: string;
  thumbColor: string;
}

const PATTERN_OPTIONS: Array<{ id: PartyPattern; label: string; hint: string }> = [
  { id: 'beat', label: 'Beat Sync', hint: 'Flashes cleanly on bass kicks' },
  { id: 'drop', label: 'Drop Surge', hint: 'Hard punch on heavy drops' },
  { id: 'pulse', label: 'Pulse', hint: 'Smooth groove for softer songs' },
];

export function PartyModeCard({
  config,
  capabilities,
  dropdownOpen,
  onToggleDropdown,
  onToggleParty,
  onUpdateConfig,
  beatAnim,
  isAudioLive,
  accentColor,
  theme,
  trackColor,
  thumbColor,
}: PartyModeCardProps) {
  const activePattern = PATTERN_OPTIONS.find((p) => p.id === config.pattern) || PATTERN_OPTIONS[0];
  const flashAvailable = capabilities.hasFlash !== false;
  const hapticsAvailable = capabilities.hasHaptics !== false;

  const badgeGlowOpacity = config.enabled
    ? beatAnim.interpolate({
        inputRange: [0, 1],
        outputRange: [0.22, 0.95],
      })
    : 0;

  const activeFeatures: string[] = [];
  if (config.torchEnabled && flashAvailable) activeFeatures.push('Flash');
  if (config.hapticsEnabled && hapticsAvailable) activeFeatures.push('Haptic');
  if (config.screenGlowEnabled) activeFeatures.push('Glow');
  const statusSummary = !config.enabled
    ? 'Beat-Synced Flashlight Strobe & Haptic Pulse'
    : activeFeatures.length > 0
      ? `${activeFeatures.join(' + ')} • ${activePattern.label}${isAudioLive ? ' • Live' : ' • Waiting audio'}`
      : 'Party Mode Ready';

  return (
    <View
      testID="party-mode-card"
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: config.enabled ? accentColor : theme.border,
          borderWidth: config.enabled ? 1.4 : 1,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Pressable
          testID="party-mode-header-press"
          style={styles.headerLeft}
          onPress={() => {
            if (config.enabled) {
              onToggleDropdown();
            } else {
              onToggleParty();
            }
          }}
        >
          <View
            style={[
              styles.iconBox,
              {
                backgroundColor: config.enabled ? accentColor : theme.surfaceMuted,
                borderColor: config.enabled ? accentColor : theme.borderStrong,
              },
            ]}
          >
            {config.enabled && (
              <Animated.View
                pointerEvents="none"
                style={[
                  StyleSheet.absoluteFill,
                  styles.iconGlowOverlay,
                  {
                    backgroundColor: '#ffffff',
                    opacity: badgeGlowOpacity,
                  },
                ]}
              />
            )}
            <BoltIcon
              size={18}
              color={config.enabled ? '#121212' : theme.ink}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={styles.titleRow}>
              <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
                Party Mode
              </Text>
              {config.enabled && (
                <Animated.View
                  style={[
                    styles.liveDot,
                    {
                      backgroundColor: accentColor,
                      opacity: config.enabled
                        ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [0.45, 1] })
                        : 0,
                    },
                  ]}
                />
              )}
            </View>
            <Text style={[styles.subtitle, { color: theme.muted }]} numberOfLines={1}>
              {statusSummary}
            </Text>
          </View>
        </Pressable>

        <View style={styles.headerActions}>
          {config.enabled && (
            <Pressable
              testID="party-settings-dropdown-toggle"
              accessibilityLabel="Toggle Party Mode Settings"
              style={[
                styles.dropBtn,
                {
                  backgroundColor: dropdownOpen ? theme.inputBg : theme.surfaceMuted,
                  borderColor: theme.borderStrong,
                },
              ]}
              onPress={onToggleDropdown}
            >
              <ChevronDownIcon size={15} color={theme.ink} up={dropdownOpen} />
            </Pressable>
          )}
          <Pressable
            testID="party-mode-toggle"
            style={[
              styles.powerBtn,
              {
                backgroundColor: config.enabled ? accentColor : theme.surfaceMuted,
                borderColor: config.enabled ? accentColor : theme.borderStrong,
              },
            ]}
            onPress={onToggleParty}
          >
            <Text
              style={[
                styles.powerText,
                { color: config.enabled ? '#121212' : theme.ink },
              ]}
            >
              {config.enabled ? 'ON' : 'OFF'}
            </Text>
          </Pressable>
        </View>
      </View>

      {config.enabled && dropdownOpen && (
        <View
          testID="party-mode-dropdown"
          style={[
            styles.dropdown,
            {
              backgroundColor: theme.surfaceMuted,
              borderColor: theme.border,
            },
          ]}
        >
          <View style={styles.dropdownTopHead}>
            <Text style={[styles.sectionEyebrow, { color: theme.muted }]}>
              PARTY STROBE &amp; HAPTICS SETTINGS
            </Text>
            <Text style={[styles.hintText, { color: theme.muted }]}>
              {activePattern.hint}
            </Text>
          </View>

          <View style={styles.toggleRow}>
            <Pressable
              testID="party-torch-toggle"
              style={[
                styles.toggleChip,
                {
                  backgroundColor: config.torchEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.torchEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ torchEnabled: !config.torchEnabled })}
            >
              <Text
                style={[
                  styles.toggleChipText,
                  { color: config.torchEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                {flashAvailable
                  ? `Flashlight • ${config.torchEnabled ? 'ON' : 'OFF'}`
                  : 'No Flash'}
              </Text>
            </Pressable>

            <Pressable
              testID="party-haptic-toggle"
              style={[
                styles.toggleChip,
                {
                  backgroundColor: config.hapticsEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.hapticsEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ hapticsEnabled: !config.hapticsEnabled })}
            >
              <Text
                style={[
                  styles.toggleChipText,
                  { color: config.hapticsEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                {hapticsAvailable
                  ? `Haptic • ${config.hapticsEnabled ? 'ON' : 'OFF'}`
                  : 'No Haptics'}
              </Text>
            </Pressable>

            <Pressable
              testID="party-glow-toggle"
              style={[
                styles.toggleChip,
                {
                  backgroundColor: config.screenGlowEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.screenGlowEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ screenGlowEnabled: !config.screenGlowEnabled })}
            >
              <Text
                style={[
                  styles.toggleChipText,
                  { color: config.screenGlowEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                {`Glow • ${config.screenGlowEnabled ? 'ON' : 'OFF'}`}
              </Text>
            </Pressable>
          </View>

          <View style={styles.patternBlock}>
            <Text style={[styles.controlLabel, { color: theme.ink }]}>Strobe Pattern</Text>
            <View style={styles.patternRow}>
              {PATTERN_OPTIONS.map((opt) => {
                const selected = config.pattern === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    testID={`party-pattern-${opt.id}`}
                    style={[
                      styles.patternChip,
                      {
                        backgroundColor: selected ? accentColor : theme.inputBg,
                        borderColor: selected ? accentColor : theme.borderStrong,
                      },
                    ]}
                    onPress={() => onUpdateConfig({ pattern: opt.id })}
                  >
                    <Text
                      style={[
                        styles.patternChipText,
                        { color: selected ? '#121212' : theme.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={styles.sliderBlock}>
            <View style={styles.sliderHead}>
              <Text style={[styles.controlLabel, { color: theme.ink }]}>Beat Sensitivity</Text>
              <Text style={[styles.monoVal, { color: theme.muted }]}>{config.sensitivity}%</Text>
            </View>
            <TouchSlider
              testID="party-sensitivity-slider"
              value={config.sensitivity}
              min={20}
              max={100}
              step={5}
              trackColor={trackColor}
              fillColor={accentColor}
              thumbColor={thumbColor}
              onChange={(v) => onUpdateConfig({ sensitivity: Math.round(v) })}
            />
          </View>

          {config.torchEnabled && (
            <View style={styles.sliderBlock}>
              <View style={styles.sliderHead}>
                <Text style={[styles.controlLabel, { color: theme.ink }]}>Flash Strobe Length</Text>
                <Text style={[styles.monoVal, { color: theme.muted }]}>{config.pulseDurationMs}ms</Text>
              </View>
              <TouchSlider
                testID="party-pulse-slider"
                value={config.pulseDurationMs}
                min={35}
                max={130}
                step={5}
                trackColor={trackColor}
                fillColor={accentColor}
                thumbColor={thumbColor}
                onChange={(v) => onUpdateConfig({ pulseDurationMs: Math.round(v) })}
              />
            </View>
          )}

          {config.hapticsEnabled && (
            <View style={styles.sliderBlock}>
              <View style={styles.sliderHead}>
                <Text style={[styles.controlLabel, { color: theme.ink }]}>Haptic Pulse Strength</Text>
                <Text style={[styles.monoVal, { color: theme.muted }]}>{config.hapticStrength}%</Text>
              </View>
              <TouchSlider
                testID="party-haptic-slider"
                value={config.hapticStrength}
                min={25}
                max={100}
                step={5}
                trackColor={trackColor}
                fillColor={accentColor}
                thumbColor={thumbColor}
                onChange={(v) => onUpdateConfig({ hapticStrength: Math.round(v) })}
              />
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minWidth: 0,
  },
  iconBox: {
    width: 36,
    height: 36,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  iconGlowOverlay: {
    borderRadius: 12,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    fontSize: 14.5,
    fontWeight: '700',
  },
  liveDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  subtitle: {
    fontSize: 11.5,
    marginTop: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  dropBtn: {
    width: 32,
    height: 32,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  powerBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  powerText: {
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  dropdown: {
    borderRadius: 15,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  dropdownTopHead: {
    gap: 2,
  },
  sectionEyebrow: {
    fontSize: 10.5,
    fontWeight: '800',
    letterSpacing: 0.7,
  },
  hintText: {
    fontSize: 11.5,
  },
  toggleRow: {
    flexDirection: 'row',
    gap: 6,
  },
  toggleChip: {
    flex: 1,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toggleChipText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  patternBlock: {
    gap: 6,
  },
  patternRow: {
    flexDirection: 'row',
    gap: 6,
  },
  patternChip: {
    flex: 1,
    borderRadius: 999,
    borderWidth: 1,
    paddingVertical: 7,
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  patternChipText: {
    fontSize: 12,
    fontWeight: '700',
  },
  sliderBlock: {
    gap: 3,
  },
  sliderHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  controlLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  monoVal: {
    fontSize: 12,
    fontWeight: '700',
  },
});
