import React from 'react';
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

const PATTERN_OPTIONS: Array<{ id: PartyPattern; label: string; hint: string }> = [
  { id: 'beat', label: 'Beat Sync', hint: 'Crisp strobe locked onto kick transients' },
  { id: 'drop', label: 'Drop Surge', hint: 'Punchy bursts tuned for heavy bass drops' },
  { id: 'pulse', label: 'Pulse', hint: 'Smooth rhythmic glow & pulse for melodies' },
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

  const haloScale = config.enabled
    ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.14] })
    : 1;
  const haloOpacity = config.enabled
    ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [0.16, 0.52] })
    : 0;

  const activeFeatures: string[] = [];
  if (config.torchEnabled && flashAvailable) activeFeatures.push('Flash');
  if (config.hapticsEnabled && hapticsAvailable) activeFeatures.push('Haptic');
  if (config.screenGlowEnabled) activeFeatures.push('Glow');
  const statusSummary = !config.enabled
    ? 'Sync rear camera flash & haptics to every beat'
    : activeFeatures.length > 0
      ? `${activeFeatures.join(' • ')} • ${activePattern.label}`
      : 'Turn on Flash, Haptic, or Glow below';

  return (
    <View
      testID="party-mode-card"
      style={[
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: config.enabled ? accentColor : theme.border,
          borderWidth: config.enabled ? 1.5 : 1,
        },
      ]}
    >
      {/* Header */}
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
          <View style={styles.heroBadgeWrap}>
            {config.enabled && (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.heroHalo,
                  {
                    backgroundColor: accentColor,
                    opacity: haloOpacity,
                    transform: [{ scale: haloScale }],
                  },
                ]}
              />
            )}
            <View
              style={[
                styles.heroBadge,
                {
                  backgroundColor: config.enabled ? accentColor : theme.surfaceMuted,
                  borderColor: config.enabled ? accentColor : theme.borderStrong,
                },
              ]}
            >
              <PartyDiscoIcon
                size={22}
                color={config.enabled ? '#121212' : theme.ink}
                accent={config.enabled ? '#ffffff' : accentColor}
              />
            </View>
          </View>

          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={styles.titleRow}>
              <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>
                Party Mode
              </Text>
              <View
                style={[
                  styles.statusBadge,
                  {
                    backgroundColor: config.enabled
                      ? isAudioLive
                        ? theme.greenBg
                        : theme.surfaceMuted
                      : theme.surfaceMuted,
                    borderColor: config.enabled && isAudioLive ? accentColor : theme.border,
                  },
                ]}
              >
                <Animated.View
                  style={[
                    styles.statusDot,
                    {
                      backgroundColor: config.enabled
                        ? isAudioLive
                          ? accentColor
                          : theme.amber
                        : theme.muted,
                      opacity: config.enabled
                        ? beatAnim.interpolate({ inputRange: [0, 1], outputRange: [0.55, 1] })
                        : 0.7,
                    },
                  ]}
                />
                <Text
                  style={[
                    styles.statusBadgeText,
                    { color: config.enabled ? theme.ink : theme.muted },
                  ]}
                >
                  {config.enabled ? (isAudioLive ? 'BEAT SYNC' : 'STANDBY') : 'READY'}
                </Text>
              </View>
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
                  borderColor: dropdownOpen ? accentColor : theme.borderStrong,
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
                backgroundColor: config.enabled ? accentColor : theme.ink,
                borderColor: config.enabled ? accentColor : theme.ink,
              },
            ]}
            onPress={onToggleParty}
          >
            <Text
              style={[
                styles.powerText,
                { color: config.enabled ? '#121212' : theme.onInk },
              ]}
            >
              {config.enabled ? 'ON' : 'Turn On'}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Collapsible Dropdown Settings Panel when Turned On */}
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
          {/* 3 Feature Tiles */}
          <View style={styles.dropdownTopBar}>
            <Text style={[styles.eyebrow, { color: theme.muted }]}>
              OUTPUT CHANNELS
            </Text>
            <Text style={[styles.hintText, { color: theme.muted }]} numberOfLines={1}>
              {activePattern.hint}
            </Text>
          </View>

          <View style={styles.featureGrid}>
            <Pressable
              testID="party-torch-toggle"
              style={[
                styles.featureTile,
                {
                  backgroundColor: config.torchEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.torchEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ torchEnabled: !config.torchEnabled })}
            >
              <View style={styles.featureTopRow}>
                <FlashlightStrobeIcon
                  size={17}
                  color={config.torchEnabled ? theme.onInk : theme.ink}
                />
                <View
                  style={[
                    styles.miniStateDot,
                    { backgroundColor: config.torchEnabled ? accentColor : theme.muted },
                  ]}
                />
              </View>
              <Text
                style={[
                  styles.featureLabel,
                  { color: config.torchEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                {flashAvailable ? 'Flash Strobe' : 'No Flash'}
              </Text>
              <Text
                style={[
                  styles.featureState,
                  { color: config.torchEnabled ? theme.onInk : theme.muted, opacity: config.torchEnabled ? 0.8 : 1 },
                ]}
              >
                {flashAvailable ? (config.torchEnabled ? 'Active' : 'Muted') : 'Unavailable'}
              </Text>
            </Pressable>

            <Pressable
              testID="party-haptic-toggle"
              style={[
                styles.featureTile,
                {
                  backgroundColor: config.hapticsEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.hapticsEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ hapticsEnabled: !config.hapticsEnabled })}
            >
              <View style={styles.featureTopRow}>
                <HapticPulseIcon
                  size={17}
                  color={config.hapticsEnabled ? theme.onInk : theme.ink}
                />
                <View
                  style={[
                    styles.miniStateDot,
                    { backgroundColor: config.hapticsEnabled ? accentColor : theme.muted },
                  ]}
                />
              </View>
              <Text
                style={[
                  styles.featureLabel,
                  { color: config.hapticsEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                {hapticsAvailable ? 'Haptic Pulse' : 'No Motor'}
              </Text>
              <Text
                style={[
                  styles.featureState,
                  { color: config.hapticsEnabled ? theme.onInk : theme.muted, opacity: config.hapticsEnabled ? 0.8 : 1 },
                ]}
              >
                {hapticsAvailable ? (config.hapticsEnabled ? 'Active' : 'Off') : 'Unavailable'}
              </Text>
            </Pressable>

            <Pressable
              testID="party-glow-toggle"
              style={[
                styles.featureTile,
                {
                  backgroundColor: config.screenGlowEnabled ? theme.ink : theme.inputBg,
                  borderColor: config.screenGlowEnabled ? theme.ink : theme.borderStrong,
                },
              ]}
              onPress={() => onUpdateConfig({ screenGlowEnabled: !config.screenGlowEnabled })}
            >
              <View style={styles.featureTopRow}>
                <StageGlowIcon
                  size={17}
                  color={config.screenGlowEnabled ? theme.onInk : theme.ink}
                />
                <View
                  style={[
                    styles.miniStateDot,
                    { backgroundColor: config.screenGlowEnabled ? accentColor : theme.muted },
                  ]}
                />
              </View>
              <Text
                style={[
                  styles.featureLabel,
                  { color: config.screenGlowEnabled ? theme.onInk : theme.ink },
                ]}
                numberOfLines={1}
              >
                Beat Glow
              </Text>
              <Text
                style={[
                  styles.featureState,
                  { color: config.screenGlowEnabled ? theme.onInk : theme.muted, opacity: config.screenGlowEnabled ? 0.8 : 1 },
                ]}
              >
                {config.screenGlowEnabled ? 'Active' : 'Off'}
              </Text>
            </Pressable>
          </View>

          {/* Strobe Pattern */}
          <View style={styles.patternSection}>
            <Text style={[styles.eyebrow, { color: theme.muted }]}>STROBE RESPONSE MODE</Text>
            <View style={styles.patternRow}>
              {PATTERN_OPTIONS.map((opt) => {
                const selected = config.pattern === opt.id;
                const iconColor = selected ? '#121212' : theme.ink;
                return (
                  <Pressable
                    key={opt.id}
                    testID={`party-pattern-${opt.id}`}
                    style={[
                      styles.patternBtn,
                      {
                        backgroundColor: selected ? accentColor : theme.inputBg,
                        borderColor: selected ? accentColor : theme.borderStrong,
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

          {/* Tuning Slider Modules */}
          <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
            <View style={styles.sliderHead}>
              <View style={styles.sliderTitleWrap}>
                <BeatWaveIcon size={15} color={accentColor} />
                <Text style={[styles.controlLabel, { color: theme.ink }]}>Beat Sensitivity</Text>
              </View>
              <View style={[styles.valBadge, { backgroundColor: theme.surfaceMuted, borderColor: theme.border }]}>
                <Text style={[styles.monoVal, { color: theme.ink }]}>{config.sensitivity}%</Text>
              </View>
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
            <View style={styles.rangeLabels}>
              <Text style={[styles.rangeText, { color: theme.muted }]}>Heavy Kicks</Text>
              <Text style={[styles.rangeText, { color: theme.muted }]}>All Transients</Text>
            </View>
          </View>

          {config.torchEnabled && (
            <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
              <View style={styles.sliderHead}>
                <View style={styles.sliderTitleWrap}>
                  <FlashlightStrobeIcon size={15} color={accentColor} />
                  <Text style={[styles.controlLabel, { color: theme.ink }]}>Flash Strobe Length</Text>
                </View>
                <View style={[styles.valBadge, { backgroundColor: theme.surfaceMuted, borderColor: theme.border }]}>
                  <Text style={[styles.monoVal, { color: theme.ink }]}>{config.pulseDurationMs}ms</Text>
                </View>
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
              <View style={styles.rangeLabels}>
                <Text style={[styles.rangeText, { color: theme.muted }]}>Snappy 35ms</Text>
                <Text style={[styles.rangeText, { color: theme.muted }]}>Bright 130ms</Text>
              </View>
            </View>
          )}

          {config.hapticsEnabled && (
            <View style={[styles.sliderCard, { backgroundColor: theme.inputBg, borderColor: theme.border }]}>
              <View style={styles.sliderHead}>
                <View style={styles.sliderTitleWrap}>
                  <HapticPulseIcon size={15} color={accentColor} />
                  <Text style={[styles.controlLabel, { color: theme.ink }]}>Haptic Pulse Strength</Text>
                </View>
                <View style={[styles.valBadge, { backgroundColor: theme.surfaceMuted, borderColor: theme.border }]}>
                  <Text style={[styles.monoVal, { color: theme.ink }]}>{config.hapticStrength}%</Text>
                </View>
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
              <View style={styles.rangeLabels}>
                <Text style={[styles.rangeText, { color: theme.muted }]}>Subtle 25%</Text>
                <Text style={[styles.rangeText, { color: theme.muted }]}>Full Bass 100%</Text>
              </View>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 22,
    paddingHorizontal: 15,
    paddingVertical: 14,
    gap: 12,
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
    gap: 11,
    minWidth: 0,
  },
  heroBadgeWrap: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroHalo: {
    position: 'absolute',
    width: 44,
    height: 44,
    borderRadius: 15,
  },
  heroBadge: {
    width: 44,
    height: 44,
    borderRadius: 15,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  title: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusBadgeText: {
    fontSize: 9.5,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  subtitle: {
    fontSize: 11.5,
    marginTop: 2,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  dropBtn: {
    width: 34,
    height: 34,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  powerBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  powerText: {
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  dropdown: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 12,
    gap: 11,
  },
  dropdownTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.7,
  },
  hintText: {
    fontSize: 11,
    flexShrink: 1,
    textAlign: 'right',
  },
  featureGrid: {
    flexDirection: 'row',
    gap: 7,
  },
  featureTile: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 9,
    gap: 4,
  },
  featureTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  miniStateDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  featureLabel: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  featureState: {
    fontSize: 10,
    fontWeight: '600',
  },
  patternSection: {
    gap: 6,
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
    paddingVertical: 8,
    paddingHorizontal: 8,
  },
  patternBtnText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  sliderCard: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 9,
    gap: 3,
  },
  sliderHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  sliderTitleWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  controlLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  valBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  monoVal: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  rangeLabels: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 1,
  },
  rangeText: {
    fontSize: 10,
  },
});
