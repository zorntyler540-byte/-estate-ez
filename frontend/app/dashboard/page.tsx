"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Database,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  ImagePlus,
  Images,
  Loader2,
  MoreHorizontal,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  Trash2,
  X
} from "lucide-react";
import { LotThumbnail } from "../../components/LotThumbnail";
import { PhotoAddsPanel, photoAddsFromResponse, type PhotoAddLot } from "../../components/PhotoAddsPanel";
import { ClientSaleAccess } from "../../components/ClientSaleAccess";
import { SaleCoverPhotos } from "../../components/SaleCoverPhotos";
import { SaleReservePrice } from "../../components/SaleReservePrice";
import { SaleStandardDescription } from "../../components/SaleStandardDescription";
import {
  aiRegenProgressText,
  retainExistingLotSelection,
  selectedLotsForRegenerate,
  toggleVisibleLotSelection,
  type AiRegenProgress
} from "../../lib/regenerateSelection";
import { ctSellerNeedsPasscode } from "../../lib/ctSellerLogin";
import { appendStandardDescription } from "../../lib/standardDescription";
import { MoveLotsToSale } from "../../components/MoveLotsToSale";
import { UploadSortPreview } from "../../components/UploadSortPreview";
import { AppShell } from "../../components/AppShell";
import { ShellActions } from "../../components/ShellActions";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { StatCard } from "../../components/ui/stat-card";
import { SegmentedTabs } from "../../components/ui/tabs";
import { useToast, type ToastTone } from "../../components/ui/toast";
import { FacebookPagePostModal } from "../../components/FacebookPagePostModal";
import { apiFetch, apiUploadFiles, API_BASE, parseApiErrorMessage } from "../../lib/api";
import { catalogPollIntervalMs, catalogStatusPath } from "../../lib/catalogPoll";
import { isClientRole, isOwnerRole, rememberAccountRole, storedAccountRole } from "../../lib/roles";
import {
  clearStagingDraft,
  loadStagingDraft,
  saveStagingDraft,
  stagingDraftSupported
} from "../../lib/stagingDraft";
import {
  clearCameraSessionDraft,
  loadCameraSessionDraft,
  readCameraSaveBackupPref,
  saveCameraSessionDraft,
  writeCameraSaveBackupPref
} from "../../lib/cameraSessionDraft";
import {
  getLotCameraMediaConstraints,
  isCoarsePointerDevice,
  isMobileLikeDevice,
  isScreenLandscapeOrientation,
  lotCameraCaptureCanvasRotationDeg,
  lotCameraPreviewCssRotationDeg,
  saveCaptureFilesToPhotos,
  shouldUseImageCaptureForStill
} from "../../lib/cameraCapture";
import {
  applyOpticalZoom,
  getOpticalZoomRange,
  lotCameraZoomModeLabel,
  readAppliedOpticalZoom,
  splitTotalZoom,
  totalZoomMaxForDevice
} from "../../lib/cameraZoom";
import { convertHeicFileToJpeg, isHeicLikeFile } from "../../lib/heicConvert";
import {
  buildStagedUploadRel,
  markStagedUploadRel,
  stagedUploadRelOrNull
} from "../../lib/stagedUploadPath";
import { resizeJpegsForUpload } from "../../lib/uploadResize";
import { commitArrangement, resetArrangement } from "../../lib/commitArrangement";
import { sortFilesBeforeUploadNames } from "../../lib/sortUploadFiles";
import {
  assignUploadNames,
  decideResume,
  inheritUploadName,
  missingUploadIndexes,
  newWebUploadSession,
  setUploadName,
  uploadNameOf,
  webClientDraftId,
  type ResumeDecision,
  type ServerBatchState,
  type WebUploadSession
} from "../../lib/webUploadSession";

const SALE_STORAGE_KEY = "ct_selected_sale_id";
const SHOW_CLOSED_SALES_KEY = "ct_show_closed_sales";
/** Staged upload waits for Gemini per-photo; upload box clears after all frames are analyzed (not full job done). */
const STAGING_AWAIT_GEMINI_JOB_KEY = "ct_staging_await_gemini_job";
const STAGING_AWAIT_GEMINI_TOTAL_KEY = "ct_staging_await_gemini_total";
const STAGING_AWAIT_GEMINI_SEEN_KEY = "ct_staging_await_gemini_seen";

/** Saved when opening lot Details; restored after ``← Back to dashboard`` on the lot page. */
const DASHBOARD_SCROLL_Y_KEY = "ct_dashboard_scroll_y";
const DASHBOARD_SCROLL_SAVED_AT_KEY = "ct_dashboard_scroll_saved_at";
const DASHBOARD_SCROLL_RESTORE_PENDING_KEY = "ct_dashboard_scroll_restore_pending";
const DASHBOARD_SCROLL_MAX_AGE_MS = 12 * 60 * 1000;

function rememberDashboardScrollBeforeLotDetails() {
  try {
    sessionStorage.setItem(DASHBOARD_SCROLL_Y_KEY, String(window.scrollY));
    sessionStorage.setItem(DASHBOARD_SCROLL_SAVED_AT_KEY, String(Date.now()));
  } catch {
    /* private mode */
  }
}

function isMobileDashboardLayout(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(max-width: 1280px)").matches;
}

function scrollStagingUploadBoxIntoView(): boolean {
  const el = document.getElementById("staging-upload-box");
  if (!el) return false;
  el.scrollIntoView({
    behavior: "smooth",
    block: isMobileDashboardLayout() ? "start" : "nearest",
    inline: "nearest"
  });
  return true;
}

/** Retry until React mounts the staging box (hidden on mobile until photos are staged). */
function scheduleScrollStagingUploadBoxIntoView() {
  if (typeof window === "undefined") return;
  const tryScroll = (attempt: number) => {
    window.requestAnimationFrame(() => {
      if (scrollStagingUploadBoxIntoView()) return;
      if (attempt < 12) {
        window.setTimeout(() => tryScroll(attempt + 1), 60);
      }
    });
  };
  tryScroll(0);
}

/**
 * Max files per multipart POST. Smaller chunks shorten each request (less “stuck” behind proxies)
 * while still batching enough for large estate folders.
 */
const UPLOAD_FILE_CHUNK = 24;
/** Appends to one receiving job in flight at once (photos are resized first, so chunks are small). */
const UPLOAD_PARALLEL_CHUNKS = 2;

function uploadProgressFromBytes(prefix: string, loaded: number, total: number | null): string {
  const loMb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  if (total != null && total > 0) {
    const pct = Math.min(99, Math.round((100 * loaded) / total));
    return `${prefix} ${pct}% (${loMb(loaded)} / ${loMb(total)} MB)`;
  }
  return `${prefix} ${loMb(loaded)} MB sent…`;
}

/**
 * Per-listing catalog photo cap (null = none). Keep in sync with ``backend/app/catalog_limits.py``.
 * Re-enable (e.g. 40) when CTBids limits should apply again.
 */
/** Keep in sync with ``backend/app/catalog_limits.py`` (CT Seller ~40; CT Seller hard cap). */
const CTBIDS_MAX_PHOTOS_PER_LOT: number | null = 40;

/** UI zoom range: 1 = wide; higher = closer. Uses optical zoom when the device supports it. */
const LOT_CAMERA_ZOOM_MIN = 1;
const LOT_CAMERA_ZOOM_MAX = 4;
const LOT_CAMERA_ZOOM_STEP = 0.25;
const LOT_CAMERA_JPEG_QUALITY = 0.92;
/** Small JPEG thumbs for staging/camera strips — keeps memory low with 30+ photos. */
const STAGING_THUMB_MAX_PX = 384;

/** Tracks files whose bytes were cloned (or re-encoded) so Done does not re-read 30+ shots on iOS. */
const stabilizedCaptureFiles = new WeakSet<File>();

function markStabilizedCaptureFile(file: File): void {
  stabilizedCaptureFiles.add(file);
}

function isStabilizedCaptureFile(file: File): boolean {
  return stabilizedCaptureFiles.has(file);
}

/** Zoom factor for CSS transform — number or ``var(--lot-camera-ui-zoom)`` for pinch without re-renders. */
type LotCameraPreviewZoomExpr = number | "var(--lot-camera-ui-zoom, 1)";

function lotCameraPreviewZoomScaleExpr(uiZoom: LotCameraPreviewZoomExpr): string {
  return typeof uiZoom === "number"
    ? String(Math.max(LOT_CAMERA_ZOOM_MIN, uiZoom))
    : uiZoom;
}

function lotCameraPreviewTransform(
  video: HTMLVideoElement | null,
  cssRotationDeg: number,
  uiZoom: LotCameraPreviewZoomExpr
): string {
  const rot = cssRotationDeg;
  const z = lotCameraPreviewZoomScaleExpr(uiZoom);
  if (rot === 90 || rot === -90) {
    const vw = video?.videoWidth ?? 1;
    const vh = video?.videoHeight ?? 1;
    const fill = Math.max(vw / vh, vh / vw);
    return `rotate(${rot}deg) scale(calc(${z} * ${fill}))`;
  }
  if (rot !== 0) return `rotate(${rot}deg) scale(${z})`;
  return `scale(${z})`;
}

type VideoTrackCaps = MediaTrackCapabilities & {
  focusMode?: string[];
  pointsOfInterest?: boolean;
};

/** Configure focus and keep the live stream at preview resolution (720p phones, 1080p desktop). */
async function configureLotCameraTrack(track: MediaStreamTrack): Promise<void> {
  const mobile = isCoarsePointerDevice() || isMobileLikeDevice();
  const idealW = mobile ? 1280 : 1920;
  const idealH = mobile ? 720 : 1080;
  const caps = track.getCapabilities?.() as VideoTrackCaps | undefined;
  const focusMode = caps?.focusMode?.includes("continuous") ? "continuous" : undefined;
  if (track.applyConstraints) {
    try {
      await track.applyConstraints({
        facingMode: { ideal: "environment" },
        width: { ideal: idealW },
        height: { ideal: idealH },
        frameRate: { ideal: 30 },
        ...(focusMode ? { focusMode } : {})
      });
    } catch {
      if (mobile) {
        try {
          await track.applyConstraints({
            width: { ideal: 960 },
            height: { ideal: 540 },
            frameRate: { ideal: 24 }
          });
        } catch {
          /* keep default stream size */
        }
      }
    }
  }
}

/** Digital crop from a full-resolution still (or video frame); 1 = no crop. */
function drawZoomedFrameToCanvas(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  w: number,
  h: number,
  uiZoom: number
): void {
  const z = Math.max(LOT_CAMERA_ZOOM_MIN, uiZoom);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (z <= LOT_CAMERA_ZOOM_MIN + 0.001) {
    ctx.drawImage(source, 0, 0, w, h, 0, 0, w, h);
    return;
  }
  const sw = w / z;
  const sh = h / z;
  const sx = (w - sw) / 2;
  const sy = (h - sh) / 2;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
}

function canvasToJpegBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", LOT_CAMERA_JPEG_QUALITY);
  });
}

function isScreenLandscape(): boolean {
  return isScreenLandscapeOrientation();
}

/**
 * Rotation baked into saved JPEGs from canvas ``drawImage(video)`` (raw sensor buffer).
 */
function lotCameraCaptureRotationDeg(video: HTMLVideoElement): number {
  return lotCameraCaptureCanvasRotationDeg(video);
}

function drawOrientedVideoFrameToCanvas(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  rotationDeg: number,
  uiZoom: number,
  useDigitalCrop: boolean
): void {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const rot = ((rotationDeg % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const cw = swapped ? vh : vw;
  const ch = swapped ? vw : vh;
  const canvas = ctx.canvas;
  canvas.width = cw;
  canvas.height = ch;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.save();
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate((rotationDeg * Math.PI) / 180);

  const z = Math.max(LOT_CAMERA_ZOOM_MIN, uiZoom);
  if (useDigitalCrop && z > LOT_CAMERA_ZOOM_MIN + 0.001) {
    const sw = vw / z;
    const sh = vh / z;
    const sx = (vw - sw) / 2;
    const sy = (vh - sh) / 2;
    ctx.drawImage(video, sx, sy, sw, sh, -vw / 2, -vh / 2, vw, vh);
  } else {
    ctx.drawImage(video, -vw / 2, -vh / 2, vw, vh);
  }
  ctx.restore();
}

async function normalizeCaptureFileOrientation(file: File): Promise<File | null> {
  const decoded = await decodeImageForCanvas(file);
  if (!decoded) return null;
  const { source, width, height, release } = decoded;
  if (width < 2 || height < 2) {
    release?.();
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    release?.();
    return null;
  }
  ctx.drawImage(source, 0, 0, width, height);
  release?.();
  const blob = await canvasToJpegBlob(canvas);
  if (!blob) return null;
  return new File([blob], file.name, { type: "image/jpeg" });
}

function clampLotCameraTotalZoom(z: number, max: number): number {
  return Math.round(Math.min(max, Math.max(LOT_CAMERA_ZOOM_MIN, z)) * 100) / 100;
}

type LotCameraZoomControlsProps = {
  variant: "inline" | "actions";
  uiZoom: number;
  zoomMax: number;
  opticalApplied: number;
  opticalMax: number;
  onNudge: (direction: -1 | 1) => void;
};

function LotCameraZoomControls({
  variant,
  uiZoom,
  zoomMax,
  opticalApplied,
  opticalMax,
  onNudge
}: LotCameraZoomControlsProps) {
  const modeLabel = lotCameraZoomModeLabel(uiZoom, opticalApplied, opticalMax);
  const compact = variant === "actions";
  return (
    <div
      className={`ct-row ct-lot-camera-zoom-row ct-lot-camera-zoom-row--${variant}`}
      style={{
        marginTop: compact ? 0 : "0.5rem",
        flexWrap: "wrap",
        gap: compact ? "0.35rem" : "0.45rem",
        alignItems: "center",
        justifyContent: compact ? "center" : "space-between"
      }}
    >
      {compact ? (
        <>
          <button
            type="button"
            className="ct-btn ct-btn--ghost"
            aria-label="Zoom out"
            disabled={uiZoom <= LOT_CAMERA_ZOOM_MIN + 0.001}
            onClick={() => onNudge(-1)}
          >
            <Minus size={20} aria-hidden />
          </button>
          <span className="ct-lot-camera-zoom-actions-label" aria-live="polite">
            Zoom {uiZoom.toFixed(2)}×
          </span>
          <button
            type="button"
            className="ct-btn ct-btn--ghost"
            aria-label="Zoom in"
            disabled={uiZoom >= zoomMax - 0.001}
            onClick={() => onNudge(1)}
          >
            <Plus size={20} aria-hidden />
          </button>
        </>
      ) : (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <span className="ct-muted" style={{ fontSize: "0.82rem", color: "rgba(255,255,255,0.8)" }}>
              Zoom {uiZoom.toFixed(2)}×
            </span>
            <span
              className={`ct-lot-camera-zoom-mode${
                uiZoom > LOT_CAMERA_ZOOM_MIN + 0.001 && opticalApplied <= 1.001
                  ? " ct-lot-camera-zoom-mode--digital"
                  : ""
              }`}
              role="status"
              aria-live="polite"
            >
              {modeLabel}
            </span>
          </div>
          <div className="ct-row" style={{ gap: 6, alignItems: "center" }}>
            <button
              type="button"
              className="ct-btn ct-btn--ghost"
              aria-label="Zoom out"
              disabled={uiZoom <= LOT_CAMERA_ZOOM_MIN + 0.001}
              onClick={() => onNudge(-1)}
              style={{ minWidth: 44, minHeight: 44, padding: 0, color: "#fff" }}
            >
              <Minus size={22} aria-hidden />
            </button>
            <button
              type="button"
              className="ct-btn ct-btn--ghost"
              aria-label="Zoom in"
              disabled={uiZoom >= zoomMax - 0.001}
              onClick={() => onNudge(1)}
              style={{ minWidth: 44, minHeight: 44, padding: 0, color: "#fff" }}
            >
              <Plus size={22} aria-hidden />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function captureVideoFrameBlob(
  video: HTMLVideoElement,
  uiZoom: number,
  useDigitalCrop: boolean
): Promise<Blob | null> {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (w < 2 || h < 2) return Promise.resolve(null);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  const rotationDeg = lotCameraCaptureRotationDeg(video);
  drawOrientedVideoFrameToCanvas(ctx, video, rotationDeg, uiZoom, useDigitalCrop);
  return canvasToJpegBlob(canvas);
}

type LotCameraImageCapture = {
  takePhoto: (settings?: MediaTrackConstraints) => Promise<Blob>;
  getPhotoCapabilities?: () => Promise<{
    imageWidth?: { max?: number };
    imageHeight?: { max?: number };
  }>;
};

/** Full-resolution still from the camera track (independent of preview canvas size). */
async function captureLotCameraPhotoBlob(track: MediaStreamTrack): Promise<Blob | null> {
  const ImageCaptureCtor =
    typeof window !== "undefined"
      ? (window as Window & { ImageCapture?: new (t: MediaStreamTrack) => LotCameraImageCapture })
          .ImageCapture
      : undefined;
  if (!ImageCaptureCtor) return null;
  try {
    const ic = new ImageCaptureCtor(track);
    if (typeof ic.getPhotoCapabilities === "function") {
      try {
        const caps = await ic.getPhotoCapabilities();
        const iw = caps.imageWidth?.max;
        const ih = caps.imageHeight?.max;
        if (typeof iw === "number" && typeof ih === "number" && iw >= 2 && ih >= 2) {
          return await ic.takePhoto({ imageWidth: iw, imageHeight: ih } as MediaTrackConstraints);
        }
      } catch {
        /* fall through to default takePhoto */
      }
    }
    return await ic.takePhoto();
  } catch {
    return null;
  }
}

/**
 * iOS Safari can hand back camera-capture File handles that become unreadable after reopening
 * the capture sheet. Clone bytes immediately (sequentially for large batches) and normalize
 * HEIC to JPEG so thumbnails and upload stay reliable on older iPhones.
 */
function captureStabilizeBaseName(file: File): string {
  const raw = (file.name || "").trim() || `capture-${Date.now()}`;
  return raw.replace(/\.[a-z0-9]{2,6}$/i, "") || raw;
}

function isBrowserDisplayableImageFile(file: File): boolean {
  const type = (file.type || "").toLowerCase();
  if (type === "image/jpeg" || type === "image/jpg" || type === "image/png" || type === "image/webp") {
    return true;
  }
  return /\.jpe?g$|\.png$|\.webp$/i.test(file.name || "");
}

async function encodeCanvasSourceToJpegFile(
  source: CanvasImageSource,
  width: number,
  height: number,
  fileName: string
): Promise<File | null> {
  if (width < 2 || height < 2) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  const blob = await canvasToJpegBlob(canvas);
  if (!blob) return null;
  const out = new File([blob], fileName, { type: "image/jpeg", lastModified: Date.now() });
  markStabilizedCaptureFile(out);
  return out;
}

type StabilizeCapturedBatchResult = { files: File[]; failed: number };

async function stabilizeCapturedFile(
  file: File,
  usedLeafNames: Set<string>
): Promise<File | null> {
  if (isStabilizedCaptureFile(file)) return file;

  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    return null;
  }
  if (bytes.byteLength < 12) return null;

  const type = (file.type || "").trim().toLowerCase() || "application/octet-stream";
  const base = captureStabilizeBaseName(file);

  const finalize = (blob: Blob, leafName: string, mime: string): File => {
    const { fileName, uploadRel } = buildStagedUploadRel(file, leafName, usedLeafNames);
    const out = new File([blob], fileName, {
      type: mime,
      lastModified: file.lastModified || Date.now()
    });
    markStagedUploadRel(out, uploadRel);
    markStabilizedCaptureFile(out);
    inheritUploadName(file, out);
    return out;
  };

  if (isHeicLikeFile(file)) {
    const temp = new File([bytes], file.name || `${base}.heic`, {
      type: type || "image/heic",
      lastModified: file.lastModified || Date.now()
    });
    const jpeg = await convertHeicFileToJpeg(temp, `${base}.jpg`);
    if (jpeg) {
      return finalize(jpeg, `${base}.jpg`, "image/jpeg");
    }
  }

  if (!isHeicLikeFile(file) && isBrowserDisplayableImageFile(file)) {
    const ext =
      type === "image/png" || /\.png$/i.test(file.name)
        ? "png"
        : type === "image/webp" || /\.webp$/i.test(file.name)
          ? "webp"
          : "jpg";
    const mime =
      ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return finalize(new Blob([bytes], { type: mime }), `${base}.${ext}`, mime);
  }

  const temp = new File([bytes], file.name || `${base}.heic`, {
    type: isHeicLikeFile(file) ? type || "image/heic" : type,
    lastModified: file.lastModified || Date.now()
  });
  const decoded = await decodeImageForCanvas(temp);
  if (!decoded) return null;
  const { source, width, height, release } = decoded;
  const canvasOut = await encodeCanvasSourceToJpegFile(source, width, height, `${base}.jpg`);
  release?.();
  if (!canvasOut) return null;
  const canvasBytes = await canvasOut.arrayBuffer();
  return finalize(new Blob([canvasBytes], { type: "image/jpeg" }), `${base}.jpg`, "image/jpeg");
}

async function stabilizeCapturedFiles(files: File[]): Promise<StabilizeCapturedBatchResult> {
  const out: File[] = [];
  const usedLeafNames = new Set<string>();
  let failed = 0;
  for (const f of files) {
    const stable = await stabilizeCapturedFile(f, usedLeafNames);
    if (stable) out.push(stable);
    else failed += 1;
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }
  return { files: out, failed };
}

/** JPEG blob URL sized for ``<img>`` strips — avoids HEIC question marks and full-res blob memory. */
async function createDisplayThumbUrl(file: File): Promise<string | null> {
  const decoded = await decodeImageForCanvas(file);
  if (!decoded) return null;
  const { source, width, height, release } = decoded;
  const scale = Math.min(1, STAGING_THUMB_MAX_PX / Math.max(width, height));
  const tw = Math.max(1, Math.round(width * scale));
  const th = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    release?.();
    return null;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.drawImage(source, 0, 0, tw, th);
  release?.();
  const blob = await canvasToJpegBlob(canvas);
  if (!blob) return null;
  return URL.createObjectURL(blob);
}

async function createDisplayThumbUrls(files: File[]): Promise<(string | null)[]> {
  const urls: (string | null)[] = [];
  for (const f of files) {
    urls.push(await createDisplayThumbUrl(f));
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }
  return urls;
}

/** Re-clone bytes and verify readability immediately before multipart upload (iOS stale File handles). */
type CatalogQuota = {
  queued_jobs: number;
  max_queued_jobs: number;
  photos_today: number;
  max_photos_per_day: number;
  photos_remaining_today: number;
  max_photos_per_job: number;
  max_photos_per_lot?: number | null;
  resets_at: string;
};

function catalogQuotaError(q: CatalogQuota, photos: number, singleLot: boolean): string | null {
  if (!singleLot && photos > q.max_photos_per_job) {
    return `One batch upload may have at most ${q.max_photos_per_job} photos; this one has ${photos}. Split the folder into smaller batches (subfolders per room work well) and upload each.`;
  }
  if (photos > q.photos_remaining_today) {
    const resets = new Date(q.resets_at);
    const when = Number.isNaN(resets.getTime())
      ? "tomorrow"
      : resets.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
    return `This account can catalog ${q.photos_remaining_today} more photo${q.photos_remaining_today === 1 ? "" : "s"} today (limit ${q.max_photos_per_day}); this upload has ${photos}. Nothing was sent. The limit resets ${when}, or ask an admin to raise it.`;
  }
  if (q.queued_jobs >= q.max_queued_jobs) {
    return `This account already has ${q.queued_jobs} uploads waiting to catalog (limit ${q.max_queued_jobs}). Wait for some to finish, then upload again.`;
  }
  return null;
}

function stagedRelForUploadName(file: File): string {
  return stagedUploadRelOrNull(file) || file.name;
}

async function prepareStagedFilesForUpload(files: File[]): Promise<{ files: File[]; skipped: number }> {
  const out: File[] = [];
  const usedLeafNames = new Set<string>();
  let skipped = 0;
  for (const f of files) {
    const ready = await stabilizeCapturedFile(f, usedLeafNames);
    if (!ready || ready.size < 1) {
      skipped += 1;
      continue;
    }
    try {
      const probe = await ready.slice(0, Math.min(ready.size, 8192)).arrayBuffer();
      if (probe.byteLength < 1) {
        skipped += 1;
        continue;
      }
    } catch {
      skipped += 1;
      continue;
    }
    out.push(ready);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }
  return { files: out, skipped };
}

async function refreshStagingPickFiles(
  prev: FolderPickPreview,
  readyFiles: File[]
): Promise<FolderPickPreview> {
  if (prev.thumbUrls.length) revokeObjectUrls(prev.thumbUrls);
  const built = await createDisplayThumbUrls(readyFiles);
  const folderLabel =
    prev.singleLotMode && readyFiles.length > 0
      ? readyFiles.length === 1
        ? folderLabelFromFile(readyFiles[0]!)
        : `One lot (${readyFiles.length} photos)`
      : prev.folderLabel;
  return {
    ...prev,
    imageFiles: readyFiles,
    thumbUrls: built.map((u) => u ?? ""),
    folderLabel
  };
}

function lotCameraPinchDistance(e: TouchEvent): number {
  if (e.touches.length < 2) return 0;
  const a = e.touches[0];
  const b = e.touches[1];
  if (!a || !b) return 0;
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}

/** Reused for a short shutter-style beep after each create-one-lot snap. */
let lotCameraShutterAudioCtx: AudioContext | null = null;

function playLotCameraShutterSound() {
  try {
    const w = window as Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext };
    const AC = window.AudioContext ?? w.webkitAudioContext;
    if (!AC) return;
    if (!lotCameraShutterAudioCtx || lotCameraShutterAudioCtx.state === "closed") {
      lotCameraShutterAudioCtx = new AC();
    }
    const ctx = lotCameraShutterAudioCtx;
    const run = () => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.connect(gain);
      gain.connect(ctx.destination);
      const t = ctx.currentTime;
      osc.frequency.setValueAtTime(920, t);
      osc.frequency.exponentialRampToValueAtTime(240, t + 0.055);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.065, t + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.075);
      osc.start(t);
      osc.stop(t + 0.08);
    };
    void (ctx.state === "suspended" ? ctx.resume() : Promise.resolve()).then(run);
  } catch {
    /* autoplay policy, private mode, or no Web Audio */
  }
}

function pulseLotCameraHaptic() {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([14, 28, 14]);
    }
  } catch {
    /* ignore */
  }
}

/** Unlock Web Audio after the user opens the camera (helps iOS play the shutter on later snaps). */
function primeLotCameraAudio() {
  try {
    const w = window as Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext };
    const AC = window.AudioContext ?? w.webkitAudioContext;
    if (!AC) return;
    if (!lotCameraShutterAudioCtx || lotCameraShutterAudioCtx.state === "closed") {
      lotCameraShutterAudioCtx = new AC();
    }
    void lotCameraShutterAudioCtx.resume();
  } catch {
    /* ignore */
  }
}

/** Instant tap feedback (haptic + white flash) — visible even when sound is muted. */
function triggerLotCameraSnapFeedbackImmediate() {
  pulseLotCameraHaptic();
  playLotCameraShutterSound();
}

function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const u = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(u);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(u);
      reject(new Error("Could not load image"));
    };
    img.src = u;
  });
}

/**
 * Decode a file for canvas drawing with phone/camera EXIF orientation applied when possible.
 * Plain ``Image`` + ``drawImage`` often ignores EXIF, so saved JPEGs could stay sideways; this matches
 * what the server already does via Pillow ``exif_transpose`` on upload.
 */
async function decodeImageForCanvas(
  file: File
): Promise<{ source: CanvasImageSource; width: number; height: number; release?: () => void } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        release: () => {
          try {
            bmp.close();
          } catch {
            /* ignore */
          }
        }
      };
    } catch {
      /* older engines or odd formats — fall back */
    }
  }
  try {
    const img = await loadImageFromFile(file);
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    return { source: img, width, height };
  } catch {
    return null;
  }
}

function probeImageObjectUrl(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = url;
  });
}

/** Full-size preview from file bytes — used by viewer/edit modals (not the small strip thumb). */
async function createPreviewObjectUrlFromFile(file: File): Promise<string | null> {
  let direct: string | null = null;
  try {
    direct = URL.createObjectURL(file);
    const ok = await probeImageObjectUrl(direct);
    if (ok) return direct;
    URL.revokeObjectURL(direct);
  } catch {
    if (direct) URL.revokeObjectURL(direct);
  }

  const decoded = await decodeImageForCanvas(file);
  if (!decoded) return null;
  const { source, width, height, release } = decoded;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    release?.();
    return null;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  release?.();
  const blob = await canvasToJpegBlob(canvas);
  if (!blob) return null;
  return URL.createObjectURL(blob);
}

/** Basic tone controls; values are CSS ``filter`` percentages (100 = unchanged). */
type RasterizeBasicAdjust = {
  brightnessPct: number;
  contrastPct: number;
  saturationPct: number;
};

const RASTER_ADJUST_DEFAULT: RasterizeBasicAdjust = {
  brightnessPct: 100,
  contrastPct: 100,
  saturationPct: 100
};

function clampRasterAdjust(a: RasterizeBasicAdjust): RasterizeBasicAdjust {
  return {
    brightnessPct: Math.max(50, Math.min(150, Math.round(a.brightnessPct))),
    contrastPct: Math.max(50, Math.min(150, Math.round(a.contrastPct))),
    saturationPct: Math.max(0, Math.min(150, Math.round(a.saturationPct)))
  };
}

function rasterAdjustCssFilter(a: RasterizeBasicAdjust): string {
  const c = clampRasterAdjust(a);
  return `brightness(${c.brightnessPct}%) contrast(${c.contrastPct}%) saturate(${c.saturationPct}%)`;
}

function isRasterAdjustDefault(a: RasterizeBasicAdjust): boolean {
  return (
    a.brightnessPct === 100 && a.contrastPct === 100 && a.saturationPct === 100
  );
}

/**
 * Uniform edge trim (0–35, same as CSS ``inset`` % on each side) then 0/90/180/270° rotation;
 * optional brightness/contrast/saturation via canvas ``filter``; re-encode as JPEG.
 */
async function rasterizeLotCameraEdit(
  file: File,
  rotationDeg: number,
  edgeTrimPct: number,
  adjust: RasterizeBasicAdjust = RASTER_ADJUST_DEFAULT
): Promise<File | null> {
  const trim = Math.max(0, Math.min(35, edgeTrimPct));
  const rot = (((rotationDeg % 360) + 360) % 360) as 0 | 90 | 180 | 270;
  if (rot !== 0 && rot !== 90 && rot !== 180 && rot !== 270) return null;

  const decoded = await decodeImageForCanvas(file);
  if (!decoded) return null;
  const { source, width: w0, height: h0, release } = decoded;
  if (w0 < 2 || h0 < 2) {
    release?.();
    return null;
  }

  const sx = Math.floor((w0 * trim) / 100);
  const sy = Math.floor((h0 * trim) / 100);
  const sw = Math.floor(w0 - (2 * w0 * trim) / 100);
  const sh = Math.floor(h0 - (2 * h0 * trim) / 100);
  if (sw < 2 || sh < 2) {
    release?.();
    return null;
  }

  const c1 = document.createElement("canvas");
  c1.width = sw;
  c1.height = sh;
  const g1 = c1.getContext("2d");
  if (!g1) {
    release?.();
    return null;
  }
  g1.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);

  const rad = (rot * Math.PI) / 180;
  const outW = rot % 180 === 0 ? sw : sh;
  const outH = rot % 180 === 0 ? sh : sw;
  const c2 = document.createElement("canvas");
  c2.width = outW;
  c2.height = outH;
  const g2 = c2.getContext("2d");
  if (!g2) {
    release?.();
    return null;
  }
  if (!isRasterAdjustDefault(adjust)) {
    g2.filter = rasterAdjustCssFilter(adjust);
  }
  g2.translate(outW / 2, outH / 2);
  g2.rotate(rad);
  g2.imageSmoothingEnabled = true;
  g2.imageSmoothingQuality = "high";
  g2.drawImage(c1, -sw / 2, -sh / 2);

  const baseName = (file.name || "lot.jpg").replace(/\.[^.]+$/i, "") || "lot";
  return new Promise((resolve) => {
    c2.toBlob(
      (blob) => {
        release?.();
        if (!blob) {
          resolve(null);
          return;
        }
        resolve(new File([blob], `${baseName}.jpg`, { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92
    );
  });
}

function readStoredToken(): string {
  if (typeof window === "undefined") return "";
  return localStorage.getItem("token") || "";
}

function readStoredSaleId(): string {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(SALE_STORAGE_KEY) || "";
}

function readShowClosedSales(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(SHOW_CLOSED_SALES_KEY) === "1";
  } catch {
    return false;
  }
}

function isAuthFailureMessage(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("invalid authentication") ||
    m.includes("401") ||
    m.includes("unauthorized")
  );
}

/** One retry helps flaky mobile / wake-from-sleep where the first ``fetch`` throws. */
async function withNetworkRetry<T>(fn: () => Promise<T>, attempts = 2): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const msg = e instanceof Error ? e.message : "";
      const maybeTransient =
        /failed to fetch|networkerror|network request failed|load failed|aborted/i.test(msg) ||
        (e instanceof TypeError && !msg);
      if (!maybeTransient || i === attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 280 + i * 220));
    }
  }
  throw last;
}

type Sale = {
  id: string;
  name: string;
  closed_at: string | null;
  created_at: string;
  ctseller_sale_id?: number | null;
  ctseller_reserve_price?: number | null;
  standard_description?: string | null;
  posting_description_suffix?: string;
};

type AdminAccount = {
  id: string;
  name: string;
  owner_email?: string | null;
  plan_code: string;
  is_active: boolean;
  feature_analytics?: boolean;
  feature_facebook?: boolean;
  created_at: string;
  user_count: number;
  sale_count: number;
  lot_count: number;
  job_count: number;
};

type AdminUsageAccount = {
  account_id: string;
  account_name: string;
  jobs_started: number;
  jobs_completed: number;
  jobs_failed: number;
  jobs_in_progress: number;
  photos_uploaded: number;
  lots_created: number;
  lots_posted?: number;
  lots_sold?: number;
  lots_unsold?: number;
  lots_live?: number;
  lots_pulled?: number;
  sold_revenue?: number;
  avg_photos_per_job: number;
  avg_job_duration_seconds: number;
  success_rate: number;
  est_input_tokens: number;
  est_output_tokens: number;
  est_flash_cost_usd: number;
  est_pro_cost_usd: number;
  est_total_cost_usd: number;
  est_cost_per_lot_usd: number;
  est_cost_per_photo_usd: number;
  avg_tokens_per_job: number;
  metered_jobs: number;
  active_days: number;
  last_activity_at: string | null;
  hunts_run?: number;
  hunts_skipped?: number;
  hunts_failed?: number;
  hunt_groups_found?: number;
  hunt_search_calls?: number;
  hunt_pro_cost_usd?: number;
};

type AdminUsageSummary = {
  since_days: number;
  total_accounts: number;
  totals: AdminUsageAccount;
  by_account: AdminUsageAccount[];
};

type DashboardTab = "overview" | "upload" | "admin" | "exports";
type LotsSortKey = "sku" | "title" | "price" | "status" | "photos";
type AdminSortKey = "name" | "plan" | "status" | "usage";
type SortDir = "asc" | "desc";

const DASHBOARD_TAB_QUERY_KEY = "tab";

const DASHBOARD_TABS: Array<{ id: DashboardTab; label: string; ownerOnly?: boolean }> = [
  { id: "overview", label: "Overview" },
  { id: "upload", label: "Upload" },
  { id: "admin", label: "Admin", ownerOnly: true },
  { id: "exports", label: "Exports" }
];

function parseDashboardTab(raw: string | null, canSeeAdmin: boolean): DashboardTab {
  if (!raw) return "overview";
  const value = raw.toLowerCase();
  if (value === "admin" && !canSeeAdmin) return "overview";
  // Lots used to be its own tab. Old links open Overview, which now includes the lot list.
  if (value === "lots") return "overview";
  if (value === "overview" || value === "upload" || value === "admin" || value === "exports") {
    return value;
  }
  return "overview";
}

function compareLotsForSort(
  a: Lot,
  b: Lot,
  key: LotsSortKey,
  dir: SortDir,
  remoteSales: CTSellerRemoteSale[]
): number {
  const order = dir === "asc" ? 1 : -1;
  if (key === "price") {
    const ap = a.starting_price ?? -1;
    const bp = b.starting_price ?? -1;
    if (ap !== bp) return (ap - bp) * order;
  } else if (key === "photos") {
    if (a.photo_count !== b.photo_count) return (a.photo_count - b.photo_count) * order;
  } else if (key === "status") {
    const as = lotPostedStatusLabel(a, remoteSales).toLowerCase();
    const bs = lotPostedStatusLabel(b, remoteSales).toLowerCase();
    const statusCmp = as.localeCompare(bs, undefined, { sensitivity: "base", numeric: true });
    if (statusCmp) return statusCmp * order;
  } else if (key === "title") {
    const at = (a.auction_title || "").toLowerCase();
    const bt = (b.auction_title || "").toLowerCase();
    const titleCmp = at.localeCompare(bt, undefined, { sensitivity: "base", numeric: true });
    if (titleCmp) return titleCmp * order;
  } else {
    const skuCmp = lotSkuSortKey(a.sku).join("|").localeCompare(lotSkuSortKey(b.sku).join("|"), undefined, {
      sensitivity: "base",
      numeric: true
    });
    if (skuCmp) return skuCmp * order;
  }
  return (a.auction_title || "").localeCompare(b.auction_title || "", undefined, {
    sensitivity: "base",
    numeric: true
  });
}

function compareAdminAccountsForSort(a: AdminAccount, b: AdminAccount, key: AdminSortKey, dir: SortDir): number {
  const order = dir === "asc" ? 1 : -1;
  if (key === "plan") {
    const cmp = (a.plan_code || "").localeCompare(b.plan_code || "", undefined, { sensitivity: "base" });
    if (cmp) return cmp * order;
  } else if (key === "status") {
    const av = a.is_active ? 1 : 0;
    const bv = b.is_active ? 1 : 0;
    if (av !== bv) return (av - bv) * order;
  } else if (key === "usage") {
    const aScore = (a.lot_count || 0) * 1000 + (a.job_count || 0);
    const bScore = (b.lot_count || 0) * 1000 + (b.job_count || 0);
    if (aScore !== bScore) return (aScore - bScore) * order;
  } else {
    const cmp = (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
    if (cmp) return cmp * order;
  }
  return (a.owner_email || "").localeCompare(b.owner_email || "", undefined, {
    sensitivity: "base",
    numeric: true
  });
}

type Lot = {
  id: string;
  sale_id: string;
  sku: string | null;
  auction_title: string;
  professional_description: string;
  is_completed: boolean;
  completed_at: string | null;
  starting_price: number | null;
  reserve_price?: number | null;
  posting_description_suffix?: string;
  condition_text: string;
  photo_count: number;
  has_thumbnail: boolean;
  created_at: string;
  sku_needs_review: boolean;
  many_photos_review: boolean;
  sku_duplicate_in_sale: boolean;
  sku_text_mismatch: boolean;
  listing_needs_review?: boolean;
  listing_review_reason?: string | null;
  ctseller_item_id?: number | null;
  ctseller_posted_at?: string | null;
  ctseller_sale_id?: number | null;
  ctseller_item_status?: string | null;
  ctseller_sold_price?: number | null;
  listing_channel?: string | null;
  audience_hold?: boolean;
  ai_regenerating?: boolean;
};

type CTSellerRemoteSale = {
  id: number;
  title: string;
  status?: string | null;
  starttime?: string | null;
  endtime?: string | null;
};

type CtsellerSaleSync = {
  connected?: boolean;
  created?: number;
  renamed?: number;
  remote_sales?: CTSellerRemoteSale[];
  sales?: Sale[];
};

type LotPhotoHealthRow = {
  lot_id: string;
  sku: string | null;
  auction_title: string;
  photo_count: number;
  linked_photo_count: number;
  missing_count: number;
};

function photoHealthMapFromResponse(data: unknown): Record<string, number> {
  if (!data || typeof data !== "object" || !("lots" in data)) return {};
  const rows = (data as { lots: unknown }).lots;
  if (!Array.isArray(rows)) return {};
  const m: Record<string, number> = {};
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as LotPhotoHealthRow;
    if (typeof r.lot_id === "string" && typeof r.missing_count === "number" && r.missing_count > 0) {
      m[r.lot_id] = r.missing_count;
    }
  }
  return m;
}

/** One inventory row streamed from ``GET /jobs/{id}/events`` (``lot_ready``). */
type LiveLotRowPayload = Lot;

function normalizeStreamedLot(row: LiveLotRowPayload): Lot {
  return {
    id: row.id,
    sale_id: row.sale_id ?? "",
    sku: row.sku ?? null,
    sku_needs_review: Boolean(row.sku_needs_review),
    many_photos_review: Boolean(row.many_photos_review),
    sku_duplicate_in_sale: Boolean(
      (row as { sku_duplicate_in_sale?: unknown }).sku_duplicate_in_sale
    ),
    sku_text_mismatch: Boolean((row as { sku_text_mismatch?: unknown }).sku_text_mismatch),
    listing_needs_review: Boolean((row as { listing_needs_review?: unknown }).listing_needs_review),
    listing_review_reason:
      typeof (row as { listing_review_reason?: unknown }).listing_review_reason === "string"
        ? (row as { listing_review_reason: string }).listing_review_reason
        : null,
    auction_title: row.auction_title ?? "",
    professional_description: row.professional_description ?? "",
    is_completed: Boolean(row.is_completed),
    completed_at: row.completed_at ?? null,
    condition_text: row.condition_text ?? "",
    starting_price: row.starting_price ?? null,
    reserve_price:
      typeof (row as { reserve_price?: unknown }).reserve_price === "number"
        ? (row as { reserve_price: number }).reserve_price
        : null,
    posting_description_suffix:
      typeof (row as { posting_description_suffix?: unknown }).posting_description_suffix === "string"
        ? (row as { posting_description_suffix: string }).posting_description_suffix
        : "",
    photo_count: typeof row.photo_count === "number" ? row.photo_count : Number(row.photo_count) || 0,
    has_thumbnail: Boolean(row.has_thumbnail),
    created_at: row.created_at ?? "",
    ctseller_item_id:
      typeof (row as { ctseller_item_id?: unknown }).ctseller_item_id === "number"
        ? (row as { ctseller_item_id: number }).ctseller_item_id
        : null,
    ctseller_posted_at:
      typeof (row as { ctseller_posted_at?: unknown }).ctseller_posted_at === "string"
        ? (row as { ctseller_posted_at: string }).ctseller_posted_at
        : null,
    listing_channel:
      typeof (row as { listing_channel?: unknown }).listing_channel === "string"
        ? (row as { listing_channel: string }).listing_channel
        : "ctseller",
    audience_hold: Boolean((row as { audience_hold?: unknown }).audience_hold)
  };
}

function lotDescriptionPreview(text: string, maxLen = 140, suffix?: string | null): string {
  const collapsed = appendStandardDescription(text, suffix).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatLotPrice(price: number | null): string {
  if (price == null || Number.isNaN(price)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2
  }).format(price);
}

function lotIsPostedToCtSeller(lot: Lot): boolean {
  return Boolean(lot.ctseller_item_id || lot.ctseller_posted_at);
}

function ctBidsAuctionLabel(
  saleId: number | null | undefined,
  remoteSales: CTSellerRemoteSale[]
): string | null {
  if (saleId == null || !Number.isFinite(saleId) || saleId <= 0) return null;
  const row = remoteSales.find((s) => s.id === saleId);
  const title = (row?.title || "").trim();
  return title || `CT Bids #${saleId}`;
}

function lotCtBidsOutcome(
  lot: Lot
): "unposted" | "sold" | "unsold" | "live" | "pulled" | "unknown" {
  if (!lotIsPostedToCtSeller(lot)) return "unposted";
  const s = (lot.ctseller_item_status || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]/g, " ")
    .replace(/\s+/g, " ");
  const compact = s.replace(/\s+/g, "");
  if (["pulled", "withdrawn", "deleted", "removed", "cancelled", "canceled"].includes(compact)) {
    return "pulled";
  }
  if (compact.startsWith("sold") || compact === "paid" || compact === "invoiced" || compact === "awarded") {
    return "sold";
  }
  if (
    compact.includes("unsold") ||
    compact === "nosale" ||
    compact === "notsold" ||
    s === "no sale" ||
    s === "not sold" ||
    s.includes("did not sell") ||
    s.includes("didn't sell") ||
    s.includes("reserve not met")
  ) {
    return "unsold";
  }
  if (lot.ctseller_sold_price && lot.ctseller_sold_price > 0) return "sold";
  if (["closed", "complete", "completed", "ended", "finished"].includes(compact)) return "unsold";
  if (["pending", "ready", "live", "started", "approved", "active", "open", "published"].includes(compact)) {
    return "live";
  }
  return s ? "unknown" : "unknown";
}

/** Leading letter prefix (MS, DK, JZ). CLONEFH744 → CLONEFH. 2701JZ → JZ. */
function lotSkuPrefix(sku: string | null | undefined): string {
  const raw = (sku || "").trim();
  if (!raw) return "OTHER";
  const upper = raw.toUpperCase();
  if (upper.startsWith("CLONE")) {
    const rest = upper.slice(5);
    const letters = rest.match(/^[A-Z]+/);
    return letters ? `CLONE${letters[0]}` : "CLONE";
  }
  const lead = raw.match(/^([A-Za-z]+)/);
  if (lead) return lead[1].toUpperCase();
  const tail = raw.match(/([A-Za-z]+)\d*$/);
  return tail ? tail[1].toUpperCase() : "OTHER";
}

function lotSkuSortKey(sku: string | null | undefined): Array<number | string> {
  const parts = (sku || "").toUpperCase().match(/\d+|[A-Z]+/g) || ["~"];
  const key: Array<number | string> = [];
  for (const part of parts) {
    if (/^\d+$/.test(part)) {
      key.push(0, Number(part));
    } else {
      key.push(1, part);
    }
  }
  return key;
}

function compareLotsBySkuPrefix(a: Lot, b: Lot): number {
  const pa = lotSkuPrefix(a.sku);
  const pb = lotSkuPrefix(b.sku);
  const cloneA = pa.startsWith("CLONE") ? 1 : pa === "OTHER" ? 2 : 0;
  const cloneB = pb.startsWith("CLONE") ? 1 : pb === "OTHER" ? 2 : 0;
  if (cloneA !== cloneB) return cloneA - cloneB;
  if (pa !== pb) return pa.localeCompare(pb);
  const ka = lotSkuSortKey(a.sku);
  const kb = lotSkuSortKey(b.sku);
  const n = Math.max(ka.length, kb.length);
  for (let i = 0; i < n; i += 1) {
    const va = ka[i];
    const vb = kb[i];
    if (va === undefined) return -1;
    if (vb === undefined) return 1;
    if (va === vb) continue;
    if (typeof va === "number" && typeof vb === "number") return va - vb;
    return String(va).localeCompare(String(vb));
  }
  return 0;
}

function formatCtBidsSoldPrice(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price) || price <= 0) return "";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: price % 1 === 0 ? 0 : 2
  }).format(price);
}

function lotPostedStatusLabel(lot: Lot, remoteSales: CTSellerRemoteSale[]): string {
  if (!lotIsPostedToCtSeller(lot)) return lot.audience_hold ? "Held" : "Not posted";
  const name = ctBidsAuctionLabel(lot.ctseller_sale_id, remoteSales);
  const outcome = lotCtBidsOutcome(lot);
  if (outcome === "sold") {
    const px = formatCtBidsSoldPrice(lot.ctseller_sold_price);
    if (px && name) return `Sold ${px} · ${name}`;
    if (px) return `Sold ${px}`;
    return name ? `Sold · ${name}` : "Sold";
  }
  if (outcome === "unsold") return name ? `Not sold · ${name}` : "Not sold";
  if (outcome === "pulled") return name ? `Pulled · ${name}` : "Pulled";
  return name ? `Posted · ${name}` : "Posted";
}

/** Short table chip — auction name stays on hover so the Status column cannot overflow Details. */
function lotPostedStatusChip(lot: Lot): string {
  if (!lotIsPostedToCtSeller(lot)) return lot.audience_hold ? "Held" : "Not posted";
  const outcome = lotCtBidsOutcome(lot);
  if (outcome === "sold") {
    const px = formatCtBidsSoldPrice(lot.ctseller_sold_price);
    return px ? `Sold ${px}` : "Sold";
  }
  if (outcome === "unsold") return "Not sold";
  if (outcome === "pulled") return "Pulled";
  return "Posted";
}

function lotEligibleForCtSellerPost(lot: Lot): boolean {
  return (
    (lot.listing_channel || "ctseller") !== "facebook" &&
    !lot.audience_hold &&
    !lot.ctseller_item_id &&
    Boolean((lot.sku || "").trim()) &&
    Boolean((lot.auction_title || "").trim())
  );
}

/** Row checkbox: any lot with photos can be checked. Post still skips ones that are not eligible. */
function lotSelectCheckboxMeta(lot: Lot): { disabled: boolean; label: string; title: string } {
  const name = lot.sku || "lot";
  if ((lot.photo_count || 0) < 1) {
    return {
      disabled: true,
      label: `${name} has no photos`,
      title: "This lot has no photos to regenerate"
    };
  }
  if (lotEligibleForCtSellerPost(lot)) {
    return {
      disabled: false,
      label: `Select ${name}`,
      title: "Select to post to CT Seller or regenerate AI"
    };
  }
  return {
    disabled: false,
    label: `Select ${name} to regenerate AI`,
    title: lot.ctseller_item_id
      ? "Select to regenerate AI. Already posted, so Post to CT Seller skips it."
      : "Select to regenerate AI. Needs a SKU and title before it can be posted."
  };
}

function lotStatusBadgeVariant(lot: Lot): "positive" | "warning" | "info" | "neutral" {
  const outcome = lotCtBidsOutcome(lot);
  if (outcome === "sold") return "positive";
  if (outcome === "unsold") return "warning";
  if (lotIsPostedToCtSeller(lot)) return "positive";
  if (lot.audience_hold) return "info";
  return "neutral";
}

function jobStatusVariant(status: string): "positive" | "negative" | "warning" | "info" | "neutral" {
  if (status === "completed") return "positive";
  if (status === "failed") return "negative";
  if (status === "processing") return "info";
  if (status === "queued" || status === "receiving") return "warning";
  return "neutral";
}

function lotSkuCellTitle(lot: Lot): string | undefined {
  if (lot.many_photos_review) {
    return "Unusually many photos for this sale — confirm images belong to this listing.";
  }
  if (lot.sku_needs_review || !lot.sku) {
    return "Verify handwritten lot code on colored estate tape (or enter manually on the lot page).";
  }
  if (lot.sku_duplicate_in_sale) return "Duplicate SKU in this sale.";
  if (lot.sku_text_mismatch) return "Listing text may reference a different lot number.";
  return undefined;
}

type Job = {
  id: string;
  user_id: string;
  sale_id: string;
  status: string;
  input_folder: string;
  created_at: string;
  error_message?: string;
  inherit_sku_from_subfolder?: boolean;
  single_lot_mode?: boolean;
  single_lot_manual_sku?: string | null;
  client_draft_id?: string | null;
  progress_phase?: string | null;
  progress_done?: number;
  progress_total?: number;
  progress_file_name?: string | null;
  /** Set by ``/jobs/upload`` (reused receiving job) and ``/upload-files``. */
  received_files?: string[] | null;
};

type StuckJob = {
  id: string;
  sale_id: string;
  sale_name?: string | null;
  sku?: string | null;
  lot_id?: string | null;
  status: string;
  age_seconds: number;
  progress_phase?: string | null;
  progress_done?: number;
  progress_total?: number;
  error_message?: string | null;
  client_draft_id?: string | null;
};

function stuckJobsFromResponse(data: unknown): StuckJob[] {
  if (!data || typeof data !== "object") return [];
  const jobs = (data as { jobs?: StuckJob[] }).jobs;
  return Array.isArray(jobs) ? jobs : [];
}

function formatJobAge(seconds: number): string {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function jobFromUploadResponse(data: unknown): Job {
  if (!data || typeof data !== "object") {
    throw new Error("Upload finished but the server did not return a job — check the Jobs list or try again.");
  }
  const id = (data as Job).id;
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("Upload finished but the server did not return a job id — check the Jobs list or try again.");
  }
  return data as Job;
}

/** Short label for job folder / upload batch (avoids full UUID rows in the UI). */
function jobInputLabel(folder: string): string {
  const raw = (folder || "").trim();
  if (!raw) return "—";
  const base = raw.replace(/\\/g, "/").split("/").pop() || raw;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base)) {
    return `Batch ${base.slice(0, 8)}…`;
  }
  // Per-lot job split out of a batch: ``<batch uuid>.lot003-<token>``.
  const lot = /^([0-9a-f]{8})-[0-9a-f-]{27}\.lot(\d{3})-[0-9a-z]+$/i.exec(base);
  if (lot) {
    return `Batch ${lot[1]}… lot ${parseInt(lot[2]!, 10)}`;
  }
  if (base.length > 52) return `${base.slice(0, 49)}…`;
  return base;
}

/** True when catalog cannot run because ephemeral upload disk (and R2 restore) had no files. */
function jobLostUploadFolderFromMessage(msg: string | null | undefined): boolean {
  const text = (msg || "").toLowerCase();
  return (
    text.includes("input folder not found") ||
    text.includes("upload disk was lost") ||
    text.includes("re-sync from the phone") ||
    text.includes("upload never finished") ||
    text.includes("sync stopped mid-lot")
  );
}

function jobLostUploadFolder(job: { error_message?: string | null }): boolean {
  return jobLostUploadFolderFromMessage(job.error_message);
}

/** Failed Gemini / Cancelled jobs still have photos — dashboard Retry failed / Run again. */
function jobCanRetryCatalog(job: { status: string; error_message?: string | null }): boolean {
  return job.status === "failed" && !jobLostUploadFolder(job);
}

function jobSkuMatchKey(raw: string | null | undefined): string {
  return (raw || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/** Leftover FAILED mid-upload card whose SKU (or a later completed job) is already on this sale. */
function jobOrphanUploadAlreadyOnSale(job: Job, saleLots: Lot[], allJobs: Job[]): boolean {
  if (job.status !== "failed" || !jobLostUploadFolder(job)) return false;
  const sku = jobSkuMatchKey(job.single_lot_manual_sku);
  if (!sku) return false;
  if (saleLots.some((lot) => jobSkuMatchKey(lot.sku) === sku)) return true;
  return allJobs.some(
    (other) =>
      other.id !== job.id &&
      other.status === "completed" &&
      jobSkuMatchKey(other.single_lot_manual_sku) === sku
  );
}

/** Human label for pipeline triage roles shown while Add one lot runs. */
function pipelineTriageRoleLabel(role: string | undefined): string {
  const r = (role || "").trim().toLowerCase();
  switch (r) {
    case "unusable":
      return "Not passed to Pro";
    case "angle_only":
      return "Extra angle";
    case "item_front":
      return "Item front";
    case "hero":
      return "Hero shot";
    case "tape":
      return "SKU tape";
    default:
      return role?.replace(/_/g, " ") || "";
  }
}

type PipelinePhotoSelection = {
  heroFilename: string | null;
  proFilenames: Set<string>;
  listingFilenames: Set<string>;
  makerStickerFilename: string | null;
};

function normalizePipelineFilename(filename: string): string {
  return filename.trim().toLowerCase();
}

/** After triage selection: show which frames go to Pro, listing Flash, or catalog only. */
function pipelineSlotLabel(
  fileName: string | undefined,
  triageRole: string | undefined,
  selection: PipelinePhotoSelection | null
): string {
  if (!selection) return pipelineTriageRoleLabel(triageRole);
  const key = fileName ? normalizePipelineFilename(fileName) : "";
  if (!key) return pipelineTriageRoleLabel(triageRole);

  const matches = (name: string) => normalizePipelineFilename(name) === key;

  if ([...selection.proFilenames].some(matches)) {
    if (selection.makerStickerFilename && matches(selection.makerStickerFilename)) {
      return "Brand shot (Pro) · maker sticker";
    }
    return "Brand shot (Pro)";
  }
  if (selection.heroFilename && matches(selection.heroFilename)) {
    return "Hero shot (listing)";
  }
  if ([...selection.listingFilenames].some(matches)) {
    return "Listing draft";
  }
  if ((triageRole || "").trim().toLowerCase() === "unusable") {
    return "Not passed to Pro";
  }
  return "Catalog only";
}

type SaleZipExport = {
  id: string;
  sale_id: string;
  status: string;
  total_photos_expected: number;
  photo_files_written: number;
  error_message?: string | null;
  expires_at?: string | null;
  created_at: string;
  ready: boolean;
  kind?: string;
  filter_ctseller_sale_id?: number | null;
  across_sales?: boolean;
};

/** One placeholder row per queued photo (stable slot for “where the next result lands”). */
type PhotoPendingSlot = {
  id: string;
  jobId: string;
  index: number;
  total: number;
  status: "queued" | "analyzed";
  fileName?: string;
  previewTitle?: string;
  previewSku?: string | null;
};

type PhotoProcessingProgressProps = {
  slots: PhotoPendingSlot[];
  analyzedDone: number;
  analyzedTotal: number;
  singleLotMode: boolean;
  pipelinePhase: string | null;
  pipelinePhotoSelection: PipelinePhotoSelection | null;
  inInventoryPhase: boolean;
  catalogStepProgress: { index: number; total: number; fileName: string } | null;
};

function photoProgressPhaseLine({
  analyzedDone,
  analyzedTotal,
  singleLotMode,
  pipelinePhase,
  inInventoryPhase,
  catalogStepProgress
}: Omit<PhotoProcessingProgressProps, "slots" | "pipelinePhotoSelection">): string {
  if (inInventoryPhase) {
    if (!catalogStepProgress) return "Saving lots to the catalog…";
    return `Saving lots — photo ${catalogStepProgress.index + 1} of ${catalogStepProgress.total}${
      catalogStepProgress.fileName ? ` (${catalogStepProgress.fileName})` : ""
    }`;
  }
  if (pipelinePhase) {
    if (pipelinePhase === "pipeline_triage") {
      return singleLotMode
        ? `Sorting photos for one lot (${analyzedDone} / ${analyzedTotal || "…"} classified)`
        : `Sorting photos (${analyzedDone} / ${analyzedTotal || "…"} classified)`;
    }
    if (pipelinePhase === "pipeline_listing") return "Writing the listing draft…";
    if (pipelinePhase === "pipeline_pro_author") return "Pro is writing title, brands, and details…";
    if (pipelinePhase === "pipeline_pro_proofread") return "Pro is proofreading title and details…";
    return singleLotMode ? "Working on this lot…" : "Working on your photos…";
  }
  if (analyzedTotal > 0) {
    if (analyzedDone < analyzedTotal) {
      return `Reading photos with AI (${analyzedDone} / ${analyzedTotal} done)`;
    }
    return "Photos analyzed — finishing catalog merge…";
  }
  return "Processing photos…";
}

function PhotoProcessingProgressPanel({
  slots,
  analyzedDone,
  analyzedTotal,
  singleLotMode,
  pipelinePhase,
  pipelinePhotoSelection,
  inInventoryPhase,
  catalogStepProgress
}: PhotoProcessingProgressProps) {
  const pct = analyzedTotal > 0 ? Math.min(100, Math.round((analyzedDone / analyzedTotal) * 100)) : 0;
  const indeterminate = analyzedTotal <= 0 && !(inInventoryPhase && catalogStepProgress);
  const phaseLine = photoProgressPhaseLine({
    analyzedDone,
    analyzedTotal,
    singleLotMode,
    pipelinePhase,
    inInventoryPhase,
    catalogStepProgress
  });

  return (
    <div className="ct-photo-progress" aria-live="polite">
      <div className="ct-photo-progress__head">
        <span className="ct-photo-progress__title">Live photo progress</span>
        <span className="ct-photo-progress__count">
          {inInventoryPhase && catalogStepProgress
            ? `${catalogStepProgress.index + 1} / ${catalogStepProgress.total}`
            : analyzedTotal > 0
              ? `${analyzedDone} / ${analyzedTotal}`
              : "…"}
        </span>
      </div>
      <div
        className="ct-photo-progress__bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : inInventoryPhase && catalogStepProgress ? undefined : pct}
        aria-label="Photo processing progress"
      >
        <div
          className={`ct-photo-progress__bar-fill${indeterminate ? " ct-photo-progress__bar-fill--indeterminate" : ""}`}
          style={
            indeterminate
              ? undefined
              : {
                  width: inInventoryPhase && catalogStepProgress
                    ? `${Math.min(100, Math.round(((catalogStepProgress.index + 1) / catalogStepProgress.total) * 100))}%`
                    : `${pct}%`
                }
          }
        />
      </div>
      <p className="ct-photo-progress__phase">{phaseLine}</p>
      {slots.length > 0 ? (
      <details className="ct-photo-progress__details">
        <summary>Per-photo status ({slots.length})</summary>
        <ul className="ct-photo-progress__list">
          {slots.map((slot) => (
            <li
              key={slot.id}
              className={`ct-photo-progress__item${
                slot.status === "queued" ? " ct-photo-progress__item--queued" : " ct-photo-progress__item--done"
              }`}
            >
              <span className="ct-photo-progress__item-icon" aria-hidden>
                {slot.status === "queued" ? "…" : "✓"}
              </span>
              <span className="ct-photo-progress__item-text">
                <strong>
                  {slot.index + 1}/{slot.total}
                </strong>
                {slot.fileName ? (
                  <span className="ct-photo-progress__item-file"> · {slot.fileName}</span>
                ) : null}
                {slot.status === "queued" ? (
                  <span className="ct-photo-progress__item-note">
                    {" "}
                    — {singleLotMode ? "Sorting…" : "Waiting…"}
                  </span>
                ) : slot.previewTitle ? (
                  <span className="ct-photo-progress__item-note">
                    {" "}
                    — {pipelineSlotLabel(slot.fileName, slot.previewTitle, pipelinePhotoSelection)}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      </details>
      ) : null}
    </div>
  );
}

const CATALOG_IMAGE_RE = /\.(jpe?g|png|webp|heic|heif)$/i;

function isCatalogImageFile(f: File): boolean {
  if (f.type.startsWith("image/")) return true;
  return CATALOG_IMAGE_RE.test(f.name);
}

function folderLabelFromFile(f: File): string {
  const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
  const parts = rel.split("/").filter(Boolean);
  if (parts.length >= 2) return parts[0] ?? "Folder";
  return "Selected photos";
}

function revokeObjectUrls(urls: string[]) {
  urls.forEach((u) => URL.revokeObjectURL(u));
}

/** Ask before replacing or clearing staged photos in the upload box. */
function confirmStagingOverwrite(prev: FolderPickPreview | null, detail: string): boolean {
  const n = prev?.imageFiles.length ?? 0;
  if (!n) return true;
  return window.confirm(
    `The upload box already has ${n} staged photo${n === 1 ? "" : "s"}.\n\n${detail}`
  );
}

type FolderPickPreview = {
  folderLabel: string;
  imageFiles: File[];
  thumbUrls: string[];
  skippedCount: number;
  /** When true, this upload is processed as one catalog lot (one SKU row) for every photo. */
  singleLotMode?: boolean;
  /** Staff arranged the lots. Cataloging keeps those groups. */
  arrangementLocked?: boolean;
};

type SingleLotStagingApply = { pick: FolderPickPreview; droppedFromCap: number };

function capIncomingSingleLotFiles(existingCount: number, incoming: File[]): { files: File[]; dropped: number } {
  if (CTBIDS_MAX_PHOTOS_PER_LOT == null) return { files: incoming, dropped: 0 };
  const room = Math.max(0, CTBIDS_MAX_PHOTOS_PER_LOT - existingCount);
  if (incoming.length <= room) return { files: incoming, dropped: 0 };
  return { files: incoming.slice(0, room), dropped: incoming.length - room };
}

/** Merge or replace staged files for one-lot uploads (picker + inline camera). Caps when ``CTBIDS_MAX_PHOTOS_PER_LOT`` is set. */
function applySingleLotFilesToStaging(
  prev: FolderPickPreview | null,
  incoming: File[],
  extraSkipped: number,
  incomingThumbUrls?: (string | null)[]
): SingleLotStagingApply {
  const thumbFor = (f: File, i: number): string => {
    if (incomingThumbUrls) return incomingThumbUrls[i] ?? "";
    if (isHeicLikeFile(f)) return "";
    return URL.createObjectURL(f);
  };
  const appendSingleLot = Boolean(prev?.singleLotMode);
  if (appendSingleLot) {
    const { files: cappedIncoming, dropped } = capIncomingSingleLotFiles(prev!.imageFiles.length, incoming);
    const merged = [...prev!.imageFiles, ...cappedIncoming];
    const mergedSkipped = prev!.skippedCount + extraSkipped + dropped;
    const newThumbUrls = cappedIncoming.map((f, i) => thumbFor(f, i));
    const thumbUrls = [...prev!.thumbUrls, ...newThumbUrls];
    return {
      pick: {
        folderLabel:
          merged.length === 1 ? folderLabelFromFile(merged[0]!) : `One lot (${merged.length} photos)`,
        imageFiles: merged,
        thumbUrls,
        skippedCount: mergedSkipped,
        singleLotMode: true
      },
      droppedFromCap: dropped
    };
  }
  const { files: cappedIncoming, dropped } = capIncomingSingleLotFiles(0, incoming);
  if (prev?.thumbUrls.length) revokeObjectUrls(prev.thumbUrls);
  const thumbUrls = cappedIncoming.map((f, i) => thumbFor(f, i));
  return {
    pick: {
      folderLabel:
        cappedIncoming.length === 1
          ? folderLabelFromFile(cappedIncoming[0]!)
          : `One lot (${cappedIncoming.length} photos)`,
      imageFiles: cappedIncoming,
      thumbUrls,
      skippedCount: extraSkipped + dropped,
      singleLotMode: true
    },
    droppedFromCap: dropped
  };
}

function CaptureStripThumb({ url, label }: { url: string | null; label: string }) {
  const [failed, setFailed] = useState(false);
  if (!url) {
    return (
      <span
        className="ct-capture-thumb-pending"
        title={`${label} — preparing preview`}
        aria-label={`${label} loading`}
        aria-busy="true"
      />
    );
  }
  if (failed) {
    return (
      <span
        className="ct-capture-thumb-failed"
        title={`${label} — could not preview (photo may still upload)`}
        aria-label={`${label} preview unavailable`}
      >
        !
      </span>
    );
  }
  return (
    <img
      src={url}
      alt=""
      onError={() => setFailed(true)}
      style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
    />
  );
}

function StagingStripThumb({ url, label }: { url: string | null; label: string }) {
  const [failed, setFailed] = useState(false);
  if (!url) {
    return (
      <span
        className="ct-staging-thumb-pending"
        title={`${label} — preparing preview`}
        aria-label={`${label} loading`}
        aria-busy="true"
      />
    );
  }
  if (failed) {
    return (
      <span
        className="ct-staging-thumb-failed"
        title={`${label} — preview unavailable (try Upload; photo data may still be OK)`}
        aria-hidden
      >
        !
      </span>
    );
  }
  return (
    <img
      src={url}
      alt=""
      onError={() => setFailed(true)}
      width={72}
      height={72}
      style={{ width: "100%", height: "100%", objectFit: "cover", display: "block", pointerEvents: "none" }}
    />
  );
}

function StagingFilePreviewImage({
  file,
  alt,
  imgStyle,
  failedMessage = "Could not load this photo. Delete it and retake, or switch iPhone camera to Most Compatible (JPEG)."
}: {
  file: File | null | undefined;
  alt: string;
  imgStyle?: CSSProperties;
  failedMessage?: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    setSrc(null);
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    if (!file) {
      setPhase("failed");
      return;
    }
    void createPreviewObjectUrlFromFile(file).then((url) => {
      if (cancelled) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (!url) {
        setPhase("failed");
        return;
      }
      urlRef.current = url;
      setSrc(url);
      setPhase("ready");
    });
    return () => {
      cancelled = true;
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };
  }, [file]);

  const boxStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    padding: "1rem",
    color: "rgba(255,255,255,0.75)",
    fontSize: "0.88rem",
    lineHeight: 1.35,
    ...imgStyle
  };

  if (phase === "loading") {
    return <div style={boxStyle}>Loading photo…</div>;
  }
  if (phase === "failed" || !src) {
    return (
      <div className="ct-file-preview-failed" style={boxStyle} role="alert">
        {failedMessage}
      </div>
    );
  }
  return <img src={src} alt={alt} style={imgStyle} onError={() => setPhase("failed")} />;
}

function DashboardTabBar({
  activeTab,
  tabs,
  onSelect
}: {
  activeTab: DashboardTab;
  tabs: Array<{ id: DashboardTab; label: string }>;
  onSelect: (tab: DashboardTab) => void;
}) {
  return <SegmentedTabs label="Dashboard sections" active={activeTab} tabs={tabs} onSelect={onSelect} />;
}

function DashboardSortHeader({
  label,
  active,
  dir,
  onToggle,
  numeric
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  onToggle: () => void;
  numeric?: boolean;
}) {
  return (
    <th className={numeric ? "ct-table__num" : undefined} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" className="ct-table-sort" onClick={onToggle}>
        <span className="ct-table-sort__label">{label}</span>
        <span className="ct-table-sort__mark" aria-hidden="true">
          {active ? (dir === "asc" ? "▲" : "▼") : ""}
        </span>
      </button>
    </th>
  );
}

function RowOverflowMenu({
  label = "Row actions",
  children
}: {
  label?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  return (
    <div className="ct-row-menu" ref={ref}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="ct-row-menu__trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={16} aria-hidden />
      </Button>
      {open ? (
        <div className="ct-row-menu__panel" role="menu" onClick={() => setOpen(false)}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

function DashboardPanelSkeleton({ title, rows = 3 }: { title: string; rows?: number }) {
  return (
    <section className="ct-dash-panel ct-dash-panel--loading" aria-busy="true" aria-label={`${title} loading`}>
      <h2 className="ct-dash-panel__title">{title}</h2>
      <div className="ct-skeleton-lines">
        {Array.from({ length: rows }).map((_, i) => (
          <span key={i} className={`ct-skeleton-line${i === 0 ? " is-wide" : ""}`} />
        ))}
      </div>
    </section>
  );
}

export default function DashboardPage() {
  const router = useRouter();
  const pathname = usePathname();
  const [tabQuery, setTabQuery] = useState<string | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const photosInputRef = useRef<HTMLInputElement>(null);
  /** Next file-picker result: normal batch vs one combined lot. */
  const uploadPickModeRef = useRef<"batch" | "single_lot">("batch");
  /** True after "Add one lot" camera flow until multi-file pick, upload, clear, or picker cancel. Chains camera opens on mobile. */
  const singleLotCaptureChainingRef = useRef(false);
  /** Timestamp of last native file/camera picker open — skip bfcache reload briefly after return. */
  const nativePickerOpenedAtRef = useRef(0);
  const folderPickRef = useRef<FolderPickPreview | null>(null);
  const scrollToStagingPendingRef = useRef(false);
  const stagingAwaitingGeminiJobIdRef = useRef<string | null>(null);
  const stagingAwaitingGeminiTotalRef = useRef(0);
  const stagingAwaitingGeminiSeenRef = useRef<Set<number>>(new Set());
  /** Inline multi-snap camera (getUserMedia); avoids iOS blocking repeated file-picker opens. */
  const lotCameraVideoRef = useRef<HTMLVideoElement | null>(null);
  /** Probed CSS quarter-turn for the visible ``<video>`` preview. */
  const [lotCameraVideoCssRotation, setLotCameraVideoCssRotation] = useState(0);
  const lotCameraVideoCssRotationRef = useRef(0);
  /** Remount the ``<video>`` after iOS backgrounds the tab (preview black, capture still works). */
  const [lotCameraVideoMountKey, setLotCameraVideoMountKey] = useState(0);
  const lotCameraResumeTimerRef = useRef<number | null>(null);
  /** Opens the device camera app (``capture``) while the one-lot dialog stays open. */
  const lotCameraNativeInputRef = useRef<HTMLInputElement | null>(null);
  /** True while the OS camera sheet is open — inline preview must stay suspended. */
  const lotCameraNativePickerOpenRef = useRef(false);
  const lotCameraStreamRef = useRef<MediaStream | null>(null);
  const lotCameraSnapsRef = useRef<File[]>([]);
  const [lotCameraOpen, setLotCameraOpen] = useState(false);
  const [lotCameraStream, setLotCameraStream] = useState<MediaStream | null>(null);
  const [lotCameraSnaps, setLotCameraSnaps] = useState<File[]>([]);
  const [lotCameraSnapThumbUrls, setLotCameraSnapThumbUrls] = useState<string[]>([]);
  const [lotCameraFinishing, setLotCameraFinishing] = useState(false);
  const [lotCameraPreviewReady, setLotCameraPreviewReady] = useState(false);
  /** Bumps when orientation or video dimensions change so preview rotation recalculates. */
  const [lotCameraPreviewLayoutTick, setLotCameraPreviewLayoutTick] = useState(0);
  /** Index into ``lotCameraSnapThumbUrls`` for full-screen preview, or null. */
  const [lotCameraViewerIndex, setLotCameraViewerIndex] = useState<number | null>(null);
  /** In-app delete confirm — avoids ``window.confirm`` which freezes iOS camera preview. */
  const [lotCameraDeleteConfirmIndex, setLotCameraDeleteConfirmIndex] = useState<number | null>(null);
  /** Optional post-capture edit (rotate + trim edges); null when editor closed. */
  const [lotCameraEditIndex, setLotCameraEditIndex] = useState<number | null>(null);
  const [lotCameraEditRotation, setLotCameraEditRotation] = useState(0);
  const [lotCameraEditTrim, setLotCameraEditTrim] = useState(0);
  const [lotCameraEditBrightness, setLotCameraEditBrightness] = useState(100);
  const [lotCameraEditContrast, setLotCameraEditContrast] = useState(100);
  const [lotCameraEditSaturation, setLotCameraEditSaturation] = useState(100);
  const [lotCameraEditBusy, setLotCameraEditBusy] = useState(false);
  const [lotCameraZoom, setLotCameraZoom] = useState(LOT_CAMERA_ZOOM_MIN);
  const lotCameraZoomRef = useRef(LOT_CAMERA_ZOOM_MIN);
  const lotCameraOpticalMaxRef = useRef(1);
  const lotCameraOpticalAppliedRef = useRef(1);
  const lotCameraDigitalZoomRef = useRef(1);
  const lotCameraTotalMaxRef = useRef(LOT_CAMERA_ZOOM_MAX);
  const [lotCameraOpticalMax, setLotCameraOpticalMax] = useState(1);
  const [lotCameraOpticalApplied, setLotCameraOpticalApplied] = useState(1);
  const [lotCameraZoomMax, setLotCameraZoomMax] = useState(LOT_CAMERA_ZOOM_MAX);
  const lotCameraZoomWrapRef = useRef<HTMLDivElement | null>(null);
  const lotCameraPinchRef = useRef<{ startDist: number; startZoom: number } | null>(null);
  const lotCameraPinchingRef = useRef(false);
  const lotCameraSuppressTapFocusUntilRef = useRef(0);
  const lotCameraTapStartRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const [lotCameraFocusRing, setLotCameraFocusRing] = useState<{
    xPct: number;
    yPct: number;
    key: number;
  } | null>(null);
  const [lotCameraShutterFlash, setLotCameraShutterFlash] = useState(false);
  const lotCameraShutterFlashTimerRef = useRef<number | null>(null);
  const lotCameraStripRef = useRef<HTMLDivElement | null>(null);
  /** Scrollable column inside the camera modal — kept at bottom so Snap/Done stay in view on mobile. */
  const lotCameraScrollRef = useRef<HTMLDivElement | null>(null);
  const lotCameraPersistTimerRef = useRef<number | null>(null);
  const lotCameraOpenRef = useRef(false);
  const singleLotManualSkuRef = useRef("");
  const [lotCameraNativePickerOpen, setLotCameraNativePickerOpen] = useState(false);
  const [lotCameraRecoverPrompt, setLotCameraRecoverPrompt] = useState<{
    files: File[];
    singleLotManualSku?: string;
    savedAt: number;
  } | null>(null);
  const [lotCameraPreviewRestarting, setLotCameraPreviewRestarting] = useState(false);
  const [cameraSaveBackup, setCameraSaveBackup] = useState(false);
  const inventoryFirstLoad = useRef(true);
  const salesLoadId = useRef(0);
  const inventoryLoadId = useRef(0);
  const [token, setToken] = useState<string>(readStoredToken);
  const [accountRole, setAccountRole] = useState("");
  const [accountStandardDescription, setAccountStandardDescription] = useState("");
  const isAccountOwner = isOwnerRole(accountRole);
  const [sales, setSales] = useState<Sale[]>([]);
  const [selectedSaleId, setSelectedSaleId] = useState<string>(readStoredSaleId);
  /** Bumps after bfcache restore or return from lot detail so sales/lots/jobs refetch. */
  const [dataReloadNonce, setDataReloadNonce] = useState(0);
  /** Bumps after upload / run / retry so catalog status refetches immediately. */
  const [catalogPollEpoch, setCatalogPollEpoch] = useState(0);
  const selectedSaleIdRef = useRef<string>("");
  const [newSaleName, setNewSaleName] = useState("");
  const [fillSkuStart, setFillSkuStart] = useState("1001");
  const [fillingSkus, setFillingSkus] = useState(false);
  const [creatingSale, setCreatingSale] = useState(false);
  const [showClosedSales, setShowClosedSales] = useState(readShowClosedSales);
  const [isMasterAdmin, setIsMasterAdmin] = useState(false);
  const [adminLoadAttempted, setAdminLoadAttempted] = useState(false);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminSavingAccountId, setAdminSavingAccountId] = useState("");
  const [adminError, setAdminError] = useState("");
  const [adminAccounts, setAdminAccounts] = useState<AdminAccount[]>([]);
  const [adminSearch, setAdminSearch] = useState("");
  const [adminSortKey, setAdminSortKey] = useState<AdminSortKey>("name");
  const [adminSortDir, setAdminSortDir] = useState<SortDir>("asc");
  const [adminNameDraftById, setAdminNameDraftById] = useState<Record<string, string>>({});
  const [adminEmailDraftById, setAdminEmailDraftById] = useState<Record<string, string>>({});
  const [adminPasswordDraftById, setAdminPasswordDraftById] = useState<Record<string, string>>({});
  const [adminPlanDraftById, setAdminPlanDraftById] = useState<Record<string, string>>({});
  const [adminAnalyticsDraftById, setAdminAnalyticsDraftById] = useState<Record<string, boolean>>({});
  const [adminFacebookDraftById, setAdminFacebookDraftById] = useState<Record<string, boolean>>({});
  const [adminUsage, setAdminUsage] = useState<AdminUsageSummary | null>(null);
  const [adminUsageLoading, setAdminUsageLoading] = useState(false);
  const [adminUsageDays, setAdminUsageDays] = useState(30);
  const [adminCreateName, setAdminCreateName] = useState("");
  const [adminCreateEmail, setAdminCreateEmail] = useState("");
  const [adminCreatePassword, setAdminCreatePassword] = useState("");
  const [adminCreatePlan, setAdminCreatePlan] = useState("beta_free");
  const [adminCreateAnalytics, setAdminCreateAnalytics] = useState(true);
  const [adminCreateFacebook, setAdminCreateFacebook] = useState(true);
  const [adminCreateBusy, setAdminCreateBusy] = useState(false);
  const [adminCreateNotice, setAdminCreateNotice] = useState("");
  const [lots, setLots] = useState<Lot[]>([]);
  /** ``lot_id`` → count of catalog photos whose files are missing on the API host (from ``GET /sales/{id}/photo-health``). */
  const [photoHealthMissing, setPhotoHealthMissing] = useState<Record<string, number>>({});
  const [photoAdds, setPhotoAdds] = useState<PhotoAddLot[]>([]);
  /** Filter ``GET /lots`` to rows with SKU sanity flags (duplicate digit-SKU in sale, or mixed lot numbers in text). */
  const [inventorySkuFlagFilter, setInventorySkuFlagFilter] = useState<
    "" | "duplicate" | "text_mismatch" | "any"
  >("");
  const inventorySkuFlagFilterRef = useRef<"" | "duplicate" | "text_mismatch" | "any">("");
  inventorySkuFlagFilterRef.current = inventorySkuFlagFilter;
  const [jobs, setJobs] = useState<Job[]>([]);
  const [stuckJobs, setStuckJobs] = useState<StuckJob[]>([]);
  const [stuckJobsExpanded, setStuckJobsExpanded] = useState(true);
  const [retryingFailed, setRetryingFailed] = useState(false);
  const [completedJobsExpanded, setCompletedJobsExpanded] = useState(false);
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [stagingSuccess, setStagingSuccess] = useState("");
  const stagingDraftRestoredRef = useRef(false);
  const stagingRestorePendingRef = useRef(false);
  /** Batch id / receiving job for the staged photos, so Upload after a failure or refresh resumes. */
  const webUploadSessionRef = useRef<WebUploadSession | null>(null);
  /** ``uploading`` state lags a double tap by a render; this does not. */
  const uploadInFlightRef = useRef(false);
  /** Shown during multi-request folder uploads (large batches). */
  const [uploadProgress, setUploadProgress] = useState("");
  /** When set, top-level subfolders named with 2–6 digits (e.g. ``035/``) set each lot's SKU on finalize. */
  const [inheritSkuFromSubfolder, setInheritSkuFromSubfolder] = useState(false);
  const [exporting, setExporting] = useState<"" | "markdown" | "json" | "csv" | "pdf">("");
  const [saleZipExport, setSaleZipExport] = useState<SaleZipExport | null>(null);
  const [saleZipBusy, setSaleZipBusy] = useState(false);
  const [saleHeroZipExport, setSaleHeroZipExport] = useState<SaleZipExport | null>(null);
  const [auctionHeroZipExport, setAuctionHeroZipExport] = useState<SaleZipExport | null>(null);
  const [auctionHeroZipBusy, setAuctionHeroZipBusy] = useState(false);
  const [saleHeroZipBusy, setSaleHeroZipBusy] = useState(false);
  const [lotPostedSaleFilter, setLotPostedSaleFilter] = useState<
    "all" | "picked" | "other" | "unposted" | "sold" | "unsold" | "live"
  >("all");
  const [lotsSortKey, setLotsSortKey] = useState<LotsSortKey>("sku");
  const [lotsSortDir, setLotsSortDir] = useState<SortDir>("asc");
  const [ctSellerPostedRefreshBusy, setCtSellerPostedRefreshBusy] = useState(false);
  const [ctSellerRemoteSales, setCtSellerRemoteSales] = useState<CTSellerRemoteSale[]>([]);
  const [ctSellerPickId, setCtSellerPickId] = useState("");
  const [auctionReserveLots, setAuctionReserveLots] = useState<Lot[]>([]);
  const [auctionReserveBusy, setAuctionReserveBusy] = useState(false);
  const [auctionReserveNonce, setAuctionReserveNonce] = useState(0);
  const [ctSellerBulkBusy, setCtSellerBulkBusy] = useState(false);
  const [ctSellerBulkMsg, setCtSellerBulkMsg] = useState("");
  const [ctSellerBulkErr, setCtSellerBulkErr] = useState("");
  const [ctSellerLotErrors, setCtSellerLotErrors] = useState<Record<string, { sku: string; message: string }>>({});
  /** Lots checked in the table. Post uses this when any are checked; Regenerate AI always does. */
  const [ctSellerPostSelected, setCtSellerPostSelected] = useState<Set<string>>(() => new Set());
  const [aiRegenBusy, setAiRegenBusy] = useState(false);
  const [aiRegenProgress, setAiRegenProgress] = useState<AiRegenProgress | null>(null);
  const [aiRegenActiveIds, setAiRegenActiveIds] = useState<Set<string>>(() => new Set());
  const aiRegenRunRef = useRef(0);
  const [facebookConfigured, setFacebookConfigured] = useState(false);
  const [facebookLotIds, setFacebookLotIds] = useState<string[] | null>(null);
  const [pendingMoveLotIds, setPendingMoveLotIds] = useState<string[] | null>(null);
  const [pullingCtSellerSales, setPullingCtSellerSales] = useState(false);
  const [pullCtSellerSalesMsg, setPullCtSellerSalesMsg] = useState("");
  const [heroSaleColor, setHeroSaleColor] = useState<"studio" | "white" | "gray">("studio");
  const [heroSaleBusy, setHeroSaleBusy] = useState(false);
  const [heroSaleLive, setHeroSaleLive] = useState(false);
  const [heroSaleNote, setHeroSaleNote] = useState("");
  const [heroThumbNonce, setHeroThumbNonce] = useState(0);
  const heroSaleStartRef = useRef(false);
  const heroSaleLiveIdRef = useRef("");
  const [folderPick, setFolderPick] = useState<FolderPickPreview | null>(null);
  /** Full-screen preview index for staged upload thumbnails, or null. */
  const [stagingViewerIndex, setStagingViewerIndex] = useState<number | null>(null);
  /** Post-stage edit (rotate + trim) for one staged file. */
  const [stagingEditIndex, setStagingEditIndex] = useState<number | null>(null);
  const [stagingEditRotation, setStagingEditRotation] = useState(0);
  const [stagingEditTrim, setStagingEditTrim] = useState(0);
  const [stagingEditBrightness, setStagingEditBrightness] = useState(100);
  const [stagingEditContrast, setStagingEditContrast] = useState(100);
  const [stagingEditSaturation, setStagingEditSaturation] = useState(100);
  const [stagingEditBusy, setStagingEditBusy] = useState(false);
  /** Fixed jump scroll buttons when the dashboard is taller than the viewport. */
  const [showDashboardScrollJumpNav, setShowDashboardScrollJumpNav] = useState(false);
  /** Optional lot/tape marking for one-lot uploads (camera + file picker). */
  const [singleLotManualSku, setSingleLotManualSku] = useState("");
  /** One loading row per catalog photo while the active job runs (SSE). */
  const [photoPendingSlots, setPhotoPendingSlots] = useState<PhotoPendingSlot[]>([]);
  const [inInventoryPhase, setInInventoryPhase] = useState(false);
  /** Single-lot pipeline stage from SSE ``batch_phase`` (triage → listing → Pro). */
  const [pipelinePhase, setPipelinePhase] = useState<string | null>(null);
  /** Post-triage selection: which filenames are sent to Pro / listing Flash (SSE ``pipeline_selection``). */
  const [pipelinePhotoSelection, setPipelinePhotoSelection] = useState<PipelinePhotoSelection | null>(
    null
  );
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [cancelNotice, setCancelNotice] = useState("");
  /** Server-reported position in the post-Gemini catalog merge loop (SSE ``inventory_step``). */
  const [catalogStepProgress, setCatalogStepProgress] = useState<{
    index: number;
    total: number;
    fileName: string;
  } | null>(null);
  /** Bumps when returning to the tab so ``EventSource`` reconnects and replays recent SSE (mobile sleep / flaky LTE). */
  const [jobSseSession, setJobSseSession] = useState(0);
  const toastApi = useToast();
  const sseRetryAfterErrorRef = useRef(0);
  /** Dashboard progress table + SSE follow this upload's job, not an older concurrent run. */
  const liveProgressJobIdRef = useRef<string | null>(null);
  const [liveProgressJobId, setLiveProgressJobId] = useState<string | null>(null);

  const dashboardTabs = useMemo(
    () => DASHBOARD_TABS.filter((tab) => !tab.ownerOnly || isMasterAdmin).map(({ id, label }) => ({ id, label })),
    [isMasterAdmin]
  );
  const activeTab = useMemo(
    () => parseDashboardTab(tabQuery, isMasterAdmin),
    [tabQuery, isMasterAdmin]
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      setTabQuery(params.get(DASHBOARD_TAB_QUERY_KEY));
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);
  const selectDashboardTab = useCallback(
    (tab: DashboardTab) => {
      const next = parseDashboardTab(tab, isMasterAdmin);
      const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
      if (next === "overview") params.delete(DASHBOARD_TAB_QUERY_KEY);
      else params.set(DASHBOARD_TAB_QUERY_KEY, next);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
      setTabQuery(next === "overview" ? null : next);
    },
    [isMasterAdmin, pathname, router]
  );

  const addToast = useCallback((message: string, tone: ToastTone = "info") => {
    toastApi.push(message, tone);
  }, [toastApi]);

  const toggleLotsSort = useCallback((key: LotsSortKey) => {
    setLotsSortKey((prevKey) => {
      if (prevKey === key) {
        setLotsSortDir((prevDir) => (prevDir === "asc" ? "desc" : "asc"));
        return prevKey;
      }
      setLotsSortDir(key === "price" || key === "photos" ? "desc" : "asc");
      return key;
    });
  }, []);
  const toggleAdminSort = useCallback((key: AdminSortKey) => {
    setAdminSortKey((prevKey) => {
      if (prevKey === key) {
        setAdminSortDir((prevDir) => (prevDir === "asc" ? "desc" : "asc"));
        return prevKey;
      }
      setAdminSortDir(key === "usage" ? "desc" : "asc");
      return key;
    });
  }, []);

  folderPickRef.current = folderPick;
  selectedSaleIdRef.current = selectedSaleId;
  lotCameraOpenRef.current = lotCameraOpen;
  singleLotManualSkuRef.current = singleLotManualSku;

  const busyProcessing = jobs.some((j) => j.status === "processing");
  const busyProcessingRef = useRef(false);
  busyProcessingRef.current = busyProcessing;
  const processingJob = useMemo(() => {
    const active = jobs.filter((j) => j.status === "processing");
    if (!active.length) return null;
    const preferred = liveProgressJobIdRef.current ?? liveProgressJobId;
    if (preferred) {
      const hit = active.find((j) => j.id === preferred);
      if (hit) return hit;
    }
    return (
      [...active].sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))[0] ?? null
    );
  }, [jobs, liveProgressJobId]);
  const processingJobId = processingJob?.id ?? null;

  useEffect(() => {
    if (!processingJob || processingJob.status !== "processing") return;
    const total = processingJob.progress_total || 0;
    const done = processingJob.progress_done || 0;
    const phase = processingJob.progress_phase || null;
    const jobId = processingJob.id;
    if (phase && phase !== "completed" && phase !== "failed") {
      setPipelinePhase((prev) => prev ?? phase);
      if (phase === "inventory") setInInventoryPhase(true);
    }
    if (total < 1) return;
    const fileName = processingJob.progress_file_name || "";
    setPhotoPendingSlots((prev) => {
      if (prev.length === total && prev[0]?.jobId === jobId) {
        const sseDone = prev.filter((s) => s.status === "analyzed").length;
        if (sseDone >= done) return prev;
        return prev.map((s, i) =>
          i < done && s.status === "queued" ? { ...s, status: "analyzed" as const } : s
        );
      }
      if (prev.length > 0 && prev[0]?.jobId === jobId) return prev;
      return Array.from({ length: total }, (_, i) => ({
        id: `${jobId}-slot-${i}`,
        jobId,
        index: i,
        total,
        status: i < done ? "analyzed" : "queued",
        fileName: i === done - 1 ? fileName : ""
      }));
    });
  }, [
    processingJob?.id,
    processingJob?.status,
    processingJob?.progress_done,
    processingJob?.progress_total,
    processingJob?.progress_phase,
    processingJob?.progress_file_name
  ]);
  const photoHealthLotCount = useMemo(
    () => Object.keys(photoHealthMissing).length,
    [photoHealthMissing]
  );
  const photoAddsByLot = useMemo(() => {
    const byLot = new Map<string, PhotoAddLot>();
    for (const row of photoAdds) byLot.set(row.lot_id, row);
    return byLot;
  }, [photoAdds]);

  const { activeJobs, completedJobs, queuedJobCount } = useMemo(() => {
    const active: Job[] = [];
    const completed: Job[] = [];
    let queuedCount = 0;
    for (const j of jobs) {
      if (j.status === "completed" || jobOrphanUploadAlreadyOnSale(j, lots, jobs)) {
        completed.push(j);
      } else {
        active.push(j);
        if (j.status === "queued") queuedCount += 1;
      }
    }
    return { activeJobs: active, completedJobs: completed, queuedJobCount: queuedCount };
  }, [jobs, lots]);
  const retryableFailedJobs = useMemo(
    () => activeJobs.filter((job) => jobCanRetryCatalog(job)),
    [activeJobs]
  );
  const selectedSale = useMemo(() => sales.find((s) => s.id === selectedSaleId) ?? null, [sales, selectedSaleId]);
  const selectedSaleClosed = Boolean(selectedSale?.closed_at);
  const salesForPicker = useMemo(
    () => (showClosedSales ? sales : sales.filter((s) => !s.closed_at)),
    [sales, showClosedSales]
  );
  const ctSellerUnpostedEligible = useMemo(
    () => lots.filter((l) => lotEligibleForCtSellerPost(l)).length,
    [lots]
  );
  const ctSellerEligibleIds = useMemo(
    () => lots.filter((l) => lotEligibleForCtSellerPost(l)).map((l) => l.id),
    [lots]
  );
  const ctSellerSelectedCount = useMemo(() => {
    let n = 0;
    for (const id of ctSellerPostSelected) {
      if (ctSellerEligibleIds.includes(id)) n += 1;
    }
    return n;
  }, [ctSellerPostSelected, ctSellerEligibleIds]);
  const ctSellerAllEligibleSelected =
    ctSellerEligibleIds.length > 0 && ctSellerSelectedCount === ctSellerEligibleIds.length;
  const moveLotIds = pendingMoveLotIds ?? Array.from(ctSellerPostSelected);
  const movePostedCount = lots.filter(
    (l) => moveLotIds.includes(l.id) && lotIsPostedToCtSeller(l)
  ).length;
  const pickedCtBidsSaleId = Number(ctSellerPickId || "") || 0;
  const postedAuctionIdCount = useMemo(() => {
    const ids = new Set<number>();
    for (const l of lots) {
      if (lotIsPostedToCtSeller(l) && l.ctseller_sale_id && l.ctseller_sale_id > 0) {
        ids.add(l.ctseller_sale_id);
      }
    }
    return ids.size;
  }, [lots]);
  const ctSellerAuctionOptions = useMemo(() => {
    const byId = new Map<number, CTSellerRemoteSale>();
    for (const sale of ctSellerRemoteSales) byId.set(sale.id, sale);
    for (const lot of lots) {
      const id = lot.ctseller_sale_id;
      if (!id || id <= 0 || !lotIsPostedToCtSeller(lot) || byId.has(id)) continue;
      byId.set(id, { id, title: ctBidsAuctionLabel(id, ctSellerRemoteSales) || `CT Bids #${id}` });
    }
    return [...byId.values()].sort((a, b) =>
      (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" })
    );
  }, [ctSellerRemoteSales, lots]);
  const postedToPickedCount = useMemo(
    () =>
      pickedCtBidsSaleId > 0
        ? lots.filter((l) => lotIsPostedToCtSeller(l) && l.ctseller_sale_id === pickedCtBidsSaleId).length
        : 0,
    [lots, pickedCtBidsSaleId]
  );
  const postedToOtherCount = useMemo(
    () =>
      lots.filter((l) => {
        if (!lotIsPostedToCtSeller(l)) return false;
        if (!l.ctseller_sale_id) return pickedCtBidsSaleId > 0;
        return pickedCtBidsSaleId > 0 && l.ctseller_sale_id !== pickedCtBidsSaleId;
      }).length,
    [lots, pickedCtBidsSaleId]
  );
  const reserveAuctionOptions = useMemo(() => {
    const byId = new Map<number, CTSellerRemoteSale>();
    for (const s of ctSellerRemoteSales) byId.set(s.id, s);
    const extra = [...lots, ...auctionReserveLots];
    for (const l of extra) {
      const id = l.ctseller_sale_id;
      if (id && id > 0 && !byId.has(id)) {
        byId.set(id, { id, title: `CT Bids #${id}` });
      }
    }
    if (pickedCtBidsSaleId > 0 && !byId.has(pickedCtBidsSaleId)) {
      byId.set(pickedCtBidsSaleId, {
        id: pickedCtBidsSaleId,
        title: ctBidsAuctionLabel(pickedCtBidsSaleId, ctSellerRemoteSales) || `CT Bids #${pickedCtBidsSaleId}`
      });
    }
    return [...byId.values()].sort((a, b) =>
      (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" })
    );
  }, [ctSellerRemoteSales, lots, auctionReserveLots, pickedCtBidsSaleId]);
  const soldCount = useMemo(() => lots.filter((l) => lotCtBidsOutcome(l) === "sold").length, [lots]);
  const unsoldCount = useMemo(() => lots.filter((l) => lotCtBidsOutcome(l) === "unsold").length, [lots]);
  const liveOnCtBidsCount = useMemo(
    () => lots.filter((l) => lotCtBidsOutcome(l) === "live" || lotCtBidsOutcome(l) === "unknown").length,
    [lots]
  );
  const visibleLots = useMemo(() => {
    let rows: Lot[];
    if (lotPostedSaleFilter === "unposted") {
      rows = lots.filter((l) => !lotIsPostedToCtSeller(l));
    } else if (lotPostedSaleFilter === "picked") {
      rows = lots.filter((l) => lotIsPostedToCtSeller(l) && l.ctseller_sale_id === pickedCtBidsSaleId);
    } else if (lotPostedSaleFilter === "other") {
      rows = lots.filter((l) => {
        if (!lotIsPostedToCtSeller(l)) return false;
        if (!l.ctseller_sale_id) return true;
        return pickedCtBidsSaleId > 0 && l.ctseller_sale_id !== pickedCtBidsSaleId;
      });
    } else if (lotPostedSaleFilter === "sold") {
      rows = lots.filter((l) => lotCtBidsOutcome(l) === "sold");
    } else if (lotPostedSaleFilter === "unsold") {
      rows = lots.filter((l) => lotCtBidsOutcome(l) === "unsold");
    } else if (lotPostedSaleFilter === "live") {
      rows = lots.filter((l) => lotCtBidsOutcome(l) === "live" || lotCtBidsOutcome(l) === "unknown");
    } else {
      rows = lots;
    }
    if (lotPostedSaleFilter === "sold" || lotPostedSaleFilter === "unsold") {
      if (lotsSortKey === "sku" && lotsSortDir === "asc") {
        return [...rows].sort(compareLotsBySkuPrefix);
      }
      if (lotsSortKey === "sku" && lotsSortDir === "desc") {
        return [...rows].sort((a, b) => compareLotsBySkuPrefix(b, a));
      }
    }
    return [...rows].sort((a, b) => compareLotsForSort(a, b, lotsSortKey, lotsSortDir, ctSellerRemoteSales));
  }, [lots, lotPostedSaleFilter, pickedCtBidsSaleId, lotsSortKey, lotsSortDir, ctSellerRemoteSales]);
  const selectableVisibleIds = useMemo(
    () => visibleLots.filter((lot) => (lot.photo_count || 0) > 0).map((lot) => lot.id),
    [visibleLots]
  );
  const selectableVisibleSelectedCount = useMemo(() => {
    let n = 0;
    for (const id of selectableVisibleIds) {
      if (ctSellerPostSelected.has(id)) n += 1;
    }
    return n;
  }, [selectableVisibleIds, ctSellerPostSelected]);
  const allVisibleLotsSelected =
    selectableVisibleIds.length > 0 && selectableVisibleSelectedCount === selectableVisibleIds.length;
  const regenerateTargets = useMemo(
    () => selectedLotsForRegenerate(visibleLots, ctSellerPostSelected),
    [visibleLots, ctSellerPostSelected]
  );
  const checkedLotsOnPage = useMemo(
    () => lots.filter((lot) => ctSellerPostSelected.has(lot.id)),
    [lots, ctSellerPostSelected]
  );
  const groupLotsBySkuPrefix =
    (lotPostedSaleFilter === "sold" || lotPostedSaleFilter === "unsold") && lotsSortKey === "sku";
  const skuPrefixCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!groupLotsBySkuPrefix) return counts;
    for (const lot of visibleLots) {
      const prefix = lotSkuPrefix(lot.sku);
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
    return counts;
  }, [visibleLots, groupLotsBySkuPrefix]);
  const dashboardStats = useMemo(() => {
    const photoTotal = lots.reduce((n, l) => n + (l.photo_count || 0), 0);
    const withCondition = lots.filter((l) => (l.condition_text || "").trim().length > 0).length;
    return {
      totalLots: lots.length,
      photoTotal,
      withCondition,
      completedJobCount: completedJobs.length
    };
  }, [lots, completedJobs.length]);
  const filteredAdminAccounts = useMemo(() => {
    const q = adminSearch.trim().toLowerCase();
    const filtered = !q
      ? adminAccounts
      : adminAccounts.filter((a) => {
      const name = (a.name || "").toLowerCase();
      const email = (a.owner_email || "").toLowerCase();
      const id = (a.id || "").toLowerCase();
      return name.includes(q) || email.includes(q) || id.includes(q);
    });
    return [...filtered].sort((a, b) => compareAdminAccountsForSort(a, b, adminSortKey, adminSortDir));
  }, [adminAccounts, adminSearch, adminSortDir, adminSortKey]);

  const geminiAnalyzedCount = useMemo(() => {
    if (!photoPendingSlots.length) return { done: 0, total: 0 };
    const total = photoPendingSlots.length;
    const done = photoPendingSlots.filter((s) => s.status === "analyzed").length;
    return { done, total };
  }, [photoPendingSlots]);

  useEffect(() => {
    if (!error) return;
    addToast(error, "error");
    setError("");
  }, [error, addToast]);

  useEffect(() => {
    if (!stagingSuccess) return;
    addToast(stagingSuccess, "success");
    setStagingSuccess("");
  }, [stagingSuccess, addToast]);

  useEffect(() => {
    if (!ctSellerBulkMsg) return;
    addToast(ctSellerBulkMsg, "success");
    setCtSellerBulkMsg("");
  }, [ctSellerBulkMsg, addToast]);

  useEffect(() => {
    if (!ctSellerBulkErr) return;
    addToast(ctSellerBulkErr, "error");
    setCtSellerBulkErr("");
  }, [ctSellerBulkErr, addToast]);

  useEffect(() => {
    try {
      if (sessionStorage.getItem("ct_from_lot_detail") === "1") {
        sessionStorage.removeItem("ct_from_lot_detail");
        setToken(localStorage.getItem("token") || "");
        setDataReloadNonce((n) => n + 1);
      }
    } catch {
      /* private mode */
    }
  }, []);

  function readStagingAwaitingGeminiJobId(): string | null {
    if (stagingAwaitingGeminiJobIdRef.current) return stagingAwaitingGeminiJobIdRef.current;
    try {
      const id = sessionStorage.getItem(STAGING_AWAIT_GEMINI_JOB_KEY);
      if (id) stagingAwaitingGeminiJobIdRef.current = id;
      return id;
    } catch {
      return null;
    }
  }

  function persistStagingAwaitingGemini(jobId: string, totalPhotos: number) {
    stagingAwaitingGeminiJobIdRef.current = jobId;
    stagingAwaitingGeminiTotalRef.current = totalPhotos;
    stagingAwaitingGeminiSeenRef.current = new Set();
    try {
      sessionStorage.setItem(STAGING_AWAIT_GEMINI_JOB_KEY, jobId);
      sessionStorage.setItem(STAGING_AWAIT_GEMINI_TOTAL_KEY, String(totalPhotos));
      sessionStorage.setItem(STAGING_AWAIT_GEMINI_SEEN_KEY, "");
    } catch {
      /* private mode */
    }
  }

  function restoreStagingAwaitingGeminiFromSession() {
    try {
      const jobId = sessionStorage.getItem(STAGING_AWAIT_GEMINI_JOB_KEY);
      if (!jobId) return;
      stagingAwaitingGeminiJobIdRef.current = jobId;
      const total = parseInt(sessionStorage.getItem(STAGING_AWAIT_GEMINI_TOTAL_KEY) || "0", 10);
      stagingAwaitingGeminiTotalRef.current = Number.isFinite(total) ? total : 0;
      const seenRaw = sessionStorage.getItem(STAGING_AWAIT_GEMINI_SEEN_KEY) || "";
      const seen = new Set<number>();
      for (const part of seenRaw.split(",")) {
        const n = parseInt(part, 10);
        if (Number.isFinite(n)) seen.add(n);
      }
      stagingAwaitingGeminiSeenRef.current = seen;
    } catch {
      /* private mode */
    }
  }

  function persistStagingAwaitingGeminiSeen() {
    try {
      const parts = [...stagingAwaitingGeminiSeenRef.current].sort((a, b) => a - b);
      sessionStorage.setItem(STAGING_AWAIT_GEMINI_SEEN_KEY, parts.join(","));
    } catch {
      /* private mode */
    }
  }

  function clearStagingAwaitingGeminiJobId() {
    stagingAwaitingGeminiJobIdRef.current = null;
    stagingAwaitingGeminiTotalRef.current = 0;
    stagingAwaitingGeminiSeenRef.current = new Set();
    try {
      sessionStorage.removeItem(STAGING_AWAIT_GEMINI_JOB_KEY);
      sessionStorage.removeItem(STAGING_AWAIT_GEMINI_TOTAL_KEY);
      sessionStorage.removeItem(STAGING_AWAIT_GEMINI_SEEN_KEY);
    } catch {
      /* private mode */
    }
  }

  function clearStagingAfterAllGeminiPhotos() {
    if (!readStagingAwaitingGeminiJobId()) return;
    clearFolderPick();
    clearStagingAwaitingGeminiJobId();
    setStagingSuccess(
      "All staged photos were sent to Gemini — upload box cleared. Catalog may still be building lots below."
    );
    setError("");
  }

  function noteStagingGeminiPhotoAnalyzed(jobId: string, index: number, totalFromEvent: number) {
    const awaiting = readStagingAwaitingGeminiJobId();
    if (!awaiting || awaiting !== jobId) return;
    let total = stagingAwaitingGeminiTotalRef.current;
    if (total <= 0 && totalFromEvent > 0) {
      total = totalFromEvent;
      stagingAwaitingGeminiTotalRef.current = total;
      try {
        sessionStorage.setItem(STAGING_AWAIT_GEMINI_TOTAL_KEY, String(total));
      } catch {
        /* private mode */
      }
    }
    if (total <= 0) return;
    const seen = stagingAwaitingGeminiSeenRef.current;
    if (seen.has(index)) return;
    seen.add(index);
    persistStagingAwaitingGeminiSeen();
    if (seen.size >= total) {
      clearStagingAfterAllGeminiPhotos();
    }
  }

  function maybeClearStagingAfterJobTerminal(jobId: string, status: string) {
    const awaiting = readStagingAwaitingGeminiJobId();
    if (!awaiting || awaiting !== jobId) return;
    if (status === "failed") {
      setStagingSuccess("");
      setError(
        "Catalog job failed — your staged photos are still in the upload box. Fix the issue in Jobs and tap Run again, or use Clear selection."
      );
      return;
    }
    if (status === "completed" && folderPickRef.current) {
      clearStagingAfterAllGeminiPhotos();
    }
  }

  useEffect(() => {
    if (!token) return;
    restoreStagingAwaitingGeminiFromSession();
    const awaiting = readStagingAwaitingGeminiJobId();
    if (!awaiting) return;
    const total = stagingAwaitingGeminiTotalRef.current;
    const seen = stagingAwaitingGeminiSeenRef.current;
    if (total > 0 && seen.size >= total) {
      clearStagingAfterAllGeminiPhotos();
      stagingDraftRestoredRef.current = true;
      return;
    }
    void apiFetch(`/jobs/${encodeURIComponent(awaiting)}`, token)
      .then((row) => {
        const job = row as Job;
        if (job.status === "failed") {
          maybeClearStagingAfterJobTerminal(job.id, "failed");
          stagingDraftRestoredRef.current = true;
        }
      })
      .catch(() => {
        /* job row may be gone */
      });
  }, [token]);

  useEffect(() => {
    setCameraSaveBackup(readCameraSaveBackupPref());
  }, []);

  useEffect(() => {
    if (!lotCameraOpen) return;
    schedulePersistCameraSessionDraft();
  }, [singleLotManualSku, lotCameraOpen]);

  useEffect(() => {
    if (!token || folderPick || stagingDraftRestoredRef.current) return;
    stagingDraftRestoredRef.current = true;
    stagingRestorePendingRef.current = true;
    void loadStagingDraft().then(async (draft) => {
      if (!draft?.files.length) {
        stagingRestorePendingRef.current = false;
        return;
      }
      const imageFiles = draft.files.map(({ file, uploadRel, uploadName }) => {
        markStabilizedCaptureFile(file);
        if (uploadRel) markStagedUploadRel(file, uploadRel);
        if (uploadName) setUploadName(file, uploadName);
        return file;
      });
      webUploadSessionRef.current = draft.session;
      const built = await createDisplayThumbUrls(imageFiles);
      const thumbUrls = built.map((u) => u ?? "");
      stagingRestorePendingRef.current = false;
      setFolderPick({
        folderLabel: draft.folderLabel,
        imageFiles,
        thumbUrls,
        skippedCount: draft.skippedCount,
        singleLotMode: draft.singleLotMode
      });
      if (draft.singleLotManualSku) setSingleLotManualSku(draft.singleLotManualSku);
      if (draft.saleId) {
        try {
          localStorage.setItem(SALE_STORAGE_KEY, draft.saleId);
        } catch {
          /* private mode */
        }
        setSelectedSaleId(draft.saleId);
      }
      setStagingSuccess(
        draft.session?.jobId
          ? `Restored ${imageFiles.length} staged photo${imageFiles.length === 1 ? "" : "s"} from an upload that did not finish. Tap Upload to resume — photos already on the server are not sent again.`
          : `Restored ${imageFiles.length} staged photo${imageFiles.length === 1 ? "" : "s"} from your last session on this device.`
      );
    });
  }, [token, folderPick]);

  useEffect(() => {
    if (!folderPick?.imageFiles.length) {
      // Mount runs this before the IndexedDB restore resolves; do not wipe the draft it is reading.
      if (!stagingRestorePendingRef.current) void clearStagingDraft();
      return;
    }
    const pick = folderPick;
    const t = window.setTimeout(() => {
      // Name photos in pick order as they are staged, so a refresh or retry keeps the same names.
      const session = webUploadSessionRef.current ?? newWebUploadSession();
      webUploadSessionRef.current = session;
      assignUploadNames(session, pick.imageFiles, stagedRelForUploadName);
      void saveStagingDraft(
        pick,
        { uploadRelOf: stagedUploadRelOrNull, uploadNameOf },
        {
          saleId: selectedSaleId || undefined,
          singleLotManualSku: singleLotManualSku.trim() || undefined,
          session
        }
      ).catch(() => {
        /* quota / private mode — staging still works in memory */
      });
    }, 500);
    return () => window.clearTimeout(t);
  }, [folderPick, selectedSaleId, singleLotManualSku]);

  useEffect(() => {
    if (!scrollToStagingPendingRef.current || !folderPick?.imageFiles.length) return;
    if (scrollStagingUploadBoxIntoView()) {
      scrollToStagingPendingRef.current = false;
    }
  }, [folderPick]);

  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      // Returning from the OS photo/camera picker restores bfcache; refetching here flashes
      // "Loading dashboard…" and drops the sticky upload bar until fetches finish.
      if (Date.now() - nativePickerOpenedAtRef.current < 60_000) return;
      try {
        setToken(localStorage.getItem("token") || "");
        setDataReloadNonce((n) => n + 1);
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    setSaleZipExport(null);
    setSaleHeroZipExport(null);
  }, [selectedSaleId]);

  useEffect(() => {
    setAuctionHeroZipExport(null);
  }, [pickedCtBidsSaleId]);

  /** Refresh/close during multipart upload aborts the request and clears staging — warn first. */
  useEffect(() => {
    if (typeof window === "undefined" || !uploading) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [uploading]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => {
      const doc = document.documentElement;
      setShowDashboardScrollJumpNav(doc.scrollHeight > window.innerHeight + 120);
    };
    update();
    window.addEventListener("resize", update, { passive: true });
    window.addEventListener("scroll", update, { passive: true });
    const t1 = window.setTimeout(update, 400);
    const t2 = window.setTimeout(update, 1500);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update);
    };
  }, [
    lots.length,
    jobs.length,
    folderPick,
    lotCameraOpen,
    lotCameraSnaps.length,
    photoPendingSlots.length,
    uploadProgress,
    inInventoryPhase,
    catalogStepProgress,
    saleZipExport,
    saleHeroZipExport,
    dataReloadNonce,
    selectedSaleId,
    saleZipBusy,
    loading
  ]);

  /** After returning from lot detail via ``Back to dashboard``, scroll to where Details was opened. */
  useEffect(() => {
    if (typeof window === "undefined" || !token || loading) return;
    let cancelled = false;
    let yToRestore: number | null = null;
    try {
      if (sessionStorage.getItem(DASHBOARD_SCROLL_RESTORE_PENDING_KEY) !== "1") return;
      const raw = sessionStorage.getItem(DASHBOARD_SCROLL_Y_KEY);
      const rawAt = sessionStorage.getItem(DASHBOARD_SCROLL_SAVED_AT_KEY);
      const savedAt = rawAt !== null ? Number.parseInt(rawAt, 10) : NaN;
      if (
        !Number.isFinite(savedAt) ||
        Date.now() - savedAt > DASHBOARD_SCROLL_MAX_AGE_MS
      ) {
        sessionStorage.removeItem(DASHBOARD_SCROLL_RESTORE_PENDING_KEY);
        if (raw !== null) sessionStorage.removeItem(DASHBOARD_SCROLL_Y_KEY);
        sessionStorage.removeItem(DASHBOARD_SCROLL_SAVED_AT_KEY);
        return;
      }
      const y = raw !== null ? Number.parseFloat(raw) : NaN;
      if (!Number.isFinite(y) || y < 0) {
        sessionStorage.removeItem(DASHBOARD_SCROLL_RESTORE_PENDING_KEY);
        if (raw !== null) sessionStorage.removeItem(DASHBOARD_SCROLL_Y_KEY);
        sessionStorage.removeItem(DASHBOARD_SCROLL_SAVED_AT_KEY);
        return;
      }
      yToRestore = y;
    } catch {
      return;
    }

    const apply = () => {
      if (cancelled || yToRestore === null) return;
      window.scrollTo({ top: yToRestore, behavior: "auto" });
    };
    apply();
    const raf = window.requestAnimationFrame(apply);
    const t1 = window.setTimeout(apply, 80);
    const t2 = window.setTimeout(apply, 280);
    const t3 = window.setTimeout(apply, 700);
    const tClear = window.setTimeout(() => {
      if (cancelled) return;
      try {
        sessionStorage.removeItem(DASHBOARD_SCROLL_RESTORE_PENDING_KEY);
        sessionStorage.removeItem(DASHBOARD_SCROLL_Y_KEY);
        sessionStorage.removeItem(DASHBOARD_SCROLL_SAVED_AT_KEY);
      } catch {
        /* private mode */
      }
    }, 900);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(tClear);
    };
  }, [loading, token, lots.length, jobs.length, dataReloadNonce]);

  useEffect(() => {
    if (!token || !saleZipExport?.id) return;
    if (saleZipExport.status !== "queued" && saleZipExport.status !== "processing") return;
    const id = saleZipExport.id;
    let cancelled = false;
    let intervalId: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      try {
        const row = (await apiFetch(`/exports/sale-photos-zip/${encodeURIComponent(id)}`, token)) as SaleZipExport;
        if (!cancelled) setSaleZipExport(row);
        if (row.ready || row.status === "failed") {
          cancelled = true;
          if (intervalId !== undefined) window.clearInterval(intervalId);
        }
      } catch {
        /* keep last row; user can refresh */
      }
    };
    intervalId = window.setInterval(() => void tick(), 2500);
    void tick();
    return () => {
      cancelled = true;
      if (intervalId !== undefined) window.clearInterval(intervalId);
    };
  }, [token, saleZipExport?.id]);

  useEffect(() => {
    if (!token || !saleHeroZipExport?.id) return;
    if (saleHeroZipExport.status !== "queued" && saleHeroZipExport.status !== "processing") return;
    const id = saleHeroZipExport.id;
    let cancelled = false;
    let intervalId: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      try {
        const row = (await apiFetch(`/exports/sale-photos-zip/${encodeURIComponent(id)}`, token)) as SaleZipExport;
        if (!cancelled) setSaleHeroZipExport(row);
        if (row.ready || row.status === "failed") {
          cancelled = true;
          if (intervalId !== undefined) window.clearInterval(intervalId);
        }
      } catch {
        /* keep last row; user can refresh */
      }
    };
    intervalId = window.setInterval(() => void tick(), 2500);
    void tick();
    return () => {
      cancelled = true;
      if (intervalId !== undefined) window.clearInterval(intervalId);
    };
  }, [token, saleHeroZipExport?.id]);

  useEffect(() => {
    if (!token || !auctionHeroZipExport?.id) return;
    if (auctionHeroZipExport.status !== "queued" && auctionHeroZipExport.status !== "processing") return;
    const id = auctionHeroZipExport.id;
    let cancelled = false;
    let intervalId: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      try {
        const row = (await apiFetch(`/exports/sale-photos-zip/${encodeURIComponent(id)}`, token)) as SaleZipExport;
        if (!cancelled) setAuctionHeroZipExport(row);
        if (row.ready || row.status === "failed") {
          cancelled = true;
          if (intervalId !== undefined) window.clearInterval(intervalId);
        }
      } catch {
        /* keep last row */
      }
    };
    intervalId = window.setInterval(() => void tick(), 2500);
    void tick();
    return () => {
      cancelled = true;
      if (intervalId !== undefined) window.clearInterval(intervalId);
    };
  }, [token, auctionHeroZipExport?.id]);

  useEffect(() => {
    if (!token) {
      setAccountRole("");
      return;
    }
    let cancelled = false;
    void apiFetch("/auth/me", token)
      .then((data) => {
        const role = String((data as { role?: string }).role || "");
        rememberAccountRole(role);
        if (!cancelled && isClientRole(role)) {
          router.replace("/client");
          return;
        }
        if (!cancelled) {
          setAccountRole(role);
          setAccountStandardDescription(
            String((data as { standard_description?: string }).standard_description || "")
          );
        }
      })
      .catch(() => {
        if (!cancelled) setAccountRole("");
      });
    void apiFetch("/integrations/facebook/status", token)
      .then((data) => {
        if (!cancelled) setFacebookConfigured(Boolean((data as { configured?: boolean }).configured));
      })
      .catch(() => {
        if (!cancelled) setFacebookConfigured(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    const t = localStorage.getItem("token") || "";
    setToken(t);
    if (t && isClientRole(storedAccountRole())) {
      setLoading(false);
      router.replace("/client");
      return;
    }
    if (!t) {
      inventoryFirstLoad.current = true;
      setLoading(false);
      setSales([]);
      setSelectedSaleId("");
      return;
    }
    if (inventoryFirstLoad.current) {
      setLoading(true);
    }
    const loadId = ++salesLoadId.current;
    void withNetworkRetry(() => apiFetch("/sales", t))
      .then((sl) => {
        if (loadId !== salesLoadId.current) return;
        setError("");
        const arr = sl as Sale[];
        setSales(arr);
        if (!arr.length) {
          setSelectedSaleId("");
          setLots([]);
          setJobs([]);
          setStuckJobs([]);
          setLoading(false);
          return;
        }
        setSelectedSaleId((prev) => {
          if (prev && arr.some((s) => s.id === prev)) return prev;
          const stored = localStorage.getItem(SALE_STORAGE_KEY);
          if (stored && arr.some((s) => s.id === stored)) return stored;
          return arr[0]!.id;
        });
      })
      .catch((e) => {
        if (loadId !== salesLoadId.current) return;
        const msg = e instanceof Error ? e.message : "Load failed";
        if (isAuthFailureMessage(msg)) {
          localStorage.removeItem("token");
          setToken("");
          router.replace("/");
          return;
        }
        setError(msg);
      })
      .finally(() => {
        if (loadId !== salesLoadId.current) return;
        if (!inventoryFirstLoad.current) {
          setLoading(false);
        }
      });
  }, [router, dataReloadNonce]);

  useEffect(() => {
    try {
      localStorage.setItem(SHOW_CLOSED_SALES_KEY, showClosedSales ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, [showClosedSales]);

  useEffect(() => {
    if (!token || !selectedSaleId) {
      setHeroSaleBusy(false);
      setHeroSaleNote("");
      return;
    }
    let cancelled = false;
    const saleId = selectedSaleId;
    if (!heroSaleStartRef.current) {
      heroSaleLiveIdRef.current = "";
      setHeroSaleBusy(false);
      setHeroSaleLive(false);
    }
    setHeroSaleNote("");
    void apiFetch(`/sales/${encodeURIComponent(saleId)}/hero-background`, token)
      .then((raw) => {
        if (cancelled || heroSaleStartRef.current) return;
        const st = raw as {
          running?: boolean;
          done?: number;
          total?: number;
          current_sku?: string | null;
        };
        if (st.running) {
          heroSaleLiveIdRef.current = saleId;
          setHeroSaleBusy(true);
          setHeroSaleLive(true);
          const sku = st.current_sku ? ` · ${st.current_sku}` : "";
          setHeroSaleNote(`AI backgrounds ${st.done || 0} of ${st.total || 0}${sku}`);
        } else if (!heroSaleStartRef.current) {
          setHeroSaleBusy(false);
          setHeroSaleLive(false);
        }
      })
      .catch(() => {
        if (!cancelled && !heroSaleStartRef.current) {
          setHeroSaleBusy(false);
          setHeroSaleLive(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, selectedSaleId]);

  useEffect(() => {
    if (!token || !selectedSaleId || !heroSaleLive) return;
    let stop = false;
    const saleId = selectedSaleId;
    const tick = async () => {
      try {
        const st = (await apiFetch(`/sales/${encodeURIComponent(saleId)}/hero-background`, token)) as {
          running?: boolean;
          done?: number;
          total?: number;
          updated?: number;
          failed?: number;
          skipped?: number;
          current_sku?: string | null;
          last_error?: string | null;
        };
        if (stop || heroSaleLiveIdRef.current !== saleId) return;
        if (st.running) {
          const sku = st.current_sku ? ` · ${st.current_sku}` : "";
          setHeroSaleNote(`AI backgrounds ${st.done || 0} of ${st.total || 0}${sku}`);
          return;
        }
        heroSaleLiveIdRef.current = "";
        const updated = st.updated || 0;
        const skipped = st.skipped || 0;
        const failed = st.failed || 0;
        const parts = [`AI background on ${updated} first photo${updated === 1 ? "" : "s"}.`];
        if (skipped) parts.push(`${skipped} lot${skipped === 1 ? "" : "s"} had no listing photo.`);
        if (failed) parts.push(`${failed} could not be changed.`);
        if (failed && st.last_error) parts.push(st.last_error);
        setHeroSaleNote(parts.join(" "));
        setHeroSaleBusy(false);
        setHeroSaleLive(false);
        setHeroThumbNonce((n) => n + 1);
        setDataReloadNonce((n) => n + 1);
      } catch {
        if (!stop) {
          setHeroSaleBusy(false);
          setHeroSaleLive(false);
        }
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [token, selectedSaleId, heroSaleLive]);

  useEffect(() => {
    if (showClosedSales || !sales.length) return;
    const current = sales.find((s) => s.id === selectedSaleId);
    if (current && !current.closed_at) return;
    const open = sales.find((s) => !s.closed_at);
    setSelectedSaleId(open?.id || "");
  }, [showClosedSales, sales, selectedSaleId]);

  useEffect(() => {
    if (!token || !selectedSaleId) {
      setPhotoAdds([]);
      return;
    }
    const t = token;
    if (inventoryFirstLoad.current) {
      setLoading(true);
    }
    localStorage.setItem(SALE_STORAGE_KEY, selectedSaleId);
    const loadId = ++inventoryLoadId.current;
    const skuQ =
      inventorySkuFlagFilter === ""
        ? ""
        : `&sku_flags=${encodeURIComponent(inventorySkuFlagFilter)}`;
    void withNetworkRetry(() =>
      apiFetch(`/lots?sale_id=${encodeURIComponent(selectedSaleId)}&listing_channel=ctseller${skuQ}`, t)
    )
      .then((lotsData) => {
        if (loadId !== inventoryLoadId.current) return;
        setError("");
        setLots(lotsData as Lot[]);
        inventoryFirstLoad.current = false;
        setLoading(false);
        const loaded = lotsData as Lot[];
        const needsAuctionLookup = loaded.some(
          (l) =>
            lotIsPostedToCtSeller(l) &&
            ((l.ctseller_sale_id == null || l.ctseller_sale_id <= 0) || !l.ctseller_item_status)
        );
        if (needsAuctionLookup) {
          void apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/refresh-ctseller-auctions`, t, {
            method: "POST"
          })
            .then(() =>
              apiFetch(
                `/lots?sale_id=${encodeURIComponent(selectedSaleId)}&listing_channel=ctseller${skuQ}`,
                t
              )
            )
            .then((fresh) => {
              if (loadId !== inventoryLoadId.current) return;
              setLots(fresh as Lot[]);
            })
            .catch(() => {
              /* Keep Posted without auction names if CT Seller lookup fails. */
            });
        }
      })
      .catch((e) => {
        if (loadId !== inventoryLoadId.current) return;
        const msg = e instanceof Error ? e.message : "Load failed";
        if (isAuthFailureMessage(msg)) {
          localStorage.removeItem("token");
          setToken("");
          router.replace("/");
          return;
        }
        setError(msg);
        inventoryFirstLoad.current = false;
        setLoading(false);
      });
    void apiFetch(`/jobs?sale_id=${encodeURIComponent(selectedSaleId)}`, t)
      .then((jobsData) => {
        if (loadId !== inventoryLoadId.current) return;
        setJobs(jobsData as Job[]);
      })
      .catch((e) => {
        if (loadId !== inventoryLoadId.current) return;
        const msg = e instanceof Error ? e.message : "Load failed";
        if (isAuthFailureMessage(msg)) {
          localStorage.removeItem("token");
          setToken("");
          router.replace("/");
        }
      });
    void apiFetch(`/jobs/stuck?sale_id=${encodeURIComponent(selectedSaleId)}`, t)
      .then((stuckData) => {
        if (loadId !== inventoryLoadId.current) return;
        setStuckJobs(stuckJobsFromResponse(stuckData));
      })
      .catch(() => {
        if (loadId !== inventoryLoadId.current) return;
        setStuckJobs([]);
      });
    void apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/photo-health`, t)
      .then((d) => {
        if (loadId !== inventoryLoadId.current) return;
        setPhotoHealthMissing(photoHealthMapFromResponse(d));
      })
      .catch(() => {
        if (loadId !== inventoryLoadId.current) return;
        setPhotoHealthMissing({});
      });
    setPhotoAdds([]);
    void apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/photo-adds`, t)
      .then((d) => {
        if (loadId !== inventoryLoadId.current) return;
        setPhotoAdds(photoAddsFromResponse(d));
      })
      .catch(() => {
        if (loadId !== inventoryLoadId.current) return;
        setPhotoAdds([]);
      });
  }, [token, selectedSaleId, router, dataReloadNonce, inventorySkuFlagFilter]);

  useEffect(() => {
    if (!token) {
      setIsMasterAdmin(false);
      setAdminLoadAttempted(false);
      setAdminAccounts([]);
      setAdminPlanDraftById({});
      setAdminNameDraftById({});
      setAdminEmailDraftById({});
      setAdminPasswordDraftById({});
      setAdminAnalyticsDraftById({});
      setAdminFacebookDraftById({});
      setAdminError("");
      return;
    }
    let cancelled = false;
    setAdminLoading(true);
    setAdminLoadAttempted(true);
    setAdminError("");
    void apiFetch("/admin/accounts", token)
      .then((rows) => {
        if (cancelled) return;
        const arr = rows as AdminAccount[];
        setAdminAccounts(arr);
        setIsMasterAdmin(true);
        const drafts: Record<string, string> = {};
        const nameDrafts: Record<string, string> = {};
        const emailDrafts: Record<string, string> = {};
        const analyticsDrafts: Record<string, boolean> = {};
        const facebookDrafts: Record<string, boolean> = {};
        arr.forEach((a) => {
          drafts[a.id] = a.plan_code || "beta_free";
          nameDrafts[a.id] = a.name || "";
          emailDrafts[a.id] = a.owner_email || "";
          analyticsDrafts[a.id] = a.feature_analytics !== false;
          facebookDrafts[a.id] = a.feature_facebook !== false;
        });
        setAdminNameDraftById(nameDrafts);
        setAdminEmailDraftById(emailDrafts);
        setAdminPasswordDraftById({});
        setAdminPlanDraftById(drafts);
        setAdminAnalyticsDraftById(analyticsDrafts);
        setAdminFacebookDraftById(facebookDrafts);
        setAdminUsageLoading(true);
        void apiFetch(`/admin/analytics?since_days=${adminUsageDays}`, token)
          .then((u) => {
            if (!cancelled) setAdminUsage(u as AdminUsageSummary);
          })
          .catch(() => {
            if (!cancelled) setAdminUsage(null);
          })
          .finally(() => {
            if (!cancelled) setAdminUsageLoading(false);
          });
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : "Could not load admin accounts";
        if (msg.includes("403") || msg.toLowerCase().includes("master admin")) {
          setIsMasterAdmin(false);
          setAdminAccounts([]);
          setAdminNameDraftById({});
          setAdminEmailDraftById({});
          setAdminPasswordDraftById({});
          setAdminPlanDraftById({});
          setAdminUsage(null);
          return;
        }
        setIsMasterAdmin(false);
        setAdminError(msg);
      })
      .finally(() => {
        if (!cancelled) setAdminLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, dataReloadNonce]);

  useEffect(() => {
    if (!token) {
      setCtSellerRemoteSales([]);
      return;
    }
    let cancelled = false;
    // Defer so first-paint /sales + /lots are not competing with CT Seller HTTP for the API pool
    // while the phone is uploading.
    const timer = window.setTimeout(() => {
      void apiFetch("/sales/sync-from-ctseller", token, { method: "POST" })
        .then((raw) => {
          if (cancelled) return;
          const out = raw as CtsellerSaleSync;
          if (Array.isArray(out.remote_sales)) {
            setCtSellerRemoteSales(out.remote_sales);
          }
          if (Array.isArray(out.sales) && out.sales.length >= 0) {
            const arr = out.sales;
            setSales(arr);
            if (arr.length) {
              setSelectedSaleId((prev) => {
                if (prev && arr.some((s) => s.id === prev)) return prev;
                const stored = localStorage.getItem(SALE_STORAGE_KEY);
                if (stored && arr.some((s) => s.id === stored)) return stored;
                return arr[0]!.id;
              });
            }
          }
          const created = Number(out.created || 0);
          if (created > 0) {
            setPullCtSellerSalesMsg(
              `Added ${created} sale${created === 1 ? "" : "s"} from CT Seller.`
            );
          }
        })
        .catch(() => {
          if (cancelled) return;
          // Only list remote auctions when CT Seller is connected — missing creds
          // used to 400 here on every dashboard load.
          void apiFetch("/integrations/ctseller", token)
            .then((st) => {
              if (cancelled) return;
              if (!(st as { connected?: boolean }).connected) {
                setCtSellerRemoteSales([]);
                return;
              }
              return apiFetch("/integrations/ctseller/sales", token).then((rows) => {
                if (cancelled) return;
                setCtSellerRemoteSales(Array.isArray(rows) ? (rows as CTSellerRemoteSale[]) : []);
              });
            })
            .catch(() => {
              if (!cancelled) setCtSellerRemoteSales([]);
            });
        });
    }, 2500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [token, dataReloadNonce]);

  useEffect(() => {
    const mapped = selectedSale?.ctseller_sale_id;
    if (typeof mapped === "number" && Number.isFinite(mapped) && mapped > 0) {
      // Seed only — do not overwrite the CT Seller auction dropdown when Change sale moves.
      setCtSellerPickId((prev) => prev || String(mapped));
    }
  }, [selectedSale?.id, selectedSale?.ctseller_sale_id]);

  useEffect(() => {
    if (!token || pickedCtBidsSaleId < 1) {
      setAuctionReserveLots([]);
      setAuctionReserveBusy(false);
      return;
    }
    let cancelled = false;
    setAuctionReserveBusy(true);
    void apiFetch(`/lots?ctseller_sale_id=${pickedCtBidsSaleId}&sort=sku_asc`, token)
      .then((rows) => {
        if (cancelled) return;
        setAuctionReserveLots(Array.isArray(rows) ? (rows as Lot[]) : []);
      })
      .catch(() => {
        if (cancelled) return;
        setAuctionReserveLots(
          lots.filter((l) => lotIsPostedToCtSeller(l) && l.ctseller_sale_id === pickedCtBidsSaleId)
        );
      })
      .finally(() => {
        if (!cancelled) setAuctionReserveBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // lots is only used in the error fallback; nonce refreshes after Check CT Bids / apply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, pickedCtBidsSaleId, auctionReserveNonce]);

  useEffect(() => {
    setCtSellerPostSelected(new Set());
    setLotPostedSaleFilter("all");
    setAiRegenProgress(null);
    setAiRegenActiveIds(new Set());
  }, [selectedSaleId]);

  useEffect(() => {
    setCtSellerPostSelected((prev) => {
      if (!prev.size) return prev;
      const next = retainExistingLotSelection(
        prev,
        lots.map((lot) => lot.id)
      );
      if (next.size === prev.size) return prev;
      return next;
    });
  }, [lots]);

  useEffect(() => {
    const bumpSse = () => {
      if (document.visibilityState !== "visible" || !busyProcessingRef.current) return;
      setJobSseSession((n) => n + 1);
    };
    document.addEventListener("visibilitychange", bumpSse);
    return () => document.removeEventListener("visibilitychange", bumpSse);
  }, []);

  useEffect(() => {
    if (!token || loading || !processingJobId) return;

    let cancelled = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    sseRetryAfterErrorRef.current = 0;

    const attachStream = (stream: EventSource) => {
      es = stream;
      stream.onopen = () => {
        sseRetryAfterErrorRef.current = 0;
      };

    const refreshJobsAndLots = () => {
      const sid = selectedSaleIdRef.current;
      if (!sid) return;
      const fq =
        inventorySkuFlagFilterRef.current === ""
          ? ""
          : `&sku_flags=${encodeURIComponent(inventorySkuFlagFilterRef.current)}`;
      void apiFetch(`/jobs?sale_id=${encodeURIComponent(sid)}`, token)
        .then((d) => setJobs(d as Job[]))
        .catch(() => {
          /* ignore */
        });
      void apiFetch(`/jobs/stuck?sale_id=${encodeURIComponent(sid)}`, token)
        .then((d) => setStuckJobs(stuckJobsFromResponse(d)))
        .catch(() => {
          setStuckJobs([]);
        });
      void apiFetch(`/lots?sale_id=${encodeURIComponent(sid)}&listing_channel=ctseller${fq}`, token)
        .then((d) => setLots(d as Lot[]))
        .catch(() => {
          /* ignore */
        });
      void apiFetch(`/sales/${encodeURIComponent(sid)}/photo-health`, token)
        .then((d) => setPhotoHealthMissing(photoHealthMapFromResponse(d)))
        .catch(() => {
          /* ignore */
        });
    };

    stream.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as {
          type?: string;
          status?: string;
          job_id?: string;
          error_message?: string | null;
          lot?: LiveLotRowPayload;
          total_photos?: number;
          phase?: string;
          index?: number;
          total?: number;
          file_name?: string;
          preview?: { auction_title: string; sku: string | null };
        };
        if (
          msg.type === "batch_start" &&
          typeof msg.total_photos === "number" &&
          processingJobId &&
          (!msg.job_id || msg.job_id === processingJobId)
        ) {
          const n = msg.total_photos;
          const jid = processingJobId;
          setInInventoryPhase(false);
          setCatalogStepProgress(null);
          setPipelinePhase(msg.phase === "pipeline" ? "pipeline_triage" : null);
          setPipelinePhotoSelection(null);
          setCancelNotice("");
          setPhotoPendingSlots(() =>
            Array.from({ length: n }, (_, i) => ({
              id: `${jid}-slot-${i}`,
              jobId: jid,
              index: i,
              total: n,
              status: "queued" as const
            }))
          );
        }
        if (
          msg.type === "photo_analyzed" &&
          typeof msg.index === "number" &&
          typeof msg.total === "number" &&
          processingJobId &&
          (!msg.job_id || msg.job_id === processingJobId)
        ) {
          setPhotoPendingSlots((prev) => {
            if (prev.length === 0) {
              const jid = processingJobId;
              const n = msg.total!;
              const base: PhotoPendingSlot[] = Array.from({ length: n }, (_, i) => ({
                id: `${jid}-slot-${i}`,
                jobId: jid,
                index: i,
                total: n,
                status: "queued"
              }));
              return base.map((s) =>
                s.index === msg.index
                  ? {
                      ...s,
                      status: "analyzed",
                      fileName: msg.file_name ?? "",
                      previewTitle: msg.preview?.auction_title,
                      previewSku: msg.preview?.sku ?? null
                    }
                  : s
              );
            }
            return prev.map((s) =>
              s.index === msg.index
                ? {
                    ...s,
                    status: "analyzed",
                    fileName: msg.file_name ?? s.fileName,
                    previewTitle: msg.preview?.auction_title,
                    previewSku: msg.preview?.sku ?? null
                  }
                : s
            );
          });
        }
        if (
          msg.type === "photo_analyzed" &&
          typeof msg.index === "number" &&
          typeof msg.total === "number"
        ) {
          const analyzedJobId =
            typeof msg.job_id === "string" && msg.job_id ? msg.job_id : processingJobId;
          if (analyzedJobId) {
            noteStagingGeminiPhotoAnalyzed(analyzedJobId, msg.index, msg.total);
          }
        }
        if (
          msg.type === "pipeline_selection" &&
          processingJobId &&
          (!msg.job_id || msg.job_id === processingJobId)
        ) {
          const proRaw = (msg as { pro_filenames?: unknown }).pro_filenames;
          const listingRaw = (msg as { listing_filenames?: unknown }).listing_filenames;
          const proList = Array.isArray(proRaw) ? proRaw.filter((x): x is string => typeof x === "string") : [];
          const listingList = Array.isArray(listingRaw)
            ? listingRaw.filter((x): x is string => typeof x === "string")
            : [];
          const heroRaw = (msg as { hero_filename?: unknown }).hero_filename;
          const makerRaw = (msg as { maker_sticker_filename?: unknown }).maker_sticker_filename;
          setPipelinePhotoSelection({
            heroFilename: typeof heroRaw === "string" && heroRaw ? heroRaw : null,
            proFilenames: new Set(proList),
            listingFilenames: new Set(listingList),
            makerStickerFilename: typeof makerRaw === "string" && makerRaw ? makerRaw : null
          });
        }
        if (msg.type === "batch_phase" && typeof msg.phase === "string") {
          const phaseJobId =
            typeof msg.job_id === "string" && msg.job_id ? msg.job_id : processingJobId;
          if (
            (msg.phase === "pipeline_triage" ||
              msg.phase === "pipeline_listing" ||
              msg.phase === "pipeline_pro_author" ||
              msg.phase === "pipeline_pro_proofread") &&
            (!msg.job_id || msg.job_id === processingJobId)
          ) {
            setPipelinePhase(msg.phase);
            setInInventoryPhase(false);
          }
          if (msg.phase === "inventory") {
            if (phaseJobId && readStagingAwaitingGeminiJobId() === phaseJobId) {
              clearStagingAfterAllGeminiPhotos();
            }
            if (!msg.job_id || msg.job_id === processingJobId) {
              setInInventoryPhase(true);
              setPipelinePhase(null);
            }
          }
        }
        if (
          msg.type === "inventory_step" &&
          typeof msg.index === "number" &&
          typeof msg.total === "number" &&
          processingJobId &&
          (!msg.job_id || msg.job_id === processingJobId)
        ) {
          setCatalogStepProgress({
            index: msg.index,
            total: msg.total,
            fileName: typeof msg.file_name === "string" ? msg.file_name : ""
          });
        }
        if (
          msg.type === "job_log" &&
          typeof (msg as { message?: unknown }).message === "string" &&
          processingJobId &&
          (!msg.job_id || msg.job_id === processingJobId)
        ) {
          console.info("[job]", (msg as { message: string }).message);
        }
        if (msg.type === "lot_ready" && msg.lot?.id && (!msg.job_id || msg.job_id === processingJobId)) {
          const row = normalizeStreamedLot(msg.lot);
          if (row.sale_id && row.sale_id !== selectedSaleIdRef.current) {
            return;
          }
          setLots((prev) => {
            const exists = prev.some((l) => l.id === row.id);
            if (exists) {
              return prev.map((l) => (l.id === row.id ? { ...l, ...row } : l));
            }
            return [row, ...prev];
          });
        }
        if (msg.type === "status" && (msg.status === "completed" || msg.status === "failed")) {
          setPhotoPendingSlots([]);
          setInInventoryPhase(false);
          setPipelinePhase(null);
          setPipelinePhotoSelection(null);
          setCatalogStepProgress(null);
          setCancellingJobId(null);
          setCancelNotice("");
          const finishedJobId =
            typeof msg.job_id === "string" && msg.job_id
              ? msg.job_id
              : processingJobId;
          if (finishedJobId && msg.status) {
            maybeClearStagingAfterJobTerminal(finishedJobId, msg.status);
          }
          if (finishedJobId && liveProgressJobIdRef.current === finishedJobId) {
            liveProgressJobIdRef.current = null;
            setLiveProgressJobId(null);
          }
          refreshJobsAndLots();
        }
      } catch {
        /* ignore */
      }
    };
    stream.onerror = () => {
      stream.close();
      if (sseRetryAfterErrorRef.current >= 12) return;
      sseRetryAfterErrorRef.current += 1;
      reconnectTimer = setTimeout(() => setJobSseSession((n) => n + 1), 1800);
    };
    };

    void apiFetch(`/jobs/${processingJobId}/events-ticket`, token, { method: "POST" })
      .then((data) => {
        if (cancelled) return;
        const ticket = (data as { ticket?: string }).ticket;
        if (!ticket) return;
        attachStream(
          new EventSource(
            `${API_BASE}/jobs/${processingJobId}/events?sse_ticket=${encodeURIComponent(ticket)}`
          )
        );
      })
      .catch(() => {
        if (cancelled) return;
        if (sseRetryAfterErrorRef.current >= 12) return;
        sseRetryAfterErrorRef.current += 1;
        window.setTimeout(() => setJobSseSession((n) => n + 1), 1800);
      });

    return () => {
      cancelled = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      es?.close();
      // Intentionally do not clear photoPendingSlots here: React Strict Mode remounts this effect
      // before the worker finishes, and the server replays recent SSE payloads on reconnect.
    };
  }, [token, loading, processingJobId, jobSseSession]);

  useEffect(() => {
    if (processingJobId) return;
    // Do not keep the finished lot's 19/19 bar just because another job is Queued —
    // that made a completed run look like it was still active.
    setPhotoPendingSlots([]);
    setInInventoryPhase(false);
    setPipelinePhase(null);
    setPipelinePhotoSelection(null);
    setCatalogStepProgress(null);
    setCancellingJobId(null);
    liveProgressJobIdRef.current = null;
    setLiveProgressJobId(null);
  }, [processingJobId]);

  /** Poll catalog status so field uploads appear without a manual refresh.

  One ``GET /jobs/catalog-status`` covers every sale. Fast while anything is
  receiving/queued/processing; idle backoff otherwise. Hidden tabs pause.
  Each tick reloads this sale's lots so the photo column follows photos added
  or moved while the dashboard stays open.
  */
  useEffect(() => {
    if (!token || loading || !selectedSaleId) return;

    const refreshLotsForSale = (sid: string) => {
      const fq =
        inventorySkuFlagFilterRef.current === ""
          ? ""
          : `&sku_flags=${encodeURIComponent(inventorySkuFlagFilterRef.current)}`;
      void apiFetch(`/lots?sale_id=${encodeURIComponent(sid)}&listing_channel=ctseller${fq}`, token)
        .then((lotsData) => {
          if (selectedSaleIdRef.current !== sid) return;
          setLots(lotsData as Lot[]);
        })
        .catch(() => {
          /* ignore */
        });
    };

    let jobsInFlight = false;
    let hasActive = busyProcessing || queuedJobCount > 0;
    let intervalId: number | undefined;

    const applyInterval = () => {
      if (intervalId !== undefined) window.clearInterval(intervalId);
      intervalId = undefined;
      const ms = catalogPollIntervalMs({
        hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
        hasActive
      });
      if (ms == null) return;
      intervalId = window.setInterval(() => void tick(), ms);
    };

    const tick = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (jobsInFlight) return;
      jobsInFlight = true;
      try {
        const sid = selectedSaleIdRef.current;
        if (!sid) return;
        const status = (await apiFetch(catalogStatusPath(sid), token)) as {
          has_active?: boolean;
          jobs?: Job[];
          stuck?: unknown;
        };
        const jlist = Array.isArray(status.jobs) ? status.jobs : [];
        setStuckJobs(stuckJobsFromResponse(status.stuck));
        const nextActive = Boolean(status.has_active);
        if (nextActive !== hasActive) {
          hasActive = nextActive;
          applyInterval();
        }
        const processing = jlist.filter((j) => j.status === "processing");
        if (processing.length) {
          const trackedId = liveProgressJobIdRef.current;
          const stillTracked = trackedId && processing.some((j) => j.id === trackedId);
          if (!stillTracked) {
            const next = [...processing].sort((a, b) =>
              (b.created_at || "").localeCompare(a.created_at || "")
            )[0];
            if (next) {
              liveProgressJobIdRef.current = next.id;
              setLiveProgressJobId(next.id);
              setJobSseSession((n) => n + 1);
            }
          }
        }
        setJobs((prev) => {
          const hadProcessing = prev.some((j) => j.status === "processing");
          const nowProcessing = jlist.some((j) => j.status === "processing");
          if (hadProcessing && !nowProcessing) {
            const awaiting = readStagingAwaitingGeminiJobId();
            if (awaiting) {
              const finished = jlist.find((j) => j.id === awaiting);
              if (finished && (finished.status === "completed" || finished.status === "failed")) {
                maybeClearStagingAfterJobTerminal(finished.id, finished.status);
              }
            }
          }
          return jlist;
        });
        refreshLotsForSale(sid);
      } catch {
        /* ignore */
      } finally {
        jobsInFlight = false;
      }
    };

    void tick();
    applyInterval();
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        applyInterval();
        return;
      }
      void tick();
      applyInterval();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      if (intervalId !== undefined) window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [token, loading, selectedSaleId, inventorySkuFlagFilter, catalogPollEpoch]);

  useEffect(() => {
    return () => {
      const p = folderPickRef.current;
      if (p?.thumbUrls.length) revokeObjectUrls(p.thumbUrls);
      lotCameraStreamRef.current?.getTracks().forEach((t) => t.stop());
      lotCameraStreamRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = lotCameraVideoRef.current;
    const s = lotCameraStream;
    if (!el || !s) return;
    let cancelled = false;
    void (async () => {
      el.pause();
      el.srcObject = null;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      if (cancelled) return;
      el.srcObject = s;
      el.muted = true;
      try {
        await el.play();
          if (!cancelled && (el.readyState >= 2 || el.videoWidth > 0)) {
          setLotCameraPreviewReady(true);
          setLotCameraPreviewLayoutTick((t) => t + 1);
        }
      } catch {
        if (!cancelled && lotCameraOpen) void reinitLotCameraStream();
      }
    })();
    return () => {
      cancelled = true;
      el.pause();
      el.srcObject = null;
    };
  }, [lotCameraStream, lotCameraVideoMountKey]);

  /** Keep preview rotation in sync when the stream binds or the device rotates. */
  useEffect(() => {
    if (!lotCameraOpen || !lotCameraStream || !lotCameraPreviewReady) return;
    refreshLotCameraVideoCssRotation();
  }, [lotCameraOpen, lotCameraStream, lotCameraPreviewReady, lotCameraVideoMountKey]);

  function refreshLotCameraVideoCssRotation() {
    const video = lotCameraVideoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth < 2) return;
    const track = lotCameraStreamRef.current?.getVideoTracks()[0] ?? null;
    const deg = lotCameraPreviewCssRotationDeg(video, track);
    lotCameraVideoCssRotationRef.current = deg;
    setLotCameraVideoCssRotation(deg);
  }

  function scheduleLotCameraOrientationRefresh() {
    refreshLotCameraVideoCssRotation();
    setLotCameraPreviewLayoutTick((t) => t + 1);
    window.setTimeout(() => {
      refreshLotCameraVideoCssRotation();
      setLotCameraPreviewLayoutTick((t) => t + 1);
    }, 120);
    window.setTimeout(() => {
      refreshLotCameraVideoCssRotation();
      setLotCameraPreviewLayoutTick((t) => t + 1);
    }, 320);
  }

  async function applyLotCameraUiZoom(next: number) {
    const max = lotCameraTotalMaxRef.current;
    const z = clampLotCameraTotalZoom(next, max);
    const track = lotCameraStreamRef.current?.getVideoTracks()[0];
    const opticalMax = lotCameraOpticalMaxRef.current;
    const { optical, digital } = splitTotalZoom(z, opticalMax);

    let applied = lotCameraOpticalAppliedRef.current;
    if (track && opticalMax > 1.001) {
      if (Math.abs(optical - applied) >= 0.04) {
        applied = await applyOpticalZoom(track, optical);
      }
    } else {
      applied = 1;
    }
    lotCameraOpticalAppliedRef.current = applied;
    setLotCameraOpticalApplied(applied);
    lotCameraDigitalZoomRef.current = digital;
    lotCameraZoomRef.current = z;
    setLotCameraZoom(z);
    lotCameraZoomWrapRef.current?.style.setProperty("--lot-camera-ui-zoom", String(digital));
  }

  function lotCameraPreviewCssZoomDuringPinch(totalZoom: number): number {
    const opticalNow = Math.max(1, lotCameraOpticalAppliedRef.current);
    return totalZoom / opticalNow;
  }

  /** iOS pauses or ends the camera when the tab/app backgrounds (home screen, app switch, native dialogs). */
  useEffect(() => {
    if (!lotCameraOpen) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") handleLotCameraForegroundReturn();
    };
    const onOrientation = () => {
      scheduleLotCameraOrientationRefresh();
      handleLotCameraForegroundReturn();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", handleLotCameraForegroundReturn);
    window.addEventListener("focus", handleLotCameraForegroundReturn);
    window.addEventListener("orientationchange", onOrientation);
    screen.orientation?.addEventListener("change", onOrientation);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", handleLotCameraForegroundReturn);
      window.removeEventListener("focus", handleLotCameraForegroundReturn);
      window.removeEventListener("orientationchange", onOrientation);
      screen.orientation?.removeEventListener("change", onOrientation);
    };
  }, [lotCameraOpen]);

  /** Re-probe preview rotation when the decoded frame size changes (common after rotate). */
  useEffect(() => {
    if (!lotCameraOpen || !lotCameraStream) return;
    const video = lotCameraVideoRef.current;
    if (!video) return;
    const onResize = () => scheduleLotCameraOrientationRefresh();
    video.addEventListener("resize", onResize);
    return () => video.removeEventListener("resize", onResize);
  }, [lotCameraOpen, lotCameraStream, lotCameraVideoMountKey]);

  useEffect(() => {
    const strip = lotCameraStripRef.current;
    if (!strip || !lotCameraSnapThumbUrls.length) return;
    strip.scrollLeft = strip.scrollWidth;
  }, [lotCameraSnapThumbUrls.length]);

  useEffect(() => {
    if (!lotCameraFocusRing) return;
    const t = window.setTimeout(() => setLotCameraFocusRing(null), 1400);
    return () => window.clearTimeout(t);
  }, [lotCameraFocusRing?.key]);

  /** Center the live photo preview in the scroll panel so it stays fully in view (actions sit in a fixed bottom bar). */
  useEffect(() => {
    if (!lotCameraOpen || !lotCameraStream || !lotCameraPreviewReady) return;
    const wrap = lotCameraZoomWrapRef.current;
    if (!wrap) return;

    const centerPreview = () => {
      wrap.scrollIntoView({ block: "center", inline: "nearest", behavior: "auto" });
    };

    centerPreview();
    requestAnimationFrame(centerPreview);
    const t1 = window.setTimeout(centerPreview, 80);
    const t2 = window.setTimeout(centerPreview, 320);

    let resizeRaf = 0;
    const onResizeOrOrientation = () => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = window.requestAnimationFrame(() => {
        lotCameraZoomWrapRef.current?.scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "auto"
        });
      });
    };
    window.addEventListener("orientationchange", onResizeOrOrientation);
    window.addEventListener("resize", onResizeOrOrientation);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      cancelAnimationFrame(resizeRaf);
      window.removeEventListener("orientationchange", onResizeOrOrientation);
      window.removeEventListener("resize", onResizeOrOrientation);
    };
  }, [lotCameraOpen, lotCameraStream, lotCameraPreviewReady]);

  /** Pinch-to-zoom on the live preview (non-passive ``touchmove`` so Safari does not scroll the page). */
  useEffect(() => {
    const el = lotCameraZoomWrapRef.current;
    if (!el || !lotCameraOpen || !lotCameraStream) return;

    const clampZoom = (z: number) => clampLotCameraTotalZoom(z, lotCameraTotalMaxRef.current);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        lotCameraPinchingRef.current = true;
        lotCameraSuppressTapFocusUntilRef.current = Date.now() + 500;
        lotCameraTapStartRef.current = null;
        const d = lotCameraPinchDistance(e);
        if (d > 0) {
          lotCameraPinchRef.current = { startDist: d, startZoom: lotCameraZoomRef.current };
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !lotCameraPinchRef.current) return;
      const d = lotCameraPinchDistance(e);
      if (d < 1) return;
      e.preventDefault();
      const { startDist, startZoom } = lotCameraPinchRef.current;
      if (startDist < 1) return;
      const z = clampZoom(startZoom * (d / startDist));
      lotCameraZoomRef.current = z;
      el.style.setProperty(
        "--lot-camera-ui-zoom",
        String(lotCameraPreviewCssZoomDuringPinch(z))
      );
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length > 0) return;
      const hadPinch = lotCameraPinchingRef.current || lotCameraPinchRef.current;
      lotCameraPinchingRef.current = false;
      lotCameraPinchRef.current = null;
      lotCameraSuppressTapFocusUntilRef.current = Date.now() + 450;
      lotCameraTapStartRef.current = null;
      if (hadPinch) {
        void applyLotCameraUiZoom(lotCameraZoomRef.current);
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [lotCameraOpen, lotCameraStream]);

  function nudgeLotCameraZoom(direction: -1 | 1) {
    void applyLotCameraUiZoom(lotCameraZoomRef.current + direction * LOT_CAMERA_ZOOM_STEP);
  }

  async function applyLotCameraTapFocus(clientX: number, clientY: number) {
    const wrap = lotCameraZoomWrapRef.current;
    const stream = lotCameraStreamRef.current;
    if (!wrap || !stream) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return;
    const x = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    setLotCameraFocusRing({ xPct: x * 100, yPct: y * 100, key: Date.now() });

    const track = stream.getVideoTracks()[0];
    if (!track?.applyConstraints) return;

    const caps = track.getCapabilities?.() as VideoTrackCaps | undefined;
    const advanced: Record<string, unknown>[] = [];
    if (caps?.pointsOfInterest) {
      advanced.push({ pointsOfInterest: [{ x, y }] });
    }
    if (caps?.focusMode?.includes("single-shot")) {
      advanced.push({ focusMode: "single-shot" });
    } else if (caps?.focusMode?.includes("continuous")) {
      advanced.push({ focusMode: "continuous" });
    }

    try {
      if (advanced.length) {
        await track.applyConstraints({ advanced } as MediaTrackConstraints);
      }
    } catch {
      try {
        await track.applyConstraints({
          // Safari / WebKit: top-level pointsOfInterest
          pointsOfInterest: [{ x, y }]
        } as MediaTrackConstraints);
      } catch {
        /* device may not support tap-to-focus */
      }
    }
  }

  function onLotCameraPreviewPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (lotCameraPinchingRef.current || lotCameraPinchRef.current) return;
    if (e.pointerType === "touch" && e.isPrimary === false) return;
    lotCameraTapStartRef.current = { x: e.clientX, y: e.clientY, t: Date.now() };
  }

  function onLotCameraPreviewPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (
      lotCameraPinchingRef.current ||
      lotCameraPinchRef.current ||
      Date.now() < lotCameraSuppressTapFocusUntilRef.current
    ) {
      lotCameraTapStartRef.current = null;
      return;
    }
    const start = lotCameraTapStartRef.current;
    lotCameraTapStartRef.current = null;
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (dx * dx + dy * dy > 24 * 24) return;
    if (Date.now() - start.t > 700) return;
    void applyLotCameraTapFocus(e.clientX, e.clientY);
  }

  function clearFolderPick() {
    void clearStagingDraft();
    webUploadSessionRef.current = null;
    clearStagingAwaitingGeminiJobId();
    setStagingSuccess("");
    singleLotCaptureChainingRef.current = false;
    setSingleLotManualSku("");
    setStagingViewerIndex(null);
    setStagingEditIndex(null);
    setStagingEditBusy(false);
    setStagingEditRotation(0);
    setStagingEditTrim(0);
    setStagingEditBrightness(100);
    setStagingEditContrast(100);
    setStagingEditSaturation(100);
    setFolderPick((prev) => {
      if (prev?.thumbUrls.length) revokeObjectUrls(prev.thumbUrls);
      return null;
    });
  }

  function restoreSingleLotStaging(
    files: File[],
    manualSku: string,
    skippedCount: number,
    session: WebUploadSession | null
  ) {
    if (!files.length) return;
    files.forEach((f) => markStabilizedCaptureFile(f));
    webUploadSessionRef.current = session;
    setFolderPick({
      folderLabel:
        files.length === 1 ? folderLabelFromFile(files[0]!) : `One lot (${files.length} photos)`,
      imageFiles: files,
      thumbUrls: files.map(() => ""),
      skippedCount,
      singleLotMode: true
    });
    setSingleLotManualSku(manualSku);
    void createDisplayThumbUrls(files).then((built) => {
      setFolderPick((prev) => {
        if (!prev?.singleLotMode || prev.imageFiles.length !== files.length) return prev;
        const thumbUrls = built.map((u) => u ?? "");
        return { ...prev, thumbUrls };
      });
    });
  }

  function tryRemoveStagingImage(index: number) {
    const p = folderPickRef.current;
    if (!p || index < 0 || index >= p.imageFiles.length) return;
    const name = p.imageFiles[index]?.name || `photo ${index + 1}`;
    if (
      !window.confirm(
        `Remove “${name}” from the upload box?\n\nIt has not been uploaded to the server until you tap Upload.`
      )
    ) {
      return;
    }
    removeStagingImage(index);
  }

  function removeStagingImage(index: number) {
    setStagingSuccess("");
    setFolderPick((prev) => {
      if (!prev || index < 0 || index >= prev.imageFiles.length) return prev;
      const oldThumb = prev.thumbUrls[index];
      if (oldThumb) URL.revokeObjectURL(oldThumb);
      const nextFiles = prev.imageFiles.filter((_, j) => j !== index);
      const thumbUrls = prev.thumbUrls.filter((_, j) => j !== index);
      const folderLabel =
        prev.singleLotMode && nextFiles.length > 0
          ? nextFiles.length === 1
            ? folderLabelFromFile(nextFiles[0]!)
            : `One lot (${nextFiles.length} photos)`
          : prev.folderLabel;
      return { ...prev, imageFiles: nextFiles, thumbUrls, folderLabel };
    });
    setStagingViewerIndex((cur) => {
      if (cur === null) return null;
      if (cur === index) return null;
      if (cur > index) return cur - 1;
      return cur;
    });
    setStagingEditIndex((cur) => {
      if (cur === null) return null;
      if (cur === index) return null;
      if (cur > index) return cur - 1;
      return cur;
    });
  }

  function replaceStagingImageFile(index: number, file: File) {
    markStabilizedCaptureFile(file);
    setFolderPick((prev) => {
      if (!prev || index < 0 || index >= prev.imageFiles.length) return prev;
      const old = prev.imageFiles[index];
      // Same name = same photo to the server; once part of the batch is uploaded an edit
      // needs a new name (Upload then restarts the batch instead of keeping the old frame).
      if (old && !webUploadSessionRef.current?.jobId) inheritUploadName(old, file);
      const nextFiles = [...prev.imageFiles];
      nextFiles[index] = file;
      return { ...prev, imageFiles: nextFiles };
    });
    void createDisplayThumbUrl(file).then((thumb) => {
      setFolderPick((prev) => {
        if (!prev || index < 0 || index >= prev.imageFiles.length) return prev;
        const thumbUrls = [...prev.thumbUrls];
        const oldThumb = thumbUrls[index];
        if (oldThumb) URL.revokeObjectURL(oldThumb);
        thumbUrls[index] = thumb ?? "";
        return { ...prev, thumbUrls };
      });
    });
  }

  function openStagingEdit(i: number) {
    const p = folderPickRef.current;
    if (!p || i < 0 || i >= p.imageFiles.length) return;
    setStagingViewerIndex(null);
    setStagingEditIndex(i);
    setStagingEditRotation(0);
    setStagingEditTrim(0);
    setStagingEditBrightness(100);
    setStagingEditContrast(100);
    setStagingEditSaturation(100);
  }

  function closeStagingEdit() {
    if (stagingEditBusy) return;
    setStagingEditIndex(null);
  }

  async function applyStagingEdit() {
    const i = stagingEditIndex;
    if (i === null) return;
    const p = folderPickRef.current;
    const file = p?.imageFiles[i];
    if (!file) return;
    const adjust: RasterizeBasicAdjust = {
      brightnessPct: stagingEditBrightness,
      contrastPct: stagingEditContrast,
      saturationPct: stagingEditSaturation
    };
    if (
      stagingEditRotation === 0 &&
      stagingEditTrim === 0 &&
      isRasterAdjustDefault(adjust)
    ) {
      setStagingEditIndex(null);
      return;
    }
    setStagingEditBusy(true);
    try {
      const out = await rasterizeLotCameraEdit(
        file,
        stagingEditRotation,
        stagingEditTrim,
        adjust
      );
      if (!out) return;
      replaceStagingImageFile(i, out);
      setStagingEditIndex(null);
      setStagingEditRotation(0);
      setStagingEditTrim(0);
      setStagingEditBrightness(100);
      setStagingEditContrast(100);
      setStagingEditSaturation(100);
    } finally {
      setStagingEditBusy(false);
    }
  }

  function flashLotCameraShutter() {
    if (lotCameraShutterFlashTimerRef.current !== null) {
      window.clearTimeout(lotCameraShutterFlashTimerRef.current);
    }
    setLotCameraShutterFlash(true);
    lotCameraShutterFlashTimerRef.current = window.setTimeout(() => {
      setLotCameraShutterFlash(false);
      lotCameraShutterFlashTimerRef.current = null;
    }, 150);
  }

  async function bindLotCameraStream(stream: MediaStream) {
    lotCameraStreamRef.current = stream;
    setLotCameraStream(stream);
    const track = stream.getVideoTracks()[0];
    if (track) {
      await configureLotCameraTrack(track);
      const range = getOpticalZoomRange(track);
      const oMax = range?.max ?? 1;
      lotCameraOpticalMaxRef.current = oMax;
      setLotCameraOpticalMax(oMax);
      const totalMax = totalZoomMaxForDevice(oMax, LOT_CAMERA_ZOOM_MAX);
      lotCameraTotalMaxRef.current = totalMax;
      setLotCameraZoomMax(totalMax);
      const applied = readAppliedOpticalZoom(track);
      lotCameraOpticalAppliedRef.current = applied;
      setLotCameraOpticalApplied(applied);
    }
  }

  function scheduleResumeLotCameraPreview() {
    if (!lotCameraOpen) return;
    if (lotCameraNativePickerOpenRef.current) return;
    if (lotCameraResumeTimerRef.current !== null) {
      window.clearTimeout(lotCameraResumeTimerRef.current);
    }
    lotCameraResumeTimerRef.current = window.setTimeout(() => {
      lotCameraResumeTimerRef.current = null;
      void resumeLotCameraPreview();
    }, 120);
  }

  /** Release inline getUserMedia so iOS can hand the lens to the native ``capture`` picker (especially landscape). */
  function suspendInlineLotCameraForNativePicker() {
    if (lotCameraResumeTimerRef.current != null) {
      window.clearTimeout(lotCameraResumeTimerRef.current);
      lotCameraResumeTimerRef.current = null;
    }
    lotCameraStreamRef.current?.getVideoTracks().forEach((t) => t.stop());
    lotCameraStreamRef.current = null;
    setLotCameraStream(null);
    setLotCameraPreviewReady(false);
    setLotCameraVideoCssRotation(0);
    lotCameraVideoCssRotationRef.current = 0;
  }

  /**
   * iOS often skips ``change`` when the user taps X on the native camera — clear the picker flag
   * and restart inline preview after a short delay so a real ``change`` can win if a photo was taken.
   */
  function dismissLotCameraNativePickerIfNeeded() {
    if (!lotCameraOpen || !lotCameraNativePickerOpenRef.current) return;
    if (lotCameraResumeTimerRef.current !== null) {
      window.clearTimeout(lotCameraResumeTimerRef.current);
    }
    lotCameraResumeTimerRef.current = window.setTimeout(() => {
      lotCameraResumeTimerRef.current = null;
      if (!lotCameraOpen || !lotCameraNativePickerOpenRef.current) return;
      lotCameraNativePickerOpenRef.current = false;
      setLotCameraNativePickerOpen(false);
      void resumeInlineLotCameraAfterNativePicker();
    }, 150);
  }

  function handleLotCameraForegroundReturn() {
    if (!lotCameraOpen) return;
    if (lotCameraNativePickerOpenRef.current) {
      dismissLotCameraNativePickerIfNeeded();
      return;
    }
    scheduleResumeLotCameraPreview();
  }

  async function resumeInlineLotCameraAfterNativePicker() {
    if (!lotCameraOpen || lotCameraNativePickerOpenRef.current) return;
    // Brief pause so iOS releases the lens after the native capture sheet closes.
    const delayMs = isScreenLandscape() ? 280 : 160;
    await new Promise((resolve) => window.setTimeout(resolve, delayMs));
    if (!lotCameraOpen || lotCameraNativePickerOpenRef.current) return;
    if (lotCameraStreamRef.current?.getVideoTracks().some((t) => t.readyState === "live")) return;
    await reinitLotCameraStream();
  }

  async function reinitLotCameraStream() {
    if (typeof window === "undefined" || !window.isSecureContext || !lotCameraOpen) return;
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) return;
    setLotCameraPreviewRestarting(true);
    lotCameraStreamRef.current?.getTracks().forEach((t) => t.stop());
    lotCameraStreamRef.current = null;
    setLotCameraStream(null);
    setLotCameraPreviewReady(false);
    setLotCameraVideoCssRotation(0);
    lotCameraVideoCssRotationRef.current = 0;
    try {
      const stream = await md.getUserMedia(getLotCameraMediaConstraints());
      await bindLotCameraStream(stream);
      await applyLotCameraUiZoom(lotCameraZoomRef.current);
      setLotCameraVideoMountKey((k) => k + 1);
    } catch {
      setError("Camera stopped — close this screen and tap Add one lot again.");
    } finally {
      setLotCameraPreviewRestarting(false);
    }
  }

  async function refreshLotCameraVideoAfterCapture(usedImageCapture: boolean) {
    if (!lotCameraOpen || lotCameraNativePickerOpenRef.current) return;
    const stream = lotCameraStreamRef.current;
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track || track.readyState === "ended") {
      scheduleResumeLotCameraPreview();
      return;
    }

    const needsRefresh =
      usedImageCapture || isCoarsePointerDevice() || isMobileLikeDevice();
    if (!needsRefresh) return;

    setLotCameraPreviewReady(false);
    setLotCameraVideoMountKey((k) => k + 1);
  }

  async function resumeLotCameraPreview() {
    if (!lotCameraOpen) return;
    if (lotCameraNativePickerOpenRef.current) return;
    const stream = lotCameraStreamRef.current;
    const track = stream?.getVideoTracks()[0];

    if (!stream || !track || track.readyState === "ended") {
      await reinitLotCameraStream();
      return;
    }

    setLotCameraPreviewReady(false);
    setLotCameraVideoMountKey((k) => k + 1);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 220));
    const v = lotCameraVideoRef.current;
    if (v && v.readyState >= 2 && v.videoWidth > 0) {
      setLotCameraPreviewReady(true);
      return;
    }

    await reinitLotCameraStream();
  }

  async function restartLotCameraPreview() {
    if (!lotCameraOpen || lotCameraPreviewRestarting) return;
    setLotCameraPreviewRestarting(true);
    try {
      await resumeLotCameraPreview();
    } finally {
      setLotCameraPreviewRestarting(false);
    }
  }

  function schedulePersistCameraSessionDraft() {
    if (lotCameraPersistTimerRef.current != null) {
      window.clearTimeout(lotCameraPersistTimerRef.current);
    }
    lotCameraPersistTimerRef.current = window.setTimeout(() => {
      lotCameraPersistTimerRef.current = null;
      if (!lotCameraSnapsRef.current.length) {
        void clearCameraSessionDraft();
        return;
      }
      void saveCameraSessionDraft(lotCameraSnapsRef.current, {
        singleLotManualSku: singleLotManualSkuRef.current
      });
    }, 500);
  }

  async function recoverLotCameraSessionDraft() {
    const prompt = lotCameraRecoverPrompt;
    if (!prompt?.files.length) return;
    setLotCameraRecoverPrompt(null);
    const thumbs: string[] = [];
    const stable: File[] = [];
    const usedLeafNames = new Set<string>();
    for (const raw of prompt.files) {
      const file = await stabilizeCapturedFile(raw, usedLeafNames);
      if (!file) continue;
      markStabilizedCaptureFile(file);
      stable.push(file);
      thumbs.push((await createDisplayThumbUrl(file)) ?? "");
    }
    lotCameraSnapsRef.current = stable;
    setLotCameraSnaps(stable);
    setLotCameraSnapThumbUrls(thumbs);
    if (prompt.singleLotManualSku) setSingleLotManualSku(prompt.singleLotManualSku);
    schedulePersistCameraSessionDraft();
  }

  function discardLotCameraRecoverPrompt() {
    setLotCameraRecoverPrompt(null);
    void clearCameraSessionDraft();
  }

  function stopLotCameraTracks() {
    if (lotCameraShutterFlashTimerRef.current !== null) {
      window.clearTimeout(lotCameraShutterFlashTimerRef.current);
      lotCameraShutterFlashTimerRef.current = null;
    }
    setLotCameraDeleteConfirmIndex(null);
    setLotCameraShutterFlash(false);
    if (lotCameraResumeTimerRef.current !== null) {
      window.clearTimeout(lotCameraResumeTimerRef.current);
      lotCameraResumeTimerRef.current = null;
    }
    lotCameraStreamRef.current?.getTracks().forEach((t) => t.stop());
    lotCameraStreamRef.current = null;
    setLotCameraStream(null);
    setLotCameraOpen(false);
    setLotCameraPreviewReady(false);
    setLotCameraVideoCssRotation(0);
    lotCameraVideoCssRotationRef.current = 0;
    setLotCameraViewerIndex(null);
    setLotCameraEditIndex(null);
    setLotCameraEditBusy(false);
    setLotCameraEditBrightness(100);
    setLotCameraEditContrast(100);
    setLotCameraEditSaturation(100);
    lotCameraPinchRef.current = null;
    lotCameraPinchingRef.current = false;
    lotCameraSuppressTapFocusUntilRef.current = 0;
    lotCameraZoomRef.current = LOT_CAMERA_ZOOM_MIN;
    lotCameraDigitalZoomRef.current = 1;
    lotCameraOpticalAppliedRef.current = 1;
    lotCameraOpticalMaxRef.current = 1;
    lotCameraTotalMaxRef.current = LOT_CAMERA_ZOOM_MAX;
    setLotCameraZoom(LOT_CAMERA_ZOOM_MIN);
    setLotCameraOpticalMax(1);
    setLotCameraOpticalApplied(1);
    setLotCameraZoomMax(LOT_CAMERA_ZOOM_MAX);
    lotCameraNativePickerOpenRef.current = false;
    setLotCameraNativePickerOpen(false);
    setLotCameraFocusRing(null);
    lotCameraTapStartRef.current = null;
    setLotCameraRecoverPrompt(null);
    setLotCameraPreviewRestarting(false);
    if (lotCameraPersistTimerRef.current != null) {
      window.clearTimeout(lotCameraPersistTimerRef.current);
      lotCameraPersistTimerRef.current = null;
    }
  }

  function clearLotCameraSnapsAndThumbs(options?: { revokeThumbs?: boolean }) {
    const revoke = options?.revokeThumbs !== false;
    setLotCameraSnapThumbUrls((urls) => {
      if (revoke) urls.forEach((u) => { if (u) URL.revokeObjectURL(u); });
      return [];
    });
    lotCameraSnapsRef.current = [];
    setLotCameraSnaps([]);
  }

  async function ingestNativeCameraFiles(rawFiles: File[]) {
    let readFailed = 0;
    const usedLeafNames = new Set<string>();
    for (const raw of rawFiles) {
      if (
        CTBIDS_MAX_PHOTOS_PER_LOT != null &&
        lotCameraSnapsRef.current.length >= CTBIDS_MAX_PHOTOS_PER_LOT
      ) {
        setError(`CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing.`);
        break;
      }
      const stable = await stabilizeCapturedFile(raw, usedLeafNames);
      if (!stable) {
        readFailed += 1;
        continue;
      }
      const thumb = await createDisplayThumbUrl(stable);
      lotCameraSnapsRef.current = [...lotCameraSnapsRef.current, stable];
      setLotCameraSnaps([...lotCameraSnapsRef.current]);
      setLotCameraSnapThumbUrls((prev) => [...prev, thumb ?? ""]);
      triggerLotCameraSnapFeedbackImmediate();
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
    if (readFailed > 0) {
      setError(
        `${readFailed} photo${readFailed === 1 ? "" : "s"} could not be read from the camera. Try Settings → Camera → Formats → Most Compatible, or take fewer shots before Done.`
      );
    }
    schedulePersistCameraSessionDraft();
  }

  function pushLotCameraSnap(file: File): number {
    markStabilizedCaptureFile(file);
    const index = lotCameraSnapsRef.current.length;
    lotCameraSnapsRef.current = [...lotCameraSnapsRef.current, file];
    setLotCameraSnaps([...lotCameraSnapsRef.current]);
    setLotCameraSnapThumbUrls((prev) => [...prev, ""]);
    schedulePersistCameraSessionDraft();
    return index;
  }

  function replaceLotCameraSnapAt(index: number, file: File) {
    if (index < 0 || index >= lotCameraSnapsRef.current.length) return;
    markStabilizedCaptureFile(file);
    setLotCameraSnaps((prev) => {
      if (index < 0 || index >= prev.length) return prev;
      const next = [...prev];
      next[index] = file;
      lotCameraSnapsRef.current = next;
      return next;
    });
    void createDisplayThumbUrl(file).then((thumb) => {
      setLotCameraSnapThumbUrls((prev) => {
        if (index < 0 || index >= prev.length) return prev;
        const next = [...prev];
        const old = next[index];
        if (old) URL.revokeObjectURL(old);
        next[index] = thumb ?? "";
        return next;
      });
    });
    schedulePersistCameraSessionDraft();
  }

  function cancelLotCameraSession() {
    clearLotCameraSnapsAndThumbs();
    void clearCameraSessionDraft();
    stopLotCameraTracks();
  }

  /** Cancel away from Snap/Done; confirm only when snaps would be lost (not uploaded until Done). */
  function tryCancelLotCameraSession() {
    const n = lotCameraSnapsRef.current.length;
    if (n > 0) {
      const msg =
        n === 1
          ? "Discard 1 captured photo and close the camera? Photos are not uploaded until you tap Done."
          : `Discard ${n} captured photos and close the camera? They are not uploaded until you tap Done.`;
      if (!window.confirm(msg)) return;
    }
    cancelLotCameraSession();
  }

  async function finishLotCameraSession() {
    const files = [...lotCameraSnapsRef.current];
    if (!files.length) {
      stopLotCameraTracks();
      return;
    }
    const prev = folderPickRef.current;
    const replacing = prev?.imageFiles.length && !prev.singleLotMode;
    const detail = replacing
      ? `Add ${files.length} camera photo${files.length === 1 ? "" : "s"} as one lot and replace the current staged set?`
      : prev?.singleLotMode
        ? `Add ${files.length} more camera photo${files.length === 1 ? "" : "s"} to this lot?`
        : `Add ${files.length} camera photo${files.length === 1 ? "" : "s"} to the upload box?`;
    if (!confirmStagingOverwrite(prev, detail)) return;
    const thumbSnapshot = [...lotCameraSnapThumbUrls];

    setLotCameraFinishing(true);
    try {
      const { files: stableFiles, failed } = await stabilizeCapturedFiles(files);
      if (!stableFiles.length) {
        setError(
          "Could not read any photos from this camera session. Try Settings → Camera → Formats → Most Compatible (JPEG), or fewer photos before Done."
        );
        return;
      }

      let thumbUrls: (string | null)[];
      if (
        thumbSnapshot.length === stableFiles.length &&
        thumbSnapshot.every((u) => Boolean(u))
      ) {
        thumbUrls = [...thumbSnapshot];
        clearLotCameraSnapsAndThumbs({ revokeThumbs: false });
      } else {
        const built = await createDisplayThumbUrls(stableFiles);
        thumbUrls = built;
        clearLotCameraSnapsAndThumbs();
      }

      stopLotCameraTracks();
      const { pick, droppedFromCap } = applySingleLotFilesToStaging(
        folderPickRef.current,
        stableFiles,
        0,
        thumbUrls
      );
      scrollToStagingPendingRef.current = true;
      setFolderPick(pick);
      scheduleScrollStagingUploadBoxIntoView();
      if (droppedFromCap > 0 && CTBIDS_MAX_PHOTOS_PER_LOT != null) {
        setError(
          `CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing. ${droppedFromCap} photo(s) from the camera were not added because the staging area was already full.`
        );
      }
      if (failed > 0) {
        setError(
          `${failed} photo${failed === 1 ? "" : "s"} could not be read and ${failed === 1 ? "was" : "were"} skipped. ${stableFiles.length} photo${stableFiles.length === 1 ? "" : "s"} added to the upload box.`
        );
      }
      void clearCameraSessionDraft();
      if (cameraSaveBackup) void saveCaptureFilesToPhotos(stableFiles);
    } finally {
      setLotCameraFinishing(false);
    }
  }

  function markNativePhotoPickerOpening() {
    nativePickerOpenedAtRef.current = Date.now();
  }

  function openPhotosFilePicker() {
    markNativePhotoPickerOpening();
    photosInputRef.current?.click();
  }

  function openFolderFilePicker() {
    markNativePhotoPickerOpening();
    folderInputRef.current?.click();
  }

  function openPhoneCameraForLot() {
    if (
      CTBIDS_MAX_PHOTOS_PER_LOT != null &&
      lotCameraSnapsRef.current.length >= CTBIDS_MAX_PHOTOS_PER_LOT
    ) {
      setError(`CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing.`);
      return;
    }
    suspendInlineLotCameraForNativePicker();
    lotCameraNativePickerOpenRef.current = true;
    setLotCameraNativePickerOpen(true);
    markNativePhotoPickerOpening();
    const el = lotCameraNativeInputRef.current;
    if (el) {
      const onNativePickerCancel = () => {
        lotCameraNativePickerOpenRef.current = false;
        setLotCameraNativePickerOpen(false);
        void resumeInlineLotCameraAfterNativePicker();
      };
      el.addEventListener("cancel", onNativePickerCancel, { once: true });
    }
    el?.click();
  }

  async function onLotCameraNativeInputChange(list: FileList | null) {
    lotCameraNativePickerOpenRef.current = false;
    setLotCameraNativePickerOpen(false);
    if (!list?.length) {
      void resumeInlineLotCameraAfterNativePicker();
      return;
    }
    const imageFiles = sortFilesBeforeUploadNames(Array.from(list).filter(isCatalogImageFile));
    if (lotCameraNativeInputRef.current) lotCameraNativeInputRef.current.value = "";
    if (!imageFiles.length) {
      void resumeInlineLotCameraAfterNativePicker();
      return;
    }
    await ingestNativeCameraFiles(imageFiles);
    void resumeInlineLotCameraAfterNativePicker();
    if (
      CTBIDS_MAX_PHOTOS_PER_LOT != null &&
      lotCameraSnapsRef.current.length >= CTBIDS_MAX_PHOTOS_PER_LOT
    ) {
      setError(`CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing.`);
    }
  }

  async function snapLotPhoto() {
    if (
      CTBIDS_MAX_PHOTOS_PER_LOT != null &&
      lotCameraSnapsRef.current.length >= CTBIDS_MAX_PHOTOS_PER_LOT
    ) {
      setError(`CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing.`);
      return;
    }
    const v = lotCameraVideoRef.current;
    if (!v || v.readyState < 2 || v.videoWidth < 2) return;
    flashLotCameraShutter();
    triggerLotCameraSnapFeedbackImmediate();
    const digital = lotCameraDigitalZoomRef.current;
    const useDigitalCrop = digital > LOT_CAMERA_ZOOM_MIN + 0.001;

    const quickBlob = await captureVideoFrameBlob(v, digital, useDigitalCrop);
    if (!quickBlob) return;
    if (
      CTBIDS_MAX_PHOTOS_PER_LOT != null &&
      lotCameraSnapsRef.current.length >= CTBIDS_MAX_PHOTOS_PER_LOT
    ) {
      return;
    }
    const snapId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID().slice(0, 8)
        : String(Math.random()).slice(2, 10);
    const quickFile = new File([quickBlob], `lot-${Date.now()}-${snapId}.jpg`, { type: "image/jpeg" });
    const snapIndex = pushLotCameraSnap(quickFile);
    void createDisplayThumbUrl(quickFile).then((thumb) => {
      if (thumb) {
        setLotCameraSnapThumbUrls((prev) => {
          if (snapIndex >= prev.length) return prev;
          const next = [...prev];
          const old = next[snapIndex];
          if (old) URL.revokeObjectURL(old);
          next[snapIndex] = thumb;
          return next;
        });
      }
    });

    const track = lotCameraStreamRef.current?.getVideoTracks()[0];
    const useImageCapture = Boolean(track && !useDigitalCrop && shouldUseImageCaptureForStill());
    // Digital zoom crops the preview frame — still capture must match that crop.
    if (useImageCapture && track) {
      void (async () => {
        try {
          const hqBlob = await captureLotCameraPhotoBlob(track);
          if (!hqBlob || snapIndex >= lotCameraSnapsRef.current.length) return;
          const hqFile = new File([hqBlob], quickFile.name, {
            type: hqBlob.type || "image/jpeg"
          });
          const normalized = await normalizeCaptureFileOrientation(hqFile);
          replaceLotCameraSnapAt(snapIndex, normalized ?? hqFile);
        } finally {
          void refreshLotCameraVideoAfterCapture(true);
        }
      })();
    } else {
      void refreshLotCameraVideoAfterCapture(false);
    }
  }

  function openLotCameraDeleteConfirm(index: number) {
    if (index < 0 || index >= lotCameraSnapsRef.current.length) return;
    setLotCameraDeleteConfirmIndex(index);
  }

  function cancelLotCameraDeleteConfirm() {
    setLotCameraDeleteConfirmIndex(null);
    void resumeLotCameraPreview();
  }

  function confirmLotCameraDeleteSnap() {
    const i = lotCameraDeleteConfirmIndex;
    setLotCameraDeleteConfirmIndex(null);
    if (i === null) return;
    removeLotCameraSnap(i);
    void resumeLotCameraPreview();
  }

  function removeLotCameraSnap(index: number) {
    setLotCameraSnapThumbUrls((prev) => {
      if (index < 0 || index >= prev.length) return prev;
      const old = prev[index];
      if (old) URL.revokeObjectURL(old);
      return prev.filter((_, j) => j !== index);
    });
    setLotCameraSnaps((prev) => {
      if (index < 0 || index >= prev.length) return prev;
      const next = prev.filter((_, j) => j !== index);
      lotCameraSnapsRef.current = next;
      return next;
    });
    setLotCameraViewerIndex((cur) => {
      if (cur === null) return null;
      if (cur === index) return null;
      if (cur > index) return cur - 1;
      return cur;
    });
    setLotCameraEditIndex((cur) => {
      if (cur === null) return null;
      if (cur === index) return null;
      if (cur > index) return cur - 1;
      return cur;
    });
    schedulePersistCameraSessionDraft();
  }

  function openLotCameraEdit(i: number) {
    if (i < 0 || i >= lotCameraSnapsRef.current.length) return;
    setLotCameraViewerIndex(null);
    setLotCameraEditIndex(i);
    setLotCameraEditRotation(0);
    setLotCameraEditTrim(0);
    setLotCameraEditBrightness(100);
    setLotCameraEditContrast(100);
    setLotCameraEditSaturation(100);
  }

  function closeLotCameraEdit() {
    if (lotCameraEditBusy) return;
    setLotCameraEditIndex(null);
  }

  async function applyLotCameraEdit() {
    const i = lotCameraEditIndex;
    if (i === null) return;
    const file = lotCameraSnapsRef.current[i];
    if (!file) return;
    const adjust: RasterizeBasicAdjust = {
      brightnessPct: lotCameraEditBrightness,
      contrastPct: lotCameraEditContrast,
      saturationPct: lotCameraEditSaturation
    };
    if (
      lotCameraEditRotation === 0 &&
      lotCameraEditTrim === 0 &&
      isRasterAdjustDefault(adjust)
    ) {
      setLotCameraEditIndex(null);
      return;
    }
    setLotCameraEditBusy(true);
    try {
      const out = await rasterizeLotCameraEdit(
        file,
        lotCameraEditRotation,
        lotCameraEditTrim,
        adjust
      );
      if (!out) return;
      replaceLotCameraSnapAt(i, out);
      setLotCameraEditIndex(null);
      setLotCameraEditRotation(0);
      setLotCameraEditTrim(0);
      setLotCameraEditBrightness(100);
      setLotCameraEditContrast(100);
      setLotCameraEditSaturation(100);
    } finally {
      setLotCameraEditBusy(false);
    }
  }

  /** Desktop: open multi-file picker as one listing. Touch devices: in-app camera (Phone camera opens first). */
  async function openAddOneLotFlow() {
    if (typeof window === "undefined") return;
    if (isCoarsePointerDevice() || isMobileLikeDevice()) {
      await openCreateOneLotCameraFlow();
      return;
    }
    singleLotCaptureChainingRef.current = false;
    uploadPickModeRef.current = "single_lot";
    openPhotosFilePicker();
  }

  function openChoosePhotosFlow() {
    singleLotCaptureChainingRef.current = false;
    uploadPickModeRef.current = "batch";
    openPhotosFilePicker();
  }

  async function openCreateOneLotCameraFlow() {
    if (typeof window === "undefined") return;
    const md = navigator.mediaDevices;
    if (window.isSecureContext && md?.getUserMedia) {
      markNativePhotoPickerOpening();
      const draft = await loadCameraSessionDraft();
      const hasRecover = Boolean(draft?.files.length);
      if (hasRecover && draft) {
        setLotCameraRecoverPrompt({
          files: draft.files,
          singleLotManualSku: draft.singleLotManualSku,
          savedAt: draft.savedAt
        });
      } else {
        setLotCameraRecoverPrompt(null);
      }
      clearLotCameraSnapsAndThumbs();
      setLotCameraPreviewReady(false);
      setLotCameraVideoCssRotation(0);
      lotCameraVideoCssRotationRef.current = 0;
      setLotCameraViewerIndex(null);
      setLotCameraEditIndex(null);
      setLotCameraEditBusy(false);
      setLotCameraEditBrightness(100);
      setLotCameraEditContrast(100);
      setLotCameraEditSaturation(100);
      lotCameraZoomRef.current = LOT_CAMERA_ZOOM_MIN;
      lotCameraDigitalZoomRef.current = 1;
      lotCameraOpticalAppliedRef.current = 1;
      setLotCameraZoom(LOT_CAMERA_ZOOM_MIN);
      setLotCameraOpticalApplied(1);
      setLotCameraOpen(true);
      try {
        const stream = await md.getUserMedia(getLotCameraMediaConstraints());
        await bindLotCameraStream(stream);
        await applyLotCameraUiZoom(1);
        primeLotCameraAudio();
      } catch {
        lotCameraStreamRef.current = null;
        setLotCameraStream(null);
        setLotCameraOpen(false);
        singleLotCaptureChainingRef.current = true;
        uploadPickModeRef.current = "single_lot";
        openPhotosFilePicker();
      }
      return;
    }
    singleLotCaptureChainingRef.current = true;
    uploadPickModeRef.current = "single_lot";
    openPhotosFilePicker();
  }

  async function onFolderInputChange(list: FileList | null) {
    if (!list?.length) {
      if (singleLotCaptureChainingRef.current) {
        singleLotCaptureChainingRef.current = false;
      }
      return;
    }
    const pickMode = uploadPickModeRef.current;
    uploadPickModeRef.current = "batch";
    const all = Array.from(list);
    // FileList order is not filename order past ~100 files. Number web-NNNN from this
    // order, before HEIC conversion drops webkitRelativePath. Named resumes are not sorted.
    const imageFiles = sortFilesBeforeUploadNames(all.filter(isCatalogImageFile), (file) =>
      Boolean(uploadNameOf(file))
    );
    if (!imageFiles.length) {
      if (folderInputRef.current) folderInputRef.current.value = "";
      if (photosInputRef.current) photosInputRef.current.value = "";
      return;
    }
    const skippedCount = all.length - imageFiles.length;
    const label = folderLabelFromFile(all[0]!);
    const singleLotMode = pickMode === "single_lot";
    if (singleLotMode && imageFiles.length > 1) {
      singleLotCaptureChainingRef.current = false;
    }
    const chainAnotherCamera =
      singleLotMode &&
      singleLotCaptureChainingRef.current &&
      imageFiles.length === 1;

    if (singleLotMode) {
      const prev = folderPickRef.current;
      if (
        prev?.imageFiles.length &&
        !prev.singleLotMode &&
        !confirmStagingOverwrite(
          prev,
          `Use ${imageFiles.length} selected photo${imageFiles.length === 1 ? "" : "s"} as one lot and replace what is currently staged?`
        )
      ) {
        if (photosInputRef.current) photosInputRef.current.value = "";
        return;
      }
      const preparingHeic = imageFiles.some(isHeicLikeFile);
      if (preparingHeic) {
        setStagingSuccess("Converting HEIC photos for preview…");
      }
      const { files: stableImageFiles, failed } = await stabilizeCapturedFiles(imageFiles);
      if (!stableImageFiles.length) {
        setStagingSuccess("");
        setError(
          "Could not read the selected photos. If they are iPhone HEIC files, try again in a moment or export as JPEG from your computer."
        );
        if (photosInputRef.current) photosInputRef.current.value = "";
        return;
      }
      const built = await createDisplayThumbUrls(stableImageFiles);
      const { pick, droppedFromCap } = applySingleLotFilesToStaging(
        folderPickRef.current,
        stableImageFiles,
        skippedCount,
        built.map((u) => u ?? "")
      );
      setFolderPick(pick);
      setStagingSuccess("");
      scrollToStagingPendingRef.current = true;
      scheduleScrollStagingUploadBoxIntoView();
      if (droppedFromCap > 0 && CTBIDS_MAX_PHOTOS_PER_LOT != null) {
        setError(
          `CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing. ${droppedFromCap} photo(s) were not added.`
        );
      }
      if (failed > 0) {
        setError(
          `${failed} selected photo${failed === 1 ? "" : "s"} could not be read and ${failed === 1 ? "was" : "were"} skipped. ${stableImageFiles.length} photo${stableImageFiles.length === 1 ? "" : "s"} added to the upload box.`
        );
      }
    } else {
      if (
        !confirmStagingOverwrite(
          folderPickRef.current,
          `Use folder “${label}” (${imageFiles.length} photo${imageFiles.length === 1 ? "" : "s"}) and replace what is currently in the upload box?`
        )
      ) {
        if (folderInputRef.current) folderInputRef.current.value = "";
        return;
      }
      setFolderPick({
        folderLabel: label,
        imageFiles,
        thumbUrls: imageFiles.map(() => ""),
        skippedCount,
        singleLotMode
      });
      setStagingSuccess("");
      void (async () => {
        const { files: stableFiles, failed } = await stabilizeCapturedFiles(imageFiles);
        if (!stableFiles.length) {
          setError(
            "Could not read any selected photos on this device. For iPhone HEIC shots, wait a moment and try again, or set Settings → Camera → Formats → Most Compatible (JPEG)."
          );
          return;
        }
        const built = await createDisplayThumbUrls(stableFiles);
        setFolderPick((p) => {
          if (!p || p.singleLotMode || p.folderLabel !== label) return p;
          if (p.arrangementLocked) return p;
          if (p.imageFiles.length !== imageFiles.length) return p;
          return {
            ...p,
            imageFiles: stableFiles,
            thumbUrls: built.map((u) => u ?? "")
          };
        });
        if (failed > 0) {
          setError(
            `${failed} selected photo${failed === 1 ? "" : "s"} could not be read on this device and ${failed === 1 ? "was" : "were"} skipped. ${stableFiles.length} photo${stableFiles.length === 1 ? "" : "s"} ready to upload.`
          );
        }
      })();
    }
    if (folderInputRef.current) folderInputRef.current.value = "";
    if (photosInputRef.current) photosInputRef.current.value = "";

    if (chainAnotherCamera) {
      window.setTimeout(() => {
        if (!singleLotCaptureChainingRef.current) return;
        uploadPickModeRef.current = "single_lot";
        openPhotosFilePicker();
      }, 280);
    }
  }

  async function enqueueJob() {
    if (!selectedSaleId) {
      setError("Select or create a sale first.");
      return;
    }
    setError("");
    try {
      const created = await apiFetch("/jobs", token, {
        method: "POST",
        body: JSON.stringify({
          input_folder: folder,
          sale_id: selectedSaleId,
          inherit_sku_from_subfolder: inheritSkuFromSubfolder,
          single_lot_mode: false
        })
      });
      setJobs((prev) => [created, ...prev]);
      setCatalogPollEpoch((n) => n + 1);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to create job";
      if (isAuthFailureMessage(msg)) {
        localStorage.removeItem("token");
        router.replace("/");
        return;
      }
      setError(msg);
    }
  }

  async function fetchServerBatchState(jobId: string): Promise<ServerBatchState | null> {
    let received: { status: string; names?: string[]; folder_missing?: boolean };
    try {
      received = (await apiFetch(`/jobs/${encodeURIComponent(jobId)}/received-files`, token)) as typeof received;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (/not found/i.test(msg)) return null;
      throw e;
    }
    let errorMessage: string | null = null;
    if ((received.status || "").toLowerCase() === "failed") {
      try {
        errorMessage = ((await apiFetch(`/jobs/${encodeURIComponent(jobId)}`, token)) as Job).error_message ?? null;
      } catch {
        /* treat as a non-orphan failure: do not re-send */
      }
    }
    return {
      status: received.status,
      names: received.names ?? [],
      folder_missing: received.folder_missing,
      error_message: errorMessage
    };
  }

  async function uploadStagedFolder() {
    if (uploadInFlightRef.current) return;
    uploadInFlightRef.current = true;
    try {
      await uploadStagedFolderOnce();
    } finally {
      uploadInFlightRef.current = false;
    }
  }

  async function uploadStagedFolderOnce() {
    if (!folderPick?.imageFiles.length) return;
    if (!selectedSaleId) {
      setError("Select or create a sale first — choose a sale at the top of the dashboard before Upload.");
      return;
    }
    setError("");
    setStagingSuccess("");
    setUploadProgress("");
    setStagingViewerIndex(null);
    setStagingEditIndex(null);
    setStagingEditBusy(false);
    setStagingEditBrightness(100);
    setStagingEditContrast(100);
    setStagingEditSaturation(100);
    const isSingleLot = folderPick.singleLotMode === true;
    const manualSkuBackup = singleLotManualSku;
    const skippedCount = folderPick.skippedCount;
    const stagedFiles = folderPick.imageFiles;
    const stagedTotal = stagedFiles.length;

    setUploadProgress(
      `Preparing ${stagedTotal} photo${stagedTotal === 1 ? "" : "s"} for upload…`
    );
    setUploading(true);
    let readyFiles: File[] = stagedFiles;
    let prepareSkipped = 0;
    try {
      const prepared = await prepareStagedFilesForUpload(stagedFiles);
      readyFiles = prepared.files;
      prepareSkipped = prepared.skipped;
    } catch {
      setUploading(false);
      setUploadProgress("");
      setError(
        "Could not prepare photos for upload on this device. Try fewer photos, retake in the app, or set iPhone Camera → Formats → Most Compatible (JPEG)."
      );
      return;
    }

    if (!readyFiles.length) {
      setUploading(false);
      setUploadProgress("");
      setError(
        `None of the ${stagedTotal} staged photo${stagedTotal === 1 ? "" : "s"} could be read on this phone. They were not sent to the server. Retake with Phone camera or Snap photo, tap Done, then Upload again. Settings → Camera → Most Compatible helps on older iPhones.`
      );
      return;
    }

    if (prepareSkipped > 0) {
      const pick = folderPickRef.current;
      if (pick) {
        const refreshed = await refreshStagingPickFiles(pick, readyFiles);
        setFolderPick(refreshed);
      }
      setStagingSuccess(
        `${prepareSkipped} photo${prepareSkipped === 1 ? "" : "s"} could not be read and ${prepareSkipped === 1 ? "was" : "were"} removed. Uploading ${readyFiles.length}…`
      );
    }

    const total = readyFiles.length;
    if (
      isSingleLot &&
      CTBIDS_MAX_PHOTOS_PER_LOT != null &&
      total > CTBIDS_MAX_PHOTOS_PER_LOT
    ) {
      setUploading(false);
      setUploadProgress("");
      setError(
        `CTBids allows at most ${CTBIDS_MAX_PHOTOS_PER_LOT} photos per listing. Remove ${total - CTBIDS_MAX_PHOTOS_PER_LOT} photo(s) before uploading.`
      );
      return;
    }
    // One session per staged batch: stable web-<batch>-NNNN names (pick order) and the
    // receiving job id, so a retry / refresh resumes instead of opening a second job.
    let session = webUploadSessionRef.current ?? newWebUploadSession();
    webUploadSessionRef.current = session;
    if (isSingleLot) {
      clearFolderPick();
    }
    let names = assignUploadNames(session, readyFiles, stagedRelForUploadName);
    const persistSession = () => {
      if (isSingleLot) return;
      const pick = folderPickRef.current;
      if (!pick?.imageFiles.length) return;
      void saveStagingDraft(
        pick,
        { uploadRelOf: stagedUploadRelOrNull, uploadNameOf },
        { saleId: selectedSaleId || undefined, session }
      ).catch(() => {
        /* in-memory session still resumes until refresh */
      });
    };
    try {
      let decision: ResumeDecision = { kind: "fresh", discardJobId: null };
      if (session.jobId) {
        setUploadProgress("Checking which photos are already on the server…");
        decision = decideResume(session, names, await fetchServerBatchState(session.jobId));
      }
      if (decision.kind === "already_submitted") {
        if (!isSingleLot) clearFolderPick();
        webUploadSessionRef.current = null;
        setStagingSuccess(
          `This batch was already uploaded (job ${decision.status}) — it was not sent again. Check Jobs below.`
        );
        await refreshJobsAndStuck();
        setCatalogPollEpoch((n) => n + 1);
        return;
      }
      if (decision.kind === "fresh" && decision.discardJobId) {
        // That job can never catalog this batch (photos changed, disk lost, or upload orphaned).
        await apiFetch(`/jobs/${encodeURIComponent(decision.discardJobId)}`, token, { method: "DELETE" }).catch(
          () => {
            /* already gone */
          }
        );
        session = newWebUploadSession();
        webUploadSessionRef.current = session;
        names = assignUploadNames(session, readyFiles, stagedRelForUploadName);
      }
      let jobId: string | null = decision.kind === "resume" ? decision.jobId : null;
      let pending: number[] = decision.kind === "resume" ? decision.missing : readyFiles.map((_, i) => i);
      const resumed = decision.kind === "resume";
      const alreadyThere = total - pending.length;

      setUploadProgress(`Preparing ${pending.length} photo${pending.length === 1 ? "" : "s"}…`);
      const shrunk = await resizeJpegsForUpload(
        pending.map((i) => readyFiles[i]!),
        {
          concurrency: 2,
          onProgress: (done, n) => setUploadProgress(`Shrinking photos for upload ${done}/${n}…`)
        }
      );
      const sendFile = new Map<number, File>(pending.map((idx, k) => [idx, shrunk[k]!]));
      const appendFiles = (form: FormData, idxs: number[]) => {
        form.append("client_draft_id", webClientDraftId(session));
        for (const i of idxs) form.append("files", sendFile.get(i)!, names[i]!);
      };
      const onUploadPart =
        (label: string) => (ev: { loaded: number; total: number | null }) => {
          setUploadProgress(uploadProgressFromBytes(label, ev.loaded, ev.total));
        };

      let latest: Job | null = null;
      let sent = 0;
      if (!jobId) {
        // Refuse an oversized batch before sending it (a 429 halfway left an orphan receiving job).
        const quota = (await apiFetch("/jobs/quota", token).catch(() => null)) as CatalogQuota | null;
        const quotaError = quota ? catalogQuotaError(quota, pending.length, isSingleLot) : null;
        if (quotaError) {
          if (isSingleLot) restoreSingleLotStaging(readyFiles, manualSkuBackup, skippedCount + prepareSkipped, session);
          setError(quotaError);
          return;
        }
        const first = pending.slice(0, UPLOAD_FILE_CHUNK);
        const form = new FormData();
        form.append("expected_photos", String(pending.length));
        form.append("sale_id", selectedSaleId);
        form.append("inherit_sku_from_subfolder", inheritSkuFromSubfolder ? "true" : "false");
        form.append("single_lot_mode", isSingleLot ? "true" : "false");
        if (isSingleLot && manualSkuBackup.trim()) {
          form.append("single_lot_manual_sku", manualSkuBackup.trim());
        }
        appendFiles(form, first);
        setUploadProgress(`Starting upload of ${pending.length} photo${pending.length === 1 ? "" : "s"}…`);
        latest = jobFromUploadResponse(
          await apiUploadFiles("/jobs/upload", token, form, 900_000, onUploadPart(`Upload ${first.length} of ${pending.length} photos`))
        );
        jobId = latest.id;
        session.jobId = jobId;
        persistSession();
        sent = first.length;
        pending = pending.slice(first.length);
        if (latest.received_files?.length && pending.length) {
          // Same draft id reused a receiving job from a lost response: skip what it already has.
          const missing = new Set(missingUploadIndexes(names, latest.received_files));
          sent += pending.filter((i) => !missing.has(i)).length;
          pending = pending.filter((i) => missing.has(i));
        }
      }
      const chunks: number[][] = [];
      for (let k = 0; k < pending.length; k += UPLOAD_FILE_CHUNK) {
        chunks.push(pending.slice(k, k + UPLOAD_FILE_CHUNK));
      }
      const sendTotal = sent + pending.length;
      if (chunks.length) {
        setUploadProgress(`Uploading ${sent}/${sendTotal} photos…`);
        let nextChunk = 0;
        // Distinct names per chunk, so parallel appends to the receiving job are safe.
        const workers = Array.from({ length: Math.min(UPLOAD_PARALLEL_CHUNKS, chunks.length) }, async () => {
          while (nextChunk < chunks.length) {
            const idxs = chunks[nextChunk++]!;
            const form = new FormData();
            appendFiles(form, idxs);
            latest = jobFromUploadResponse(
              await apiUploadFiles(`/jobs/${encodeURIComponent(jobId!)}/upload-files`, token, form, 900_000)
            );
            sent += idxs.length;
            setUploadProgress(`Uploading ${sent}/${sendTotal} photos…`);
          }
        });
        await Promise.all(workers);
      }
      const created: Job = latest ?? ((await apiFetch(`/jobs/${encodeURIComponent(jobId)}`, token)) as Job);
      setUploadProgress(`All ${total} photos on the server — starting job…`);
      setJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)]);
      if (!isSingleLot) {
        // Every photo is on the server now. Keeping the box filled let a second Upload tap
        // send the same batch again as a new job (duplicate lots + a second Gemini bill).
        clearFolderPick();
      }
      webUploadSessionRef.current = null;
      const resumedNote = resumed && alreadyThere > 0 ? ` (resumed — ${alreadyThere} were already on the server)` : "";
      setUploadProgress("Starting catalog job…");
      try {
        const running = (await apiFetch(`/jobs/${created.id}/run`, token, { method: "POST" })) as Job;
        if (running.status === "processing") {
          liveProgressJobIdRef.current = running.id;
          setLiveProgressJobId(running.id);
        } else if (running.status === "queued") {
          void apiFetch(`/jobs?sale_id=${encodeURIComponent(selectedSaleId)}`, token)
            .then((d) => setJobs(d as Job[]))
            .catch(() => {
              /* kick_queue runs on GET /jobs */
            });
        }
        setJobs((prev) => prev.map((j) => (j.id === running.id ? running : j)));
        setCatalogPollEpoch((n) => n + 1);
        setUploadProgress("");
        setError("");
        setStagingSuccess(
          isSingleLot
            ? running.status === "queued"
              ? `Uploaded ${total} photo${total === 1 ? "" : "s"}${resumedNote} as one lot — queued. It will start automatically when the current lot finishes. You can add another lot now.`
              : `Uploaded ${total} photo${total === 1 ? "" : "s"}${resumedNote} as one lot — upload box cleared. Catalog is running; you can add the next lot now.`
            : running.status === "queued"
              ? `Uploaded ${total} photo${total === 1 ? "" : "s"}${resumedNote} — upload box cleared. Queued for the catalog worker; after sorting, each lot catalogs as its own job (several at once).`
              : `Uploaded ${total} photo${total === 1 ? "" : "s"}${resumedNote} — upload box cleared. Catalog is running; lots appear below as they finish.`
        );
      } catch (runErr) {
        const runMsg = parseApiErrorMessage(
          runErr instanceof Error ? runErr.message : "",
          "Could not start the catalog job"
        );
        setError(
          isSingleLot
            ? `${runMsg} Your ${total} photo${total === 1 ? "" : "s"} are on the server — tap Run on batch “${jobInputLabel(created.input_folder)}”.`
            : `${runMsg} Your ${total} photo${total === 1 ? "" : "s"} are on the server — tap Run on batch “${jobInputLabel(created.input_folder)}” (do not upload them again).`
        );
      }
    } catch (e) {
      const raw = e instanceof Error ? e.message : "Upload failed";
      const msg = parseApiErrorMessage(raw, "Upload failed");
      if (isAuthFailureMessage(msg)) {
        localStorage.removeItem("token");
        router.replace("/");
        return;
      }
      if (isSingleLot) {
        restoreSingleLotStaging(readyFiles, manualSkuBackup, skippedCount + prepareSkipped, session);
      }
      const resumeHint = session.jobId
        ? " Tap Upload again to resume — photos already on the server are not sent twice."
        : " Fix the issue and tap Upload again.";
      setError(
        isSingleLot
          ? `${msg} Your staged photos were restored in the upload box.${resumeHint}`
          : `${msg} Your staged photos are still in the upload box.${resumeHint}`
      );
    } finally {
      setUploading(false);
      setUploadProgress("");
    }
  }

  async function refreshJobsAndStuck() {
    const sid = selectedSaleIdRef.current;
    if (!sid || !token) return;
    try {
      const refreshed = await apiFetch(`/jobs?sale_id=${encodeURIComponent(sid)}`, token);
      setJobs(refreshed as Job[]);
    } catch {
      /* ignore */
    }
    try {
      const stuckData = await apiFetch(`/jobs/stuck?sale_id=${encodeURIComponent(sid)}`, token);
      setStuckJobs(stuckJobsFromResponse(stuckData));
    } catch {
      setStuckJobs([]);
    }
  }

  async function retryFailedJobs() {
    const sid = selectedSaleIdRef.current;
    if (!sid || !token || retryableFailedJobs.length === 0 || retryingFailed) return;
    setError("");
    setRetryingFailed(true);
    try {
      const result = (await apiFetch(
        `/jobs/retry-failed?sale_id=${encodeURIComponent(sid)}`,
        token,
        { method: "POST" }
      )) as { retried?: number; skipped?: number; started?: boolean; jobs?: Job[] };
      const retried = Number(result.retried || 0);
      const skipped = Number(result.skipped || 0);
      const returned = Array.isArray(result.jobs) ? result.jobs : [];
      if (returned.length) {
        setJobs((prev) => {
          const byId = new Map(prev.map((j) => [j.id, j]));
          for (const row of returned) byId.set(row.id, row);
          return Array.from(byId.values());
        });
        const first = returned[0];
        if (first?.status === "processing") {
          liveProgressJobIdRef.current = first.id;
          setLiveProgressJobId(first.id);
        }
      }
      if (retried > 0) {
        setStagingSuccess(
          skipped > 0
            ? `Re-queued ${retried} failed job${retried === 1 ? "" : "s"} for the catalog worker. ${skipped} leftover still needs a phone Sync (photos missing).`
            : `Re-queued ${retried} failed job${retried === 1 ? "" : "s"} for the catalog worker.`
        );
      } else if (skipped > 0) {
        setError(
          "Those failed jobs are missing photos on the server. Delete them, then Sync / Resend from the phone."
        );
      }
      await refreshJobsAndStuck();
      setCatalogPollEpoch((n) => n + 1);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Retry failed";
      if (isAuthFailureMessage(msg)) {
        localStorage.removeItem("token");
        router.replace("/");
        return;
      }
      setError(parseApiErrorMessage(msg, "Could not retry failed jobs"));
      await refreshJobsAndStuck();
    } finally {
      setRetryingFailed(false);
    }
  }

  async function runJob(jobId: string) {
    setError("");
    const pick = folderPickRef.current;
    const isSingleLot = pick?.singleLotMode === true && (pick?.imageFiles.length ?? 0) > 0;
    if (isSingleLot) {
      clearFolderPick();
      setStagingSuccess("Catalog started — upload box cleared so you can stage the next lot.");
    } else if (pick?.imageFiles.length) {
      const n = pick.imageFiles.length;
      persistStagingAwaitingGemini(jobId, n);
      setStagingSuccess(
        `Catalog started — staged photos clear automatically after all ${n} photo${n === 1 ? " is" : "s are"} sent to Gemini.`
      );
    }
    try {
      // Queues for the catalog worker. The API only runs it itself when the worker heartbeat is stale.
      const updated = (await apiFetch(`/jobs/${jobId}/run`, token, { method: "POST" })) as Job;
      if (updated.status === "processing") {
        liveProgressJobIdRef.current = updated.id;
        setLiveProgressJobId(updated.id);
        setStagingSuccess("Catalog started on the server — watch this job for Processing → Completed.");
      }
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
      setCatalogPollEpoch((n) => n + 1);
      if (updated.status === "queued") {
        setStagingSuccess(
          "Queued for the catalog worker — it starts automatically when a slot frees up. If it stays queued for 10+ minutes, the worker may be down (restart it on Railway)."
        );
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Run failed";
      if (isAuthFailureMessage(msg)) {
        localStorage.removeItem("token");
        router.replace("/");
        return;
      }
      setError(msg);
      try {
        const sid = selectedSaleIdRef.current;
        if (!sid) return;
        const refreshed = await apiFetch(`/jobs?sale_id=${encodeURIComponent(sid)}`, token);
        setJobs(refreshed as Job[]);
      } catch {
        /* ignore */
      }
    }
  }

  async function cancelRun(jobId: string) {
    setError("");
    setCancelNotice("");
    setCancellingJobId(jobId);
    try {
      const updated = (await apiFetch(`/jobs/${jobId}/cancel`, token, { method: "POST" })) as Job;
      const sid = selectedSaleIdRef.current;
      if (!sid) return;
      const jlist = (await apiFetch(`/jobs?sale_id=${encodeURIComponent(sid)}`, token)) as Job[];
      setJobs(jlist);
      const row = jlist.find((j) => j.id === jobId) ?? updated;
      if (row.status === "processing") {
        setCancelNotice(
          "Cancel requested — the job will stop after the current AI step finishes (usually under a minute)."
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Cancel failed");
    } finally {
      setCancellingJobId((prev) => (prev === jobId ? null : prev));
    }
  }

  function logout() {
    localStorage.removeItem("token");
    router.replace("/");
  }

  async function deleteLotRow(lotId: string) {
    if (!window.confirm("Delete this lot from the database?")) return;
    setError("");
    try {
      const deleted = lots.find((l) => l.id === lotId);
      await apiFetch(`/lots/${lotId}`, token, { method: "DELETE" });
      setLots((prev) => prev.filter((l) => l.id !== lotId));
      setPhotoHealthMissing((prev) => {
        if (!(lotId in prev)) return prev;
        const next = { ...prev };
        delete next[lotId];
        return next;
      });
      addToast(
        `Deleted ${deleted?.sku ? `lot ${deleted.sku}` : "lot"} from this catalog.`,
        "success"
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  async function deleteJobRow(jobId: string) {
    if (
      !window.confirm(
        "Remove this job from the list?\n\nYour catalog lots are kept. Upload folders that still back lot photos are not deleted."
      )
    )
      return;
    setError("");
    try {
      await apiFetch(`/jobs/${jobId}`, token, { method: "DELETE" });
      setJobs((prev) => prev.filter((j) => j.id !== jobId));
      setStuckJobs((prev) => prev.filter((j) => j.id !== jobId));
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Delete failed";
      if (msg.includes("409")) {
        setError("Wait until the job finishes processing before deleting.");
        return;
      }
      setError(msg);
    }
  }

  async function deleteAllCompletedJobs() {
    if (!completedJobs.length) return;
    const n = completedJobs.length;
    if (
      !window.confirm(
        `Remove ${n} completed job record${n === 1 ? "" : "s"} from the list?\n\nYour catalog lots are kept. Upload folders that still back lot photos are not deleted.`
      )
    )
      return;
    setError("");
    const ids = completedJobs.map((j) => j.id);
    try {
      for (const id of ids) {
        await apiFetch(`/jobs/${id}`, token, { method: "DELETE" });
      }
      setJobs((prev) => prev.filter((j) => j.status !== "completed"));
      setCompletedJobsExpanded(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  async function createSale() {
    const name = newSaleName.trim();
    if (!name || !token) return;
    setCreatingSale(true);
    setError("");
    try {
      const created = (await apiFetch("/sales", token, {
        method: "POST",
        body: JSON.stringify({ name })
      })) as Sale;
      setSales((prev) => [...prev, created]);
      setNewSaleName("");
      setSelectedSaleId(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create sale");
    } finally {
      setCreatingSale(false);
    }
  }

  async function pullCtSellerSalesIntoCatalog() {
    if (!token) return;
    setPullingCtSellerSales(true);
    setPullCtSellerSalesMsg("");
    setError("");
    try {
      const out = (await apiFetch("/sales/sync-from-ctseller", token, {
        method: "POST"
      })) as CtsellerSaleSync;
      if (Array.isArray(out.remote_sales)) {
        setCtSellerRemoteSales(out.remote_sales);
      }
      const arr = Array.isArray(out.sales) ? out.sales : [];
      if (arr.length) {
        setSales(arr);
        setSelectedSaleId((prev) => {
          if (prev && arr.some((s) => s.id === prev)) return prev;
          const stored = localStorage.getItem(SALE_STORAGE_KEY);
          if (stored && arr.some((s) => s.id === stored)) return stored;
          return arr[0]!.id;
        });
      }
      if (out.connected === false) {
        setError(
          "Connect your CT Seller account on Account first, then sales created on CT Bids will show up here."
        );
        return;
      }
      const created = Number(out.created || 0);
      const renamed = Number(out.renamed || 0);
      const remoteN = Array.isArray(out.remote_sales) ? out.remote_sales.length : 0;
      if (created > 0) {
        setPullCtSellerSalesMsg(`Added ${created} sale${created === 1 ? "" : "s"} from CT Seller.`);
      } else if (renamed > 0) {
        setPullCtSellerSalesMsg(
          `Updated ${renamed} sale name${renamed === 1 ? "" : "s"} from CT Seller.`
        );
      } else if (remoteN === 0) {
        setPullCtSellerSalesMsg("No open or upcoming CT Seller auctions found.");
      } else {
        setPullCtSellerSalesMsg("All up to date — every open CT Seller auction is already in Change sale.");
      }
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Could not load CT Seller auctions. If you already connected on Account, try Refresh — we re-sign in automatically. Update the saved password only if CT Seller changed it."
      );
    } finally {
      setPullingCtSellerSales(false);
    }
  }

  async function fillEmptySkus() {
    if (!token || !selectedSaleId) return;
    const start = fillSkuStart.trim();
    if (!/^(.*)\d$/.test(start)) {
      setError("Start the SKUs with a number, such as 1001 or DK1001.");
      return;
    }
    const blank = lots.filter((l) => !(l.sku || "").trim());
    if (blank.length < 1) {
      setError("");
      setPullCtSellerSalesMsg("Every lot in this sale already has a SKU.");
      return;
    }
    if (
      !window.confirm(
        `Number ${blank.length} lot${blank.length === 1 ? "" : "s"} that have no SKU, starting at ${start}?\n\nLots that already have a SKU are left as they are. Numbers already used in this sale are skipped.`
      )
    ) {
      return;
    }
    setFillingSkus(true);
    setError("");
    try {
      const res = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/fill-skus`, token, {
        method: "POST",
        body: JSON.stringify({ start })
      })) as { updated?: number; assignments?: { lot_id: string; sku: string }[] };
      const byId = new Map((res.assignments || []).map((row) => [row.lot_id, row.sku]));
      if (byId.size > 0) {
        setLots((prev) =>
          prev.map((lot) => {
            const sku = byId.get(lot.id);
            return sku ? { ...lot, sku, sku_needs_review: false } : lot;
          })
        );
      }
      const n = res.updated || 0;
      setPullCtSellerSalesMsg(
        n > 0
          ? `Numbered ${n} lot${n === 1 ? "" : "s"} starting at ${start}.`
          : "No empty SKUs to fill."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not fill SKUs.");
    } finally {
      setFillingSkus(false);
    }
  }

  async function fillBlankLotConditions() {
    if (!token || !selectedSaleId) return;
    const blank = lots.filter((l) => !(l.condition_text || "").trim()).length;
    if (blank < 1) {
      setError("");
      setPullCtSellerSalesMsg("All lots already have a condition.");
      return;
    }
    if (
      !window.confirm(
        `Set condition to GOOD for ${blank} lot${blank === 1 ? "" : "s"} with no condition?\n\nUses the CT Seller default (NEW / LIKE NEW / VERY GOOD / GOOD / FAIR).`
      )
    ) {
      return;
    }
    setPullingCtSellerSales(true);
    setError("");
    try {
      const res = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/fill-blank-conditions`, token, {
        method: "POST"
      })) as { updated?: number };
      const n = res.updated || 0;
      if (n > 0) {
        setLots((prev) =>
          prev.map((l) => (!(l.condition_text || "").trim() ? { ...l, condition_text: "GOOD" } : l))
        );
      }
      setPullCtSellerSalesMsg(
        n > 0
          ? `Set GOOD on ${n} lot${n === 1 ? "" : "s"} with blank condition.`
          : "All lots already have a condition."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not fill blank conditions");
    } finally {
      setPullingCtSellerSales(false);
    }
  }

  async function startSaleHeroBackground() {
    if (!token || !selectedSaleId || heroSaleBusy || selectedSaleClosed) return;
    const colorLabel = heroSaleColor === "white" ? "White" : heroSaleColor === "gray" ? "Gray" : "Warm";
    if (
      !window.confirm(
        `Put a ${colorLabel.toLowerCase()} AI background on the first photo of every lot in this sale?\n\n` +
          "SKU tape and measurement photos are skipped. Other photos stay as shot. " +
          "This takes about 10 seconds per lot. Lots already on CT Seller keep their current pictures until you update them there. " +
          "Restore is on each lot page."
      )
    ) {
      return;
    }
    heroSaleStartRef.current = true;
    setHeroSaleBusy(true);
    setHeroSaleNote("Starting AI backgrounds…");
    setError("");
    try {
      const st = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/hero-background`, token, {
        method: "POST",
        body: JSON.stringify({ color: heroSaleColor })
      })) as { running?: boolean; total?: number; updated?: number };
      if (st.running) {
        heroSaleLiveIdRef.current = selectedSaleId;
        setHeroSaleLive(true);
      } else {
        setHeroSaleBusy(false);
        setHeroSaleNote(st.total ? "AI backgrounds finished." : "This sale has no lots.");
      }
    } catch (e) {
      setHeroSaleBusy(false);
      setHeroSaleLive(false);
      setHeroSaleNote("");
      setError(e instanceof Error ? e.message : "Could not start AI backgrounds");
    } finally {
      heroSaleStartRef.current = false;
    }
  }

  async function sortSalePhotosForListing() {
    if (!token || !selectedSaleId) return;
    if (
      !window.confirm(
        "Sort every lot in this sale for listings?\n\n" +
          "Order becomes: group shots of the whole lot, then each item with its angles, then labels/stickers, then measurements, then SKU tape.\n" +
          "You can still drag photos on a lot afterward."
      )
    ) {
      return;
    }
    setPullingCtSellerSales(true);
    setError("");
    try {
      const res = (await apiFetch(
        `/sales/${encodeURIComponent(selectedSaleId)}/sort-photos-for-listing`,
        token,
        { method: "POST" }
      )) as { lots_fixed?: number; lots_total?: number };
      const fixed = res.lots_fixed || 0;
      setPullCtSellerSalesMsg(
        fixed > 0
          ? `Sorted photos for listing on ${fixed} lot${fixed === 1 ? "" : "s"}.`
          : "All lots were already in listing order (or have no photo roles yet)."
      );
      setDataReloadNonce((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not sort photos for listing");
    } finally {
      setPullingCtSellerSales(false);
    }
  }

  async function createAdminAccount() {
    if (!token) return;
    const name = adminCreateName.trim();
    const email = adminCreateEmail.trim().toLowerCase();
    const password = adminCreatePassword;
    if (name.length < 2 || !email || password.length < 8) return;
    setAdminCreateBusy(true);
    setAdminError("");
    setAdminCreateNotice("");
    try {
      await apiFetch("/admin/accounts", token, {
        method: "POST",
        body: JSON.stringify({
          name,
          email,
          password,
          plan_code: adminCreatePlan,
          feature_analytics: adminCreateAnalytics,
          feature_facebook: adminCreateFacebook
        })
      });
      setAdminCreateName("");
      setAdminCreateEmail("");
      setAdminCreatePassword("");
      setAdminCreatePlan("beta_free");
      setAdminCreateAnalytics(true);
      setAdminCreateFacebook(true);
      setAdminCreateNotice(`${email} can sign in with the password you set.`);
      await refreshAdminAccounts();
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : "Could not create account");
    } finally {
      setAdminCreateBusy(false);
    }
  }

  async function refreshAdminAccounts() {
    if (!token || !adminLoadAttempted) return;
    setAdminError("");
    setAdminLoading(true);
    try {
      const rows = (await apiFetch("/admin/accounts", token)) as AdminAccount[];
      setAdminAccounts(rows);
      const drafts: Record<string, string> = {};
      const nameDrafts: Record<string, string> = {};
      const emailDrafts: Record<string, string> = {};
      const analyticsDrafts: Record<string, boolean> = {};
      const facebookDrafts: Record<string, boolean> = {};
      rows.forEach((a) => {
        drafts[a.id] = a.plan_code || "beta_free";
        nameDrafts[a.id] = a.name || "";
        emailDrafts[a.id] = a.owner_email || "";
        analyticsDrafts[a.id] = a.feature_analytics !== false;
        facebookDrafts[a.id] = a.feature_facebook !== false;
      });
      setAdminNameDraftById(nameDrafts);
      setAdminEmailDraftById(emailDrafts);
      setAdminPasswordDraftById({});
      setAdminPlanDraftById(drafts);
      setAdminAnalyticsDraftById(analyticsDrafts);
      setAdminFacebookDraftById(facebookDrafts);
      setIsMasterAdmin(true);
      setAdminUsageLoading(true);
      try {
        const usage = (await apiFetch(`/admin/analytics?since_days=${adminUsageDays}`, token)) as AdminUsageSummary;
        setAdminUsage(usage);
      } catch {
        setAdminUsage(null);
      } finally {
        setAdminUsageLoading(false);
      }
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : "Could not refresh admin accounts");
    } finally {
      setAdminLoading(false);
    }
  }

  async function patchAdminAccount(
    accountId: string,
    body: {
      is_active?: boolean;
      plan_code?: string;
      name?: string;
      feature_analytics?: boolean;
      feature_facebook?: boolean;
      owner_email?: string;
      password?: string;
    }
  ) {
    if (!token) return;
    setAdminSavingAccountId(accountId);
    setAdminError("");
    try {
      const updated = (await apiFetch(`/admin/accounts/${encodeURIComponent(accountId)}`, token, {
        method: "PATCH",
        body: JSON.stringify(body)
      })) as AdminAccount;
      setAdminAccounts((prev) => prev.map((a) => (a.id === accountId ? updated : a)));
      setAdminPlanDraftById((prev) => ({
        ...prev,
        [accountId]: updated.plan_code || prev[accountId] || "beta_free"
      }));
      setAdminAnalyticsDraftById((prev) => ({
        ...prev,
        [accountId]: updated.feature_analytics !== false
      }));
      setAdminFacebookDraftById((prev) => ({
        ...prev,
        [accountId]: updated.feature_facebook !== false
      }));
      setAdminNameDraftById((prev) => ({
        ...prev,
        [accountId]: updated.name || prev[accountId] || ""
      }));
      setAdminEmailDraftById((prev) => ({
        ...prev,
        [accountId]: updated.owner_email || ""
      }));
      if (body.password) {
        setAdminPasswordDraftById((prev) => ({ ...prev, [accountId]: "" }));
      }
      const loginSaved = body.owner_email !== undefined || body.password !== undefined;
      addToast(
        loginSaved
          ? body.password
            ? `Saved the login for ${updated.name || "this account"}. They sign in with ${updated.owner_email || "that email"} and the new password.`
            : `Saved the login email for ${updated.name || "this account"}.`
          : `Saved account settings for ${updated.name || "this account"}.`,
        "success"
      );
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : "Could not update account");
    } finally {
      setAdminSavingAccountId("");
    }
  }

  async function toggleArchiveAdminAccount(accountId: string, nextActive: boolean) {
    if (!token) return;
    if (
      !nextActive &&
      !window.confirm("Archive this account? Catalog data is kept, but the owner login is disabled until restored.")
    ) {
      return;
    }
    setAdminSavingAccountId(accountId);
    setAdminError("");
    try {
      const endpoint = nextActive
        ? `/admin/accounts/${encodeURIComponent(accountId)}/restore`
        : `/admin/accounts/${encodeURIComponent(accountId)}/archive`;
      const updated = (await apiFetch(endpoint, token, { method: "POST" })) as AdminAccount;
      setAdminAccounts((prev) => prev.map((a) => (a.id === accountId ? updated : a)));
      setAdminPlanDraftById((prev) => ({
        ...prev,
        [accountId]: updated.plan_code || prev[accountId] || "beta_free"
      }));
      addToast(
        `${updated.name || "Account"} ${nextActive ? "restored" : "archived"}.`,
        "success"
      );
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : "Could not update archive status");
    } finally {
      setAdminSavingAccountId("");
    }
  }

  async function deleteAdminAccount(accountId: string, label: string) {
    if (!token) return;
    const typed = window.prompt(
      `Delete account "${label}"?\n\nThis permanently removes users, sales, lots, photos, jobs, and exports.\nType DELETE to confirm.`
    );
    if (typed !== "DELETE") return;
    setAdminSavingAccountId(accountId);
    setAdminError("");
    try {
      await apiFetch(`/admin/accounts/${encodeURIComponent(accountId)}`, token, { method: "DELETE" });
      setAdminAccounts((prev) => prev.filter((a) => a.id !== accountId));
      setAdminNameDraftById((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      setAdminEmailDraftById((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      setAdminPasswordDraftById((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      setAdminPlanDraftById((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      setAdminUsage((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          total_accounts: Math.max(0, prev.total_accounts - 1),
          by_account: prev.by_account.filter((u) => u.account_id !== accountId)
        };
      });
      addToast(`Deleted account ${label}.`, "success");
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : "Could not delete account");
    } finally {
      setAdminSavingAccountId("");
    }
  }

  function toggleCtSellerPostSelect(lotId: string, checked: boolean) {
    setCtSellerPostSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(lotId);
      else next.delete(lotId);
      return next;
    });
  }

  function toggleCtSellerSelectAllEligible(checked: boolean) {
    setCtSellerPostSelected((prev) => {
      const next = new Set(prev);
      for (const id of ctSellerEligibleIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function toggleAllVisibleLots(checked: boolean) {
    setCtSellerPostSelected((prev) => toggleVisibleLotSelection(visibleLots, prev, checked));
  }

  function clearLotSelection() {
    setCtSellerPostSelected(new Set());
  }

  function lotRowIsRegenerating(lot: Lot): boolean {
    return Boolean(lot.ai_regenerating) || aiRegenActiveIds.has(lot.id);
  }

  async function regenerateSelectedLots() {
    if (!token || !selectedSaleId || aiRegenBusy || selectedSaleClosed) return;
    const { run, skippedNoPhotos } = selectedLotsForRegenerate(visibleLots, ctSellerPostSelected);
    if (run.length < 1) {
      addToast(
        skippedNoPhotos.length
          ? "The checked lots have no photos, so AI was not run."
          : "Check the lots to regenerate. This does not run on the whole page.",
        "error"
      );
      return;
    }
    const n = run.length;
    const skipNote = skippedNoPhotos.length
      ? `\n\n${skippedNoPhotos.length} checked lot${skippedNoPhotos.length === 1 ? "" : "s"} with no photos will be skipped.`
      : "";
    if (
      !window.confirm(
        `Regenerate AI for ${n} checked lot${n === 1 ? "" : "s"}?\n\nTitle, description, and specs are rewritten from each lot's photos. The SKU stays as it is. Lots you did not check are not run. Listings already on CT Seller are not changed there.${skipNote}`
      )
    ) {
      return;
    }
    const runId = aiRegenRunRef.current + 1;
    aiRegenRunRef.current = runId;
    setAiRegenBusy(true);
    setAiRegenActiveIds(new Set());
    setAiRegenProgress({
      total: n,
      started: 0,
      finished: 0,
      phase: "running",
      message: ""
    });
    const started: string[] = [];
    const startFailures: string[] = [];
    try {
      for (const lot of run) {
        if (aiRegenRunRef.current !== runId) return;
        const label = (lot.sku || "").trim() || "Lot";
        try {
          await apiFetch(`/lots/${encodeURIComponent(lot.id)}/ai-regenerate`, token, {
            method: "POST",
            body: JSON.stringify({ preserve_sku: true })
          });
          started.push(lot.id);
          setAiRegenActiveIds((prev) => {
            const next = new Set(prev);
            next.add(lot.id);
            return next;
          });
          setLots((prev) =>
            prev.map((row) => (row.id === lot.id ? { ...row, ai_regenerating: true } : row))
          );
          setAiRegenProgress({
            total: n,
            started: started.length,
            finished: 0,
            phase: "running",
            message: ""
          });
        } catch (e) {
          startFailures.push(`${label}: ${e instanceof Error ? e.message : "could not start"}`);
        }
      }
      if (!started.length) {
        const fail = startFailures[0] || "AI regenerate did not start.";
        setAiRegenProgress({
          total: n,
          started: 0,
          finished: 0,
          phase: "done",
          message: fail
        });
        addToast(fail, "error");
        return;
      }
      const pending = new Set(started);
      const finishErrors: string[] = [];
      const deadline = Date.now() + 12 * 60 * 1000;
      const noteFinished = () => {
        setAiRegenProgress({
          total: started.length,
          started: started.length,
          finished: started.length - pending.size,
          phase: "running",
          message: ""
        });
      };
      noteFinished();
      while (pending.size > 0 && Date.now() < deadline && aiRegenRunRef.current === runId) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (aiRegenRunRef.current !== runId) return;
        for (const id of [...pending]) {
          try {
            const row = (await apiFetch(`/lots/${encodeURIComponent(id)}`, token)) as Lot & {
              ai_regenerating?: boolean;
              ai_regenerate_error?: string | null;
            };
            if (row.ai_regenerating) continue;
            pending.delete(id);
            setAiRegenActiveIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            setLots((prev) =>
              prev.map((existing) =>
                existing.id === id ? { ...existing, ...row, ai_regenerating: false } : existing
              )
            );
            if (row.ai_regenerate_error) finishErrors.push(`${row.sku || "Lot"}: ${row.ai_regenerate_error}`);
            noteFinished();
          } catch {
            /* keep polling this lot */
          }
        }
      }
      if (aiRegenRunRef.current !== runId) return;
      setDataReloadNonce((x) => x + 1);
      const startNote = startFailures.length
        ? ` ${startFailures.length} could not start.`
        : "";
      const doneMessage =
        pending.size > 0
          ? `AI is still running on ${pending.size} lot${pending.size === 1 ? "" : "s"}. Finished rows already show the new title.${startNote}`
          : finishErrors.length
            ? `${finishErrors.slice(0, 2).join(" ")}${startNote}`
            : `AI finished on ${started.length} lot${started.length === 1 ? "" : "s"}. Titles and descriptions on those rows are updated.${startNote}`;
      setAiRegenProgress({
        total: started.length,
        started: started.length,
        finished: started.length - pending.size,
        phase: "done",
        message: doneMessage
      });
      setAiRegenActiveIds(new Set(pending));
    } finally {
      if (aiRegenRunRef.current === runId) setAiRegenBusy(false);
    }
  }

  async function refreshPostedCtBidsSales() {
    if (!token || !selectedSaleId) return;
    setCtSellerPostedRefreshBusy(true);
    setError("");
    try {
      const res = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/refresh-ctseller-auctions`, token, {
        method: "POST",
        body: JSON.stringify(
          pickedCtBidsSaleId > 0 ? { ctseller_sale_id: pickedCtBidsSaleId } : {}
        )
      })) as { looked_up?: number; failed?: number };
      const skuQ =
        inventorySkuFlagFilter === ""
          ? ""
          : `&sku_flags=${encodeURIComponent(inventorySkuFlagFilter)}`;
      const lotsData = await apiFetch(
        `/lots?sale_id=${encodeURIComponent(selectedSaleId)}&listing_channel=ctseller${skuQ}`,
        token
      );
      setLots(lotsData as Lot[]);
      setAuctionReserveNonce((n) => n + 1);
      const n = res.looked_up ?? 0;
      const fail = res.failed ?? 0;
      setCtSellerBulkMsg(
        `Loaded CT Seller status and reserves for ${n} posted lot${n === 1 ? "" : "s"}` +
          (fail ? ` (${fail} could not be read)` : "") +
          "."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not look up CT Bids sales");
    } finally {
      setCtSellerPostedRefreshBusy(false);
    }
  }

  function noteCtSellerOutcome(
    rows: Array<{
      lot_id: string;
      ok: boolean;
      skipped?: boolean;
      error?: string | null;
      sku?: string | null;
      video_note?: string | null;
    }>,
    failSamples: string[],
    videoNotes: string[]
  ) {
    setCtSellerLotErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const row of rows) {
        if (row.ok) {
          if (next[row.lot_id]) {
            delete next[row.lot_id];
            changed = true;
          }
          if (row.video_note && videoNotes.length < 3) {
            const sample = `${row.sku || row.lot_id}: ${row.video_note}`;
            if (!videoNotes.includes(sample)) videoNotes.push(sample);
          }
          continue;
        }
        if (row.skipped || !row.error || row.error === "queued") continue;
        const message = row.error;
        const sku = row.sku || "";
        const had = next[row.lot_id];
        if (!had || had.message !== message || had.sku !== sku) {
          next[row.lot_id] = { sku, message };
          changed = true;
        }
        const sample = `${sku || row.lot_id}: ${message}`;
        if (!failSamples.includes(sample)) failSamples.push(sample);
      }
      return changed ? next : prev;
    });
  }

  function clearCtSellerLotErrors(ids: string[]) {
    setCtSellerLotErrors((prev) => {
      if (!ids.some((id) => prev[id])) return prev;
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
  }

  async function bulkPostSaleToCtSeller() {
    if (!token || !selectedSaleId) return;
    const pick = Number(ctSellerPickId || selectedSale?.ctseller_sale_id || "");
    if (!Number.isFinite(pick) || pick <= 0) {
      setCtSellerBulkErr("Pick a CT Seller auction for this sale first.");
      return;
    }
    const selectedIds = ctSellerEligibleIds.filter((id) => ctSellerPostSelected.has(id));
    const anyChecked = checkedLotsOnPage.length > 0;
    const useSelection = anyChecked;
    if (useSelection && selectedIds.length < 1) {
      setCtSellerBulkErr("Checked lots are not eligible to post (need SKU + title, and not already posted).");
      return;
    }
    const targetCount = useSelection ? selectedIds.length : ctSellerUnpostedEligible;
    if (targetCount < 1) {
      setCtSellerBulkErr(
        useSelection
          ? "Selected lots are not eligible (need SKU + title, not already posted)."
          : "No unposted lots with SKU and title in this sale."
      );
      return;
    }
    const idsToPost = useSelection ? selectedIds : ctSellerEligibleIds;
    if (
      !window.confirm(
        useSelection
          ? `Post ${targetCount} selected lot${targetCount === 1 ? "" : "s"} to CT Seller?\n\nPosting runs in the background so photo-heavy lots are not cut off. SKU-tape photos are not uploaded. Videos on the lot go to the item media tab.`
          : `Post ${targetCount} unposted lot${targetCount === 1 ? "" : "s"} to CT Seller?\n\nPosting runs in the background so photo-heavy lots are not cut off. Already-posted lots are skipped.\nSKU-tape photos are not uploaded. Videos on the lot go to the item media tab.\n\nTip: check rows to post only some of them.`
      )
    ) {
      return;
    }
    setCtSellerBulkBusy(true);
    setCtSellerBulkErr("");
    clearCtSellerLotErrors(idsToPost);
    setCtSellerBulkMsg(useSelection ? `Queueing ${targetCount} selected…` : "Queueing bulk post…");
    const postedIds = new Set<string>();
    const failSamples: string[] = [];
    const videoNotes: string[] = [];
    const applyRows = (
      rows: Array<{
        lot_id: string;
        ok: boolean;
        skipped?: boolean;
        error?: string | null;
        ctseller_item_id?: number | null;
        sku?: string | null;
        video_note?: string | null;
      }>
    ) => {
      for (const row of rows) {
        if (row.ok && row.ctseller_item_id) {
          postedIds.add(row.lot_id);
          setLots((prev) =>
            prev.map((l) =>
              l.id === row.lot_id
                ? {
                    ...l,
                    ctseller_item_id: row.ctseller_item_id,
                    ctseller_posted_at: new Date().toISOString()
                  }
                : l
            )
          );
        }
      }
      noteCtSellerOutcome(rows, failSamples, videoNotes);
    };
    try {
      const kick = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/post-to-ctseller`, token, {
        method: "POST",
        body: JSON.stringify({
          ctseller_sale_id: pick,
          save_sale_mapping: true,
          only_unposted: true,
          force: false,
          lot_ids: idsToPost,
          limit: idsToPost.length
        })
      })) as {
        queued?: number;
        posted: number;
        failed: number;
        skipped: number;
        results: Array<{
          lot_id: string;
          ok: boolean;
          skipped?: boolean;
          error?: string | null;
          ctseller_item_id?: number | null;
          sku?: string | null;
          video_note?: string | null;
        }>;
      };
      applyRows(kick.results || []);
      setSales((prev) => prev.map((s) => (s.id === selectedSaleId ? { ...s, ctseller_sale_id: pick } : s)));
      if ((kick.queued || 0) < 1) {
        setCtSellerBulkMsg(
          `Nothing queued` +
            (kick.skipped ? ` — ${kick.skipped} skipped` : "") +
            "."
        );
        const early = [...failSamples, ...videoNotes];
        if (early.length) setCtSellerBulkErr(early.join("\n"));
        return;
      }
      setCtSellerBulkMsg(`Queued ${kick.queued} lot(s). Uploading photos in the background…`);
      let active = true;
      let posted = 0;
      let failed = 0;
      let skipped = kick.skipped || 0;
      while (active) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = (await apiFetch(
          `/sales/${encodeURIComponent(selectedSaleId)}/post-to-ctseller`,
          token
        )) as {
          active: boolean;
          total: number;
          done: number;
          posted: number;
          failed: number;
          skipped: number;
          current_sku?: string | null;
          current_phase?: string | null;
          results: Array<{
            lot_id: string;
            ok: boolean;
            skipped?: boolean;
            error?: string | null;
            ctseller_item_id?: number | null;
            sku?: string | null;
            video_note?: string | null;
          }>;
        };
        posted = st.posted || 0;
        failed = st.failed || 0;
        skipped = st.skipped || 0;
        applyRows(st.results || []);
        const skuBit = st.current_sku ? ` ${st.current_sku}` : "";
        const phaseBit = st.current_phase ? ` — ${st.current_phase}` : "";
        setCtSellerBulkMsg(
          `Posting… ${posted} done` +
            (failed ? `, ${failed} failed` : "") +
            (skipped ? `, ${skipped} skipped` : "") +
            ` (lot ${Math.min(st.total, st.done + (st.active ? 1 : 0))} of ${st.total}${skuBit}${phaseBit})`
        );
        active = Boolean(st.active);
        if (!active) {
          setCtSellerBulkMsg(
            `Bulk post finished: ${posted} posted` +
              (failed ? `, ${failed} failed` : "") +
              (skipped ? `, ${skipped} skipped` : "") +
              "."
          );
        }
      }
      if (postedIds.size) {
        setCtSellerPostSelected((prev) => {
          if (!prev.size) return prev;
          const next = new Set(prev);
          for (const id of postedIds) next.delete(id);
          return next;
        });
      }
      const finishedNotes = [...failSamples, ...videoNotes];
      if (finishedNotes.length) {
        setCtSellerBulkErr(finishedNotes.join("\n"));
      }
      setDataReloadNonce((n) => n + 1);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Bulk post failed";
      setCtSellerBulkErr(
        ctSellerNeedsPasscode(msg) ? `${msg} Enter the code on Account, then post again.` : msg
      );
    } finally {
      setCtSellerBulkBusy(false);
    }
  }

  async function updateCtSellerPhotos(ids: string[]) {
    if (!token || !selectedSaleId || ids.length < 1 || ctSellerBulkBusy) return;
    const n = ids.length;
    if (
      !window.confirm(
        `Add photos that are not already on ${n} CT Seller listing${n === 1 ? "" : "s"}?\n\nPhotos already on those items stay, except pictures replaced since posting (such as an AI background), which are updated. New photos go on the end. Videos on the lot are sent to the media tab. SKU tape stays off CT Bids.`
      )
    ) {
      return;
    }
    setCtSellerBulkBusy(true);
    setCtSellerBulkErr("");
    clearCtSellerLotErrors(ids);
    setCtSellerBulkMsg("Adding photos…");
    const failSamples: string[] = [];
    const videoNotes: string[] = [];
    const noteRows = (
      rows: Array<{
        lot_id: string;
        ok: boolean;
        skipped?: boolean;
        error?: string | null;
        sku?: string | null;
        photos_uploaded?: number | null;
        videos_uploaded?: number | null;
        video_note?: string | null;
      }>
    ) => {
      for (const row of rows) {
        const sentMedia = (row.photos_uploaded || 0) > 0 || (row.videos_uploaded || 0) > 0;
        if (row.ok && sentMedia) {
          setLots((prev) =>
            prev.map((l) => (l.id === row.lot_id ? { ...l, ctseller_posted_at: new Date().toISOString() } : l))
          );
        }
      }
      noteCtSellerOutcome(rows, failSamples, videoNotes);
    };
    try {
      const kick = (await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/ctseller-photos`, token, {
        method: "POST",
        body: JSON.stringify({ lot_ids: ids })
      })) as {
        queued?: number;
        skipped: number;
        results: Array<{
          lot_id: string;
          ok: boolean;
          skipped?: boolean;
          error?: string | null;
          sku?: string | null;
          photos_uploaded?: number | null;
          videos_uploaded?: number | null;
          video_note?: string | null;
        }>;
      };
      noteRows(kick.results || []);
      if ((kick.queued || 0) < 1) {
        setCtSellerBulkMsg(`Nothing queued` + (kick.skipped ? ` — ${kick.skipped} skipped` : "") + ".");
        const early = [...failSamples, ...videoNotes];
        if (early.length) setCtSellerBulkErr(early.join("\n"));
        return;
      }
      setCtSellerBulkMsg(`Adding photos on ${kick.queued} lot(s)…`);
      let active = true;
      let posted = 0;
      let failed = 0;
      let skipped = kick.skipped || 0;
      while (active) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = (await apiFetch(
          `/sales/${encodeURIComponent(selectedSaleId)}/post-to-ctseller`,
          token
        )) as {
          active: boolean;
          total: number;
          done: number;
          posted: number;
          failed: number;
          skipped: number;
          current_sku?: string | null;
          current_phase?: string | null;
          results: Array<{
            lot_id: string;
            ok: boolean;
            skipped?: boolean;
            error?: string | null;
            sku?: string | null;
            photos_uploaded?: number | null;
            videos_uploaded?: number | null;
            video_note?: string | null;
          }>;
        };
        posted = st.posted || 0;
        failed = st.failed || 0;
        skipped = st.skipped || 0;
        noteRows(st.results || []);
        const skuBit = st.current_sku ? ` ${st.current_sku}` : "";
        const phaseBit = st.current_phase ? ` — ${st.current_phase}` : "";
        setCtSellerBulkMsg(
          `Adding photos… ${posted} done` +
            (failed ? `, ${failed} failed` : "") +
            ` (lot ${Math.min(st.total, st.done + (st.active ? 1 : 0))} of ${st.total}${skuBit}${phaseBit})`
        );
        active = Boolean(st.active);
        if (!active) {
          setCtSellerBulkMsg(
            `Added photos on ${posted} lot${posted === 1 ? "" : "s"}` +
              (failed ? `, ${failed} failed` : "") +
              (skipped ? `, ${skipped} skipped` : "") +
              "."
          );
        }
      }
      const finishedNotes = [...failSamples, ...videoNotes];
      if (finishedNotes.length) setCtSellerBulkErr(finishedNotes.join("\n"));
      setDataReloadNonce((n) => n + 1);
    } catch (e) {
      setCtSellerBulkMsg("");
      setCtSellerBulkErr(e instanceof Error ? e.message : "Photo update failed");
    } finally {
      setCtSellerBulkBusy(false);
    }
  }

  async function purgeCurrentSaleCatalog() {
    if (!selectedSaleId) {
      setError("Select a sale first.");
      return;
    }
    const saleLabel = selectedSale?.name?.trim() || "this sale";
    if (
      !window.confirm(
        `Delete ALL lots, photos, and upload jobs for "${saleLabel}" only?\n\nOther sales on your account are not affected. This cannot be undone.`
      )
    ) {
      return;
    }
    setError("");
    try {
      await apiFetch(`/sales/${encodeURIComponent(selectedSaleId)}/purge-catalog`, token, {
        method: "POST"
      });
      setLots([]);
      setPhotoHealthMissing({});
      setJobs([]);
      setStuckJobs([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not clear this sale");
    }
  }

  async function purgeEntireAccountCatalog() {
    const typed = window.prompt(
      "Delete ALL lots, photos, and jobs across EVERY sale on this account?\n\nSales names remain but every catalog is emptied.\n\nType PURGE ALL to confirm."
    );
    if (typed !== "PURGE ALL") {
      return;
    }
    setError("");
    try {
      await apiFetch("/lots/purge-all", token, { method: "POST" });
      setLots([]);
      setPhotoHealthMissing({});
      setJobs([]);
      setStuckJobs([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Account purge failed");
    }
  }

  const exportLinks = useMemo(() => {
    const q = selectedSaleId ? `?sale_id=${encodeURIComponent(selectedSaleId)}` : "";
    return {
      markdown: `${API_BASE}/exports/markdown${q}`,
      json: `${API_BASE}/exports/json${q}`,
      csv: `${API_BASE}/exports/csv${q}`,
      pdf: selectedSaleId
        ? `${API_BASE}/exports/inventory-pdf?sale_id=${encodeURIComponent(selectedSaleId)}`
        : ""
    };
  }, [selectedSaleId]);

  async function downloadExport(kind: "markdown" | "json" | "csv" | "pdf") {
    if (!token) return;
    if (kind === "pdf" && !selectedSaleId) {
      setError("Select a sale first.");
      return;
    }
    setError("");
    setExporting(kind);
    try {
      const res = await fetch(exportLinks[kind], {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Export failed (${res.status})`);
      }

      const blob = await res.blob();
      const ext = kind === "markdown" ? "md" : kind;
      const saleName = sales.find((s) => s.id === selectedSaleId)?.name?.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
      const baseName = saleName || selectedSaleId || "all-sales";
      const fileName = kind === "pdf" ? `${baseName}-inventory.pdf` : `ct-export-${baseName}.${ext}`;
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not export");
    } finally {
      setExporting("");
    }
  }

  async function startSalePhotosZipExport(
    kind: "all" | "heroes" = "all",
    ctsellerSaleId?: number | null
  ) {
    if (!token || !selectedSaleId) return;
    setError("");
    const setBusy = kind === "heroes" ? setSaleHeroZipBusy : setSaleZipBusy;
    const setRow = kind === "heroes" ? setSaleHeroZipExport : setSaleZipExport;
    setBusy(true);
    try {
      const q = new URLSearchParams({ sale_id: selectedSaleId, kind });
      if (ctsellerSaleId && ctsellerSaleId > 0) {
        q.set("ctseller_sale_id", String(ctsellerSaleId));
      }
      const row = (await apiFetch(`/exports/sale-photos-zip?${q.toString()}`, token, {
        method: "POST"
      })) as SaleZipExport;
      setRow(row);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start photo ZIP export");
    } finally {
      setBusy(false);
    }
  }

  async function startAuctionHeroZip() {
    if (!token || !selectedSaleId || pickedCtBidsSaleId < 1) return;
    setError("");
    setAuctionHeroZipBusy(true);
    try {
      const q = new URLSearchParams({
        sale_id: selectedSaleId,
        kind: "heroes",
        ctseller_sale_id: String(pickedCtBidsSaleId),
        across_sales: "true"
      });
      const row = (await apiFetch(`/exports/sale-photos-zip?${q.toString()}`, token, {
        method: "POST"
      })) as SaleZipExport;
      setAuctionHeroZipExport(row);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the CT Bids hero ZIP");
    } finally {
      setAuctionHeroZipBusy(false);
    }
  }

  async function downloadAuctionHeroZip() {
    const row = auctionHeroZipExport;
    if (!token || !row?.id || !row.ready || !row.filter_ctseller_sale_id) return;
    setError("");
    try {
      const res = await fetch(`${API_BASE}/exports/sale-photos-zip/${encodeURIComponent(row.id)}/download`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = `ctbids-${row.filter_ctseller_sale_id}-heroes.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not download the CT Bids hero ZIP");
    }
  }

  async function downloadSaleZipExport(kind: "all" | "heroes" = "all") {
    const row = kind === "heroes" ? saleHeroZipExport : saleZipExport;
    if (!token || !row?.id || !row.ready) return;
    setError("");
    try {
      const res = await fetch(`${API_BASE}/exports/sale-photos-zip/${encodeURIComponent(row.id)}/download`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const saleName = sales.find((s) => s.id === selectedSaleId)?.name?.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
      const base = saleName || selectedSaleId || "sale";
      const ctbids = row.filter_ctseller_sale_id ? `-ctbids-${row.filter_ctseller_sale_id}` : "";
      const fileName =
        kind === "heroes" ? `sale-${base}-heroes${ctbids}.zip` : `sale-${base}-photos${ctbids}.zip`;
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not download ZIP");
    }
  }

  async function renameSelectedSale() {
    if (!token || !selectedSale) return;
    const next = window.prompt("Rename this Estate-EZ sale", selectedSale.name || "");
    const name = (next || "").trim();
    if (!name || name === (selectedSale.name || "").trim()) return;
    try {
      const updated = (await apiFetch(`/sales/${encodeURIComponent(selectedSale.id)}`, token, {
        method: "PATCH",
        body: JSON.stringify({ name })
      })) as Sale;
      setSales((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not rename the sale.");
    }
  }

  const saleTopBar = (
    <label className="ct-app-sale-select">
      <span className="ct-app-sale-select__label">Change sale</span>
      <select
        className="ct-input ct-app-sale-select__input"
        value={selectedSaleId}
        onChange={(e) => {
          setSelectedSaleId(e.target.value);
          setError("");
        }}
        disabled={!salesForPicker.length && !showClosedSales}
        aria-label="Select sale"
      >
        {!salesForPicker.length ? (
          <option value="">{showClosedSales ? "No sales yet" : "No open sales"}</option>
        ) : null}
        {salesForPicker.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
            {s.closed_at ? " (Closed)" : ""}
          </option>
        ))}
      </select>
      {isAccountOwner && selectedSale ? (
        <button
          type="button"
          className="ct-btn ct-btn--ghost"
          onClick={() => void renameSelectedSale()}
          title="Rename this Estate-EZ sale (does not change the CT Bids auction title)"
        >
          Rename
        </button>
      ) : null}
    </label>
  );

  const shellActions = <ShellActions onLogout={logout} />;

  const dashboardMobileBottomBar = (
    <>
      <button
        type="button"
        className="ct-app-mobile-bar__btn"
        onClick={openChoosePhotosFlow}
        disabled={uploading || !selectedSaleId || selectedSaleClosed}
      >
        <ImagePlus size={20} aria-hidden />
        Choose photos
      </button>
      <button
        type="button"
        className="ct-app-mobile-bar__btn ct-app-mobile-bar__btn--primary"
        onClick={() => void openAddOneLotFlow()}
        disabled={uploading || !selectedSaleId || selectedSaleClosed}
      >
        <Plus size={20} aria-hidden />
        Add one lot
      </button>
    </>
  );

  const showJobsCard =
    dashboardStats.completedJobCount > 0 ||
    activeJobs.length > 0 ||
    photoPendingSlots.length > 0 ||
    stuckJobs.length > 0;

  const jobsPanelContent = (
    <>
      {stuckJobs.length > 0 ? (
        <div className="ct-stuck-jobs-banner" role="alert">
          <button
            type="button"
            className="ct-stuck-jobs-banner__toggle"
            onClick={() => setStuckJobsExpanded((v) => !v)}
            aria-expanded={stuckJobsExpanded}
          >
            {stuckJobsExpanded ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
            <span>
              {stuckJobs.length} stuck {stuckJobs.length === 1 ? "job" : "jobs"}
            </span>
          </button>
          {stuckJobsExpanded ? (
            <ul className="ct-stuck-jobs-banner__list">
              {stuckJobs.map((stuck) => {
                const job = jobs.find((j) => j.id === stuck.id);
                const lost = jobLostUploadFolderFromMessage(
                  stuck.error_message ?? job?.error_message
                );
                return (
                  <li key={stuck.id}>
                    <div className="ct-stuck-jobs-banner__row">
                      <Badge variant={jobStatusVariant(stuck.status)} className="uppercase tracking-wide">
                        {stuck.status}
                      </Badge>
                      <span className="ct-stuck-jobs-banner__age">{formatJobAge(stuck.age_seconds)}</span>
                      {stuck.sku ? (
                        <span className="ct-muted" style={{ fontSize: "0.78rem" }}>
                          SKU:{stuck.sku}
                        </span>
                      ) : null}
                      {stuck.sale_name && stuck.sale_id !== selectedSaleId ? (
                        <span className="ct-muted" style={{ fontSize: "0.78rem" }}>
                          {stuck.sale_name}
                        </span>
                      ) : null}
                      {(stuck.progress_total || 0) > 0 ? (
                        <span className="ct-muted" style={{ fontSize: "0.78rem" }}>
                          {stuck.progress_done || 0}/{stuck.progress_total}
                          {stuck.progress_phase ? ` ${stuck.progress_phase}` : ""}
                        </span>
                      ) : stuck.progress_phase ? (
                        <span className="ct-muted" style={{ fontSize: "0.78rem" }}>
                          {stuck.progress_phase}
                        </span>
                      ) : null}
                    </div>
                    {stuck.error_message ? (
                      <p className="ct-stuck-jobs-banner__error">{stuck.error_message}</p>
                    ) : null}
                    <div className="ct-stuck-jobs-banner__actions">
                      {(stuck.status === "queued" || stuck.status === "failed") && !lost ? (
                        <button
                          type="button"
                          className="ct-btn ct-btn--primary"
                          onClick={() => void runJob(stuck.id)}
                          disabled={
                            retryingFailed || (stuck.status === "queued" && busyProcessing)
                          }
                        >
                          {stuck.status === "failed" ? "Run again" : "Run now"}
                        </button>
                      ) : null}
                      {stuck.status === "processing" ? (
                        <button
                          type="button"
                          className="ct-btn"
                          onClick={() => void cancelRun(stuck.id)}
                          disabled={cancellingJobId === stuck.id}
                        >
                          {cancellingJobId === stuck.id ? "Cancelling…" : "Cancel"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={
                            lost || stuck.status === "receiving"
                              ? "ct-btn ct-btn--primary"
                              : "ct-btn ct-btn--ghost"
                          }
                          onClick={() => void deleteJobRow(stuck.id)}
                          disabled={busyProcessing && !lost && stuck.status !== "receiving"}
                        >
                          Delete job
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {busyProcessing ? (
        <PhotoProcessingProgressPanel
          slots={photoPendingSlots}
          analyzedDone={geminiAnalyzedCount.done}
          analyzedTotal={geminiAnalyzedCount.total}
          singleLotMode={Boolean(processingJob?.single_lot_mode)}
          pipelinePhase={pipelinePhase}
          pipelinePhotoSelection={pipelinePhotoSelection}
          inInventoryPhase={inInventoryPhase}
          catalogStepProgress={catalogStepProgress}
        />
      ) : null}
      {activeJobs.length === 0 && completedJobs.length === 0 && photoPendingSlots.length === 0 ? (
        <p className="ct-muted ct-dash-jobs-card__empty">No jobs yet.</p>
      ) : null}
      {activeJobs.length > 0 ? (
        <ul className="ct-job-list ct-dash-jobs-card__list">
          {activeJobs.map((job) => (
            <li key={job.id}>
              <Badge variant={jobStatusVariant(job.status)} className="uppercase tracking-wide">
                {job.status}
              </Badge>
              <span className="ct-job-path" title={job.input_folder}>
                {jobInputLabel(job.input_folder)}
              </span>
              {job.inherit_sku_from_subfolder ? (
                <span className="ct-muted" style={{ fontSize: "0.78rem" }} title="Lot SKUs taken from digit folder names">
                  SKU←folders
                </span>
              ) : null}
              {job.single_lot_mode ? (
                <span className="ct-muted" style={{ fontSize: "0.78rem" }} title="All photos merged into one catalog lot">
                  1 lot
                </span>
              ) : null}
              {job.single_lot_manual_sku ? (
                <span className="ct-muted" style={{ fontSize: "0.78rem" }} title="Manual SKU on this job">
                  SKU:{job.single_lot_manual_sku}
                </span>
              ) : null}
              {job.status === "receiving" ? (
                <span className="ct-muted" style={{ fontSize: "0.82rem" }}>
                  Phone upload never finished (Sync stopped mid-lot). Catalog will not start — delete
                  this job, then Sync/Resend from the phone.
                </span>
              ) : null}
              {job.status === "queued" && busyProcessing ? (
                <span className="ct-muted" style={{ fontSize: "0.82rem" }}>
                  Waiting for current lot…
                </span>
              ) : null}
              {(job.status === "queued" || job.status === "failed") &&
                !jobLostUploadFolder(job) && (
                <button
                  type="button"
                  className="ct-btn ct-btn--primary"
                  onClick={() => void runJob(job.id)}
                  disabled={
                    retryingFailed || (job.status === "queued" && busyProcessing)
                  }
                >
                  {job.status === "failed" ? "Run again" : "Run now"}
                </button>
              )}
              {job.status === "failed" && jobLostUploadFolder(job) ? (
                <span className="ct-muted" style={{ fontSize: "0.82rem" }}>
                  Photos are gone from the server — delete this job, then Sync again from the phone (build 16+).
                </span>
              ) : job.error_message ? (
                <span style={{ color: "var(--ct-error)", fontSize: "0.85rem" }}>— {job.error_message}</span>
              ) : null}
              {job.status === "processing" && (
                <>
                  <span className="ct-muted" style={{ fontSize: "0.82rem" }}>
                    {(job.progress_total || 0) > 0
                      ? `${job.progress_done || 0} / ${job.progress_total}`
                      : "Working…"}
                  </span>
                  <button
                    type="button"
                    className="ct-btn"
                    onClick={() => void cancelRun(job.id)}
                    disabled={cancellingJobId === job.id}
                  >
                    {cancellingJobId === job.id ? "Cancelling…" : "Cancel"}
                  </button>
                </>
              )}
              {job.status !== "processing" && (
                <button
                  type="button"
                  className={
                    jobLostUploadFolder(job) || job.status === "receiving"
                      ? "ct-btn ct-btn--primary"
                      : "ct-btn ct-btn--ghost"
                  }
                  onClick={() => void deleteJobRow(job.id)}
                  disabled={busyProcessing && !jobLostUploadFolder(job) && job.status !== "receiving"}
                >
                  Delete job
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {completedJobs.length > 0 ? (
        <div className="ct-jobs-completed ct-dash-jobs-card__completed">
          <div className="ct-jobs-completed-bar">
            <button
              type="button"
              className="ct-jobs-completed-toggle"
              onClick={() => setCompletedJobsExpanded((v) => !v)}
              aria-expanded={completedJobsExpanded}
            >
              {completedJobsExpanded ? (
                <ChevronDown size={16} aria-hidden />
              ) : (
                <ChevronRight size={16} aria-hidden />
              )}
              <span>
                {completedJobs.length} completed {completedJobs.length === 1 ? "job" : "jobs"}
              </span>
            </button>
            <button
              type="button"
              className="ct-btn ct-btn--ghost"
              style={{ fontSize: "0.82rem", padding: "0.25rem 0.55rem" }}
              onClick={() => void deleteAllCompletedJobs()}
              disabled={busyProcessing}
            >
              Clear job list
            </button>
          </div>
          {completedJobsExpanded ? (
            <ul className="ct-job-list ct-job-list--compact">
              {completedJobs.map((job) => (
                <li key={job.id}>
                  <Badge variant="positive" className="uppercase tracking-wide">
                    {job.status}
                  </Badge>
                  <span className="ct-job-path" title={job.input_folder}>
                    {jobInputLabel(job.input_folder)}
                  </span>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    style={{ fontSize: "0.8rem", padding: "0.2rem 0.45rem", marginLeft: "auto" }}
                    onClick={() => void deleteJobRow(job.id)}
                    disabled={busyProcessing}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );

  const isOverviewTab = activeTab === "overview";
  const isUploadTab = activeTab === "upload";
  const isLotsTab = isOverviewTab;
  const isAdminTab = activeTab === "admin";
  const isExportsTab = activeTab === "exports";

  if (!token) {
    return (
      <AppShell actions={shellActions}>
        <div className="ct-dashboard">
          <section className="ct-dash-panel">
            <p style={{ margin: 0 }}>Please sign in first.</p>
            <p style={{ margin: "0.75rem 0 0" }}>
              <Button asChild>
                <Link href="/">Go to sign in</Link>
              </Button>
            </p>
          </section>
        </div>
      </AppShell>
    );
  }
  if (loading) {
    return (
      <AppShell topBar={saleTopBar} actions={shellActions} mobileBottomBar={dashboardMobileBottomBar}>
        <div className="ct-dashboard">
          <DashboardTabBar activeTab={activeTab} tabs={dashboardTabs} onSelect={selectDashboardTab} />
          <div className="ct-dash-stats-row">
            <DashboardPanelSkeleton title="Overview" rows={4} />
            <DashboardPanelSkeleton title="Recent jobs" rows={5} />
          </div>
          {activeTab === "admin" ? <DashboardPanelSkeleton title="Master admin" rows={7} /> : null}
          {activeTab === "upload" ? <DashboardPanelSkeleton title="Upload photos" rows={6} /> : null}
          {activeTab === "overview" ? <DashboardPanelSkeleton title="Lots" rows={8} /> : null}
          {activeTab === "exports" ? <DashboardPanelSkeleton title="Exports" rows={5} /> : null}
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      topBar={saleTopBar}
      actions={shellActions}
      mobileBottomBar={dashboardMobileBottomBar}
    >
      <div id="dashboard-top" className="ct-dashboard">
        <div className="ct-dash-stats-row">
          <div className="ct-dashboard-hero-band">
            <header className="ct-dashboard-hero">
              <h1 className="ct-dashboard-hero__title">
                Lots dashboard
                {selectedSale ? (
                  <span className="ct-dashboard-hero__sale"> — {selectedSale.name}</span>
                ) : null}
              </h1>
              {selectedSaleClosed ? (
                <p className="ct-muted ct-dashboard-hero__note">This sale is closed — uploads and edits are disabled.</p>
              ) : null}
              {selectedSale && token && isAccountOwner && !selectedSaleClosed ? (
                <ClientSaleAccess token={token} saleId={selectedSale.id} saleName={selectedSale.name} />
              ) : null}
              <p className="ct-muted ct-dashboard-hero__note" style={{ marginTop: "0.35rem" }}>
                <Link href="/engagement">Push queue</Link>
                {" "}
                — live views, watchers, and bids from the Watcher, plus a planned social calendar.
              </p>
            </header>
            <section className="ct-dash-stats" aria-label="Sale summary">
              <StatCard label="Total lots" value={dashboardStats.totalLots} className="border-primary/20 bg-black/25" />
              <StatCard label="Photos uploaded" value={dashboardStats.photoTotal} className="border-primary/20 bg-black/25" />
              <StatCard label="With condition" value={dashboardStats.withCondition} className="border-primary/20 bg-black/25" />
            </section>
          </div>
          {showJobsCard ? (
            <section className="ct-dash-panel ct-dash-jobs-card" aria-label="Processing jobs">
              <div className="ct-dash-jobs-card__head">
                <span className="ct-dash-jobs-card__title">Recent jobs</span>
                {activeJobs.length > 0 ? (
                  <Badge variant="warning" className="text-sm font-bold">
                    {activeJobs.length} active
                  </Badge>
                ) : (
                  <Badge variant="positive" className="text-sm font-bold">
                    {dashboardStats.completedJobCount} completed
                  </Badge>
                )}
              </div>
              {retryableFailedJobs.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  className="self-start"
                  onClick={() => void retryFailedJobs()}
                  disabled={retryingFailed || selectedSaleClosed}
                >
                  {retryingFailed
                    ? "Retrying…"
                    : `Retry ${retryableFailedJobs.length} failed`}
                </Button>
              ) : null}
              {completedJobs.length > 0 && activeJobs.length === 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="self-start"
                  onClick={() => void deleteAllCompletedJobs()}
                  disabled={busyProcessing}
                >
                  Clear job list
                </Button>
              ) : null}
              <div className="ct-dash-jobs-card__body">{jobsPanelContent}</div>
            </section>
          ) : null}
        </div>

        <DashboardTabBar activeTab={activeTab} tabs={dashboardTabs} onSelect={selectDashboardTab} />

        {isOverviewTab ? (
          <section className="ct-dash-panel ct-dash-overview-panel" aria-label="Overview metrics">
            <h2 className="ct-dash-panel__title">Overview</h2>
            <div className="ct-dash-overview-grid">
              <StatCard label="Total lots" value={dashboardStats.totalLots} />
              <StatCard label="Ready to post" value={ctSellerUnpostedEligible} />
              <StatCard label="Queued jobs" value={queuedJobCount} />
              <StatCard label="Completed jobs" value={dashboardStats.completedJobCount} />
            </div>
          </section>
        ) : null}

        {isOverviewTab ? (
        <section className="ct-dash-panel ct-dash-sale-manage">
          <h2 className="ct-dash-panel__title">Sale</h2>
          <div className="ct-toolbar">
            <div className="ct-toolbar__cluster">
              <span className="ct-toolbar__label">New sale</span>
              <input
                className="ct-input"
                style={{ maxWidth: 280, width: "100%", flex: "1 1 180px" }}
                placeholder="e.g. Oak Street estate"
                value={newSaleName}
                onChange={(e) => setNewSaleName(e.target.value)}
                disabled={creatingSale}
              />
              <Button
                type="button"
                size="sm"
                disabled={creatingSale || !newSaleName.trim() || !token}
                onClick={() => void createSale()}
              >
                {creatingSale ? "Creating…" : "Add sale"}
              </Button>
            </div>
            <div className="ct-toolbar__cluster">
              <span className="ct-toolbar__label">This catalog</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pullingCtSellerSales || creatingSale || !token}
                title="Refresh now: add missing CT Bids auctions and update names (also runs when you open the dashboard)"
                onClick={() => void pullCtSellerSalesIntoCatalog()}
              >
                {pullingCtSellerSales ? "Syncing…" : "Sync CT Seller sales"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  pullingCtSellerSales ||
                  !token ||
                  !selectedSaleId ||
                  lots.every((l) => Boolean((l.condition_text || "").trim()))
                }
                title="Set CT Seller condition GOOD on lots that have no condition yet"
                onClick={() => void fillBlankLotConditions()}
              >
                Fill blank conditions
              </Button>
              <span className="ct-toolbar__label">Empty SKUs</span>
              <input
                className="ct-input"
                style={{ maxWidth: 120, width: "7rem" }}
                aria-label="First SKU for lots that have none"
                placeholder="1001"
                value={fillSkuStart}
                onChange={(e) => setFillSkuStart(e.target.value)}
                disabled={fillingSkus || !selectedSaleId}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  fillingSkus ||
                  !token ||
                  !selectedSaleId ||
                  lots.every((l) => Boolean((l.sku || "").trim()))
                }
                title="Give the next numbers to lots with no SKU, in the order they were cataloged. Lots that already have a SKU stay as they are."
                onClick={() => void fillEmptySkus()}
              >
                {fillingSkus ? "Numbering…" : "Fill empty SKUs"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pullingCtSellerSales || !token || !selectedSaleId || lots.length === 0}
                title="Sort every lot: group shots, then each item with its angles, then labels, then measurements"
                onClick={() => void sortSalePhotosForListing()}
              >
                Sort for listing
              </Button>
              {(
                [
                  ["studio", "Warm"],
                  ["white", "White"],
                  ["gray", "Gray"]
                ] as const
              ).map(([id, label]) => (
                <Button
                  key={`sale-hero-${id}`}
                  type="button"
                  size="sm"
                  variant={heroSaleColor === id ? "default" : "outline"}
                  disabled={heroSaleBusy || !token || !selectedSaleId || selectedSaleClosed}
                  onClick={() => setHeroSaleColor(id)}
                >
                  {label}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                disabled={
                  heroSaleBusy || pullingCtSellerSales || !token || !selectedSaleId || selectedSaleClosed || lots.length === 0
                }
                title="AI keeps the piece and replaces the room on the first photo of every lot. SKU tape and measurements stay as shot."
                onClick={() => void startSaleHeroBackground()}
              >
                {heroSaleBusy ? "AI backgrounds…" : "AI on first photos"}
              </Button>
            </div>
            <div className="ct-toolbar__cluster ct-toolbar__cluster--check">
              <label
                className="ct-muted"
                style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem", fontSize: "0.88rem" }}
              >
                <input
                  type="checkbox"
                  checked={showClosedSales}
                  onChange={(e) => setShowClosedSales(e.target.checked)}
                />
                Show closed
              </label>
            </div>
            {isAccountOwner ? (
              <Button variant="outline" size="sm" asChild>
                <Link href="/sales">Manage sales</Link>
              </Button>
            ) : null}
          </div>
          {pullCtSellerSalesMsg ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.88rem" }}>
              {pullCtSellerSalesMsg}
            </p>
          ) : null}
          {heroSaleNote ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.88rem" }}>
              {heroSaleNote}
            </p>
          ) : null}
          {!sales.length && !pullCtSellerSalesMsg ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.88rem" }}>
              Add a sale to start cataloging, or connect CT Seller — open CT Bids auctions show up here automatically.
            </p>
          ) : null}
        </section>
        ) : null}
      {(isOverviewTab || isUploadTab || isLotsTab) && (busyProcessing || queuedJobCount > 0) && (
        <div className="ct-banner ct-banner--warning">
          <p style={{ margin: 0 }}>
            <strong>
              {busyProcessing
                ? "Working on your photos."
                : "Waiting for the catalog worker."}
            </strong>{" "}
            {busyProcessing
              ? "New lots will appear in the table below as they are ready."
              : "Upload/Resend finished — jobs stay Queued until the worker picks them up (status → Processing → Completed). Totals stay 0 until then."}{" "}
            Stacked jobs run <strong>one at a time</strong>
            {queuedJobCount > 0
              ? ` (${queuedJobCount} waiting in queue)`
              : ""}
            . You can still run <strong>Regenerate AI</strong> on another lot. Use <strong>Cancel</strong> on a processing
            job row if you need to stop.
          </p>
          {cancelNotice ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.92rem" }}>
              {cancelNotice}
            </p>
          ) : null}
          {pipelinePhase && !inInventoryPhase ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.92rem" }}>
              <strong>
                {processingJob?.single_lot_mode ? "Step 1 — Add one lot:" : "Step 1 — Reading photos:"}
              </strong>{" "}
              {pipelinePhase === "pipeline_triage"
                ? `Sorting ${geminiAnalyzedCount.total || "your"} photos (${geminiAnalyzedCount.done} / ${geminiAnalyzedCount.total || "…"} done). Rows update as each frame is classified.`
                : pipelinePhase === "pipeline_listing"
                  ? "Writing the listing draft from the best photos."
                  : pipelinePhase === "pipeline_pro_author"
                    ? "Pro is writing the listing from tags, engravings, and the best photos."
                    : pipelinePhase === "pipeline_pro_proofread"
                      ? "Pro is proofreading title, brands, and details."
                      : "Working…"}
            </p>
          ) : geminiAnalyzedCount.total > 0 && !inInventoryPhase ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.92rem" }}>
              <strong>Step 1 — Reading photos:</strong> {geminiAnalyzedCount.done} / {geminiAnalyzedCount.total} done
              {geminiAnalyzedCount.done < geminiAnalyzedCount.total
                ? " (this usually moves every few seconds)."
                : " — finishing up, then lots are saved."}
            </p>
          ) : null}
          {inInventoryPhase ? (
            <p className="ct-muted" style={{ margin: "0.65rem 0 0", fontSize: "0.92rem" }}>
              <strong>Step 2 — Saving lots:</strong>{" "}
              {catalogStepProgress ? (
                <>
                  photo {catalogStepProgress.index + 1} of {catalogStepProgress.total}
                  {catalogStepProgress.fileName ? (
                    <>
                      {" "}
                      — <code style={{ fontSize: "0.88em" }}>{catalogStepProgress.fileName}</code>
                    </>
                  ) : null}
                  . If this stays stuck for several minutes, try Cancel and run the job again, or ask your tech contact
                  to check the server.
                </>
              ) : (
                <>starting…</>
              )}
            </p>
          ) : null}
          <details className="ct-help-details" style={{ marginTop: "0.65rem", marginBottom: 0 }}>
            <summary>For staff: how the live table works</summary>
            <div className="ct-help-details__body">
              You may see one <strong>Processing…</strong> row per photo until each frame is analyzed; rows then turn
              into catalog entries. Updates stream from the server in real time. If you switch away from this tab,
              progress may refresh more slowly — come back to this page to see the latest.
            </div>
          </details>
        </div>
      )}
      {isUploadTab && uploadProgress ? (
        <div className="ct-banner ct-banner--warning" style={{ marginBottom: "0.5rem" }}>
          {uploadProgress}
        </div>
      ) : null}
      {isAdminTab && (isMasterAdmin || adminLoading || adminError) ? (
        <section className="ct-dash-panel ct-dash-admin" aria-label="Master admin">
          <h2 className="ct-dash-panel__title">Master admin</h2>
          <p className="ct-muted" style={{ marginTop: 0, marginBottom: "0.75rem", maxWidth: "54rem" }}>
            Create a franchise login here, or change one that already exists. Each row shows the email they sign in with. Passwords are stored hashed, so the current one cannot be shown — type a new password to replace it. Full catalog keeps every tool. Auction Watcher only uses the Push queue and Facebook posting, and those two switches can be turned off.
          </p>
          {isMasterAdmin ? (
            <form
              className="ct-dash-admin__create"
              onSubmit={(e) => {
                e.preventDefault();
                void createAdminAccount();
              }}
            >
              <h3 className="ct-dash-admin__stats-title">New account</h3>
              <div className="ct-dash-admin__create-fields">
                <div>
                  <label className="ct-label" htmlFor="admin-create-name">
                    Account name
                  </label>
                  <input
                    id="admin-create-name"
                    className="ct-input"
                    value={adminCreateName}
                    onChange={(e) => setAdminCreateName(e.target.value)}
                    placeholder="Oak Street franchise"
                    disabled={adminCreateBusy}
                    autoComplete="off"
                  />
                </div>
                <div>
                  <label className="ct-label" htmlFor="admin-create-email">
                    Owner email
                  </label>
                  <input
                    id="admin-create-email"
                    className="ct-input"
                    type="email"
                    value={adminCreateEmail}
                    onChange={(e) => setAdminCreateEmail(e.target.value)}
                    placeholder="owner@example.com"
                    disabled={adminCreateBusy}
                    autoComplete="off"
                  />
                </div>
                <div>
                  <label className="ct-label" htmlFor="admin-create-password">
                    Temporary password
                  </label>
                  <input
                    id="admin-create-password"
                    className="ct-input"
                    type="text"
                    value={adminCreatePassword}
                    onChange={(e) => setAdminCreatePassword(e.target.value)}
                    placeholder="At least 8 characters"
                    disabled={adminCreateBusy}
                    autoComplete="off"
                  />
                </div>
              </div>
              <div className="ct-dash-admin__create-access">
                <label className="ct-label" htmlFor="admin-create-plan">
                  Plan
                </label>
                <select
                  id="admin-create-plan"
                  className="ct-input"
                  value={adminCreatePlan}
                  onChange={(e) => setAdminCreatePlan(e.target.value)}
                  disabled={adminCreateBusy}
                >
                  <option value="beta_free">Full catalog</option>
                  <option value="watcher">Auction Watcher</option>
                </select>
                <label className="ct-dash-admin__check">
                  <input
                    type="checkbox"
                    checked={adminCreateAnalytics}
                    disabled={adminCreateBusy}
                    onChange={(e) => setAdminCreateAnalytics(e.target.checked)}
                  />
                  Push queue
                </label>
                <label className="ct-dash-admin__check">
                  <input
                    type="checkbox"
                    checked={adminCreateFacebook}
                    disabled={adminCreateBusy}
                    onChange={(e) => setAdminCreateFacebook(e.target.checked)}
                  />
                  Facebook posting
                </label>
                <button
                  type="submit"
                  className="ct-btn ct-btn--primary"
                  disabled={
                    adminCreateBusy ||
                    adminCreateName.trim().length < 2 ||
                    !adminCreateEmail.trim() ||
                    adminCreatePassword.length < 8
                  }
                >
                  {adminCreateBusy ? "Creating…" : "Create account"}
                </button>
              </div>
              {adminCreateNotice ? (
                <p className="ct-banner ct-banner--success" style={{ margin: "0.75rem 0 0" }}>
                  {adminCreateNotice}
                </p>
              ) : null}
            </form>
          ) : null}
          <div className="ct-row ct-row--gap-lg" style={{ marginBottom: "0.75rem" }}>
            <button
              type="button"
              className="ct-btn"
              onClick={() => void refreshAdminAccounts()}
              disabled={adminLoading || !isMasterAdmin}
            >
              {adminLoading ? "Refreshing…" : "Refresh accounts"}
            </button>
            <input
              className="ct-input"
              style={{ maxWidth: 360, width: "100%" }}
              placeholder="Search account name, owner email, or ID"
              value={adminSearch}
              onChange={(e) => setAdminSearch(e.target.value)}
              disabled={!isMasterAdmin}
            />
            <button
              type="button"
              className="ct-btn"
              onClick={() => setAdminSearch("")}
              disabled={!isMasterAdmin || !adminSearch.trim()}
            >
              Clear
            </button>
          </div>
          {adminError ? <div className="ct-banner ct-banner--error">{adminError}</div> : null}
          {!isMasterAdmin && !adminLoading ? (
            <p className="ct-muted" style={{ margin: 0 }}>
              Your account is not in <code>MASTER_ADMIN_EMAILS</code>, so this panel is read-only hidden.
            </p>
          ) : null}
          {isMasterAdmin ? (
            <div className="ct-dash-admin__stats">
              <h3 className="ct-dash-admin__stats-title">Analytics</h3>
              <div className="ct-seg" role="group" aria-label="Analytics timeframe" style={{ marginBottom: "0.65rem" }}>
                {([7, 30, 90] as const).map((days) => (
                  <button
                    key={days}
                    type="button"
                    disabled={adminUsageLoading || adminUsageDays === days}
                    onClick={() => {
                      setAdminUsageDays(days);
                      if (!token) return;
                      setAdminUsageLoading(true);
                      void apiFetch(`/admin/analytics?since_days=${days}`, token)
                        .then((u) => setAdminUsage(u as AdminUsageSummary))
                        .catch(() => setAdminUsage(null))
                        .finally(() => setAdminUsageLoading(false));
                    }}
                  >
                    Last {days} days
                  </button>
                ))}
              </div>
              {adminUsageLoading ? (
                <p className="ct-muted" style={{ margin: 0 }}>
                  Loading analytics…
                </p>
              ) : adminUsage ? (
                <p className="ct-muted" style={{ margin: 0, fontSize: "0.9rem" }}>
                  {adminUsage.totals.jobs_started} jobs started ({adminUsage.totals.jobs_completed} completed,{" "}
                  {adminUsage.totals.jobs_failed} failed
                  {adminUsage.totals.jobs_in_progress ? `, ${adminUsage.totals.jobs_in_progress} in progress` : ""}) ·{" "}
                  {(adminUsage.totals.success_rate * 100).toFixed(0)}% success · {adminUsage.totals.photos_uploaded} photos ·{" "}
                  {adminUsage.totals.lots_created} lots
                  {adminUsage.totals.lots_posted
                    ? ` · ${adminUsage.totals.lots_posted} posted · ${adminUsage.totals.lots_sold ?? 0} sold · ${adminUsage.totals.lots_unsold ?? 0} unsold`
                    : ""}
                  {adminUsage.totals.sold_revenue
                    ? ` · $${Number(adminUsage.totals.sold_revenue).toFixed(0)} hammer`
                    : ""}
                  {" "}
                  ·{" "}
                  {adminUsage.totals.metered_jobs >= adminUsage.totals.jobs_started && adminUsage.totals.jobs_started > 0
                    ? "measured "
                    : adminUsage.totals.metered_jobs > 0
                      ? `${adminUsage.totals.metered_jobs}/${adminUsage.totals.jobs_started} measured `
                      : "est. "}
                  ${adminUsage.totals.est_total_cost_usd.toFixed(2)} (Flash $
                  {adminUsage.totals.est_flash_cost_usd.toFixed(2)} + Pro ${adminUsage.totals.est_pro_cost_usd.toFixed(2)}) ·{" "}
                  ${adminUsage.totals.est_cost_per_lot_usd.toFixed(3)}/lot over {adminUsage.since_days}d.
                  {(adminUsage.totals.hunts_run || 0) +
                  (adminUsage.totals.hunts_skipped || 0) +
                  (adminUsage.totals.hunts_failed || 0) >
                  0 ? (
                    <>
                      {" "}
                      · Hunts: {adminUsage.totals.hunts_run || 0} run
                      {adminUsage.totals.hunts_skipped
                        ? `, ${adminUsage.totals.hunts_skipped} skipped`
                        : ""}
                      {adminUsage.totals.hunts_failed
                        ? `, ${adminUsage.totals.hunts_failed} failed`
                        : ""}{" "}
                      · ${Number(adminUsage.totals.hunt_pro_cost_usd || 0).toFixed(2)} hunt Pro
                      {adminUsage.totals.hunt_search_calls
                        ? ` · ${adminUsage.totals.hunt_search_calls} Google Search`
                        : ""}
                      {adminUsage.totals.hunt_groups_found
                        ? ` · ${adminUsage.totals.hunt_groups_found} groups found`
                        : ""}
                      . Search grounding is free for the first 1,500/day on Google, then extra.
                    </>
                  ) : null}
                </p>
              ) : (
                <p className="ct-muted" style={{ margin: 0 }}>
                  Analytics data unavailable yet.
                </p>
              )}
            </div>
          ) : null}
          {isMasterAdmin ? (
            <div className="ct-dashboard-table-desktop ct-table-wrap ct-dash-admin-table">
              <table className="ct-table ct-table--admin">
                <thead>
                  <tr>
                    <DashboardSortHeader
                      label="Account"
                      active={adminSortKey === "name"}
                      dir={adminSortDir}
                      onToggle={() => toggleAdminSort("name")}
                    />
                    <th>Login</th>
                    <DashboardSortHeader
                      label="Plan"
                      active={adminSortKey === "plan"}
                      dir={adminSortDir}
                      onToggle={() => toggleAdminSort("plan")}
                    />
                    <DashboardSortHeader
                      label="Status"
                      active={adminSortKey === "status"}
                      dir={adminSortDir}
                      onToggle={() => toggleAdminSort("status")}
                    />
                    <DashboardSortHeader
                      label="Usage"
                      active={adminSortKey === "usage"}
                      dir={adminSortDir}
                      onToggle={() => toggleAdminSort("usage")}
                    />
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {adminLoading && filteredAdminAccounts.length === 0
                    ? Array.from({ length: 4 }).map((_, idx) => (
                        <tr key={`admin-skel-${idx}`} className="ct-row-skeleton">
                          <td colSpan={6}>
                            <div className="ct-skeleton-lines">
                              <span className="ct-skeleton-line is-wide" />
                              <span className="ct-skeleton-line" />
                            </div>
                          </td>
                        </tr>
                      ))
                    : null}
                  {filteredAdminAccounts.map((a) => {
                    const busy = adminSavingAccountId === a.id;
                    const draft = adminPlanDraftById[a.id] ?? a.plan_code ?? "beta_free";
                    const analyticsOn = adminAnalyticsDraftById[a.id] ?? a.feature_analytics !== false;
                    const facebookOn = adminFacebookDraftById[a.id] ?? a.feature_facebook !== false;
                    const nameDraft = adminNameDraftById[a.id] ?? a.name ?? "";
                    const emailDraft = adminEmailDraftById[a.id] ?? a.owner_email ?? "";
                    const passwordDraft = adminPasswordDraftById[a.id] ?? "";
                    const emailChanged = emailDraft.trim().toLowerCase() !== (a.owner_email || "").toLowerCase();
                    const passwordReady = passwordDraft.length === 0 || passwordDraft.length >= 8;
                    const loginDirty = (emailChanged && emailDraft.trim().length > 3) || passwordDraft.length >= 8;
                    const knownPlan = draft === "beta_free" || draft === "watcher";
                    const usage = adminUsage?.by_account.find((u) => u.account_id === a.id) || null;
                    return (
                      <tr key={a.id}>
                        <td>
                          <input
                            className="ct-input"
                            style={{ width: "100%", fontWeight: 600 }}
                            value={nameDraft}
                            onChange={(e) =>
                              setAdminNameDraftById((prev) => ({ ...prev, [a.id]: e.target.value }))
                            }
                            disabled={busy}
                          />
                          <div className="ct-muted" style={{ fontSize: "0.8rem" }}>
                            {a.id}
                          </div>
                        </td>
                        <td>
                          <label className="ct-label" htmlFor={`admin-login-email-${a.id}`}>
                            Login email
                          </label>
                          <input
                            id={`admin-login-email-${a.id}`}
                            className="ct-input"
                            type="email"
                            style={{ width: "100%", marginBottom: "0.45rem" }}
                            value={emailDraft}
                            autoComplete="off"
                            disabled={busy}
                            onChange={(e) =>
                              setAdminEmailDraftById((prev) => ({ ...prev, [a.id]: e.target.value }))
                            }
                          />
                          <label className="ct-label" htmlFor={`admin-login-password-${a.id}`}>
                            New password
                          </label>
                          <input
                            id={`admin-login-password-${a.id}`}
                            className="ct-input"
                            type="text"
                            style={{ width: "100%", marginBottom: "0.45rem" }}
                            value={passwordDraft}
                            placeholder="Leave blank to keep"
                            autoComplete="new-password"
                            disabled={busy}
                            onChange={(e) =>
                              setAdminPasswordDraftById((prev) => ({ ...prev, [a.id]: e.target.value }))
                            }
                          />
                          <button
                            type="button"
                            className="ct-btn ct-btn--primary"
                            disabled={busy || !loginDirty || !passwordReady}
                            onClick={() =>
                              void patchAdminAccount(a.id, {
                                owner_email: emailDraft.trim().toLowerCase(),
                                ...(passwordDraft.length >= 8 ? { password: passwordDraft } : {})
                              })
                            }
                          >
                            {busy ? "Saving…" : "Save login"}
                          </button>
                        </td>
                        <td>
                          <select
                            className="ct-input"
                            style={{ width: "100%", marginBottom: "0.45rem" }}
                            value={draft}
                            aria-label={`Plan for ${a.name}`}
                            onChange={(e) =>
                              setAdminPlanDraftById((prev) => ({ ...prev, [a.id]: e.target.value }))
                            }
                            disabled={busy}
                          >
                            <option value="beta_free">Full catalog</option>
                            <option value="watcher">Auction Watcher</option>
                            {!knownPlan ? <option value={draft}>{draft}</option> : null}
                          </select>
                          <label style={{ display: "flex", gap: "0.4rem", alignItems: "center", fontSize: "0.85rem" }}>
                            <input
                              type="checkbox"
                              checked={analyticsOn}
                              disabled={busy}
                              onChange={(e) =>
                                setAdminAnalyticsDraftById((prev) => ({ ...prev, [a.id]: e.target.checked }))
                              }
                            />
                            Push queue
                          </label>
                          <label style={{ display: "flex", gap: "0.4rem", alignItems: "center", fontSize: "0.85rem" }}>
                            <input
                              type="checkbox"
                              checked={facebookOn}
                              disabled={busy}
                              onChange={(e) =>
                                setAdminFacebookDraftById((prev) => ({ ...prev, [a.id]: e.target.checked }))
                              }
                            />
                            Facebook posting
                          </label>
                        </td>
                        <td>{a.is_active ? "Active" : "Inactive"}</td>
                        <td className="ct-muted" style={{ fontSize: "0.85rem" }}>
                          {a.user_count} users · {a.sale_count} sales · {a.lot_count} lots · {a.job_count} jobs
                          {usage ? (
                            <>
                              <br />
                              {adminUsage.since_days}d: {usage.photos_uploaded} photos · {usage.lots_created} lots
                              {usage.lots_posted
                                ? ` · ${usage.lots_posted} posted · ${usage.lots_sold ?? 0} sold`
                                : ""}{" "}
                              · {(usage.success_rate * 100).toFixed(0)}% success
                              {usage.jobs_in_progress ? ` · ${usage.jobs_in_progress} in progress` : ""} · est $
                              {usage.est_total_cost_usd.toFixed(2)} (Flash ${usage.est_flash_cost_usd.toFixed(2)} + Pro $
                              {usage.est_pro_cost_usd.toFixed(2)}) · ${usage.est_cost_per_lot_usd.toFixed(3)}/lot
                              {(usage.hunts_run || 0) + (usage.hunts_skipped || 0) + (usage.hunts_failed || 0) > 0
                                ? ` · hunts ${usage.hunts_run || 0} run / ${usage.hunts_skipped || 0} skipped · $${Number(usage.hunt_pro_cost_usd || 0).toFixed(2)}`
                                : ""}
                              {usage.last_activity_at
                                ? ` · last ${new Date(usage.last_activity_at).toLocaleDateString()}`
                                : ""}
                            </>
                          ) : null}
                        </td>
                        <td>
                          <RowOverflowMenu label={`Actions for ${a.name || "account"}`}>
                            <button
                              type="button"
                              className="ct-btn ct-row-menu__item"
                              onClick={() => void toggleArchiveAdminAccount(a.id, !a.is_active)}
                              disabled={busy}
                            >
                              {busy ? "Saving…" : a.is_active ? "Archive" : "Restore"}
                            </button>
                            <button
                              type="button"
                              className="ct-btn ct-row-menu__item"
                              onClick={() =>
                                void patchAdminAccount(a.id, {
                                  name: (nameDraft || "").trim() || a.name
                                })
                              }
                              disabled={busy || (nameDraft || "").trim().length < 2}
                            >
                              Save name
                            </button>
                            <button
                              type="button"
                              className="ct-btn ct-row-menu__item"
                              onClick={() =>
                                void patchAdminAccount(a.id, {
                                  plan_code: draft.trim() || "beta_free",
                                  feature_analytics: analyticsOn,
                                  feature_facebook: facebookOn
                                })
                              }
                              disabled={busy || draft.trim().length < 2}
                            >
                              Save access
                            </button>
                            <button
                              type="button"
                              className="ct-btn ct-row-menu__item ct-row-menu__item--danger"
                              onClick={() => void deleteAdminAccount(a.id, a.name || a.id)}
                              disabled={busy}
                              title="Permanently delete this account and all related data"
                            >
                              Delete account
                            </button>
                          </RowOverflowMenu>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredAdminAccounts.length === 0 && !adminLoading ? (
                    <tr>
                      <td colSpan={6} className="ct-muted">
                        No accounts match that search.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

        <div className="ct-dash-grid">
          {isUploadTab ? (
          <div className="ct-dash-col ct-dash-col--left">
            <section
              className={`ct-dash-panel ct-dash-upload${folderPick ? " ct-dash-upload--active" : ""}`}
            >
              <input
                ref={folderInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                accept="image/*,.heic,.heif"
                {...({ webkitdirectory: "" } as Record<string, unknown>)}
                onChange={(e) => onFolderInputChange(e.target.files)}
              />
              <input
                ref={photosInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                accept="image/*,.heic,.heif"
                onChange={(e) => onFolderInputChange(e.target.files)}
              />

              <div className="ct-dash-upload__desktop">
                <h2 className="ct-dash-panel__title">Upload photos</h2>
                <p className="ct-upload-intro">
                  Add images for the selected sale. Review how the photos split into lots, then upload.
                </p>

                <div className="ct-upload-options" role="group" aria-label="Select photos">
                  <div className="ct-upload-option ct-upload-option--featured">
                    <span className="ct-upload-option__icon" aria-hidden>
                      <FolderOpen size={20} strokeWidth={1.75} />
                    </span>
                    <div className="ct-upload-option__text">
                      <span className="ct-upload-option__title">Choose folder</span>
                      <span className="ct-upload-option__desc">
                        Entire folder from disk; one subfolder, estate tape, or blank divider photo per lot.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ct-btn ct-btn--primary ct-upload-option__btn"
                      onClick={() => {
                        singleLotCaptureChainingRef.current = false;
                        uploadPickModeRef.current = "batch";
                        openFolderFilePicker();
                      }}
                      disabled={uploading || !selectedSaleId || selectedSaleClosed}
                    >
                      Select folder…
                    </button>
                  </div>
                  <div className="ct-upload-option">
                    <span className="ct-upload-option__icon" aria-hidden>
                      <ImagePlus size={20} strokeWidth={1.75} />
                    </span>
                    <div className="ct-upload-option__text">
                      <span className="ct-upload-option__title">Choose photos</span>
                      <span className="ct-upload-option__desc">
                        Ordered by filename (camera timestamps and IMG_9 before IMG_10). A new estate tape SKU or a blank divider photo starts the next lot.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ct-btn ct-upload-option__btn"
                      onClick={openChoosePhotosFlow}
                      disabled={uploading || !selectedSaleId || selectedSaleClosed}
                    >
                      Select photos…
                    </button>
                  </div>
                  <div className="ct-upload-option">
                    <span className="ct-upload-option__icon" aria-hidden>
                      <Plus size={20} strokeWidth={1.75} />
                    </span>
                    <div className="ct-upload-option__text">
                      <span className="ct-upload-option__title">Add one lot</span>
                      <span className="ct-upload-option__desc">
                        All selected images become one catalog row; SKU from tape when visible.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ct-btn ct-upload-option__btn"
                      onClick={() => void openAddOneLotFlow()}
                      disabled={uploading || !selectedSaleId || selectedSaleClosed}
                    >
                      Add one lot…
                    </button>
                  </div>
                </div>

                <label className="ct-upload-setting">
                  <input
                    type="checkbox"
                    checked={inheritSkuFromSubfolder}
                    onChange={(e) => setInheritSkuFromSubfolder(e.target.checked)}
                  />
                  <span className="ct-upload-setting__label">
                    <strong>Use subfolder names as lot numbers</strong>
                    <span className="ct-upload-setting__hint">
                      Numeric folder names (e.g. <code>035</code>, <code>036</code>) set the SKU instead of
                      reading tape in photos.
                    </span>
                  </span>
                </label>

                <details className="ct-help-details">
                  <summary>Upload guide</summary>
                  <div className="ct-help-details__body">
                    <ul>
                      <li>
                        <strong>Choose folder</strong> opens your system folder dialog — thumbnails may not appear
                        there; previews show here after you confirm.
                      </li>
                      <li>
                        <strong>Choose photos</strong> is preferred on phones when you need previews in the picker.
                      </li>
                      <li>
                        Large folders upload in chunks of about <strong>{UPLOAD_FILE_CHUNK} images</strong> per request
                        into the <strong>same</strong> job so the browser does not time out.
                      </li>
                      <li>
                        <strong>Separate items:</strong> use one subfolder per item (e.g. <code>035/</code>,{" "}
                        <code>036/</code>) when not using estate tape on every group.
                      </li>
                      <li>
                        <strong>One flat folder:</strong> colored estate tape marks new lots; subfolders work if you
                        prefer not to use tape on every group.
                      </li>
                      <li>
                        <strong>No tape?</strong> Between lots, take one photo of a blank sheet of paper, an empty
                        wall, or the floor with nothing in it. That divider photo starts the next lot and is not
                        added to any listing. Keep every item out of the divider shot.
                      </li>
                      <li>
                        <strong>Add one lot</strong> merges every selected image into one catalog row. On touch devices
                        the camera may open first; desktop opens the file picker directly.
                      </li>
                      <li>
                        While a job runs, progress appears in <strong>Recent jobs</strong>; you can cancel from the job
                        row.
                      </li>
                    </ul>
                  </div>
                </details>

                <details className="ct-help-details ct-upload-staff">
                  <summary>Staff — server path job</summary>
                  <div className="ct-help-details__body">
                    <p style={{ margin: "0 0 0.65rem" }}>
                      Queue processing for images already on the API server. Nothing uploads from the browser.
                    </p>
                    <div className="ct-upload-staff__row">
                      <input
                        className="ct-input"
                        value={folder}
                        onChange={(e) => setFolder(e.target.value)}
                        placeholder="Path on the server where images already live"
                        aria-label="Server folder path for queued job"
                      />
                      <button
                        type="button"
                        className="ct-btn"
                        onClick={() => void enqueueJob()}
                        disabled={!folder || uploading || !selectedSaleId || selectedSaleClosed}
                      >
                        Queue job
                      </button>
                    </div>
                  </div>
                </details>
              </div>

              {folderPick && !folderPick.singleLotMode ? (
                <label className="ct-upload-setting ct-upload-setting--compact ct-dash-upload__mobile-settings">
                  <input
                    type="checkbox"
                    checked={inheritSkuFromSubfolder}
                    onChange={(e) => setInheritSkuFromSubfolder(e.target.checked)}
                  />
                  <span className="ct-upload-setting__label">
                    <strong>Use subfolder names as lot numbers</strong>
                  </span>
                </label>
              ) : null}

        {folderPick && (
          <div
            id="staging-upload-box"
            className="ct-card ct-card--padded ct-upload-staging"
          >
            {folderPick.singleLotMode ? (
              <div style={{ marginBottom: "0.65rem" }}>
                <p className="ct-muted" style={{ margin: "0 0 0.5rem", fontSize: "0.88rem" }}>
                  <strong>One lot only:</strong> all photos below become <strong>one</strong> listing (one row in the
                  table). The SKU is read from colored estate tape when it appears in any frame, or you can set it
                  below.
                  {CTBIDS_MAX_PHOTOS_PER_LOT != null ? (
                    <>
                      {" "}
                      CTBids allows at most <strong>{CTBIDS_MAX_PHOTOS_PER_LOT}</strong> photos per listing — extra
                      files are skipped.
                    </>
                  ) : null}
                </p>
                <label className="ct-muted" style={{ display: "block", fontSize: "0.85rem" }}>
                  SKU for this lot <span style={{ fontWeight: 400 }}>(optional)</span>
                  <input
                    className="ct-input"
                    style={{ width: "100%", maxWidth: 360, marginTop: 6, display: "block" }}
                    value={singleLotManualSku}
                    onChange={(e) => setSingleLotManualSku(e.target.value)}
                    placeholder="e.g. 035 or Lot #042"
                    autoComplete="off"
                    enterKeyHint="done"
                  />
                </label>
              </div>
            ) : null}
            <div className="ct-row ct-row--gap-lg" style={{ marginBottom: "0.65rem" }}>
              <strong>
                {folderPick.imageFiles.length
                  ? folderPick.singleLotMode
                    ? CTBIDS_MAX_PHOTOS_PER_LOT != null
                      ? `${folderPick.imageFiles.length} / ${CTBIDS_MAX_PHOTOS_PER_LOT} image${
                          folderPick.imageFiles.length === 1 ? "" : "s"
                        } in “${folderPick.folderLabel}”`
                      : `${folderPick.imageFiles.length} image${
                          folderPick.imageFiles.length === 1 ? "" : "s"
                        } in “${folderPick.folderLabel}”`
                    : `${folderPick.imageFiles.length} image${folderPick.imageFiles.length === 1 ? "" : "s"} in “${folderPick.folderLabel}”`
                  : `No catalog images found in “${folderPick.folderLabel}”`}
              </strong>
              {folderPick.skippedCount > 0 ? (
                <span className="ct-muted" style={{ fontSize: "0.82rem" }}>
                  ({folderPick.skippedCount} non-image file{folderPick.skippedCount === 1 ? "" : "s"} skipped)
                </span>
              ) : null}
            </div>
            {folderPick.imageFiles.length > 0 ? (
              <p className="ct-muted" style={{ margin: "0 0 0.5rem", fontSize: "0.8rem" }}>
                {folderPick.imageFiles.length > 1
                  ? "The groups below are the lots from folders and blank sheets. "
                  : ""}
                {folderPick.singleLotMode
                  ? "Tap Upload to send — this box clears right away so you can photograph the next lot while catalog runs"
                  : "Staged photos stay until Gemini has analyzed every upload, then this box clears (catalog may still be building lots)"}
                {stagingDraftSupported() ? " (also saved on this device if you refresh)" : ""}. Tap to enlarge;
                pencil = edit; trash = remove (asks to confirm). Use Clear selection to empty early.
              </p>
            ) : null}
            {folderPick.imageFiles.length > 0 && (
              <div
                className="ct-thumb-strip"
                style={{ flexWrap: "nowrap", overflowX: "auto", WebkitOverflowScrolling: "touch" }}
              >
                {folderPick.thumbUrls.map((url, i) => (
                  <div
                    key={`staging-${i}-${url || "pending"}`}
                    style={{
                      position: "relative",
                      flex: "0 0 auto",
                      width: 72,
                      height: 72
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => !uploading && setStagingViewerIndex(i)}
                      aria-label={`Preview staged image ${i + 1}`}
                      disabled={uploading}
                      title={folderPick.imageFiles[i]?.name ?? ""}
                      style={{
                        display: "block",
                        width: 72,
                        height: 72,
                        padding: 0,
                        border: "1px solid var(--ct-border)",
                        borderRadius: 6,
                        overflow: "hidden",
                        cursor: uploading ? "not-allowed" : "pointer",
                        background: "var(--ct-surface)",
                        opacity: uploading ? 0.55 : 1
                      }}
                    >
                      <StagingStripThumb
                        url={url || null}
                        label={folderPick.imageFiles[i]?.name ?? `Photo ${i + 1}`}
                      />
                      <span className="ct-staging-thumb-index" aria-hidden>
                        {i + 1}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Edit staged image ${i + 1}`}
                      disabled={uploading}
                      onClick={(e) => {
                        e.stopPropagation();
                        openStagingEdit(i);
                      }}
                      className="ct-btn ct-btn--ghost"
                      style={{
                        position: "absolute",
                        bottom: -2,
                        left: -2,
                        minWidth: 34,
                        minHeight: 34,
                        width: 34,
                        height: 34,
                        padding: 0,
                        borderRadius: "50%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        background: "rgba(12,15,18,0.92)",
                        border: "1px solid rgba(255,255,255,0.35)",
                        color: "#c8d4ff",
                        boxShadow: "0 1px 4px rgba(0,0,0,0.25)"
                      }}
                    >
                      <Pencil size={15} aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove staged image ${i + 1}`}
                      disabled={uploading}
                      onClick={(e) => {
                        e.stopPropagation();
                        tryRemoveStagingImage(i);
                      }}
                      className="ct-btn ct-btn--ghost"
                      style={{
                        position: "absolute",
                        top: -2,
                        right: -2,
                        minWidth: 34,
                        minHeight: 34,
                        width: 34,
                        height: 34,
                        padding: 0,
                        borderRadius: "50%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        background: "rgba(12,15,18,0.92)",
                        border: "1px solid rgba(255,255,255,0.35)",
                        color: "#f5a5a5",
                        boxShadow: "0 1px 4px rgba(0,0,0,0.25)"
                      }}
                    >
                      <Trash2 size={15} aria-hidden />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {folderPick.imageFiles.length > 1 ? (
              <UploadSortPreview
                files={folderPick.imageFiles}
                thumbUrls={folderPick.thumbUrls}
                labelOf={(file) => stagedUploadRelOrNull(file) || file.name}
                singleLot={folderPick.singleLotMode === true}
                inheritSku={inheritSkuFromSubfolder}
                arrangementLocked={folderPick.arrangementLocked === true}
                onOpen={(index) => {
                  if (!uploading) setStagingViewerIndex(index);
                }}
                onCommitArrangement={(state) => {
                  const omitted = state.omitted
                    .map((index) => folderPick.thumbUrls[index])
                    .filter((url): url is string => Boolean(url));
                  if (omitted.length) revokeObjectUrls(omitted);
                  const committed = commitArrangement(folderPick.imageFiles, folderPick.thumbUrls, state);
                  setFolderPick((prev) =>
                    prev
                      ? {
                          ...prev,
                          imageFiles: committed.files,
                          thumbUrls: committed.thumbs,
                          arrangementLocked: true
                        }
                      : prev
                  );
                }}
                onResetArrangement={() => {
                  const files = folderPick.imageFiles;
                  resetArrangement(files);
                  setFolderPick((prev) => (prev ? { ...prev, arrangementLocked: false } : prev));
                }}
              />
            ) : null}
            <div className="ct-row ct-row--gap-lg">
              <button
                type="button"
                className="ct-btn ct-btn--primary"
                onClick={() => void uploadStagedFolder()}
                disabled={uploading || !folderPick.imageFiles.length || !selectedSaleId || selectedSaleClosed}
              >
                {uploading
                  ? "Uploading…"
                  : folderPick.singleLotMode
                    ? `Upload ${folderPick.imageFiles.length} photo(s) as one lot`
                    : `Upload ${folderPick.imageFiles.length} photo(s) to server`}
              </button>
              <button
                type="button"
                className="ct-btn"
                disabled={uploading}
                onClick={() => {
                  const n = folderPick.imageFiles.length;
                  const msg =
                    n === 0
                      ? "Close this selection? Nothing has been uploaded yet."
                      : n === 1
                        ? "Remove the 1 staged photo from this upload box? Nothing has been uploaded yet."
                        : `Remove all ${n} staged photos from this upload box? Nothing has been uploaded yet.`;
                  if (!window.confirm(msg)) return;
                  clearFolderPick();
                }}
              >
                Clear selection
              </button>
            </div>
          </div>
        )}
            </section>

          </div>
          ) : null}

          {isLotsTab ? (
          <div className="ct-dash-col ct-dash-col--right">
            <section className="ct-dash-panel ct-dash-lots" aria-label="Catalog lots">
      {photoHealthLotCount > 0 ? (
        <div className="ct-banner ct-banner--error" style={{ marginBottom: "0.75rem" }}>
          <strong>
            {photoHealthLotCount} lot{photoHealthLotCount === 1 ? "" : "s"} missing photo files on the server.
          </strong>{" "}
          Rows below are flagged — open <strong>Details</strong> to see which frames are gone and use{" "}
          <strong>Add photos…</strong> to re-upload.
        </div>
      ) : null}
      <header className="ct-dash-lots__header">
        <h2 className="ct-dash-panel__title">
          Lots ({lotPostedSaleFilter === "all" ? lots.length : `${visibleLots.length} of ${lots.length}`})
        </h2>
        <p className="ct-dash-lots__stats">
          {lots.filter((l) => lotIsPostedToCtSeller(l)).length} posted
          {postedAuctionIdCount > 1 ? ` across ${postedAuctionIdCount} CT Bids sales` : ""}
          {pickedCtBidsSaleId > 0 && postedToPickedCount > 0
            ? ` · ${postedToPickedCount} on ${ctBidsAuctionLabel(pickedCtBidsSaleId, ctSellerRemoteSales) || "this CT Bids sale"}`
            : ""}
          {postedToOtherCount > 0 ? ` · ${postedToOtherCount} on other CT Bids sales` : ""}
          {soldCount > 0 ? ` · ${soldCount} sold` : ""}
          {unsoldCount > 0 ? ` · ${unsoldCount} not sold` : ""}
          {liveOnCtBidsCount > 0 ? ` · ${liveOnCtBidsCount} still on CT Bids` : ""}{" "}
          · {lots.filter((l) => !lotIsPostedToCtSeller(l)).length} not posted
        </p>
        <p className="ct-upload-intro ct-dash-lots__intro">
          Open <strong>Details</strong> to edit listing copy, photos, and SKU for each lot. Check as
          many rows as you want, including lots already posted. Check rows to post a subset to CT
          Seller, or leave none checked to post all unposted.{" "}
          <strong>Regenerate AI</strong> rewrites only the lots you checked — it does not run on the
          rest of the page. A banner stays on this page while those lots are regenerating. Use{" "}
          <strong>Move</strong> to send a lot to another sale. SKU-tape photos stay in the catalog and
          are not uploaded to CT Bids. Sold / not sold follows CT Seller after you tap{" "}
          <strong>Check CT Bids sales</strong>.
        </p>
        <div className="ct-dash-lots__outcome-tabs ct-seg" role="tablist" aria-label="Sold or not sold">
          {(
            [
              ["all", "All lots", lots.length],
              ["sold", "Sold", soldCount],
              ["unsold", "Not sold", unsoldCount]
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={lotPostedSaleFilter === id}
              disabled={lotPostedSaleFilter === id}
              onClick={() => setLotPostedSaleFilter(id)}
            >
              {label} ({count})
            </button>
          ))}
        </div>
        {selectedSaleId ? (
          <div className="ct-dash-panel" style={{ margin: "0 0 0.85rem", padding: "0.85rem 1rem" }}>
            <h3 className="ct-dash-panel__title" style={{ fontSize: "1rem", marginBottom: "0.35rem" }}>
              Move to another sale
            </h3>
            {pendingMoveLotIds ? (
              <p className="ct-muted" style={{ margin: "0 0 0.45rem", fontSize: "0.82rem" }}>
                Moving{" "}
                {pendingMoveLotIds
                  .map((id) => lots.find((l) => l.id === id)?.sku || "lot")
                  .join(", ")}
                .{" "}
                <button
                  type="button"
                  className="ct-btn ct-btn--ghost"
                  style={{ minHeight: 0, padding: "0.1rem 0.35rem" }}
                  onClick={() => setPendingMoveLotIds(null)}
                >
                  Use checked rows instead
                </button>
              </p>
            ) : (
              <p className="ct-muted" style={{ margin: "0 0 0.45rem", fontSize: "0.82rem" }}>
                {checkedLotsOnPage.length > 0
                  ? `${checkedLotsOnPage.length} checked lot${checkedLotsOnPage.length === 1 ? "" : "s"} will move.`
                  : "Check lots, or tap Move on a row."}
              </p>
            )}
            <MoveLotsToSale
              token={token}
              lotIds={moveLotIds}
              currentSaleId={selectedSaleId}
              currentSaleName={selectedSale?.name}
              sales={sales}
              postedCount={movePostedCount}
              disabled={busyProcessing || !selectedSaleId}
              compact
              onMoved={(result) => {
                const moved = new Set(moveLotIds);
                setLots((prev) => prev.filter((l) => !moved.has(l.id)));
                setCtSellerPostSelected((prev) => {
                  const next = new Set(prev);
                  for (const id of moved) next.delete(id);
                  return next;
                });
                setPendingMoveLotIds(null);
                void result;
              }}
            />
          </div>
        ) : null}
        <div className="ct-dash-lots__toolbar">
          <div className="ct-dash-lots__toolbar-filters">
            <label className="ct-row ct-row--gap-lg" style={{ alignItems: "center", gap: "0.45rem" }}>
              <span className="ct-dash-lots__filter-label">SKU checks</span>
              <select
                className="ct-input"
                value={inventorySkuFlagFilter}
                onChange={(e) =>
                  setInventorySkuFlagFilter(
                    (e.target.value || "") as "" | "duplicate" | "text_mismatch" | "any"
                  )
                }
                aria-label="Filter lots by SKU sanity flags"
              >
                <option value="">All lots</option>
                <option value="any">Flagged: any issue</option>
                <option value="duplicate">Duplicate SKU (same sale)</option>
                <option value="text_mismatch">Mixed lot # in text</option>
              </select>
            </label>
          </div>
          {isAccountOwner ? (
            <details className="ct-toolbar__more">
              <summary>Clear catalog</summary>
              <div className="ct-toolbar__more-body">
              <button
                type="button"
                className="ct-btn ct-btn--danger-outline"
                onClick={() => void purgeCurrentSaleCatalog()}
                disabled={busyProcessing || !selectedSaleId}
                title={
                  selectedSaleId
                    ? "Remove lots, photos, and jobs for the selected sale only"
                    : "Select a sale first"
                }
              >
                Clear lots &amp; jobs (this sale)
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--ghost ct-dash-lots__danger-link"
                onClick={() => void purgeEntireAccountCatalog()}
                disabled={busyProcessing}
                title="Removes catalog data for every sale on this account"
              >
                Clear entire account…
              </button>
              </div>
            </details>
          ) : null}
        </div>
        <div className="ct-dash-strip">
          <span className="ct-toolbar__label">CT Bids</span>
          <div style={{ minWidth: 200, flex: "1 1 220px" }}>
            <label className="ct-label" htmlFor="dash-ctseller-sale">
              CT Seller auction
            </label>
            <select
              id="dash-ctseller-sale"
              className="ct-input"
              value={ctSellerPickId}
              onChange={(e) => {
                setCtSellerPickId(e.target.value);
                setCtSellerBulkErr("");
                setCtSellerBulkMsg("");
              }}
              disabled={ctSellerBulkBusy || !selectedSaleId}
            >
              <option value="">Select auction…</option>
              {ctSellerAuctionOptions.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {s.title}
                  {s.status ? ` (${s.status})` : ""}
                  {s.starttime ? ` · starts ${String(s.starttime).slice(0, 10)}` : ""} · #{s.id}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="ct-btn"
            onClick={() => void startAuctionHeroZip()}
            disabled={
              pickedCtBidsSaleId < 1 ||
              auctionReserveLots.length < 1 ||
              auctionHeroZipBusy ||
              auctionHeroZipExport?.status === "queued" ||
              auctionHeroZipExport?.status === "processing" ||
              !selectedSaleId
            }
            title={
              pickedCtBidsSaleId < 1
                ? "Pick a CT Seller auction first"
                : auctionReserveLots.length < 1
                  ? "No lots on the website are posted to that auction yet. Check CT Bids sales on each catalog."
                  : "One hero photo for every lot posted to this CT Seller auction, from every sale on the website"
            }
          >
            {auctionHeroZipBusy ||
            auctionHeroZipExport?.status === "queued" ||
            auctionHeroZipExport?.status === "processing"
              ? `Building heroes ${auctionHeroZipExport?.photo_files_written ?? 0}/${
                  auctionHeroZipExport?.total_photos_expected ?? auctionReserveLots.length
                }…`
              : `Heroes from every sale (${auctionReserveLots.length})`}
          </button>
          {auctionHeroZipExport?.ready ? (
            <button type="button" className="ct-btn ct-btn--primary" onClick={() => void downloadAuctionHeroZip()}>
              Download heroes
            </button>
          ) : null}
          <div style={{ minWidth: 180, flex: "0 1 200px" }}>
            <label className="ct-label" htmlFor="dash-posted-sale-filter">
              Show lots
            </label>
            <select
              id="dash-posted-sale-filter"
              className="ct-input"
              value={lotPostedSaleFilter}
              onChange={(e) =>
                setLotPostedSaleFilter(
                  e.target.value as "all" | "picked" | "other" | "unposted" | "sold" | "unsold" | "live"
                )
              }
              disabled={!selectedSaleId}
            >
              <option value="all">All lots in this catalog</option>
              <option value="picked" disabled={pickedCtBidsSaleId < 1}>
                Posted to this CT Bids sale
                {pickedCtBidsSaleId > 0 ? ` (${postedToPickedCount})` : ""}
              </option>
              <option value="other" disabled={postedToOtherCount < 1}>
                Posted to a different CT Bids sale ({postedToOtherCount})
              </option>
              <option value="sold" disabled={soldCount < 1}>
                Sold ({soldCount})
              </option>
              <option value="unsold" disabled={unsoldCount < 1}>
                Not sold ({unsoldCount})
              </option>
              <option value="live" disabled={liveOnCtBidsCount < 1}>
                Still on CT Bids ({liveOnCtBidsCount})
              </option>
              <option value="unposted">Not posted</option>
            </select>
          </div>
          <button
            type="button"
            className="ct-btn ct-btn--ghost"
            onClick={() => void refreshPostedCtBidsSales()}
            disabled={ctSellerPostedRefreshBusy || ctSellerBulkBusy || !selectedSaleId}
            title="Ask CT Seller which auction each posted lot is on, sold vs not sold, and the current reserve"
          >
            {ctSellerPostedRefreshBusy ? "Checking CT Bids…" : "Check CT Bids sales"}
          </button>
          <button
            type="button"
            className="ct-btn ct-btn--primary"
            onClick={() => void bulkPostSaleToCtSeller()}
            disabled={
              ctSellerBulkBusy ||
              busyProcessing ||
              !selectedSaleId ||
              selectedSaleClosed ||
              !ctSellerPickId ||
              (checkedLotsOnPage.length > 0
                ? ctSellerSelectedCount < 1
                : ctSellerUnpostedEligible < 1)
            }
            title={
              !ctSellerRemoteSales.length
                ? "No CT Seller auctions loaded — refresh, or connect on Account if you have not yet"
                : checkedLotsOnPage.length > 0 && ctSellerSelectedCount < 1
                  ? "Checked lots are already posted or missing a SKU and title"
                : ctSellerSelectedCount > 0
                  ? `Post ${ctSellerSelectedCount} selected lot(s)`
                  : ctSellerUnpostedEligible < 1
                    ? "No unposted lots with SKU + title"
                    : `Post all ${ctSellerUnpostedEligible} unposted lot(s) — or check rows to post a subset`
            }
          >
            {ctSellerBulkBusy
              ? "Posting to CT Seller…"
              : checkedLotsOnPage.length > 0
                ? ctSellerSelectedCount > 0
                  ? `Post selected to CT Seller (${ctSellerSelectedCount})`
                  : "Post selected to CT Seller"
                : `Post unposted to CT Seller (${ctSellerUnpostedEligible})`}
          </button>
          <button
            type="button"
            className="ct-btn"
            onClick={() => void regenerateSelectedLots()}
            disabled={
              aiRegenBusy ||
              ctSellerBulkBusy ||
              !token ||
              !selectedSaleId ||
              selectedSaleClosed ||
              regenerateTargets.run.length < 1
            }
            title={
              selectedSaleClosed
                ? "This sale is closed"
                : regenerateTargets.run.length < 1
                  ? "Check the lots to rewrite. This button does not run on the whole page."
                  : `Rewrite title, description, and specs for ${regenerateTargets.run.length} checked lot(s). SKU stays. Unchecked lots are not run.`
            }
          >
            {aiRegenBusy
              ? aiRegenProgress
                ? `Regenerating AI (${aiRegenProgress.finished}/${aiRegenProgress.total})…`
                : "Regenerating AI…"
              : regenerateTargets.run.length > 0
                ? `Regenerate AI (${regenerateTargets.run.length})`
                : "Regenerate AI"}
          </button>
          {facebookConfigured && isAccountOwner ? (
            <button
              type="button"
              className="ct-btn"
              onClick={() => {
                const ids = lots.filter((l) => ctSellerPostSelected.has(l.id)).map((l) => l.id);
                if (ids.length < 1) {
                  setCtSellerBulkErr("Select one or more lots, then post to the Facebook Page.");
                  return;
                }
                setCtSellerBulkErr("");
                setFacebookLotIds(ids);
              }}
              disabled={busyProcessing || !selectedSaleId || selectedSaleClosed}
              title="Draft Facebook Page posts for the checked lots. Nothing is sent until you approve each caption."
            >
              {checkedLotsOnPage.length > 0
                ? `Post selected to Facebook Page (${checkedLotsOnPage.length})`
                : "Post selected to Facebook Page"}
            </button>
          ) : null}
          {ctSellerEligibleIds.length > 0 ? (
            <div className="ct-row ct-row--gap-lg" style={{ alignItems: "center", gap: "0.5rem" }}>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                disabled={ctSellerBulkBusy || ctSellerAllEligibleSelected}
                onClick={() => toggleCtSellerSelectAllEligible(true)}
              >
                Select all unposted
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                disabled={ctSellerBulkBusy || ctSellerPostSelected.size < 1}
                onClick={() => clearLotSelection()}
              >
                Clear selection
              </button>
            </div>
          ) : null}
        </div>
        {auctionHeroZipExport?.status === "failed" ? (
          <p className="ct-dash-exports__status" style={{ color: "var(--ct-error)" }}>
            {auctionHeroZipExport.error_message || "Hero ZIP failed"}
          </p>
        ) : null}
        {selectedSaleId && token ? (
          <SaleCoverPhotos
            saleId={selectedSaleId}
            saleName={selectedSale?.name || ""}
            token={token}
            ctsellerSaleId={Number(ctSellerPickId || "") || null}
            disabled={ctSellerBulkBusy || busyProcessing || selectedSaleClosed}
            onMapped={(id) => {
              setCtSellerPickId(String(id));
              setSales((prev) =>
                prev.map((s) => (s.id === selectedSaleId ? { ...s, ctseller_sale_id: id } : s))
              );
            }}
          />
        ) : null}
        {selectedSaleId && token ? (
          <>
          <SaleReservePrice
            saleId={selectedSaleId}
            token={token}
            initialReserve={
              typeof selectedSale?.ctseller_reserve_price === "number"
                ? selectedSale.ctseller_reserve_price
                : null
            }
            lots={auctionReserveLots.map((lot) => ({
              id: lot.id,
              sku: lot.sku,
              auction_title: lot.auction_title,
              reserve_price: lot.reserve_price,
              ctseller_item_id: lot.ctseller_item_id,
              ctseller_sale_id: lot.ctseller_sale_id
            }))}
            catalogLots={lots.map((lot) => ({
              id: lot.id,
              sku: lot.sku,
              auction_title: lot.auction_title,
              reserve_price: lot.reserve_price,
              ctseller_item_id: lot.ctseller_item_id,
              ctseller_sale_id: lot.ctseller_sale_id
            }))}
            auctions={reserveAuctionOptions}
            ctsellerSaleId={pickedCtBidsSaleId > 0 ? pickedCtBidsSaleId : null}
            onCtSellerSaleIdChange={(id) => {
              setCtSellerPickId(id);
              setCtSellerBulkErr("");
              setCtSellerBulkMsg("");
            }}
            postedCount={auctionReserveLots.length}
            disabled={ctSellerBulkBusy || busyProcessing || selectedSaleClosed}
            pullBusy={ctSellerPostedRefreshBusy}
            listBusy={auctionReserveBusy}
            onPullFromCtSeller={() => refreshPostedCtBidsSales()}
            onApplied={({ saleDefault, lotUpdates }) => {
              if (saleDefault !== undefined && selectedSaleId) {
                setSales((prev) =>
                  prev.map((sale) =>
                    sale.id === selectedSaleId ? { ...sale, ctseller_reserve_price: saleDefault } : sale
                  )
                );
              }
              if (lotUpdates.length) {
                const byId = new Map(lotUpdates.map((row) => [row.id, row.reserve_price]));
                setLots((prev) =>
                  prev.map((lot) => (byId.has(lot.id) ? { ...lot, reserve_price: byId.get(lot.id) } : lot))
                );
                setAuctionReserveLots((prev) =>
                  prev.map((lot) => (byId.has(lot.id) ? { ...lot, reserve_price: byId.get(lot.id) } : lot))
                );
              }
            }}
          />
          <SaleStandardDescription
            saleId={selectedSaleId}
            token={token}
            accountDefault={accountStandardDescription}
            saleOverride={
              selectedSale && "standard_description" in selectedSale
                ? (selectedSale.standard_description ?? null)
                : null
            }
            unpostedCount={lots.filter((lot) => !lot.ctseller_item_id && !lot.ctseller_posted_at).length}
            lotCount={lots.length}
            postedCount={lots.filter((lot) => lot.ctseller_item_id || lot.ctseller_posted_at).length}
            disabled={ctSellerBulkBusy || busyProcessing}
            onSaved={({ standard_description, posting_description_suffix, lotsUpdated }) => {
              setSales((prev) =>
                prev.map((sale) =>
                  sale.id === selectedSaleId
                    ? { ...sale, standard_description, posting_description_suffix }
                    : sale
                )
              );
              setLots((prev) =>
                prev.map((lot) =>
                  lot.sale_id === selectedSaleId ? { ...lot, posting_description_suffix } : lot
                )
              );
              if (lotsUpdated > 0) setDataReloadNonce((n) => n + 1);
            }}
            onDescriptionsUpdated={(websiteUpdated) => {
              if (websiteUpdated > 0) setDataReloadNonce((n) => n + 1);
            }}
          />
          </>
        ) : null}
      </header>
      {aiRegenProgress ? (
        <div
          className={aiRegenProgress.phase === "done" && /could not|failed|error/i.test(aiRegenProgress.message) ? "ct-banner ct-banner--error" : "ct-banner"}
          role="status"
          aria-live="polite"
          style={
            aiRegenProgress.phase === "running"
              ? {
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "0.5rem",
                  borderColor: "rgba(96, 165, 250, 0.45)",
                  background: "rgba(59, 130, 246, 0.12)"
                }
              : aiRegenProgress.message.startsWith("AI finished")
                ? {
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "0.5rem",
                    borderColor: "rgba(74, 222, 128, 0.35)",
                    background: "rgba(34, 197, 94, 0.1)"
                  }
                : undefined
          }
        >
          {aiRegenProgress.phase === "running" ? (
            <Loader2 size={18} className="ct-spin" style={{ flexShrink: 0, marginTop: "0.1rem" }} />
          ) : null}
          <div>
            <strong style={{ display: "block", marginBottom: "0.2rem" }}>
              {aiRegenProgress.phase === "running" ? "AI regenerate in progress" : "AI regenerate"}
            </strong>
            <span className="ct-muted" style={{ fontSize: "0.88rem", lineHeight: 1.45 }}>
              {aiRegenProgressText(aiRegenProgress)}
            </span>
          </div>
        </div>
      ) : null}
      {Object.keys(ctSellerLotErrors).length > 0 ? (
        <div className="ct-banner ct-banner--error" role="alert">
          {Object.entries(ctSellerLotErrors).map(([id, row]) => (
            <p key={id} style={{ margin: "0.2rem 0" }}>
              <strong>{row.sku || "Lot"}:</strong> {row.message}
            </p>
          ))}
        </div>
      ) : null}
      <PhotoAddsPanel
        lots={photoAdds}
        updateBusy={ctSellerBulkBusy}
        onUpdatePhotos={(ids) => void updateCtSellerPhotos(ids)}
      />
      <div className="ct-dashboard-lots-mobile" aria-label="Lots (mobile layout)">
        {visibleLots.length < 1 && lotPostedSaleFilter === "unsold" ? (
          <p className="ct-muted ct-dash-lots__empty">
            Nothing marked not sold on CT Seller yet. After the auction ends, tap{" "}
            <strong>Check CT Bids sales</strong> to pull Unsold from CT Seller. This tab then groups
            leftovers by SKU prefix (MS, DK, JZ).
          </p>
        ) : null}
        {visibleLots.length < 1 && lotPostedSaleFilter === "sold" ? (
          <p className="ct-muted ct-dash-lots__empty">
            Nothing marked sold on CT Seller yet. Tap <strong>Check CT Bids sales</strong> after
            lots hammer.
          </p>
        ) : null}
        {visibleLots.map((lot, lotIndex) => (
          <Fragment key={`m-${lot.id}`}>
            {groupLotsBySkuPrefix &&
            (lotIndex === 0 || lotSkuPrefix(visibleLots[lotIndex - 1].sku) !== lotSkuPrefix(lot.sku)) ? (
              <h3 className="ct-lots-prefix-heading">
                {lotSkuPrefix(lot.sku)} · {skuPrefixCounts.get(lotSkuPrefix(lot.sku)) || 0} lot
                {(skuPrefixCounts.get(lotSkuPrefix(lot.sku)) || 0) === 1 ? "" : "s"}
              </h3>
            ) : null}
          <div
            className={`ct-lot-mobile-card ct-card ct-card--padded${
              lot.many_photos_review ||
              lot.sku_duplicate_in_sale ||
              lot.sku_text_mismatch ||
              lot.listing_needs_review ||
              (photoHealthMissing[lot.id] ?? 0) > 0
                ? " ct-lot-mobile-card--warn"
                : ""
            }`}
          >
            <div className="ct-lot-mobile-card__main">
              <div className="ct-lot-mobile-card__select">
                <input
                  type="checkbox"
                  checked={ctSellerPostSelected.has(lot.id)}
                  disabled={lotSelectCheckboxMeta(lot).disabled || ctSellerBulkBusy || aiRegenBusy}
                  onChange={(e) => toggleCtSellerPostSelect(lot.id, e.target.checked)}
                  aria-label={lotSelectCheckboxMeta(lot).label}
                  title={lotSelectCheckboxMeta(lot).title}
                />
              </div>
              <div className="ct-lot-mobile-card__thumb">
                <LotThumbnail
                  key={`${lot.id}-hero-${heroThumbNonce}`}
                  lotId={lot.id}
                  token={token}
                  hasThumbnail={lot.has_thumbnail}
                  size={56}
                />
              </div>
              <div className="ct-lot-mobile-card__body">
                <Badge
                  variant={lot.sku_needs_review || !lot.sku ? "warning" : "positive"}
                  className="max-w-full font-mono text-[0.82rem]"
                  title={lotSkuCellTitle(lot)}
                >
                  {lot.sku || "—"}
                </Badge>
                <div className="ct-lot-mobile-card__title">{lot.auction_title || "—"}</div>
                {lotDescriptionPreview(lot.professional_description, 150, lot.posting_description_suffix) ? (
                  <p className="ct-lot-mobile-card__desc">
                    {lotDescriptionPreview(lot.professional_description, 150, lot.posting_description_suffix)}
                  </p>
                ) : null}
                <div className="ct-lot-mobile-card__meta">
                  <span className="ct-lot-mobile-card__meta-item">
                    <strong>{lot.photo_count}</strong> photo{lot.photo_count === 1 ? "" : "s"}
                    {photoAddsByLot.get(lot.id) ? (
                      <span className="ct-lots-table__photo-added">
                        +{photoAddsByLot.get(lot.id)?.added_count} added
                      </span>
                    ) : null}
                  </span>
                  {(photoHealthMissing[lot.id] ?? 0) > 0 ? (
                    <span className="ct-lot-mobile-card__meta-item ct-lot-mobile-card__meta-item--error">
                      {photoHealthMissing[lot.id]} missing
                    </span>
                  ) : null}
                  <span className="ct-lot-mobile-card__meta-item">
                    {formatLotPrice(lot.starting_price)}
                    {lot.reserve_price != null ? ` · res ${formatLotPrice(lot.reserve_price)}` : ""}
                  </span>
                  {lotRowIsRegenerating(lot) ? (
                    <span className="ct-lot-mobile-card__meta-item" title="AI is rewriting this lot">
                      Regenerating
                    </span>
                  ) : null}
                  {lot.audience_hold ? (
                    <span className="ct-lot-mobile-card__meta-item" title="Held from CT Seller posting — skipped on bulk CT Seller post">
                      Held
                    </span>
                  ) : null}
                  {ctSellerLotErrors[lot.id] ? (
                    <span className="ct-lot-mobile-card__meta-item ct-lot-mobile-card__meta-item--error">
                      {ctSellerLotErrors[lot.id].message}
                    </span>
                  ) : null}
                  {lot.condition_text ? (
                    <Badge variant="neutral" className="max-w-full uppercase tracking-wide">
                      {lot.condition_text}
                    </Badge>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="ct-lot-mobile-card__actions">
              <Button variant="outline" size="sm" className="ez-accent min-h-11 border-primary/40 bg-primary/10 hover:bg-primary/20" asChild>
                <Link
                  href={`/lots/${lot.id}#listing-details`}
                  onClick={rememberDashboardScrollBeforeLotDetails}
                >
                  Details
                </Link>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={() => setPendingMoveLotIds([lot.id])}
                disabled={busyProcessing}
                title="Move this lot to another sale"
              >
                Move
              </Button>
              <Badge
                variant={lotStatusBadgeVariant(lot)}
                title={
                  lotIsPostedToCtSeller(lot)
                    ? lotPostedStatusLabel(lot, ctSellerRemoteSales)
                    : lot.audience_hold
                      ? "Held from CT Seller posting — skipped on bulk CT Seller post"
                      : "Not posted to CT Seller yet"
                }
              >
                {lotPostedStatusLabel(lot, ctSellerRemoteSales)}
              </Badge>
              {isAccountOwner ? (
                <Button
                  type="button"
                  size="sm"
                  variant="danger-outline"
                  className="ml-auto min-h-11"
                  onClick={() => void deleteLotRow(lot.id)}
                  disabled={busyProcessing}
                >
                  Delete
                </Button>
              ) : null}
            </div>
          </div>
          </Fragment>
        ))}
      </div>

      <div className="ct-dashboard-table-desktop ct-table-wrap ct-dash-lots-table">
        <table className="ct-table ct-table--lots">
        <thead>
          <tr>
            <th scope="col" className="ct-lots-table__select">
              <input
                type="checkbox"
                checked={allVisibleLotsSelected}
                disabled={selectableVisibleIds.length < 1 || ctSellerBulkBusy || aiRegenBusy}
                ref={(el) => {
                  if (el) {
                    el.indeterminate =
                      selectableVisibleSelectedCount > 0 && !allVisibleLotsSelected;
                  }
                }}
                onChange={(e) => toggleAllVisibleLots(e.target.checked)}
                aria-label="Select all lots with photos"
                title="Select every lot that has photos"
              />
            </th>
            <th scope="col">Photo</th>
            <DashboardSortHeader
              label="SKU"
              active={lotsSortKey === "sku"}
              dir={lotsSortDir}
              onToggle={() => toggleLotsSort("sku")}
            />
            <DashboardSortHeader
              label="Title / Description"
              active={lotsSortKey === "title"}
              dir={lotsSortDir}
              onToggle={() => toggleLotsSort("title")}
            />
            <DashboardSortHeader
              label="Price"
              numeric
              active={lotsSortKey === "price"}
              dir={lotsSortDir}
              onToggle={() => toggleLotsSort("price")}
            />
            <th scope="col">Condition</th>
            <DashboardSortHeader
              label="Status"
              active={lotsSortKey === "status"}
              dir={lotsSortDir}
              onToggle={() => toggleLotsSort("status")}
            />
            <DashboardSortHeader
              label="Photos"
              numeric
              active={lotsSortKey === "photos"}
              dir={lotsSortDir}
              onToggle={() => toggleLotsSort("photos")}
            />
            <th scope="col" className="ct-lots-table__details">Details</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {visibleLots.length < 1 && (lotPostedSaleFilter === "unsold" || lotPostedSaleFilter === "sold") ? (
            <tr>
              <td colSpan={10} className="ct-lots-table__empty">
                {lotPostedSaleFilter === "unsold"
                  ? "Nothing marked not sold on CT Seller yet. After the auction, tap Check CT Bids sales — leftovers then sort by SKU prefix."
                  : "Nothing marked sold on CT Seller yet. Tap Check CT Bids sales after lots hammer."}
              </td>
            </tr>
          ) : null}
          {visibleLots.map((lot, lotIndex) => (
            <Fragment key={lot.id}>
            {groupLotsBySkuPrefix &&
            (lotIndex === 0 || lotSkuPrefix(visibleLots[lotIndex - 1].sku) !== lotSkuPrefix(lot.sku)) ? (
              <tr className="ct-lots-prefix-row">
                <td colSpan={10}>
                  <span className="ct-lots-prefix-heading">
                    {lotSkuPrefix(lot.sku)} · {skuPrefixCounts.get(lotSkuPrefix(lot.sku)) || 0} lot
                    {(skuPrefixCounts.get(lotSkuPrefix(lot.sku)) || 0) === 1 ? "" : "s"}
                  </span>
                </td>
              </tr>
            ) : null}
            <tr
              className={
                lot.many_photos_review ||
                lot.sku_duplicate_in_sale ||
                lot.sku_text_mismatch ||
                lot.listing_needs_review ||
                (photoHealthMissing[lot.id] ?? 0) > 0
                  ? "ct-table-row--photo-outlier"
                  : undefined
              }
            >
              <td className="ct-lots-table__select">
                <input
                  type="checkbox"
                  checked={ctSellerPostSelected.has(lot.id)}
                  disabled={lotSelectCheckboxMeta(lot).disabled || ctSellerBulkBusy || aiRegenBusy}
                  onChange={(e) => toggleCtSellerPostSelect(lot.id, e.target.checked)}
                  aria-label={lotSelectCheckboxMeta(lot).label}
                  title={lotSelectCheckboxMeta(lot).title}
                />
              </td>
              <td className="ct-table__photo">
                <LotThumbnail
                  key={`${lot.id}-hero-${heroThumbNonce}`}
                  lotId={lot.id}
                  token={token}
                  hasThumbnail={lot.has_thumbnail}
                  size={56}
                />
              </td>
              <td className="ct-sku-cell" title={lotSkuCellTitle(lot)}>
                <Badge
                  variant={lot.sku_needs_review || !lot.sku ? "warning" : "positive"}
                  className="max-w-full font-mono text-[0.82rem]"
                >
                  {lot.sku || "—"}
                </Badge>
              </td>
              <td
                className="ct-lots-table__title"
                title={(lot.auction_title || "").trim() || lot.professional_description || undefined}
              >
                <div className="ct-lots-table__title-text">{lot.auction_title || "—"}</div>
                {lotDescriptionPreview(lot.professional_description, 140, lot.posting_description_suffix) ? (
                  <div className="ct-lots-table__desc">
                    {lotDescriptionPreview(lot.professional_description, 140, lot.posting_description_suffix)}
                  </div>
                ) : null}
              </td>
              <td className="ct-lots-table__price">
                {formatLotPrice(lot.starting_price)}
                {lot.reserve_price != null ? (
                  <div className="ct-lots-table__reserve" title="CT Seller reserve">
                    res {formatLotPrice(lot.reserve_price)}
                  </div>
                ) : null}
              </td>
              <td>
                {lot.condition_text ? (
                  <Badge variant="neutral" className="max-w-full uppercase tracking-wide">
                    {lot.condition_text}
                  </Badge>
                ) : (
                  <span className="ct-muted">—</span>
                )}
              </td>
              <td>
                <Badge
                  variant={lotStatusBadgeVariant(lot)}
                  className="max-w-full"
                  title={
                    lotIsPostedToCtSeller(lot)
                      ? lotPostedStatusLabel(lot, ctSellerRemoteSales)
                      : lot.audience_hold
                        ? "Held from CT Seller posting — skipped on bulk CT Seller post"
                        : "Not posted to CT Seller yet"
                  }
                >
                  {lotPostedStatusChip(lot)}
                </Badge>
                {lotRowIsRegenerating(lot) ? (
                  <Badge variant="info" title="AI is rewriting the title, description, and specs for this lot">
                    Regenerating
                  </Badge>
                ) : null}
              </td>
              <td className="ct-lots-table__photo-count">
                {lot.photo_count}
                {photoAddsByLot.get(lot.id) ? (
                  <Badge
                    variant="warning"
                    title={`More photos were uploaded to this lot${
                      photoAddsByLot.get(lot.id)?.added_by.length
                        ? ` by ${photoAddsByLot.get(lot.id)?.added_by.join(", ")}`
                        : ""
                    }`}
                  >
                    +{photoAddsByLot.get(lot.id)?.added_count} added
                  </Badge>
                ) : null}
                {(photoHealthMissing[lot.id] ?? 0) > 0 ? (
                  <Badge
                    variant="negative"
                    title="Catalog photo records exist but files are missing on the server — open Details to re-upload."
                  >
                    {photoHealthMissing[lot.id]} missing
                  </Badge>
                ) : null}
              </td>
              <td className="ct-lots-table__details">
                <div className="ct-lots-table__row-actions">
                  <Button
                    variant="outline"
                    size="sm"
                    className="ct-lots-table__details-btn ez-accent border-primary/40 bg-primary/10 hover:bg-primary/20"
                    asChild
                  >
                    <Link
                      href={`/lots/${lot.id}#listing-details`}
                      onClick={rememberDashboardScrollBeforeLotDetails}
                      title={
                        (photoHealthMissing[lot.id] ?? 0) > 0
                          ? "Photos missing on server — open to re-upload"
                          : undefined
                      }
                    >
                      Details
                    </Link>
                  </Button>
                </div>
              </td>
              <td>
                <RowOverflowMenu label={`Actions for ${lot.sku || lot.auction_title || "lot"}`}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="ct-row-menu__item"
                    onClick={() => setPendingMoveLotIds([lot.id])}
                    disabled={busyProcessing}
                    title="Move this lot to another sale"
                  >
                    Move
                  </Button>
                  {isAccountOwner ? (
                    <Button
                      type="button"
                      variant="danger-outline"
                      size="sm"
                      className="ct-row-menu__item ct-row-menu__item--danger"
                      onClick={() => void deleteLotRow(lot.id)}
                      disabled={busyProcessing}
                    >
                      Delete
                    </Button>
                  ) : null}
                </RowOverflowMenu>
              </td>
            </tr>
            {ctSellerLotErrors[lot.id] ? (
              <tr>
                <td colSpan={10}>
                  <span className="ct-lots-table__post-error">
                    <strong>{lot.sku || "Lot"}:</strong> {ctSellerLotErrors[lot.id].message}
                  </span>
                </td>
              </tr>
            ) : null}
            </Fragment>
          ))}
        </tbody>
        </table>
      </div>
            </section>
          </div>
          ) : null}

          {isExportsTab ? (
          <section className="ct-dash-panel ct-dash-exports ct-dash-col--exports" aria-label="Sale exports">
            <h2 className="ct-dash-panel__title">Exports</h2>
            <p className="ct-upload-intro">Download catalog data and photos for the selected sale.</p>
            <div className="ct-upload-options" role="group" aria-label="Export formats">
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <Images size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">Inventory PDF</span>
                  <span className="ct-upload-option__desc">
                    Printable sheet: thumbnail, SKU, and title. The lines under each title are blank for handwritten notes.
                  </span>
                </div>
                <button
                  type="button"
                  className="ct-btn ct-upload-option__btn"
                  onClick={() => void downloadExport("pdf")}
                  disabled={!selectedSaleId || (exporting !== "" && exporting !== "pdf")}
                >
                  {exporting === "pdf" ? "Building…" : "Download"}
                </button>
              </div>
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <FileText size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">Markdown</span>
                  <span className="ct-upload-option__desc">
                    Readable catalog — titles, descriptions, prices, and SKUs.
                  </span>
                </div>
                <button
                  type="button"
                  className="ct-btn ct-upload-option__btn"
                  onClick={() => void downloadExport("markdown")}
                  disabled={exporting !== "" && exporting !== "markdown"}
                >
                  {exporting === "markdown" ? "Downloading…" : "Download"}
                </button>
              </div>
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <Database size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">JSON</span>
                  <span className="ct-upload-option__desc">Structured catalog data for tools and integrations.</span>
                </div>
                <button
                  type="button"
                  className="ct-btn ct-upload-option__btn"
                  onClick={() => void downloadExport("json")}
                  disabled={exporting !== "" && exporting !== "json"}
                >
                  {exporting === "json" ? "Downloading…" : "Download"}
                </button>
              </div>
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <FileSpreadsheet size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">CTBids CSV</span>
                  <span className="ct-upload-option__desc">Spreadsheet formatted for CTBids catalog upload.</span>
                </div>
                <button
                  type="button"
                  className="ct-btn ct-upload-option__btn"
                  onClick={() => void downloadExport("csv")}
                  disabled={exporting !== "" && exporting !== "csv"}
                >
                  {exporting === "csv" ? "Downloading…" : "Download"}
                </button>
              </div>
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <Archive size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">Photo ZIP</span>
                  <span className="ct-upload-option__desc">
                    Every catalog photo, one folder per lot, named SKU plus title. Use{" "}
                    <strong>this CT Bids sale</strong> when this catalog was posted to more than one
                    auction — only lots on the CT Seller auction you picked are included.
                  </span>
                </div>
                <div className="ct-upload-option__actions">
                  <button
                    type="button"
                    className="ct-btn ct-upload-option__btn"
                    onClick={() => void startSalePhotosZipExport("all")}
                    disabled={
                      !selectedSaleId ||
                      saleZipBusy ||
                      busyProcessing ||
                      saleZipExport?.status === "queued" ||
                      saleZipExport?.status === "processing"
                    }
                    title="Every lot in this Estate-EZ catalog, posted or not"
                  >
                    {saleZipBusy && !saleZipExport?.filter_ctseller_sale_id
                      ? "Starting…"
                      : "All lots in this catalog"}
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--primary ct-upload-option__btn"
                    onClick={() => void startSalePhotosZipExport("all", pickedCtBidsSaleId)}
                    disabled={
                      !selectedSaleId ||
                      pickedCtBidsSaleId < 1 ||
                      postedToPickedCount < 1 ||
                      saleZipBusy ||
                      busyProcessing ||
                      saleZipExport?.status === "queued" ||
                      saleZipExport?.status === "processing"
                    }
                    title={
                      pickedCtBidsSaleId < 1
                        ? "Pick a CT Seller auction above first"
                        : postedToPickedCount < 1
                          ? "No lots in this catalog are posted to that CT Bids sale — Check CT Bids sales, or pick the auction they were posted to"
                          : `Every photo of the ${postedToPickedCount} lot(s) posted to the selected CT Bids sale`
                    }
                  >
                    {saleZipBusy && saleZipExport?.filter_ctseller_sale_id
                      ? "Starting…"
                      : pickedCtBidsSaleId > 0
                        ? `This CT Bids sale (${postedToPickedCount})`
                        : "This CT Bids sale"}
                  </button>
                  {saleZipExport?.ready ? (
                    <button
                      type="button"
                      className="ct-btn ct-btn--primary ct-upload-option__btn"
                      onClick={() => void downloadSaleZipExport("all")}
                    >
                      {saleZipExport.filter_ctseller_sale_id
                        ? "Download CT Bids photos"
                        : "Download ZIP"}
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="ct-upload-option">
                <span className="ct-upload-option__icon" aria-hidden>
                  <Images size={20} strokeWidth={1.75} />
                </span>
                <div className="ct-upload-option__text">
                  <span className="ct-upload-option__title">Hero shots ZIP</span>
                  <span className="ct-upload-option__desc">
                    One group/hero photo per lot (not SKU tape), named SKU plus title. Use{" "}
                    <strong>this CT Bids sale</strong> if lots in this catalog were posted to more than one
                    auction.
                  </span>
                </div>
                <div className="ct-upload-option__actions">
                  <button
                    type="button"
                    className="ct-btn ct-upload-option__btn"
                    onClick={() => void startSalePhotosZipExport("heroes")}
                    disabled={
                      !selectedSaleId ||
                      saleHeroZipBusy ||
                      busyProcessing ||
                      saleHeroZipExport?.status === "queued" ||
                      saleHeroZipExport?.status === "processing"
                    }
                    title="Every lot in this Estate-EZ catalog, posted or not"
                  >
                    {saleHeroZipBusy && !saleHeroZipExport?.filter_ctseller_sale_id
                      ? "Starting…"
                      : "All lots in this catalog"}
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--primary ct-upload-option__btn"
                    onClick={() => void startSalePhotosZipExport("heroes", pickedCtBidsSaleId)}
                    disabled={
                      !selectedSaleId ||
                      pickedCtBidsSaleId < 1 ||
                      postedToPickedCount < 1 ||
                      saleHeroZipBusy ||
                      busyProcessing ||
                      saleHeroZipExport?.status === "queued" ||
                      saleHeroZipExport?.status === "processing"
                    }
                    title={
                      pickedCtBidsSaleId < 1
                        ? "Pick a CT Seller auction above first"
                        : postedToPickedCount < 1
                          ? "No lots in this catalog are posted to that CT Bids sale — Check CT Bids sales, or pick the auction they were posted to"
                          : `Heroes for ${postedToPickedCount} lot(s) posted to the selected CT Bids sale`
                    }
                  >
                    {saleHeroZipBusy && saleHeroZipExport?.filter_ctseller_sale_id
                      ? "Starting…"
                      : pickedCtBidsSaleId > 0
                        ? `This CT Bids sale (${postedToPickedCount})`
                        : "This CT Bids sale"}
                  </button>
                  {saleHeroZipExport?.ready ? (
                    <button
                      type="button"
                      className="ct-btn ct-btn--primary ct-upload-option__btn"
                      onClick={() => void downloadSaleZipExport("heroes")}
                    >
                      {saleHeroZipExport.filter_ctseller_sale_id
                        ? "Download CT Bids heroes"
                        : "Download heroes"}
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
            <details className="ct-help-details ct-dash-exports__guide">
              <summary>Photo ZIP guide</summary>
              <div className="ct-help-details__body">
                <ul>
                  <li>
                    <strong>Photo ZIP</strong>: original images, <strong>one folder per lot</strong> named
                    SKU plus a short title (e.g. <code>JZ5137AD-Liz-Co-Heart-Necklace</code>, or{" "}
                    <code>lot-045-Table-Lamp</code> for number-only SKUs).{" "}
                    <strong>This CT Bids sale</strong> keeps only lots posted to the CT Seller auction
                    you picked, so photos from a different CT Bids sale in this catalog stay out.
                  </li>
                  <li>
                    <strong>Hero shots ZIP</strong>: one listing photo per lot (AI group/hero, never the
                    dedicated SKU-tape frame). Files stay <strong>flat</strong> for EstateSales.net, named
                    like <code>JZ5137AD-Liz-Co-Heart-Necklace.jpg</code>.{" "}
                    <strong>This CT Bids sale</strong> only includes lots posted to the auction selected
                    above (so mixed catalogs do not dump every hero). Both ZIPs include{" "}
                    <code>_lots.csv</code> (SKU, title, file/folder).
                  </li>
                  <li>Progress counts update every few seconds while the server builds the archive.</li>
                  <li>
                    To zip <strong>one listing only</strong>, open that lot&apos;s Details page and use the download
                    there.
                  </li>
                </ul>
              </div>
            </details>
            {saleZipExport && (saleZipExport.status === "queued" || saleZipExport.status === "processing") ? (
              <p className="ct-dash-exports__status ct-muted">
                Building photo ZIP
                {saleZipExport.filter_ctseller_sale_id
                  ? ` for CT Bids #${saleZipExport.filter_ctseller_sale_id}`
                  : ""}
                … <strong>{saleZipExport.photo_files_written}</strong> /{" "}
                <strong>{saleZipExport.total_photos_expected}</strong> files in archive
              </p>
            ) : null}
            {saleHeroZipExport &&
            (saleHeroZipExport.status === "queued" || saleHeroZipExport.status === "processing") ? (
              <p className="ct-dash-exports__status ct-muted">
                Building hero ZIP… <strong>{saleHeroZipExport.photo_files_written}</strong> /{" "}
                <strong>{saleHeroZipExport.total_photos_expected}</strong> lots
              </p>
            ) : null}
            {saleZipExport?.status === "failed" ? (
              <p className="ct-dash-exports__status" style={{ color: "var(--ct-error)" }}>
                {saleZipExport.error_message || "Photo ZIP failed"}
              </p>
            ) : null}
            {saleHeroZipExport?.status === "failed" ? (
              <p className="ct-dash-exports__status" style={{ color: "var(--ct-error)" }}>
                {saleHeroZipExport.error_message || "Hero ZIP failed"}
              </p>
            ) : null}
          </section>
          ) : null}
        </div>

      <input
        ref={lotCameraNativeInputRef}
        type="file"
        accept="image/*,.heic,.heif"
        capture="environment"
        style={{ display: "none" }}
        onChange={(e) => onLotCameraNativeInputChange(e.target.files)}
      />

      {lotCameraOpen ? (
        <div
          className="ct-lot-camera-dialog ct-lot-camera-dialog-shell"
          role="dialog"
          aria-modal="true"
          aria-label="Snap photos for one lot"
        >
          <div ref={lotCameraScrollRef} className="ct-lot-camera-scroll">
            <div className="ct-card ct-card--padded ct-lot-camera-card">
            <p className="ct-muted ct-lot-camera-intro" style={{ marginTop: 0, fontSize: "0.9rem" }}>
              Tap <strong>Phone camera</strong> for the sharpest shots (recommended on mobile). Use{" "}
              <strong>Snap photo</strong> for the in-app preview, then <strong>Done</strong> to add photos to the
              upload box. Tap the preview to focus; pinch or +/− to zoom.
            </p>
            <label
              className="ct-lot-camera-backup-opt ct-muted"
              style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: "0.5rem", fontSize: "0.82rem" }}
            >
              <input
                type="checkbox"
                checked={cameraSaveBackup}
                onChange={(e) => {
                  const on = e.target.checked;
                  setCameraSaveBackup(on);
                  writeCameraSaveBackupPref(on);
                }}
                style={{ marginTop: 3 }}
              />
              <span>
                After <strong>Done</strong>, offer to save copies to Photos (optional backup while testing)
              </span>
            </label>
            <label
              className="ct-muted ct-lot-camera-sku"
              style={{ display: "block", marginTop: "0.55rem", fontSize: "0.85rem" }}
            >
              SKU for this lot <span style={{ fontWeight: 400 }}>(optional)</span>
              <input
                className="ct-input"
                style={{ width: "100%", marginTop: 6, boxSizing: "border-box" }}
                value={singleLotManualSku}
                onChange={(e) => setSingleLotManualSku(e.target.value)}
                placeholder="e.g. 035 or Lot #042"
                autoComplete="off"
                enterKeyHint="done"
              />
            </label>
            {!lotCameraStream ? (
              <div style={{ margin: "0.75rem 0", textAlign: "center" }}>
                {lotCameraNativePickerOpen ? (
                  <p className="ct-muted" style={{ margin: 0 }}>
                    Phone camera open — return here after each shot.
                  </p>
                ) : (
                  <>
                    <p style={{ margin: "0 0 0.65rem" }}>
                      {lotCameraPreviewRestarting ? "Starting camera…" : "Camera preview is not running."}
                    </p>
                    <button
                      type="button"
                      className="ct-btn ct-btn--primary"
                      disabled={lotCameraPreviewRestarting}
                      onClick={() => void reinitLotCameraStream()}
                    >
                      Start preview
                    </button>
                  </>
                )}
              </div>
            ) : (
              <>
                <div
                  ref={lotCameraZoomWrapRef}
                  className="ct-lot-camera-live"
                  role="button"
                  tabIndex={0}
                  aria-label="Camera preview — tap to focus"
                  onPointerDown={onLotCameraPreviewPointerDown}
                  onPointerUp={onLotCameraPreviewPointerUp}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      const wrap = lotCameraZoomWrapRef.current;
                      if (!wrap) return;
                      const rect = wrap.getBoundingClientRect();
                      void applyLotCameraTapFocus(rect.left + rect.width / 2, rect.top + rect.height / 2);
                    }
                  }}
                >
                  <video
                    key={lotCameraVideoMountKey}
                    ref={lotCameraVideoRef}
                    autoPlay
                    playsInline
                    muted
                    onLoadedData={() => {
                      setLotCameraPreviewReady(true);
                      refreshLotCameraVideoCssRotation();
                      setLotCameraPreviewLayoutTick((t) => t + 1);
                    }}
                    onLoadedMetadata={() => {
                      refreshLotCameraVideoCssRotation();
                      setLotCameraPreviewLayoutTick((t) => t + 1);
                    }}
                    style={{
                      width: "100%",
                      height: "100%",
                      display: "block",
                      objectFit: "cover",
                      transform: (() => {
                        void lotCameraPreviewLayoutTick;
                        const video = lotCameraVideoRef.current;
                        return lotCameraPreviewTransform(
                          video,
                          lotCameraVideoCssRotation,
                          "var(--lot-camera-ui-zoom, 1)"
                        );
                      })(),
                      transformOrigin: "center center",
                      pointerEvents: "none"
                    }}
                  />
                  {lotCameraFocusRing ? (
                    <span
                      key={lotCameraFocusRing.key}
                      className="ct-lot-camera-focus-ring"
                      style={{
                        left: `${lotCameraFocusRing.xPct}%`,
                        top: `${lotCameraFocusRing.yPct}%`
                      }}
                      aria-hidden
                    />
                  ) : null}
                  {lotCameraShutterFlash ? (
                    <span className="ct-lot-camera-shutter-flash" aria-hidden />
                  ) : null}
                  {!lotCameraPreviewReady && lotCameraStream ? (
                    <span className="ct-lot-camera-preview-hint" aria-live="polite">
                      Preview loading…
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost ct-lot-camera-restart"
                    onClick={() => void restartLotCameraPreview()}
                    disabled={!lotCameraStream || lotCameraPreviewRestarting}
                  >
                    {lotCameraPreviewRestarting ? "Restarting…" : "Restart preview"}
                  </button>
                </div>
                <LotCameraZoomControls
                  variant="inline"
                  uiZoom={lotCameraZoom}
                  zoomMax={lotCameraZoomMax}
                  opticalApplied={lotCameraOpticalApplied}
                  opticalMax={lotCameraOpticalMax}
                  onNudge={nudgeLotCameraZoom}
                />
              </>
            )}
            <p className="ct-lot-camera-meta" style={{ margin: "0.65rem 0 0", fontSize: "0.95rem" }}>
              <strong>
                {lotCameraSnaps.length}
                {CTBIDS_MAX_PHOTOS_PER_LOT != null ? ` / ${CTBIDS_MAX_PHOTOS_PER_LOT}` : ""}
              </strong>{" "}
              photo{lotCameraSnaps.length === 1 ? "" : "s"} captured
              {CTBIDS_MAX_PHOTOS_PER_LOT != null && lotCameraSnaps.length >= CTBIDS_MAX_PHOTOS_PER_LOT ? (
                <span className="ct-muted" style={{ display: "block", marginTop: 4, fontSize: "0.82rem" }}>
                  CTBids limit reached — tap <strong>Done</strong> to add these to the upload box, or remove shots with
                  the trash icon.
                </span>
              ) : null}
            </p>
            {lotCameraSnapThumbUrls.length > 0 ? (
              <div className="ct-lot-camera-strip-wrap" style={{ marginTop: "0.65rem", width: "100%" }}>
                <p
                  className="ct-muted"
                  style={{ margin: "0 0 6px", fontSize: "0.78rem", color: "rgba(255,255,255,0.75)" }}
                >
                  Captured (scroll sideways) — tap to preview, pencil to edit
                </p>
                <div ref={lotCameraStripRef} className="ct-lot-camera-strip">
                  {lotCameraSnapThumbUrls.map((url, i) => (
                    <div key={`snap-${i}-${url || "pending"}`} className="ct-lot-camera-strip-item">
                      <button
                        type="button"
                        className="ct-lot-camera-strip-thumb"
                        onClick={() => {
                          if (!lotCameraSnaps[i] && !lotCameraSnapsRef.current[i]) return;
                          setLotCameraViewerIndex(i);
                        }}
                        aria-label={`Preview captured photo ${i + 1}`}
                      >
                        <CaptureStripThumb
                          url={url || null}
                          label={`Captured photo ${i + 1}`}
                        />
                      </button>
                      <div className="ct-lot-camera-strip-item-actions">
                        <button
                          type="button"
                          aria-label={`Edit captured photo ${i + 1}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            openLotCameraEdit(i);
                          }}
                          className="ct-btn ct-btn--ghost ct-lot-camera-strip-edit"
                        >
                          <Pencil size={15} aria-hidden />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete captured photo ${i + 1}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            openLotCameraDeleteConfirm(i);
                          }}
                          className="ct-btn ct-btn--ghost ct-lot-camera-strip-delete"
                        >
                          <Trash2 size={15} aria-hidden />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            </div>
          </div>
          <div className="ct-lot-camera-actions">
            <div className="ct-lot-camera-actions-inner">
              <button type="button" className="ct-btn ct-btn--ghost" onClick={() => tryCancelLotCameraSession()}>
                Cancel
              </button>
              {lotCameraStream ? (
                <LotCameraZoomControls
                  variant="actions"
                  uiZoom={lotCameraZoom}
                  zoomMax={lotCameraZoomMax}
                  opticalApplied={lotCameraOpticalApplied}
                  opticalMax={lotCameraOpticalMax}
                  onNudge={nudgeLotCameraZoom}
                />
              ) : null}
              <div className="ct-lot-camera-actions-primary ct-row" style={{ gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ct-btn ct-btn--primary"
                  title="Use your phone’s built-in camera app (recommended on mobile)"
                  onClick={() => openPhoneCameraForLot()}
                  disabled={
                    CTBIDS_MAX_PHOTOS_PER_LOT != null &&
                    lotCameraSnaps.length >= CTBIDS_MAX_PHOTOS_PER_LOT
                  }
                >
                  Phone camera
                </button>
                <button
                  type="button"
                  className="ct-btn"
                  onClick={() => void snapLotPhoto()}
                  disabled={
                    !lotCameraStream ||
                    !lotCameraPreviewReady ||
                    lotCameraPreviewRestarting ||
                    (CTBIDS_MAX_PHOTOS_PER_LOT != null &&
                      lotCameraSnaps.length >= CTBIDS_MAX_PHOTOS_PER_LOT)
                  }
                >
                  Snap photo
                </button>
                <button
                  type="button"
                  className="ct-btn"
                  onClick={() => void finishLotCameraSession()}
                  disabled={lotCameraFinishing || lotCameraSnaps.length === 0}
                >
                  {lotCameraFinishing ? "Processing…" : "Done"}
                </button>
              </div>
            </div>
          </div>

          {lotCameraRecoverPrompt ? (
            <div
              className="ct-lot-camera-confirm"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="lot-camera-recover-title"
              aria-describedby="lot-camera-recover-desc"
            >
              <div
                className="ct-card ct-card--padded ct-lot-camera-confirm-card"
                onClick={(e) => e.stopPropagation()}
              >
                <p id="lot-camera-recover-title" style={{ marginTop: 0, fontWeight: 600 }}>
                  Recover unsaved photos?
                </p>
                <p id="lot-camera-recover-desc" className="ct-muted" style={{ marginBottom: "0.85rem" }}>
                  {lotCameraRecoverPrompt.files.length} photo
                  {lotCameraRecoverPrompt.files.length === 1 ? "" : "s"} from your last camera session
                  {lotCameraRecoverPrompt.singleLotManualSku
                    ? ` (SKU ${lotCameraRecoverPrompt.singleLotManualSku})`
                    : ""}{" "}
                  can be restored.
                </p>
                <div className="ct-row" style={{ gap: "0.5rem", justifyContent: "flex-end" }}>
                  <button type="button" className="ct-btn ct-btn--ghost" onClick={discardLotCameraRecoverPrompt}>
                    Discard
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--primary"
                    onClick={() => void recoverLotCameraSessionDraft()}
                  >
                    Recover photos
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {lotCameraDeleteConfirmIndex !== null ? (
            <div
              className="ct-lot-camera-confirm"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="lot-camera-delete-title"
              aria-describedby="lot-camera-delete-desc"
              onClick={cancelLotCameraDeleteConfirm}
            >
              <div className="ct-lot-camera-confirm-panel" onClick={(e) => e.stopPropagation()}>
                <p id="lot-camera-delete-title" style={{ margin: "0 0 0.5rem", fontWeight: 600 }}>
                  Delete this photo?
                </p>
                <p id="lot-camera-delete-desc" className="ct-muted" style={{ margin: "0 0 1rem", fontSize: "0.9rem" }}>
                  It is not in the upload box until you tap <strong>Done</strong>.
                </p>
                <div className="ct-row ct-row--gap-lg" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <button type="button" className="ct-btn" onClick={cancelLotCameraDeleteConfirm}>
                    Cancel
                  </button>
                  <button type="button" className="ct-btn ct-btn--danger" onClick={confirmLotCameraDeleteSnap}>
                    Delete
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {lotCameraViewerIndex !== null &&
          lotCameraViewerIndex >= 0 &&
          lotCameraViewerIndex < lotCameraSnaps.length ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Photo preview"
              onClick={() => setLotCameraViewerIndex(null)}
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 10001,
                background: "rgba(0,0,0,0.94)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: "12px",
                paddingBottom: "max(16px, calc(env(safe-area-inset-bottom, 0px) + 64px))",
                boxSizing: "border-box"
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "0.75rem",
                  width: "100%",
                  maxWidth: "min(100vw - 24px, 720px)"
                }}
              >
                <div className="ct-row" style={{ width: "100%", justifyContent: "space-between", alignItems: "center" }}>
                  <span className="ct-muted" style={{ color: "rgba(255,255,255,0.85)", fontSize: "0.9rem" }}>
                    Photo {lotCameraViewerIndex + 1} of {lotCameraSnaps.length}
                  </span>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Close preview"
                    onClick={() => setLotCameraViewerIndex(null)}
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <X size={22} aria-hidden />
                  </button>
                </div>
                <StagingFilePreviewImage
                  file={lotCameraSnaps[lotCameraViewerIndex] ?? lotCameraSnapsRef.current[lotCameraViewerIndex]}
                  alt={`Captured photo ${lotCameraViewerIndex + 1}`}
                  imgStyle={{
                    maxWidth: "100%",
                    maxHeight: "min(72vh, 640px)",
                    width: "auto",
                    height: "auto",
                    objectFit: "contain",
                    borderRadius: 8,
                    border: "1px solid rgba(255,255,255,0.2)"
                  }}
                />
                <div className="ct-row ct-row--gap-lg" style={{ flexWrap: "wrap", justifyContent: "center" }}>
                  {lotCameraSnaps.length > 1 ? (
                    <>
                      <button
                        type="button"
                        className="ct-btn ct-btn--ghost"
                        aria-label="Previous photo"
                        disabled={lotCameraViewerIndex <= 0}
                        onClick={() => setLotCameraViewerIndex((j) => (j !== null && j > 0 ? j - 1 : j))}
                        style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                      >
                        <ChevronLeft size={24} aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="ct-btn ct-btn--ghost"
                        aria-label="Next photo"
                        disabled={lotCameraViewerIndex >= lotCameraSnaps.length - 1}
                        onClick={() =>
                          setLotCameraViewerIndex((j) =>
                            j !== null && j < lotCameraSnaps.length - 1 ? j + 1 : j
                          )
                        }
                        style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                      >
                        <ChevronRight size={24} aria-hidden />
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    onClick={() => {
                      const idx = lotCameraViewerIndex;
                      if (idx !== null) openLotCameraEdit(idx);
                    }}
                    style={{ color: "#fff" }}
                  >
                    <Pencil size={16} aria-hidden style={{ verticalAlign: "middle", marginRight: 6 }} />
                    Edit
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--danger"
                    onClick={() => {
                      const idx = lotCameraViewerIndex;
                      if (idx !== null) openLotCameraDeleteConfirm(idx);
                    }}
                  >
                    Delete this photo
                  </button>
                </div>
                <p className="ct-muted" style={{ margin: 0, fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                  Tap outside the image to close
                </p>
              </div>
            </div>
          ) : null}

          {lotCameraEditIndex !== null &&
          lotCameraEditIndex >= 0 &&
          lotCameraEditIndex < lotCameraSnaps.length ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Edit captured photo"
              onClick={() => closeLotCameraEdit()}
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 10002,
                background: "rgba(0,0,0,0.94)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: "12px",
                paddingBottom: "max(16px, calc(env(safe-area-inset-bottom, 0px) + 64px))",
                boxSizing: "border-box"
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "stretch",
                  gap: "0.75rem",
                  width: "100%",
                  maxWidth: "min(100vw - 24px, 520px)"
                }}
              >
                <div className="ct-row" style={{ width: "100%", justifyContent: "space-between", alignItems: "center" }}>
                  <span className="ct-muted" style={{ color: "rgba(255,255,255,0.9)", fontSize: "0.95rem" }}>
                    Edit photo {lotCameraEditIndex + 1}
                  </span>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Close editor"
                    disabled={lotCameraEditBusy}
                    onClick={() => closeLotCameraEdit()}
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <X size={22} aria-hidden />
                  </button>
                </div>
                <div
                  style={{
                    overflow: "hidden",
                    maxHeight: "min(50dvh, 480px)",
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 8,
                    border: "1px solid rgba(255,255,255,0.2)",
                    background: "#111"
                  }}
                >
                  <div
                    style={{
                      transform: `rotate(${lotCameraEditRotation}deg)`,
                      transformOrigin: "center center"
                    }}
                  >
                    <StagingFilePreviewImage
                      file={lotCameraSnaps[lotCameraEditIndex] ?? lotCameraSnapsRef.current[lotCameraEditIndex]}
                      alt=""
                      imgStyle={{
                        maxWidth: "min(92vw, 480px)",
                        maxHeight: "min(46dvh, 420px)",
                        width: "auto",
                        height: "auto",
                        display: "block",
                        objectFit: "contain",
                        clipPath: `inset(${lotCameraEditTrim}%)`,
                        filter: rasterAdjustCssFilter({
                          brightnessPct: lotCameraEditBrightness,
                          contrastPct: lotCameraEditContrast,
                          saturationPct: lotCameraEditSaturation
                        })
                      }}
                    />
                  </div>
                </div>
                <div className="ct-row" style={{ flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Rotate counter-clockwise"
                    disabled={lotCameraEditBusy}
                    onClick={() => setLotCameraEditRotation((r) => (r + 270) % 360)}
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <RotateCcw size={22} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Rotate clockwise"
                    disabled={lotCameraEditBusy}
                    onClick={() => setLotCameraEditRotation((r) => (r + 90) % 360)}
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <RotateCw size={22} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    disabled={lotCameraEditBusy}
                    onClick={() => {
                      setLotCameraEditRotation(0);
                      setLotCameraEditTrim(0);
                      setLotCameraEditBrightness(100);
                      setLotCameraEditContrast(100);
                      setLotCameraEditSaturation(100);
                    }}
                    style={{ color: "#fff" }}
                  >
                    Reset
                  </button>
                </div>
                <label className="ct-muted" style={{ fontSize: "0.85rem", color: "rgba(255,255,255,0.85)" }}>
                  Trim edges (uniform %)
                  <input
                    type="range"
                    min={0}
                    max={35}
                    step={1}
                    value={lotCameraEditTrim}
                    disabled={lotCameraEditBusy}
                    onChange={(e) => setLotCameraEditTrim(Number(e.target.value))}
                    style={{ width: "100%", marginTop: 8, display: "block" }}
                  />
                  <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>{lotCameraEditTrim}%</span>
                </label>
                <div
                  className="ct-muted"
                  style={{
                    fontSize: "0.85rem",
                    color: "rgba(255,255,255,0.85)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.5rem"
                  }}
                >
                  <label>
                    Brightness (100% = unchanged)
                    <input
                      type="range"
                      min={50}
                      max={150}
                      step={1}
                      value={lotCameraEditBrightness}
                      disabled={lotCameraEditBusy}
                      onChange={(e) => setLotCameraEditBrightness(Number(e.target.value))}
                      style={{ width: "100%", marginTop: 6, display: "block" }}
                    />
                    <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                      {lotCameraEditBrightness}%
                    </span>
                  </label>
                  <label>
                    Contrast
                    <input
                      type="range"
                      min={50}
                      max={150}
                      step={1}
                      value={lotCameraEditContrast}
                      disabled={lotCameraEditBusy}
                      onChange={(e) => setLotCameraEditContrast(Number(e.target.value))}
                      style={{ width: "100%", marginTop: 6, display: "block" }}
                    />
                    <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                      {lotCameraEditContrast}%
                    </span>
                  </label>
                  <label>
                    Saturation (0% = grayscale)
                    <input
                      type="range"
                      min={0}
                      max={150}
                      step={1}
                      value={lotCameraEditSaturation}
                      disabled={lotCameraEditBusy}
                      onChange={(e) => setLotCameraEditSaturation(Number(e.target.value))}
                      style={{ width: "100%", marginTop: 6, display: "block" }}
                    />
                    <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                      {lotCameraEditSaturation}%
                    </span>
                  </label>
                </div>
                <div className="ct-row ct-row--gap-lg" style={{ flexWrap: "wrap", justifyContent: "center" }}>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    disabled={lotCameraEditBusy}
                    onClick={() => closeLotCameraEdit()}
                    style={{ color: "#fff" }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--primary"
                    disabled={lotCameraEditBusy}
                    onClick={() => void applyLotCameraEdit()}
                  >
                    {lotCameraEditBusy ? "Applying…" : "Apply"}
                  </button>
                </div>
                <p className="ct-muted" style={{ margin: 0, fontSize: "0.76rem", color: "rgba(255,255,255,0.6)" }}>
                  Apply saves a new JPEG (trim, rotate, brightness, contrast, color). Tap outside to cancel.
                </p>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {folderPick &&
      stagingViewerIndex !== null &&
      stagingViewerIndex >= 0 &&
      stagingViewerIndex < folderPick.thumbUrls.length ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Staged photo preview"
          onClick={() => !uploading && setStagingViewerIndex(null)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10003,
            background: "rgba(0,0,0,0.94)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "12px",
            paddingBottom: "max(16px, calc(env(safe-area-inset-bottom, 0px) + 64px))",
            boxSizing: "border-box"
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "0.75rem",
              width: "100%",
              maxWidth: "min(100vw - 24px, 720px)"
            }}
          >
            <div className="ct-row" style={{ width: "100%", justifyContent: "space-between", alignItems: "center" }}>
              <span className="ct-muted" style={{ color: "rgba(255,255,255,0.85)", fontSize: "0.9rem" }}>
                Staged photo {stagingViewerIndex + 1} of {folderPick.thumbUrls.length}
              </span>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                aria-label="Close preview"
                disabled={uploading}
                onClick={() => setStagingViewerIndex(null)}
                style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
              >
                <X size={22} aria-hidden />
              </button>
            </div>
            <StagingFilePreviewImage
              file={folderPick.imageFiles[stagingViewerIndex]}
              alt={`Staged photo ${stagingViewerIndex + 1}`}
              imgStyle={{
                maxWidth: "100%",
                maxHeight: "min(72vh, 640px)",
                width: "auto",
                height: "auto",
                objectFit: "contain",
                borderRadius: 8,
                border: "1px solid rgba(255,255,255,0.2)"
              }}
            />
            <div className="ct-row ct-row--gap-lg" style={{ flexWrap: "wrap", justifyContent: "center" }}>
              {folderPick.thumbUrls.length > 1 ? (
                <>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Previous staged photo"
                    disabled={uploading || stagingViewerIndex <= 0}
                    onClick={() => setStagingViewerIndex((j) => (j !== null && j > 0 ? j - 1 : j))}
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <ChevronLeft size={24} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="ct-btn ct-btn--ghost"
                    aria-label="Next staged photo"
                    disabled={uploading || stagingViewerIndex >= folderPick.thumbUrls.length - 1}
                    onClick={() =>
                      setStagingViewerIndex((j) =>
                        j !== null && j < folderPick.thumbUrls.length - 1 ? j + 1 : j
                      )
                    }
                    style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
                  >
                    <ChevronRight size={24} aria-hidden />
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                disabled={uploading}
                onClick={() => {
                  const idx = stagingViewerIndex;
                  if (idx !== null) openStagingEdit(idx);
                }}
                style={{ color: "#fff" }}
              >
                <Pencil size={16} aria-hidden style={{ verticalAlign: "middle", marginRight: 6 }} />
                Edit
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--danger"
                disabled={uploading}
                onClick={() => {
                  const idx = stagingViewerIndex;
                  if (idx !== null) tryRemoveStagingImage(idx);
                }}
              >
                Delete this photo
              </button>
            </div>
            <p className="ct-muted" style={{ margin: 0, fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
              Tap outside the image to close
            </p>
          </div>
        </div>
      ) : null}

      {folderPick &&
      stagingEditIndex !== null &&
      stagingEditIndex >= 0 &&
      stagingEditIndex < folderPick.thumbUrls.length ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Edit staged photo"
          onClick={() => closeStagingEdit()}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10004,
            background: "rgba(0,0,0,0.94)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "12px",
            paddingBottom: "max(16px, calc(env(safe-area-inset-bottom, 0px) + 64px))",
            boxSizing: "border-box"
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "stretch",
              gap: "0.75rem",
              width: "100%",
              maxWidth: "min(100vw - 24px, 520px)"
            }}
          >
            <div className="ct-row" style={{ width: "100%", justifyContent: "space-between", alignItems: "center" }}>
              <span className="ct-muted" style={{ color: "rgba(255,255,255,0.9)", fontSize: "0.95rem" }}>
                Edit staged photo {stagingEditIndex + 1}
              </span>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                aria-label="Close editor"
                disabled={stagingEditBusy}
                onClick={() => closeStagingEdit()}
                style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
              >
                <X size={22} aria-hidden />
              </button>
            </div>
            <div
              style={{
                overflow: "hidden",
                maxHeight: "min(50dvh, 480px)",
                width: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 8,
                border: "1px solid rgba(255,255,255,0.2)",
                background: "#111"
              }}
            >
              <div
                style={{
                  transform: `rotate(${stagingEditRotation}deg)`,
                  transformOrigin: "center center"
                }}
              >
                <StagingFilePreviewImage
                  file={folderPick.imageFiles[stagingEditIndex]}
                  alt=""
                  imgStyle={{
                    maxWidth: "min(92vw, 480px)",
                    maxHeight: "min(46dvh, 420px)",
                    width: "auto",
                    height: "auto",
                    display: "block",
                    objectFit: "contain",
                    clipPath: `inset(${stagingEditTrim}%)`,
                    filter: rasterAdjustCssFilter({
                      brightnessPct: stagingEditBrightness,
                      contrastPct: stagingEditContrast,
                      saturationPct: stagingEditSaturation
                    })
                  }}
                />
              </div>
            </div>
            <div className="ct-row" style={{ flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                aria-label="Rotate counter-clockwise"
                disabled={stagingEditBusy}
                onClick={() => setStagingEditRotation((r) => (r + 270) % 360)}
                style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
              >
                <RotateCcw size={22} aria-hidden />
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                aria-label="Rotate clockwise"
                disabled={stagingEditBusy}
                onClick={() => setStagingEditRotation((r) => (r + 90) % 360)}
                style={{ color: "#fff", minWidth: 44, minHeight: 44 }}
              >
                <RotateCw size={22} aria-hidden />
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                disabled={stagingEditBusy}
                onClick={() => {
                  setStagingEditRotation(0);
                  setStagingEditTrim(0);
                  setStagingEditBrightness(100);
                  setStagingEditContrast(100);
                  setStagingEditSaturation(100);
                }}
                style={{ color: "#fff" }}
              >
                Reset
              </button>
            </div>
            <label className="ct-muted" style={{ fontSize: "0.85rem", color: "rgba(255,255,255,0.85)" }}>
              Trim edges (uniform %)
              <input
                type="range"
                min={0}
                max={35}
                step={1}
                value={stagingEditTrim}
                disabled={stagingEditBusy}
                onChange={(e) => setStagingEditTrim(Number(e.target.value))}
                style={{ width: "100%", marginTop: 8, display: "block" }}
              />
              <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>{stagingEditTrim}%</span>
            </label>
            <div
              className="ct-muted"
              style={{
                fontSize: "0.85rem",
                color: "rgba(255,255,255,0.85)",
                display: "flex",
                flexDirection: "column",
                gap: "0.5rem"
              }}
            >
              <label>
                Brightness (100% = unchanged)
                <input
                  type="range"
                  min={50}
                  max={150}
                  step={1}
                  value={stagingEditBrightness}
                  disabled={stagingEditBusy}
                  onChange={(e) => setStagingEditBrightness(Number(e.target.value))}
                  style={{ width: "100%", marginTop: 6, display: "block" }}
                />
                <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                  {stagingEditBrightness}%
                </span>
              </label>
              <label>
                Contrast
                <input
                  type="range"
                  min={50}
                  max={150}
                  step={1}
                  value={stagingEditContrast}
                  disabled={stagingEditBusy}
                  onChange={(e) => setStagingEditContrast(Number(e.target.value))}
                  style={{ width: "100%", marginTop: 6, display: "block" }}
                />
                <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                  {stagingEditContrast}%
                </span>
              </label>
              <label>
                Saturation (0% = grayscale)
                <input
                  type="range"
                  min={0}
                  max={150}
                  step={1}
                  value={stagingEditSaturation}
                  disabled={stagingEditBusy}
                  onChange={(e) => setStagingEditSaturation(Number(e.target.value))}
                  style={{ width: "100%", marginTop: 6, display: "block" }}
                />
                <span style={{ fontSize: "0.78rem", color: "rgba(255,255,255,0.65)" }}>
                  {stagingEditSaturation}%
                </span>
              </label>
            </div>
            <div className="ct-row ct-row--gap-lg" style={{ flexWrap: "wrap", justifyContent: "center" }}>
              <button
                type="button"
                className="ct-btn ct-btn--ghost"
                disabled={stagingEditBusy}
                onClick={() => closeStagingEdit()}
                style={{ color: "#fff" }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ct-btn ct-btn--primary"
                disabled={stagingEditBusy}
                onClick={() => void applyStagingEdit()}
              >
                {stagingEditBusy ? "Applying…" : "Apply"}
              </button>
            </div>
            <p className="ct-muted" style={{ margin: 0, fontSize: "0.76rem", color: "rgba(255,255,255,0.6)" }}>
              Apply replaces this file in the upload list (including tone). Tap outside to cancel.
            </p>
          </div>
        </div>
      ) : null}

      {showDashboardScrollJumpNav ? (
        <div
          role="navigation"
          aria-label="Jump scroll"
          style={{
            position: "fixed",
            right: "max(12px, env(safe-area-inset-right, 0px))",
            bottom: "max(16px, env(safe-area-inset-bottom, 0px))",
            zIndex: 9990,
            display: "flex",
            flexDirection: "column",
            gap: 6
          }}
        >
          <button
            type="button"
            className="ct-btn"
            title="Top of page"
            aria-label="Scroll to top of page"
            onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
            style={{
              minWidth: 48,
              minHeight: 48,
              padding: 0,
              borderRadius: "50%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow: "0 2px 10px rgba(0,0,0,0.18)"
            }}
          >
            <ChevronUp size={22} strokeWidth={2.25} aria-hidden />
          </button>
          <button
            type="button"
            className="ct-btn"
            title="Bottom of page"
            aria-label="Scroll to bottom of page"
            onClick={() =>
              window.scrollTo({
                top: document.documentElement.scrollHeight,
                behavior: "smooth"
              })
            }
            style={{
              minWidth: 48,
              minHeight: 48,
              padding: 0,
              borderRadius: "50%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow: "0 2px 10px rgba(0,0,0,0.18)"
            }}
          >
            <ChevronDown size={22} strokeWidth={2.25} aria-hidden />
          </button>
        </div>
      ) : null}
      </div>
      {facebookLotIds && token ? (
        <FacebookPagePostModal
          token={token}
          lotIds={facebookLotIds}
          source="selection"
          onClose={() => setFacebookLotIds(null)}
        />
      ) : null}
    </AppShell>
  );
}

