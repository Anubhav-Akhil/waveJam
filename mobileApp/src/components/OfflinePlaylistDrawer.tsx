import React, { useMemo, useRef, useState } from 'react';
import {
  Animated,
  Image,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { OfflineFileItem, ThemePalette } from '../types/jam';
import { FolderMusicIcon, MusicNoteIcon } from './Icons';
import { PlayingBars } from './PlayingBars';

interface OfflinePlaylistDrawerProps {
  visible: boolean;
  playlist: OfflineFileItem[];
  currentIdx: number;
  isPlaying: boolean;
  currentDurationSec?: number;
  theme: ThemePalette;
  accentColor: string;
  onClose: () => void;
  onSelectTrack: (idx: number) => void;
  onQueueNext: (idx: number) => void;
  onRemoveTrack: (idx: number) => void;
  onPickFolder: () => void;
  onPickFiles: () => void;
}

function fmtDur(sec?: number): string {
  if (!Number.isFinite(sec as number) || !sec || sec <= 0) return '--:--';
  const total = Math.floor(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

interface PlaylistTrackRowProps {
  item: OfflineFileItem;
  origIdx: number;
  isCurrent: boolean;
  isUpNext: boolean;
  isPlaying: boolean;
  durationSec?: number;
  theme: ThemePalette;
  accentColor: string;
  onSelect: (idx: number) => void;
  onQueueNext: (idx: number) => void;
  onRemove: (idx: number) => void;
}

function PlaylistTrackRow({
  item,
  origIdx,
  isCurrent,
  isUpNext,
  isPlaying,
  durationSec,
  theme,
  accentColor,
  onSelect,
  onQueueNext,
  onRemove,
}: PlaylistTrackRowProps) {
  const swipeX = useRef(new Animated.Value(0)).current;
  const actionRef = useRef({ origIdx, isCurrent, isUpNext, onQueueNext });
  actionRef.current = { origIdx, isCurrent, isUpNext, onQueueNext };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, g) =>
        !actionRef.current.isCurrent && Math.abs(g.dx) > 10 && g.dx > Math.abs(g.dy) * 1.4,
      onPanResponderMove: (_, g) => {
        if (actionRef.current.isCurrent) return;
        const clamped = Math.max(0, Math.min(96, g.dx));
        swipeX.setValue(clamped);
      },
      onPanResponderRelease: (_, g) => {
        if (!actionRef.current.isCurrent && g.dx >= 52) {
          actionRef.current.onQueueNext(actionRef.current.origIdx);
        }
        Animated.spring(swipeX, {
          toValue: 0,
          useNativeDriver: true,
          damping: 16,
          stiffness: 260,
        }).start();
      },
      onPanResponderTerminate: () => {
        Animated.spring(swipeX, {
          toValue: 0,
          useNativeDriver: true,
          damping: 16,
          stiffness: 260,
        }).start();
      },
    }),
  ).current;

  const durLabel = fmtDur(durationSec);

  return (
    <View style={styles.rowOuter}>
      {!isCurrent && (
        <View style={[styles.swipeRevealBg, { backgroundColor: theme.isDark ? 'rgba(102,144,255,0.22)' : '#e7eeff' }]}>
          <Text style={[styles.swipeRevealText, { color: accentColor }]}>⏭ Play Next</Text>
        </View>
      )}
      <Animated.View
        testID={`playlist-row-gesture-${origIdx}`}
        {...panResponder.panHandlers}
        style={[
          styles.rowCard,
          {
            backgroundColor: isCurrent ? (theme.isDark ? '#151925' : '#efeee8') : theme.inputBg,
            borderColor: isCurrent ? accentColor : theme.border,
            transform: [{ translateX: swipeX }],
          },
        ]}
      >
        <Pressable style={styles.rowMainPress} onPress={() => onSelect(origIdx)}>
          <View
            style={[
              styles.indexBadge,
              { backgroundColor: isCurrent ? accentColor : theme.surfaceMuted },
            ]}
          >
            {item.artworkUri ? (
              <Image
                source={{ uri: item.artworkUri }}
                style={styles.rowArtwork}
                resizeMode="cover"
              />
            ) : null}
            {isCurrent ? (
              <View style={item.artworkUri ? styles.artworkPlayingOverlay : undefined}>
                <PlayingBars
                  active={isPlaying}
                  color={item.artworkUri ? '#ffffff' : theme.isDark ? '#0a0b0e' : '#ffffff'}
                  size={14}
                />
              </View>
            ) : !item.artworkUri ? (
              <Text style={[styles.indexText, { color: theme.muted }]}>{origIdx + 1}</Text>
            ) : null}
          </View>

          <View style={styles.rowInfo}>
            <Text
              style={[
                styles.trackName,
                { color: isCurrent ? accentColor : theme.ink },
              ]}
              numberOfLines={1}
            >
              {item.title || item.name}
            </Text>
            <Text style={[styles.trackSub, { color: theme.muted }]} numberOfLines={1}>
              {isCurrent
                ? item.artist
                  ? `${isPlaying ? 'Playing now' : 'Paused'} • ${item.artist}`
                  : isPlaying
                    ? 'Playing now'
                    : 'Paused'
                : item.artist
                  ? `${item.artist}${item.album ? ` • ${item.album}` : ''}`
                  : isUpNext
                    ? 'Up next in queue'
                    : 'Swipe right for Up Next'}
            </Text>
          </View>

          <Text style={[styles.durText, { color: theme.muted }]}>{durLabel}</Text>
        </Pressable>

        {!isCurrent && !isUpNext && (
          <Pressable
            testID={`queue-next-btn-${origIdx}`}
            style={[styles.nextBtn, { backgroundColor: theme.surfaceMuted, borderColor: theme.borderStrong }]}
            onPress={() => onQueueNext(origIdx)}
            accessibilityLabel={`Queue ${item.name} next`}
          >
            <Text style={[styles.nextBtnText, { color: theme.ink }]}>Next</Text>
          </Pressable>
        )}

        <Pressable
          testID={`remove-track-btn-${origIdx}`}
          style={[styles.removeBtn, { backgroundColor: theme.surfaceMuted }]}
          onPress={() => onRemove(origIdx)}
          accessibilityLabel={`Remove ${item.name}`}
        >
          <Text style={[styles.removeBtnText, { color: theme.muted }]}>✕</Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}

export function OfflinePlaylistDrawer({
  visible,
  playlist,
  currentIdx,
  isPlaying,
  currentDurationSec,
  theme,
  accentColor,
  onClose,
  onSelectTrack,
  onQueueNext,
  onRemoveTrack,
  onPickFolder,
  onPickFiles,
}: OfflinePlaylistDrawerProps) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const mapped = playlist.map((item, idx) => ({ item, origIdx: idx }));
    if (!q) return mapped;
    return mapped.filter((entry) => {
      const it = entry.item;
      return (
        it.name.toLowerCase().includes(q) ||
        Boolean(it.title && it.title.toLowerCase().includes(q)) ||
        Boolean(it.artist && it.artist.toLowerCase().includes(q)) ||
        Boolean(it.album && it.album.toLowerCase().includes(q))
      );
    });
  }, [playlist, query]);

  const totalKnownDuration = useMemo(() => {
    let total = 0;
    for (let i = 0; i < playlist.length; i++) {
      const d = i === currentIdx && currentDurationSec && currentDurationSec > 0
        ? currentDurationSec
        : playlist[i].durationSec;
      if (d && d > 0) total += d;
    }
    return total;
  }, [playlist, currentIdx, currentDurationSec]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={[styles.overlay, { backgroundColor: theme.isDark ? 'rgba(0,0,0,0.78)' : 'rgba(0,0,0,0.48)' }]}>
        <Pressable style={styles.backdrop} onPress={onClose} />
        <View
          testID="offline-playlist-drawer"
          style={[
            styles.sheet,
            {
              backgroundColor: theme.surface,
              borderColor: theme.borderStrong,
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: theme.borderStrong }]} />

          <View style={styles.headRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.title, { color: theme.ink }]}>Offline Playlist &amp; Queue</Text>
              <Text style={[styles.subText, { color: theme.muted }]} numberOfLines={1}>
                {playlist.length} {playlist.length === 1 ? 'song' : 'songs'}
                {totalKnownDuration > 0 ? ` • ${fmtDur(totalKnownDuration)} total` : ''}
                {' • Swipe right to queue'}
              </Text>
            </View>
            <Pressable
              testID="close-playlist-drawer"
              style={[styles.closeBtn, { backgroundColor: theme.surfaceMuted, borderColor: theme.borderStrong }]}
              onPress={onClose}
            >
              <Text style={{ color: theme.ink, fontWeight: '700' }}>✕</Text>
            </Pressable>
          </View>

          <View style={styles.searchRow}>
            <TextInput
              testID="playlist-search-input"
              style={[
                styles.searchInput,
                {
                  backgroundColor: theme.inputBg,
                  borderColor: theme.borderStrong,
                  color: theme.ink,
                },
              ]}
              value={query}
              onChangeText={setQuery}
              placeholder="Search songs in playlist…"
              placeholderTextColor={theme.muted}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {query.length > 0 && (
              <Pressable
                style={[styles.clearBtn, { backgroundColor: theme.surfaceMuted, borderColor: theme.borderStrong }]}
                onPress={() => setQuery('')}
              >
                <Text style={{ color: theme.ink, fontSize: 12, fontWeight: '700' }}>Clear</Text>
              </Pressable>
            )}
          </View>

          <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled">
            {filtered.length === 0 ? (
              <View style={styles.emptyWrap}>
                <Text style={[styles.emptyText, { color: theme.muted }]}>
                  {playlist.length === 0
                    ? 'No offline songs loaded yet.'
                    : `No songs matching "${query.trim()}"`}
                </Text>
              </View>
            ) : (
              filtered.map(({ item, origIdx }) => {
                const isCurrent = origIdx === currentIdx;
                const isUpNext = playlist.length > 1 && origIdx === (currentIdx + 1) % playlist.length;
                const rowDur = isCurrent && currentDurationSec && currentDurationSec > 0
                  ? currentDurationSec
                  : item.durationSec;
                return (
                  <PlaylistTrackRow
                    key={`${item.uri}_${origIdx}`}
                    item={item}
                    origIdx={origIdx}
                    isCurrent={isCurrent}
                    isUpNext={isUpNext}
                    isPlaying={isPlaying}
                    durationSec={rowDur}
                    theme={theme}
                    accentColor={accentColor}
                    onSelect={(idx) => {
                      onSelectTrack(idx);
                      onClose();
                    }}
                    onQueueNext={onQueueNext}
                    onRemove={onRemoveTrack}
                  />
                );
              })
            )}
          </ScrollView>

          <View style={[styles.footerRow, { borderTopColor: theme.border }]}>
            <Pressable
              style={[styles.footerBtn, { backgroundColor: theme.surfaceMuted, borderColor: theme.borderStrong }]}
              onPress={() => {
                onClose();
                onPickFolder();
              }}
            >
              <FolderMusicIcon size={15} color={theme.ink} />
              <Text style={[styles.footerBtnText, { color: theme.ink }]}>Change Folder</Text>
            </Pressable>
            <Pressable
              style={[styles.footerBtn, { backgroundColor: theme.surfaceMuted, borderColor: theme.borderStrong }]}
              onPress={() => {
                onClose();
                onPickFiles();
              }}
            >
              <MusicNoteIcon size={15} color={theme.ink} />
              <Text style={[styles.footerBtnText, { color: theme.ink }]}>+ Add Files</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    flex: 1,
  },
  sheet: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderWidth: 1,
    borderBottomWidth: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 18,
    maxHeight: '78%',
    gap: 10,
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    marginBottom: 2,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
  },
  subText: {
    fontSize: 11.5,
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  clearBtn: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: 1,
  },
  listScroll: {
    maxHeight: 360,
  },
  listContent: {
    gap: 8,
    paddingBottom: 6,
  },
  emptyWrap: {
    paddingVertical: 28,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13,
  },
  rowOuter: {
    position: 'relative',
    borderRadius: 14,
    overflow: 'hidden',
  },
  swipeRevealBg: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: 'center',
    paddingLeft: 14,
    borderRadius: 14,
  },
  swipeRevealText: {
    fontSize: 12,
    fontWeight: '700',
  },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 8,
  },
  rowMainPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minWidth: 0,
  },
  indexBadge: {
    position: 'relative',
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  },
  rowArtwork: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: 36,
    height: 36,
    borderRadius: 10,
  },
  artworkPlayingOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0,0,0,0.48)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  indexText: {
    fontFamily: 'monospace',
    fontSize: 11.5,
    fontWeight: '700',
  },
  rowInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  trackName: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  trackSub: {
    fontSize: 11,
  },
  durText: {
    fontFamily: 'monospace',
    fontSize: 11.5,
    fontWeight: '600',
    flexShrink: 0,
  },
  nextBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    flexShrink: 0,
  },
  nextBtnText: {
    fontSize: 11,
    fontWeight: '700',
  },
  removeBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  removeBtnText: {
    fontSize: 11,
    fontWeight: '700',
  },
  footerRow: {
    flexDirection: 'row',
    gap: 8,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  footerBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 999,
    borderWidth: 1,
  },
  footerBtnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
});
