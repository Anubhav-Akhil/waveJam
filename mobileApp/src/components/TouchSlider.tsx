import React, { useRef, useState } from 'react';
import { PanResponder, StyleSheet, View } from 'react-native';

interface TouchSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (val: number) => void;
  trackColor?: string;
  fillColor?: string;
  thumbColor?: string;
}

export function TouchSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  trackColor = 'rgba(17,17,17,0.12)',
  fillColor = '#121212',
  thumbColor = '#121212',
}: TouchSliderProps) {
  const [width, setWidth] = useState(200);
  const widthRef = useRef(200);

  const clampAndStep = (ratio: number) => {
    const r = Math.max(0, Math.min(1, ratio));
    const raw = min + r * (max - min);
    const stepped = step > 0 ? Math.round(raw / step) * step : raw;
    return Number(Math.max(min, Math.min(max, stepped)).toFixed(4));
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (evt) => {
        onChange(clampAndStep(evt.nativeEvent.locationX / Math.max(1, widthRef.current)));
      },
      onPanResponderMove: (evt) => {
        onChange(clampAndStep(evt.nativeEvent.locationX / Math.max(1, widthRef.current)));
      },
    })
  ).current;

  const pct = Math.max(0, Math.min(1, (value - min) / Math.max(0.0001, max - min)));
  const thumbLeft = Math.max(0, pct * Math.max(0, width - 20));

  return (
    <View
      style={styles.hitArea}
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        widthRef.current = w;
        setWidth(w);
      }}
      {...panResponder.panHandlers}
    >
      <View style={[styles.track, { backgroundColor: trackColor }]}>
        <View style={[styles.fill, { width: `${pct * 100}%`, backgroundColor: fillColor }]} />
      </View>
      <View style={[styles.thumb, { left: thumbLeft, backgroundColor: thumbColor }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  hitArea: {
    height: 30,
    justifyContent: 'center',
    position: 'relative',
  },
  track: {
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: 999,
  },
  thumb: {
    position: 'absolute',
    width: 20,
    height: 20,
    borderRadius: 10,
    top: 5,
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
});
