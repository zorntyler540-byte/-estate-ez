import { Image } from "expo-image";
import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ImageStyle
} from "react-native";
import { Text } from "@/components/AppText";

import { HeaderBackButton } from "@/components/HeaderBackButton";
import { ZoomablePreview } from "@/components/ZoomablePreview";

import { useAuth } from "@/context/AuthContext";
import { useSyncActions } from "@/context/SyncContext";
import { promptAddLotPhotos } from "@/lib/addLotPhotos";

import {
  getLot,
  getLotVideoPlayUrl,
  listLotPhotos,
  listLotVideos,
  lotPhotoThumbnailSource,
  lotThumbnailSource
} from "@/lib/api";
import { playVideoUri } from "@/lib/playVideo";
import { lotDetailSnapshot, mediaIdsKey, shouldSkipLotsFocusReload } from "@/lib/lotsReload";
import type { Lot, LotPhoto, LotVideo } from "@/lib/types";
import { theme } from "@/constants/theme";
import { MIN_TAP_PX } from "@/lib/a11y";

function Field({ label, value }: { label: string; value: string }) {
  if (!value.trim()) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue}>{value}</Text>
    </View>
  );
}

const StableThumb = memo(function StableThumb({
  source,
  style,
  recyclingKey
}: {
  source: { uri: string; headers?: Record<string, string> };
  style: StyleProp<ImageStyle>;
  recyclingKey: string;
}) {
  return (
    <Image
      source={source}
      style={style}
      contentFit="cover"
      cachePolicy="memory-disk"
      recyclingKey={recyclingKey}
      transition={0}
    />
  );
});

const LotPhotoThumb = memo(function LotPhotoThumb({
  lotId,
  photoId,
  token
}: {
  lotId: string;
  photoId: string;
  token: string;
}) {
  const source = useMemo(
    () => lotPhotoThumbnailSource(lotId, photoId, token),
    [lotId, photoId, token]
  );
  return <StableThumb source={source} style={styles.photo} recyclingKey={photoId} />;
});

function LotPhotoPreviewModal({
  lotId,
  photos,
  index,
  token,
  onClose,
  onIndexChange
}: {
  lotId: string;
  photos: LotPhoto[];
  index: number;
  token: string;
  onClose: () => void;
  onIndexChange: (index: number) => void;
}) {
  const photo = photos[index];
  const source = useMemo(
    () => (photo ? lotPhotoThumbnailSource(lotId, photo.id, token, 1600) : null),
    [lotId, photo?.id, token]
  );
  if (!photo || !source) return null;
  const canPrev = index > 0;
  const canNext = index < photos.length - 1;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.previewBackdrop}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close preview"
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <View style={styles.previewCard}>
          <Text style={styles.previewTitle}>
            Photo {index + 1} of {photos.length}
          </Text>
          <Text style={styles.previewHint}>Pinch to zoom · swipe when not zoomed to change photos</Text>
          <View style={styles.previewImageWrap}>
            <ZoomablePreview
              resetKey={`${photo.id}:${index}`}
              onSwipe={(dir) => {
                const next = index + dir;
                if (next >= 0 && next < photos.length) onIndexChange(next);
              }}
            >
              <Image
                source={source}
                style={styles.previewImage}
                contentFit="contain"
                cachePolicy="memory-disk"
                recyclingKey={photo.id}
                transition={0}
              />
            </ZoomablePreview>
          </View>
          <View style={styles.previewNav}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous photo"
              accessibilityState={{ disabled: !canPrev }}
              style={[styles.previewNavBtn, !canPrev && styles.previewNavBtnDisabled]}
              disabled={!canPrev}
              onPress={() => onIndexChange(index - 1)}
            >
              <Text style={styles.previewNavText}>Previous</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next photo"
              accessibilityState={{ disabled: !canNext }}
              style={[styles.previewNavBtn, !canNext && styles.previewNavBtnDisabled]}
              disabled={!canNext}
              onPress={() => onIndexChange(index + 1)}
            >
              <Text style={styles.previewNavText}>Next</Text>
            </Pressable>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close preview"
            style={styles.previewClose}
            onPress={onClose}
          >
            <Text style={styles.previewCloseText}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

export default function LotDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { token, selectedSaleId, selectedSaleName } = useAuth();
  const { requestUpload } = useSyncActions();
  const [lot, setLot] = useState<Lot | null>(null);
  const [rollBusy, setRollBusy] = useState(false);
  const [photos, setPhotos] = useState<LotPhoto[]>([]);
  const [videos, setVideos] = useState<LotVideo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const lotRef = useRef<Lot | null>(null);
  const lastLoadAtRef = useRef(0);
  lotRef.current = lot;

  const load = useCallback(async () => {
    if (!token || !id) return;
    const hadLot = Boolean(lotRef.current);
    // Keep the details page on screen. A full spinner swap is the ~1s flicker.
    if (!hadLot) setLoading(true);
    try {
      // Lot JSON first — photos used to ride in Promise.all, so one Railway
      // ``upstream error`` on /photos blanked the whole page.
      const lotRow = await getLot(token, id);
      lastLoadAtRef.current = Date.now();
      setLot((prev) => (prev && lotDetailSnapshot(prev) === lotDetailSnapshot(lotRow) ? prev : lotRow));
      setError("");
      setLoading(false);
      const [photoRows, videoRows] = await Promise.all([
        listLotPhotos(token, id).catch(() => null),
        listLotVideos(token, id).catch(() => [] as LotVideo[])
      ]);
      if (photoRows) {
        setPhotos((prev) => (mediaIdsKey(prev) === mediaIdsKey(photoRows) ? prev : photoRows));
      }
      setVideos((prev) => (mediaIdsKey(prev) === mediaIdsKey(videoRows) ? prev : videoRows));
    } catch (e) {
      if (!lotRef.current) {
        setError(e instanceof Error ? e.message : "Could not load lot");
      }
    } finally {
      setLoading(false);
    }
  }, [token, id]);

  useFocusEffect(
    useCallback(() => {
      if (shouldSkipLotsFocusReload(lastLoadAtRef.current, Date.now(), Boolean(lotRef.current))) {
        return;
      }
      void load();
    }, [load])
  );

  const title = lot?.auction_title?.trim() || lot?.sku?.trim() || "Lot";
  const heroSource = useMemo(
    () => (lot && token ? lotThumbnailSource(lot.id, token, 800) : null),
    [lot?.id, token]
  );

  return (
    <>
      <Stack.Screen
        options={{
          title: lot?.sku?.trim() || "Lot",
          // Keep our button when the title updates. The native one ignores taps on iOS 26.
          headerBackVisible: false,
          headerLeft: () => <HeaderBackButton />
        }}
      />
      <ScrollView style={styles.root} contentContainerStyle={styles.content}>
        {loading && !lot ? (
          <ActivityIndicator style={{ marginTop: 32 }} color={theme.primary} />
        ) : error && !lot ? (
          <>
            <Text style={styles.error}>{error}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={styles.addPhotosBtn}
              onPress={() => void load()}
            >
              <Text style={styles.addPhotosBtnText}>Try again</Text>
            </Pressable>
          </>
        ) : lot ? (
          <>
            <View style={styles.heroWrap}>
              {lot.has_thumbnail && heroSource ? (
                <Pressable
                  accessibilityRole="imagebutton"
                  accessibilityLabel="Open main photo"
                  style={styles.hero}
                  onPress={() => {
                    if (photos.length) setPreviewIndex(0);
                  }}
                >
                  <StableThumb source={heroSource} style={styles.hero} recyclingKey={lot.id} />
                </Pressable>
              ) : (
                <View style={[styles.hero, styles.heroEmpty]}>
                  <Text style={styles.heroEmptyText}>No photo</Text>
                </View>
              )}
            </View>

            <Text style={styles.title}>{title}</Text>
            <View style={styles.badges}>
              {lot.ctseller_item_id != null || lot.ctseller_posted_at ? (
                <Text style={[styles.badge, styles.badgePosted]}>Posted to CT Seller</Text>
              ) : (
                <Text style={[styles.badge, styles.badgeDraft]}>Not posted</Text>
              )}
            </View>

            <Field label="SKU" value={lot.sku?.trim() || "—"} />
            <Field
              label="Starting price"
              value={lot.starting_price != null ? `$${lot.starting_price.toFixed(2)}` : ""}
            />
            <Field label="Category" value={lot.ct_category?.trim() || ""} />
            <Field label="Condition" value={lot.condition_text?.trim() || ""} />
            <Field label="Description" value={lot.professional_description?.trim() || ""} />
            <Field
              label="Specs"
              value={(lot.specification_lines || []).filter(Boolean).join("\n")}
            />
            <Field label="Brands" value={(lot.brands || []).filter(Boolean).join(", ")} />

            <Text style={styles.section}>
              Photos ({photos.length || lot.photo_count})
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.photoRow}>
              {photos.length && token
                ? photos.map((photo, photoIndex) => (
                    <Pressable
                      accessibilityRole="imagebutton"
                      accessibilityLabel={`Open photo ${photoIndex + 1}`}
                      key={photo.id}
                      onPress={() => setPreviewIndex(photoIndex)}
                    >
                      <LotPhotoThumb lotId={lot.id} photoId={photo.id} token={token} />
                    </Pressable>
                  ))
                : null}
              {!photos.length ? <Text style={styles.muted}>No photos linked.</Text> : null}
            </ScrollView>

            <Text style={styles.section}>Videos ({videos.length})</Text>
            {videos.length && token ? (
              <View style={styles.videoList}>
                {videos.map((video, index) => (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Play video"
                    key={video.id}
                    style={styles.videoRow}
                    onPress={() => {
                      void getLotVideoPlayUrl(token, lot.id, video.id)
                        .then((url) => playVideoUri(url))
                        .catch((e) => setError(e instanceof Error ? e.message : "Could not play video"));
                    }}
                  >
                    <Text style={styles.videoPlay}>▶ Play</Text>
                    <Text style={styles.videoName} numberOfLines={1}>
                      {video.original_name || `Video ${index + 1}`}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <Text style={styles.muted}>
                No videos on the website yet. Record one in Capture (Photo / Video), then Sync —
                clips attach after the lot is cataloged.
              </Text>
            )}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add photos or video to this lot"
              accessibilityState={{ disabled: rollBusy, busy: rollBusy }}
              style={[styles.addPhotosBtn, rollBusy && { opacity: 0.7 }]}
              disabled={rollBusy}
              onPress={() =>
                promptAddLotPhotos(
                  {
                    lotId: lot.id,
                    saleId: lot.sale_id || selectedSaleId || "",
                    saleName:
                      lot.sale_id && selectedSaleId && lot.sale_id !== selectedSaleId
                        ? null
                        : selectedSaleName,
                    existingPhotoCount: photos.length || lot.photo_count || 0,
                    sku: lot.sku,
                    title: lot.auction_title
                  },
                  { requestUpload, onBusy: setRollBusy }
                )
              }
            >
              <Text style={styles.addPhotosBtnText}>
                {rollBusy ? "Copying photos…" : "Add photos or video"}
              </Text>
            </Pressable>
            <Text style={styles.addPhotosHint}>
              Take photos or choose from the camera roll. Still photos attach to the listing (max
              40). Videos are recorded in the camera and go to CT Seller when the lot is posted
              (max 8, 45 seconds).
            </Text>
          </>
        ) : null}
      </ScrollView>
      {previewIndex != null && lot && token && photos[previewIndex] ? (
        <LotPhotoPreviewModal
          lotId={lot.id}
          photos={photos}
          index={previewIndex}
          token={token}
          onClose={() => setPreviewIndex(null)}
          onIndexChange={setPreviewIndex}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  content: { padding: 16, paddingBottom: 40, gap: 10 },
  error: { color: theme.error, marginTop: 24 },
  heroWrap: {
    width: "100%",
    aspectRatio: 4 / 3,
    overflow: "hidden",
    backgroundColor: theme.surface,
    marginBottom: 4,
    borderRadius: 12
  },
  hero: { width: "100%", height: "100%" },
  heroEmpty: { alignItems: "center", justifyContent: "center" },
  heroEmptyText: { color: theme.textSubtle, fontWeight: "600" },
  title: { color: theme.text, fontSize: 20, fontWeight: "700" },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  badge: {
    fontSize: 12,
    fontWeight: "700",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    overflow: "hidden"
  },
  badgePosted: { color: theme.onPrimary, backgroundColor: theme.primary },
  badgeDraft: { color: theme.textSoft, backgroundColor: theme.borderStrong },
  badgeDone: { color: theme.onSuccess, backgroundColor: theme.successBg },
  field: { gap: 4, marginTop: 4 },
  fieldLabel: { color: theme.textSubtle, fontSize: 12, fontWeight: "700", textTransform: "uppercase" },
  fieldValue: { color: theme.textSoft, fontSize: 15, lineHeight: 22 },
  section: { color: theme.text, fontSize: 16, fontWeight: "700", marginTop: 12 },
  photoRow: { gap: 8, paddingVertical: 4 },
  photo: { width: 96, height: 96, borderRadius: 8, backgroundColor: theme.surface },
  muted: { color: theme.textSubtle },
  videoList: { gap: 8 },
  videoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: theme.surface,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    minHeight: MIN_TAP_PX,
    justifyContent: "center"
  },
  videoPlay: { color: theme.text, fontSize: 16, fontWeight: "700" },
  videoName: { color: theme.textSoft, fontSize: 14, flex: 1 },
  addPhotosBtn: {
    marginTop: 12,
    backgroundColor: theme.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center"
  },
  addPhotosBtnText: { color: theme.onPrimary, fontSize: 16, fontWeight: "700" },
  addPhotosHint: { color: theme.textSubtle, fontSize: 13, lineHeight: 18 },
  previewBackdrop: {
    flex: 1,
    backgroundColor: "rgba(7, 7, 8, 0.92)",
    justifyContent: "center",
    padding: 16
  },
  previewCard: { gap: 10 },
  previewTitle: { color: theme.textSoft, fontSize: 16, fontWeight: "600", textAlign: "center" },
  previewHint: { color: theme.textMuted, fontSize: 13, textAlign: "center" },
  previewImageWrap: { width: "100%", height: "68%", overflow: "hidden", borderRadius: 12 },
  previewImage: { width: "100%", height: "100%", backgroundColor: theme.bgElevated },
  previewNav: { flexDirection: "row", gap: 10 },
  previewNavBtn: {
    flex: 1,
    backgroundColor: theme.surfaceRaised,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    borderWidth: 1,
    borderColor: theme.borderStrong
  },
  previewNavBtnDisabled: { opacity: 0.35 },
  previewNavText: { color: theme.text, fontWeight: "700", fontSize: 16 },
  previewClose: {
    alignSelf: "center",
    backgroundColor: theme.borderStrong,
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 28
  },
  previewCloseText: { color: theme.text, fontWeight: "600", fontSize: 16 }
});
