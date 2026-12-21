import React from 'react';
import Svg, { Circle, Line, Path, Polygon, Rect } from 'react-native-svg';

interface IconProps {
  size?: number;
  color?: string;
}

export function PrismLogoIcon({ size = 24, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Path d="M12 2L21 19H15.5L12 12L8.5 19H3L12 2Z" />
      <Circle cx="12" cy="18.5" r="2" />
    </Svg>
  );
}

export function BackIcon({ size = 20, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M15 18l-6-6 6-6" />
    </Svg>
  );
}

export function QrIcon({ size = 18, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
      <Rect x="3" y="3" width="7" height="7" rx="1" />
      <Rect x="14" y="3" width="7" height="7" rx="1" />
      <Rect x="3" y="14" width="7" height="7" rx="1" />
      <Path d="M14 14h3v3h-3zM19 19h2v2h-2zM14 20h2v1h-2zM19 14h2v3h-2z" />
    </Svg>
  );
}

export function SpeakerIcon({ size = 19, color = '#121212', muted = false }: IconProps & { muted?: boolean }) {
  if (muted) {
    return (
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <Polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill={color} />
        <Line x1="23" y1="9" x2="17" y2="15" />
        <Line x1="17" y1="9" x2="23" y2="15" />
      </Svg>
    );
  }
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Path d="M11 5L6 9H2v6h4l5 4V5zm6.5 7c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z" />
    </Svg>
  );
}

export function PhoneAudioIcon({ size = 22, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Rect x="6" y="2" width="12" height="20" rx="2.5" />
      <Line x1="11" y1="18" x2="13" y2="18" />
    </Svg>
  );
}

export function MicIcon({ size = 22, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Rect x="9" y="2" width="6" height="11" rx="3" />
      <Path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <Line x1="12" y1="19" x2="12" y2="23" />
      <Line x1="8" y1="23" x2="16" y2="23" />
    </Svg>
  );
}

export function MusicNoteIcon({ size = 22, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M9 18V5l12-2v13" />
      <Circle cx="6" cy="18" r="3" />
      <Circle cx="18" cy="16" r="3" />
    </Svg>
  );
}

export function FolderMusicIcon({ size = 20, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
      <Circle cx="11" cy="14" r="2" />
      <Path d="M13 14V10l3-1" />
    </Svg>
  );
}

export function ShuffleIcon({ size = 18, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M16 3h5v5" />
      <Path d="M4 20L21 3" />
      <Path d="M21 16v5h-5" />
      <Path d="M15 15l6 6" />
      <Path d="M4 4l5 5" />
    </Svg>
  );
}

export function RepeatIcon({ size = 18, color = '#121212', one = false }: IconProps & { one?: boolean }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M17 1l4 4-4 4" />
      <Path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <Path d="M7 23l-4-4 4-4" />
      <Path d="M21 13v2a4 4 0 0 1-4 4H3" />
      {one && <Path d="M11 10l1.5-1v6" />}
    </Svg>
  );
}

export function SkipPrevIcon({ size = 19, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Polygon points="19 20 9 12 19 4 19 20" />
      <Rect x="5" y="4" width="2.5" height="16" rx="1" />
    </Svg>
  );
}

export function SkipNextIcon({ size = 19, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Polygon points="5 4 15 12 5 20 5 4" />
      <Rect x="16.5" y="4" width="2.5" height="16" rx="1" />
    </Svg>
  );
}

export function PlayIcon({ size = 18, color = '#ffffff' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Polygon points="6 4 20 12 6 20 6 4" />
    </Svg>
  );
}

export function PauseIcon({ size = 18, color = '#ffffff' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Rect x="6" y="4" width="4" height="16" rx="1" />
      <Rect x="14" y="4" width="4" height="16" rx="1" />
    </Svg>
  );
}

export function DownloadIcon({ size = 18, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <Path d="M7 10l5 5 5-5" />
      <Line x1="12" y1="15" x2="12" y2="3" />
    </Svg>
  );
}

export function UpdateArrowIcon({ size = 15, color = '#ffffff' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <Circle cx="12" cy="12" r="9" />
      <Path d="M12 16V8" />
      <Path d="M8.5 11.5L12 8l3.5 3.5" />
    </Svg>
  );
}

export function SunIcon({ size = 15, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Circle cx="12" cy="12" r="4" />
      <Line x1="12" y1="2" x2="12" y2="4.5" />
      <Line x1="12" y1="19.5" x2="12" y2="22" />
      <Line x1="4.93" y1="4.93" x2="6.7" y2="6.7" />
      <Line x1="17.3" y1="17.3" x2="19.07" y2="19.07" />
      <Line x1="2" y1="12" x2="4.5" y2="12" />
      <Line x1="19.5" y1="12" x2="22" y2="12" />
      <Line x1="4.93" y1="19.07" x2="6.7" y2="17.3" />
      <Line x1="17.3" y1="6.7" x2="19.07" y2="4.93" />
    </Svg>
  );
}

export function MoonIcon({ size = 15, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </Svg>
  );
}

export function BoltIcon({ size = 17, color = '#121212' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <Path d="M13 2L4.5 13.5H11.5L10.5 22L19.5 10.5H12.5L13 2Z" />
    </Svg>
  );
}

export function ChevronDownIcon({ size = 15, color = '#121212', up = false }: IconProps & { up?: boolean }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <Path d={up ? 'M18 15l-6-6-6 6' : 'M6 9l6 6 6-6'} />
    </Svg>
  );
}
