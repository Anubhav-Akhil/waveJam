import React, { useEffect, useRef } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';

interface PlayingBarsProps {
  active: boolean;
  color: string;
  size?: number;
}

export function PlayingBars({ active, color, size = 16 }: PlayingBarsProps) {
  const bar1 = useRef(new Animated.Value(0.35)).current;
  const bar2 = useRef(new Animated.Value(0.7)).current;
  const bar3 = useRef(new Animated.Value(0.45)).current;

  useEffect(() => {
    if (!active) {
      bar1.stopAnimation();
      bar2.stopAnimation();
      bar3.stopAnimation();
      bar1.setValue(0.35);
      bar2.setValue(0.55);
      bar3.setValue(0.35);
      return;
    }

    const mkLoop = (val: Animated.Value, lo: number, hi: number, dur: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.timing(val, {
            toValue: hi,
            duration: dur,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(val, {
            toValue: lo,
            duration: dur + 40,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ]),
      );

    const a1 = mkLoop(bar1, 0.25, 0.95, 290);
    const a2 = mkLoop(bar2, 0.3, 1.0, 230);
    const a3 = mkLoop(bar3, 0.22, 0.9, 330);
    a1.start();
    a2.start();
    a3.start();

    return () => {
      a1.stop();
      a2.stop();
      a3.stop();
    };
  }, [active, bar1, bar2, bar3]);

  const barWidth = Math.max(2.5, Math.round(size * 0.2));

  return (
    <View testID="playing-bars-indicator" style={[styles.wrap, { width: size, height: size }]}>
      <Animated.View
        style={[
          styles.bar,
          { width: barWidth, height: size, backgroundColor: color, transform: [{ scaleY: bar1 }] },
        ]}
      />
      <Animated.View
        style={[
          styles.bar,
          { width: barWidth, height: size, backgroundColor: color, transform: [{ scaleY: bar2 }] },
        ]}
      />
      <Animated.View
        style={[
          styles.bar,
          { width: barWidth, height: size, backgroundColor: color, transform: [{ scaleY: bar3 }] },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  bar: {
    borderRadius: 2,
  },
});
