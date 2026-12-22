import React, { useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  PartyCapabilities,
  PartyConfig,
  PartyPattern,
  ThemePalette,
} from '../types/jam';
import {
  BeatWaveIcon,
  BoltIcon,
  ChevronDownIcon,
  FlashlightStrobeIcon,
  HapticPulseIcon,
  PartyDiscoIcon,
  StageGlowIcon,
} from './Icons';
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

const PATTERN_OPTIONS: Array<{ id: PartyPattern; label: string }> = [
  { id: 'beat', label: 'Beat' },
  { id: 'drop', label: 'Drop' },
  { id: 'pulse', label: 'Pulse' },
];

interface PartyToggleSwitchProps {
  testID?: string;
  value: boolean;
  onPress: () => void;
  isDark: boolean;
  disabled?: boolean;
}

function PartyToggleSwitch({ testID, value, onPress, isDark, disabled }: PartyToggleSwitchProps) {
  const anim = useRef(new Animated.Value(value ? 1 : 0)).current;

  useEffect(() => {
    Animated.timing(anim, {
      toValue: value ? 1 : 0,
      duration: 160,
      useNativeDriver: true,
    }).start();
  }, [value, anim]);

  const thumbTranslateX = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [3, 33],
  });

  // Strict Black & White switch contrast for both Light and Dark themes
  const onTrack = isDark ? '#FFFFFF' : '#121212';
  const onText = isDark ? '#111111' : '#FFFFFF';
  const onThumb = isDark ? '#111111' : '#FFFFFF';
  const offTrack = isDark ? '#3F3F46' : '#A1A1AA';
  const offText = '#FFFFFF';
  const offThumb = '#FFFFFF';

  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      onPress={onPress}
      style={[
        styles.switchTrack,
        {
          backgroundColor: value ? onTrack : offTrack,
          borderColor: value ? (isDark ? '#E4E4E7' : '#121212') : 'transparent',
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.switchLabel,
          { color: value ? onText : offText },
          value ? styles.switchLabelOn : styles.switchLabelOff,
        ]}
      >
        {value ? 'On' : 'Off'}
      </Text>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.switchThumb,
          {
            backgroundColor: value ? onThumb : offThumb,
            transform: [{ translateX: thumbTranslateX }],
          },
        ]}
      />
    </Pressable>
  );
}

export function PartyModeCard({
  config,
  capabilities,
  dropdownOpen,
  onToggleDropdown,
  onToggleParty,
  onUpdateConfig,
  beatAnim,
  theme,
  trackColor,
}: PartyModeCardProps) {
  const flashAvailable = capabilities.hasFlash !== false;
  const hapticsAvailable = capabilities.hasHaptics !== false;
  const isDark = theme.isDark;

  // Monochrome Black & White tokens across both Light and Dark themes
  const monoPrimary = isDark ? '#FFFFFF' : '#121212';
  const monoOnPrimary = isDark ? '#111111' : '#FFFFFF';
  const monoSoft = isDark ? 'rgba(255,255,255,0.10)' : 'rgba(18,18,18,0.07)';
  const monoBorder = isDark ? 'rgba(255,255,255,0.26)' : 'rgba(18,18,18,0.22)';

  const haloScale = config.enabled
    ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.12] })
    : 1;
  const haloOpacity = config.enabled
    ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [0.14, 0.36] })
    : 0;

  return (
    <View
      testID="party-mode-card"
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: config.enabled ? monoPrimary : theme.border,
          borderWidth: config.enabled ? 1.4 : 1,
        },
      ]}
    >
      {/* Clean Monochrome Header */}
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
          <View style={styles.logoWrap}>
            {config.enabled && (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.logoHalo,
                  {
                    backgroundColor: monoPrimary,
                    opacity: haloOpacity,
                    transform: [{ scale: haloScale }],
                  },
                ]}
              />
            )}
            <View
              style={[
                styles.logoBadge,
                {
                  backgroundColor: config.enabled ? monoPrimary : monoSoft,
                  borderColor: config.enabled ? monoPrimary : monoBorder,
                },
              ]}
            >
              <PartyDiscoIcon
                size={21}
                color={config.enabled ? monoOnPrimary : monoPrimary}
                accent={config.enabled ? monoOnPrimary : monoPrimary}
              />
            </View>
          </View>

          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
              Party Mode
            </Text>
            <Text style={[styles.subtitle, { color: theme.muted }]} numberOfLines={1}>
              Flash strobe &amp; haptic beat sync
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
                  backgroundColor: theme.surfaceMuted,
                  borderColor: dropdownOpen ? monoPrimary : theme.borderStrong,
                },
              ]}
              onPress={onToggleDropdown}
            >
              <ChevronDownIcon size={14} color={theme.ink} up={dropdownOpen} />
            </Pressable>
          )}
          <PartyToggleSwitch
            testID="party-mode-toggle"
            value={config.enabled}
            onPress={onToggleParty}
            isDark={isDark}
          />
        </View>
      </View>

      {/* Monochrome Settings Dropdown when ON */}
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
          {/* Toggle Rows */}
          <View style={[styles.rowCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <View style={styles.toggleItemRow}>
              <View style={styles.toggleLeft}>
                <View style={[styles.miniIconBox, { backgroundColor: monoSoft }]}>
                  <FlashlightStrobeIcon size={16} color={monoPrimary} />
                </View>
                <Text style={[styles.controlLabel, { color: theme.ink }]}>
                  {flashAvailable ? 'Flashlight Strobe' : 'No Camera Flash'}
                </Text>
              </View>
              <PartyToggleSwitch
                testID="party-torch-toggle"
                value={config.torchEnabled}
                onPress={() => onUpdateConfig({ torchEnabled: !config.torchEnabled })}
                isDark={isDark}
                disabled={!flashAvailable}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: theme.border }]} />

            <View style={styles.toggleItemRow}>
              <View style={styles.toggleLeft}>
                <View style={[styles.miniIconBox, { backgroundColor: monoSoft }]}>
                  <HapticPulseIcon size={16} color={monoPrimary} />
                </View>
                <Text style={[styles.controlLabel, { color: theme.ink }]}>
                  {hapticsAvailable ? 'Haptic Pulse' : 'No Haptic Motor'}
                </Text>
              </View>
              <PartyToggleSwitch
                testID="party-haptic-toggle"
                value={config.hapticsEnabled}
                onPress={() => onUpdateConfig({ hapticsEnabled: !config.hapticsEnabled })}
                isDark={isDark}
                disabled={!hapticsAvailable}
              />
            </View>
          </View>

          {/* Pattern Selector Pills */}
          <View style={styles.patternRow}>
            {PATTERN_OPTIONS.map((opt) => {
              const selected = config.pattern === opt.id;
              const iconColor = selected ? monoOnPrimary : theme.ink;
              return (
                <Pressable
                  key={opt.id}
                  testID={`party-pattern-${opt.id}`}
                  style={[
                    styles.patternBtn,
                    {
                      backgroundColor: selected ? monoPrimary : theme.inputBg,
                      borderColor: selected ? monoPrimary : theme.borderStrong,
                    },
                  ]}
                  onPress={() => onUpdateConfig({ pattern: opt.id })}
                >
                  {opt.id === 'beat' ? (
                    <BeatWaveIcon size={14} color={iconColor} />
                  ) : opt.id === 'drop' ? (
                    <BoltIcon size={14} color={iconColor} />
                  ) : (
                    <StageGlowIcon size={14} color={iconColor} />
                  )}
                  <Text
                    style={[
                      styles.patternBtnText,
                      { color: selected ? monoOnPrimary : theme.ink },
                    ]}
                    numberOfLines={1}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Monochrome Sliders */}
          <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <View style={styles.sliderHead}>
              <View style={styles.sliderLeft}>
                <BeatWaveIcon size={14} color={monoPrimary} />
                <Text style={[styles.sliderLabel, { color: theme.ink }]}>Sensitivity</Text>
              </View>
              <Text style={[styles.valText, { color: monoPrimary }]}>{config.sensitivity}%</Text>
            </View>
            <TouchSlider
              testID="party-sensitivity-slider"
              value={config.sensitivity}
              min={20}
              max={100}
              step={5}
              trackColor={trackColor}
              fillColor={monoPrimary}
              thumbColor={monoPrimary}
              onChange={(v) => onUpdateConfig({ sensitivity: Math.round(v) })}
            />
          </View>

          {config.torchEnabled && (
            <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
              <View style={styles.sliderHead}>
                <View style={styles.sliderLeft}>
                  <FlashlightStrobeIcon size={14} color={monoPrimary} />
                  <Text style={[styles.sliderLabel, { color: theme.ink }]}>Flash Speed</Text>
                </View>
                <Text style={[styles.valText, { color: monoPrimary }]}>{config.pulseDurationMs}ms</Text>
              </View>
              <TouchSlider
                testID="party-pulse-slider"
                value={config.pulseDurationMs}
                min={35}
                max={130}
                step={5}
                trackColor={trackColor}
                fillColor={monoPrimary}
                thumbColor={monoPrimary}
                onChange={(v) => onUpdateConfig({ pulseDurationMs: Math.round(v) })}
              />
            </View>
          )}

          {config.hapticsEnabled && (
            <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
              <View style={styles.sliderHead}>
                <View style={styles.sliderLeft}>
                  <HapticPulseIcon size={14} color={monoPrimary} />
                  <Text style={[styles.sliderLabel, { color: theme.ink }]}>Haptic Strength</Text>
                </View>
                <Text style={[styles.valText, { color: monoPrimary }]}>{config.hapticStrength}%</Text>
              </View>
              <TouchSlider
                testID="party-haptic-slider"
                value={config.hapticStrength}
                min={25}
                max={100}
                step={5}
                trackColor={trackColor}
                fillColor={monoPrimary}
                thumbColor={monoPrimary}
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
    paddingVertical: 11,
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
  logoWrap: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoHalo: {
    position: 'absolute',
    width: 38,
    height: 38,
    borderRadius: 12,
  },
  logoBadge: {
    width: 38,
    height: 38,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 11.5,
    marginTop: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 0,
  },
  dropBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  switchTrack: {
    width: 60,
    height: 30,
    borderRadius: 15,
    borderWidth: 1,
    justifyContent: 'center',
    position: 'relative',
  },
  switchThumb: {
    position: 'absolute',
    left: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  switchLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  switchLabelOn: {
    alignSelf: 'flex-start',
    marginLeft: 10,
  },
  switchLabelOff: {
    alignSelf: 'flex-end',
    marginRight: 10,
  },
  dropdown: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 10,
    gap: 9,
  },
  rowCard: {
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  toggleItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 5,
    gap: 8,
  },
  toggleLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  miniIconBox: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    height: 1,
    marginVertical: 2,
  },
  controlLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  patternRow: {
    flexDirection: 'row',
    gap: 6,
  },
  patternBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    borderRadius: 999,
    borderWidth: 1,
    paddingVertical: 7,
    paddingHorizontal: 8,
  },
  patternBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  sliderCard: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  sliderHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  sliderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sliderLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  valText: {
    fontSize: 12,
    fontWeight: '800',
  },
});
