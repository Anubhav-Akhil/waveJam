import React, { useEffect, useRef, useState } from 'react';
import { PanResponder, StyleSheet, View } from 'react-native';

interface TouchSliderProps {
  testID?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (val: number) => void;
  onChangeComplete?: (val: number) => void;
  trackColor?: string;
  fillColor?: string;
  thumbColor?: string;
}

export function TouchSlider({
  testID,
  value,
  min,
  max,
  step = 1,
  onChange,
  onChangeComplete,
  trackColor = 'rgba(17,17,17,0.12)',
  fillColor = '#121212',
  thumbColor = '#121212',
}: TouchSliderProps) {
  const [width, setWidth] = useState(200);
  const [dragging, setDragging] = useState(false);
  const [dragValue, setDragValue] = useState(value);

  const widthRef = useRef(200);
  const trackLeftPageXRef = useRef(0);
  const lastEmittedRef = useRef(value);
  const lastEmitAtRef = useRef(0);
  const latestValRef = useRef(value);
  const propsRef = useRef({ min, max, step, onChange, onChangeComplete });
  propsRef.current = { min, max, step, onChange, onChangeComplete };

  useEffect(() => {
    if (!dragging) {
      setDragValue(value);
      latestValRef.current = value;
      lastEmittedRef.current = value;
    }
  }, [value, dragging]);

  const computeFromPageX = (pageX: number, fallbackLocX?: number) => {
    const p = propsRef.current;
    const w = Math.max(1, widthRef.current);
    const leftX =
      fallbackLocX !== undefined && trackLeftPageXRef.current === 0
        ? pageX - fallbackLocX
        : trackLeftPageXRef.current;
    const relX = pageX - leftX;
    const ratio = Math.max(0, Math.min(1, relX / w));
    const raw = p.min + ratio * (p.max - p.min);
    const stepped = p.step > 0 ? Math.round(raw / p.step) * p.step : raw;
    return Number(Math.max(p.min, Math.min(p.max, stepped)).toFixed(4));
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: (evt) => {
        trackLeftPageXRef.current = evt.nativeEvent.pageX - evt.nativeEvent.locationX;
        const nextVal = computeFromPageX(evt.nativeEvent.pageX, evt.nativeEvent.locationX);
        setDragging(true);
        setDragValue(nextVal);
        latestValRef.current = nextVal;
        lastEmittedRef.current = nextVal;
        lastEmitAtRef.current = Date.now();
        propsRef.current.onChange(nextVal);
      },
      onPanResponderMove: (evt) => {
        const nextVal = computeFromPageX(evt.nativeEvent.pageX);
        setDragValue(nextVal);
        latestValRef.current = nextVal;
        const now = Date.now();
        if (nextVal !== lastEmittedRef.current && now - lastEmitAtRef.current >= 24) {
          lastEmittedRef.current = nextVal;
          lastEmitAtRef.current = now;
          propsRef.current.onChange(nextVal);
        }
      },
      onPanResponderRelease: () => {
        const finalVal = latestValRef.current;
        setDragging(false);
        if (finalVal !== lastEmittedRef.current) {
          lastEmittedRef.current = finalVal;
          propsRef.current.onChange(finalVal);
        }
        propsRef.current.onChangeComplete?.(finalVal);
      },
      onPanResponderTerminate: () => {
        const finalVal = latestValRef.current;
        setDragging(false);
        if (finalVal !== lastEmittedRef.current) {
          lastEmittedRef.current = finalVal;
          propsRef.current.onChange(finalVal);
        }
        propsRef.current.onChangeComplete?.(finalVal);
      },
    })
  ).current;

  const displayed = dragging ? dragValue : value;
  const pct = Math.max(0, Math.min(1, (displayed - min) / Math.max(0.0001, max - min)));
  const thumbLeft = Math.max(0, pct * Math.max(0, width - 22));

  return (
    <View
      testID={testID}
      style={styles.hitArea}
      hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        if (w > 0) {
          widthRef.current = w;
          setWidth(w);
        }
      }}
      {...panResponder.panHandlers}
    >
      <View pointerEvents="none" style={[styles.track, { backgroundColor: trackColor }]}>
        <View style={[styles.fill, { width: `${pct * 100}%`, backgroundColor: fillColor }]} />
      </View>
      <View
        pointerEvents="none"
        style={[
          styles.thumb,
          { left: thumbLeft, backgroundColor: thumbColor },
          dragging && styles.thumbActive,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hitArea: {
    height: 36,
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
    width: 22,
    height: 22,
    borderRadius: 11,
    top: 7,
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  thumbActive: {
    transform: [{ scale: 1.15 }],
    elevation: 4,
  },
});
