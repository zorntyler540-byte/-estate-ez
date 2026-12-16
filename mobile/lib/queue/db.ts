import * as SQLite from "expo-sqlite";
import * as FileSystem from "expo-file-system/legacy";

import { isVideoDraftRow, splitDraftMedia } from "@/lib/mediaKind";
import type { ListingChannel, LotDraft, LotDraftStatus, LotPhotoRow } from "@/lib/types";
import { newLocalId } from "@/lib/uuid";
import { nextAttemptAt, type RetryKind } from "./retryPolicy";
import { draftIdFromPreparedEntry, planUploadNames, preparedDirName } from "./uploadNames";

const DB_NAME = "ct_capture.db";

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS lot_drafts (
          id TEXT PRIMARY KEY NOT NULL,
          sale_id TEXT NOT NULL,
          manual_sku TEXT,
          status TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS lot_photos (
          id TEXT PRIMARY KEY NOT NULL,
          draft_id TEXT NOT NULL,
          file_uri TEXT NOT NULL,
          sort_order INTEGER NOT NULL,
          FOREIGN KEY (draft_id) REFERENCES lot_drafts(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_lot_photos_draft ON lot_photos(draft_id);
        CREATE TABLE IF NOT EXISTS app_kv (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const cols = await db.getAllAsync<{ name: string }>("PRAGMA table_info(lot_drafts)");
      if (!cols.some((c) => c.name === "sale_name")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN sale_name TEXT");
      }
      if (!cols.some((c) => c.name === "listing_channel")) {
        await db.execAsync(
          "ALTER TABLE lot_drafts ADD COLUMN listing_channel TEXT NOT NULL DEFAULT 'ctseller'"
        );
      }
      if (!cols.some((c) => c.name === "server_job_id")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN server_job_id TEXT");
      }
      if (!cols.some((c) => c.name === "server_lot_id")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN server_lot_id TEXT");
      }
      if (!cols.some((c) => c.name === "archived_at")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN archived_at INTEGER");
      }
      if (!cols.some((c) => c.name === "archived_photo_count")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN archived_photo_count INTEGER");
      }
      if (!cols.some((c) => c.name === "archived_video_count")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN archived_video_count INTEGER");
      }
      if (!cols.some((c) => c.name === "attempts")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
      }
      if (!cols.some((c) => c.name === "next_attempt_at")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN next_attempt_at INTEGER");
      }
      if (!cols.some((c) => c.name === "error_kind")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN error_kind TEXT");
      }
      if (!cols.some((c) => c.name === "append_lot_id")) {
        // Non-null = Add photos session for a lot already on the website (not a new catalog job).
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN append_lot_id TEXT");
      }
      if (!cols.some((c) => c.name === "append_label")) {
        await db.execAsync("ALTER TABLE lot_drafts ADD COLUMN append_label TEXT");
      }
      if (!cols.some((c) => c.name === "server_lot_verified")) {
        // Older builds also wrote server_lot_id from SKU guesses. Those stay untrusted (0)
        // until Sync maps this exact draft id again.
        await db.execAsync(
          "ALTER TABLE lot_drafts ADD COLUMN server_lot_verified INTEGER NOT NULL DEFAULT 0"
        );
      }
      const photoCols = await db.getAllAsync<{ name: string }>("PRAGMA table_info(lot_photos)");
      if (!photoCols.some((c) => c.name === "media_kind")) {
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'image'");
      }
      if (!photoCols.some((c) => c.name === "uploaded")) {
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN uploaded INTEGER NOT NULL DEFAULT 0");
      }
      if (!photoCols.some((c) => c.name === "captured_at")) {
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN captured_at INTEGER");
      }
      if (!photoCols.some((c) => c.name === "upload_blocked")) {
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN upload_blocked TEXT");
      }
      if (!photoCols.some((c) => c.name === "upload_name")) {
        // Multipart name, assigned once (see uploadNames.ts) so retries resend the same name.
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN upload_name TEXT");
      }
      if (!photoCols.some((c) => c.name === "process_ratio")) {
        // Non-null = raw camera JPEG still waiting for orientation/crop (see captureProcessing).
        await db.execAsync("ALTER TABLE lot_photos ADD COLUMN process_ratio TEXT");
      }
      return db;
    })();
  }
  return dbPromise;
}

function rowToDraft(row: Record<string, unknown>, photoCount: number, videoCount = 0): LotDraft {
  const channelRaw = row.listing_channel != null ? String(row.listing_channel) : "ctseller";
  const listing_channel: ListingChannel = channelRaw === "facebook" ? "facebook" : "ctseller";
  return {
    id: String(row.id),
    sale_id: String(row.sale_id),
    sale_name: row.sale_name != null ? String(row.sale_name) : null,
    manual_sku: row.manual_sku != null ? String(row.manual_sku) : null,
    listing_channel,
    status: row.status as LotDraftStatus,
    error_message: row.error_message != null ? String(row.error_message) : null,
    server_job_id: row.server_job_id != null ? String(row.server_job_id) : null,
    server_lot_id:
      row.server_lot_id != null && Number(row.server_lot_verified || 0) === 1
        ? String(row.server_lot_id)
        : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    photo_count: photoCount,
    video_count: videoCount,
    archived_at: row.archived_at != null ? Number(row.archived_at) : null,
    attempts: Number(row.attempts || 0),
    next_attempt_at: row.next_attempt_at != null ? Number(row.next_attempt_at) : null,
    error_kind: row.error_kind === "permanent" || row.error_kind === "transient" ? row.error_kind : null,
    append_lot_id: row.append_lot_id != null ? String(row.append_lot_id) : null,
    append_label: row.append_label != null ? String(row.append_label) : null
  };
}

const VIDEO_ROW_SQL = `(
  lot_photos.media_kind = 'video'
  OR lower(lot_photos.file_uri) LIKE '%.mp4%'
  OR lower(lot_photos.file_uri) LIKE '%.mov%'
  OR lower(lot_photos.file_uri) LIKE '%.m4v%'
  OR lower(lot_photos.file_uri) LIKE '%.webm%'
)`;

export async function createLotDraft(
  saleId: string,
  saleName: string | null,
  manualSku?: string,
  listingChannel: ListingChannel = "ctseller"
): Promise<string> {
  const db = await getDb();
  const id = newLocalId();
  const now = Date.now();
  const channel: ListingChannel = listingChannel === "facebook" ? "facebook" : "ctseller";
  await db.runAsync(
    `INSERT INTO lot_drafts (id, sale_id, sale_name, manual_sku, listing_channel, status, error_message, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'draft', NULL, ?, ?)`,
    [id, saleId, saleName?.trim() || null, manualSku?.trim() || null, channel, now, now]
  );
  return id;
}

/**
 * One lot of a camera-roll import. Starts ``importing`` so the capture screen never resumes it
 * (``findOpenDraft``) and Sync never sends it (``nextRound``) until every photo is copied.
 */
export async function createImportDraft(opts: {
  saleId: string;
  saleName: string | null;
  manualSku?: string | null;
  createdAt: number;
}): Promise<string> {
  const db = await getDb();
  const id = newLocalId();
  await db.runAsync(
    `INSERT INTO lot_drafts (id, sale_id, sale_name, manual_sku, listing_channel, status, error_message, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'ctseller', 'importing', NULL, ?, ?)`,
    [id, opts.saleId, opts.saleName?.trim() || null, opts.manualSku?.trim() || null, opts.createdAt, Date.now()]
  );
  return id;
}

/** Every photo is copied: hand the lot to Sync. False = the draft was deleted meanwhile. */
export async function finishImportDraft(draftId: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.runAsync(
    "UPDATE lot_drafts SET status = 'queued', error_message = NULL, updated_at = ? WHERE id = ? AND status = 'importing'",
    [Date.now(), draftId]
  );
  return Number(result.changes || 0) > 0;
}

/**
 * Import lots left half-copied by an app kill (the photos are still in the camera roll).
 * ``active`` = drafts this process is still copying.
 */
export async function discardStaleImports(active: ReadonlySet<string>): Promise<number> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: string }>("SELECT id FROM lot_drafts WHERE status = 'importing'");
  let removed = 0;
  for (const row of rows) {
    const id = String(row.id);
    if (active.has(id)) continue;
    await deleteLotDraft(id);
    removed += 1;
  }
  return removed;
}

/** Add photos session for a website lot: shots live in SQLite until Sync uploads them. */
export async function createAppendDraft(opts: {
  saleId: string;
  saleName: string | null;
  lotId: string;
  label: string | null;
}): Promise<string> {
  const db = await getDb();
  const id = newLocalId();
  const now = Date.now();
  await db.runAsync(
    `INSERT INTO lot_drafts (id, sale_id, sale_name, manual_sku, listing_channel, status, error_message, created_at, updated_at, append_lot_id, append_label)
     VALUES (?, ?, ?, NULL, 'ctseller', 'draft', NULL, ?, ?, ?, ?)`,
    [id, opts.saleId, opts.saleName?.trim() || null, now, now, opts.lotId, opts.label?.trim() || null]
  );
  return id;
}

/** Unfinished Add photos session for this lot (survives leaving the camera / an app kill). */
export async function findOpenAppendDraft(lotId: string): Promise<LotDraft | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM lot_drafts
     WHERE append_lot_id = ? AND status = 'draft' AND archived_at IS NULL
     ORDER BY updated_at DESC LIMIT 1`,
    [lotId]
  );
  return row ? getLotDraft(String(row.id)) : null;
}

/**
 * Add-photos session that is not mid-upload. New camera-roll shots join this draft so a
 * second tap does not start a parallel upload of the same lot.
 */
export async function findReusableAppendDraft(lotId: string): Promise<LotDraft | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM lot_drafts
     WHERE append_lot_id = ? AND archived_at IS NULL AND status IN ('draft', 'queued', 'failed')
     ORDER BY updated_at DESC LIMIT 1`,
    [lotId]
  );
  return row ? getLotDraft(String(row.id)) : null;
}

/** Still photos on this phone for a website lot that have not reached the server yet. */
export async function countUnsentAppendImages(lotId: string): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c
     FROM lot_photos p
     JOIN lot_drafts d ON d.id = p.draft_id
     WHERE d.append_lot_id = ?
       AND d.archived_at IS NULL
       AND IFNULL(p.media_kind, 'image') != 'video'
       AND IFNULL(p.uploaded, 0) = 0`,
    [lotId]
  );
  return Number(row?.c ?? 0);
}

export async function addPhotoToDraft(
  draftId: string,
  fileUri: string,
  mediaKind: "image" | "video" = "image",
  opts?: { processRatio?: string | null; capturedAt?: number | null }
): Promise<string> {
  const db = await getDb();
  const id = newLocalId();
  // MAX+1, not COUNT: after a delete COUNT reused a live sort_order and scrambled capture order.
  const row = await db.getFirstAsync<{ m: number | null }>(
    "SELECT MAX(sort_order) AS m FROM lot_photos WHERE draft_id = ?",
    [draftId]
  );
  const sortOrder = row?.m == null ? 0 : Number(row.m) + 1;
  const kind = mediaKind === "video" ? "video" : "image";
  await db.runAsync(
    "INSERT INTO lot_photos (id, draft_id, file_uri, sort_order, media_kind, uploaded, captured_at, process_ratio) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
    [
      id,
      draftId,
      fileUri,
      sortOrder,
      kind,
      opts?.capturedAt || capturedAtFromPhotoRow({ file_uri: fileUri, captured_at: 0 }) || Date.now(),
      opts?.processRatio ?? null
    ]
  );
  await db.runAsync("UPDATE lot_drafts SET updated_at = ? WHERE id = ?", [Date.now(), draftId]);
  return id;
}

export async function listPhotosPendingProcess(
  draftId: string
): Promise<{ id: string; file_uri: string; process_ratio: string }[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, unknown>>(
    "SELECT id, file_uri, process_ratio FROM lot_photos WHERE draft_id = ? AND process_ratio IS NOT NULL ORDER BY sort_order ASC",
    [draftId]
  );
  return rows.map((r) => ({
    id: String(r.id),
    file_uri: String(r.file_uri),
    process_ratio: String(r.process_ratio)
  }));
}

export async function isPhotoPendingProcess(photoId: string, fileUri: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM lot_photos WHERE id = ? AND file_uri = ? AND process_ratio IS NOT NULL",
    [photoId, fileUri]
  );
  return Number(row?.c ?? 0) > 0;
}

/**
 * Swap a raw capture for its processed file (``null`` keeps the raw file) and clear the
 * pending flag. Only matches while the row still points at ``rawUri``; false = row gone.
 */
export async function finishPhotoProcessing(
  photoId: string,
  rawUri: string,
  newUri: string | null
): Promise<boolean> {
  const db = await getDb();
  const result = await db.runAsync(
    "UPDATE lot_photos SET file_uri = ?, process_ratio = NULL WHERE id = ? AND file_uri = ?",
    [newUri ?? rawUri, photoId, rawUri]
  );
  return Number(result.changes || 0) > 0;
}

/** Every file a queue row still uses (cache cleanup must never delete these). */
export async function listAllPhotoUris(): Promise<string[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ file_uri: string }>("SELECT file_uri FROM lot_photos");
  return rows.map((r) => String(r.file_uri));
}

export async function listLotDrafts(): Promise<LotDraft[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, unknown>>(
    "SELECT * FROM lot_drafts ORDER BY updated_at DESC"
  );
  const counts = await db.getAllAsync<{ draft_id: string; photos: number; videos: number }>(
    `SELECT draft_id,
            SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 0 ELSE 1 END) AS photos,
            SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 1 ELSE 0 END) AS videos
     FROM lot_photos GROUP BY draft_id`
  );
  const countByDraft = new Map(
    counts.map((r) => [String(r.draft_id), { photos: Number(r.photos), videos: Number(r.videos) }])
  );
  return rows.map((row) => {
    const archivedAt = row.archived_at != null ? Number(row.archived_at) : 0;
    if (archivedAt > 0) {
      return rowToDraft(
        row,
        Number(row.archived_photo_count ?? 0),
        Number(row.archived_video_count ?? 0)
      );
    }
    const c = countByDraft.get(String(row.id));
    return rowToDraft(row, c?.photos ?? 0, c?.videos ?? 0);
  });
}

export async function getLotDraft(draftId: string): Promise<LotDraft | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<Record<string, unknown>>(
    "SELECT * FROM lot_drafts WHERE id = ?",
    [draftId]
  );
  if (!row) return null;
  if (row.archived_at != null && Number(row.archived_at) > 0) {
    return rowToDraft(
      row,
      Number(row.archived_photo_count ?? 0),
      Number(row.archived_video_count ?? 0)
    );
  }
  const pc = await db.getFirstAsync<{ photos: number; videos: number }>(
    `SELECT
       SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 0 ELSE 1 END) AS photos,
       SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 1 ELSE 0 END) AS videos
     FROM lot_photos WHERE draft_id = ?`,
    [draftId]
  );
  return rowToDraft(row, Number(pc?.photos ?? 0), Number(pc?.videos ?? 0));
}

/**
 * Newest unfinished lot for a sale + listing channel.
 * Capture sessions remount after leaving the app; this is how we resume photos
 * that were already saved to SQLite / disk.
 */
export async function findOpenDraft(
  saleId: string,
  listingChannel: ListingChannel = "ctseller"
): Promise<LotDraft | null> {
  const db = await getDb();
  const channel: ListingChannel = listingChannel === "facebook" ? "facebook" : "ctseller";
  const row = await db.getFirstAsync<Record<string, unknown>>(
    `SELECT * FROM lot_drafts
     WHERE sale_id = ? AND listing_channel = ? AND status = 'draft' AND append_lot_id IS NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [saleId, channel]
  );
  if (!row) return null;
  const id = String(row.id);
  const pc = await db.getFirstAsync<{ photos: number; videos: number }>(
    `SELECT
       SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 0 ELSE 1 END) AS photos,
       SUM(CASE WHEN ${VIDEO_ROW_SQL} THEN 1 ELSE 0 END) AS videos
     FROM lot_photos WHERE draft_id = ?`,
    [id]
  );
  return rowToDraft(row, Number(pc?.photos ?? 0), Number(pc?.videos ?? 0));
}

function capturedAtFromPhotoRow(r: Record<string, unknown>): number {
  const col = Number(r.captured_at);
  if (Number.isFinite(col) && col > 0) return col;
  const base =
    String(r.file_uri || "")
      .split("?")[0]
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") || "";
  if (/^\d{12,16}$/.test(base)) {
    const n = Number(base);
    if (n > 1_000_000_000_000 && n < 20_000_000_000_000) return n;
  }
  return 0;
}

export async function listDraftPhotos(draftId: string): Promise<LotPhotoRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, unknown>>(
    "SELECT * FROM lot_photos WHERE draft_id = ? ORDER BY sort_order ASC",
    [draftId]
  );
  return rows.map((r) => ({
    id: String(r.id),
    draft_id: String(r.draft_id),
    file_uri: String(r.file_uri),
    sort_order: Number(r.sort_order),
    media_kind: String(r.media_kind || "image") === "video" ? "video" : "image",
    uploaded: Number(r.uploaded || 0) === 1,
    captured_at: capturedAtFromPhotoRow(r),
    upload_blocked: r.upload_blocked != null ? String(r.upload_blocked) : null,
    upload_name: r.upload_name != null ? String(r.upload_name) : null
  }));
}

/**
 * Give every photo/clip of this draft its permanent upload name (rows that already have one
 * keep it) and return the rows in capture order.
 */
export async function assignUploadNames(draftId: string, appendSession: boolean): Promise<LotPhotoRow[]> {
  const rows = await listDraftPhotos(draftId);
  const names = planUploadNames(
    appendSession ? "append" : "mobile",
    draftId,
    rows.map((r) => ({
      id: r.id,
      kind: isVideoDraftRow(r) ? ("video" as const) : ("image" as const),
      uploadName: r.upload_name,
      fileUri: r.file_uri
    }))
  );
  if (!names.size) return rows;
  const db = await getDb();
  for (const [id, name] of names) {
    await db.runAsync("UPDATE lot_photos SET upload_name = ? WHERE id = ? AND upload_name IS NULL", [name, id]);
  }
  return listDraftPhotos(draftId);
}

/** Failed attempt: remember why, and when an automatic retry may run (transient only). */
export async function recordDraftFailure(
  draftId: string,
  message: string,
  kind: RetryKind
): Promise<void> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ attempts: number }>(
    "SELECT attempts FROM lot_drafts WHERE id = ?",
    [draftId]
  );
  const attempts = Number(row?.attempts || 0) + 1;
  const now = Date.now();
  await db.runAsync(
    `UPDATE lot_drafts
     SET status = 'failed', error_message = ?, error_kind = ?, attempts = ?, next_attempt_at = ?, updated_at = ?
     WHERE id = ?`,
    [message, kind, attempts, kind === "transient" ? nextAttemptAt(attempts, now) : null, now, draftId]
  );
}

/** Success, Retry, or a fresh edit: forget earlier failures. */
export async function clearDraftRetry(draftId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE lot_drafts SET attempts = 0, next_attempt_at = NULL, error_kind = NULL WHERE id = ?",
    [draftId]
  );
}

/** Staff tapped Retry (or Add photos reopened the lot): queue it again with a clean slate. */
export async function requeueDraft(draftId: string, status: "queued" | "draft" = "queued"): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE lot_drafts
     SET status = ?, error_message = NULL, error_kind = NULL, attempts = 0, next_attempt_at = NULL, updated_at = ?
     WHERE id = ?`,
    [status, Date.now(), draftId]
  );
}

/**
 * The website refused this clip for good (too large, forbidden, lot gone). Keep the file on
 * the phone, but stop re-sending it on every Sync / follow-up check.
 */
export async function markDraftMediaBlocked(
  draftId: string,
  photoId: string,
  reason: string
): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE lot_photos SET upload_blocked = ? WHERE draft_id = ? AND id = ?", [
    reason.trim() || "Website refused this file",
    draftId,
    photoId
  ]);
}

/** Refusal reasons for clips the website will not take, keyed by draft id. */
export async function listBlockedClipReasons(): Promise<Map<string, string[]>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ draft_id: string; upload_blocked: string }>(
    `SELECT draft_id, upload_blocked FROM lot_photos
     WHERE upload_blocked IS NOT NULL AND uploaded = 0
     ORDER BY sort_order ASC`
  );
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(String(r.draft_id)) ?? [];
    list.push(String(r.upload_blocked));
    out.set(String(r.draft_id), list);
  }
  return out;
}

/**
 * Delete refused clips from the phone so the lot can move to Phone archive. Only touches rows
 * the website already refused for good — sent photos and pending clips are left alone.
 */
export async function removeBlockedClips(draftId: string): Promise<number> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: string; file_uri: string }>(
    "SELECT id, file_uri FROM lot_photos WHERE draft_id = ? AND upload_blocked IS NOT NULL AND uploaded = 0",
    [draftId]
  );
  for (const row of rows) {
    await db.runAsync("DELETE FROM lot_photos WHERE id = ?", [row.id]);
    try {
      await FileSystem.deleteAsync(row.file_uri, { idempotent: true });
    } catch {
      /* file may already be gone */
    }
  }
  if (rows.length) {
    await db.runAsync("UPDATE lot_drafts SET updated_at = ? WHERE id = ?", [Date.now(), draftId]);
  }
  return rows.length;
}

export async function markDraftMediaUploaded(draftId: string, photoId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE lot_photos SET uploaded = 1 WHERE draft_id = ? AND id = ?", [
    draftId,
    photoId
  ]);
}

export async function setDraftStatus(
  draftId: string,
  status: LotDraftStatus,
  errorMessage?: string | null
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE lot_drafts SET status = ?, error_message = ?, updated_at = ? WHERE id = ?",
    [status, errorMessage ?? null, Date.now(), draftId]
  );
}

/** Remember the server ``receiving`` job so a killed Sync can resume it (send only missing photos). */
export async function setDraftServerJobId(draftId: string, serverJobId: string | null): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE lot_drafts SET server_job_id = ?, updated_at = ? WHERE id = ?", [
    serverJobId,
    Date.now(),
    draftId
  ]);
}

/** Remember the catalog lot so Queue can add forgotten photos without a new Sync job. */
/**
 * Remember the lot this phone's own job became. Only pass ids the server mapped to this exact
 * draft (``cataloged-mobile-drafts`` / ``/mobile/drafts/status``) — never a SKU match.
 */
export async function setDraftServerLotId(draftId: string, serverLotId: string | null): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE lot_drafts SET server_lot_id = ?, server_lot_verified = ?, updated_at = ? WHERE id = ?",
    [serverLotId, serverLotId ? 1 : 0, Date.now(), draftId]
  );
}

export async function updateDraftManualSku(draftId: string, manualSku: string): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE lot_drafts SET manual_sku = ?, updated_at = ? WHERE id = ?", [
    manualSku.trim() || null,
    Date.now(),
    draftId
  ]);
}

/** Fill missing ``sale_name`` on local drafts from the server sale list. */
export async function backfillDraftSaleNames(nameById: Map<string, string>): Promise<void> {
  if (!nameById.size) return;
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: string; sale_id: string; sale_name: string | null }>(
    "SELECT id, sale_id, sale_name FROM lot_drafts WHERE sale_name IS NULL OR TRIM(sale_name) = ''"
  );
  const now = Date.now();
  for (const row of rows) {
    const name = nameById.get(row.sale_id)?.trim();
    if (!name) continue;
    await db.runAsync("UPDATE lot_drafts SET sale_name = ?, updated_at = ? WHERE id = ?", [
      name,
      now,
      row.id
    ]);
  }
}

export async function deletePhotoFromDraft(draftId: string, fileUri: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM lot_photos WHERE draft_id = ? AND file_uri = ?",
    [draftId, fileUri]
  );
  if (!row) return false;
  await db.runAsync("DELETE FROM lot_photos WHERE id = ?", [row.id]);
  await db.runAsync("UPDATE lot_drafts SET updated_at = ? WHERE id = ?", [Date.now(), draftId]);
  return true;
}

export async function deletePhotoById(draftId: string, photoId: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM lot_photos WHERE draft_id = ? AND id = ?",
    [draftId, photoId]
  );
  if (!row) return false;
  await db.runAsync("DELETE FROM lot_photos WHERE id = ?", [row.id]);
  await db.runAsync("UPDATE lot_drafts SET updated_at = ? WHERE id = ?", [Date.now(), draftId]);
  return true;
}

/**
 * Confirmed cataloged: delete local files, keep a thin row for Add photos.
 * Do not call until the website has the lot (see ``shouldArchiveCatalogedDraft``).
 */
export async function archiveCatalogedDraft(draftId: string): Promise<void> {
  const existing = await getLotDraft(draftId);
  if (existing?.archived_at) return;
  const photos = await listDraftPhotos(draftId);
  const pendingVideos = photos.filter((p) => isVideoDraftRow(p) && !p.uploaded);
  const toRemove = photos.filter((p) => !(isVideoDraftRow(p) && !p.uploaded));
  const { images, videos } = splitDraftMedia(photos);
  const count = images.length || existing?.photo_count || 0;
  const videoCount = videos.length || existing?.video_count || 0;
  for (const photo of toRemove) {
    try {
      await FileSystem.deleteAsync(photo.file_uri, { idempotent: true });
    } catch {
      /* file may already be gone */
    }
  }
  await deletePreparedDir(draftId);
  const db = await getDb();
  for (const photo of toRemove) {
    await db.runAsync("DELETE FROM lot_photos WHERE id = ?", [photo.id]);
  }
  if (pendingVideos.length) {
    // Keep clips until they reach the website. Do not mark archived.
    await db.runAsync(
      `UPDATE lot_drafts SET error_message = NULL, server_job_id = NULL, updated_at = ? WHERE id = ?`,
      [Date.now(), draftId]
    );
    return;
  }
  await db.runAsync("DELETE FROM lot_photos WHERE draft_id = ?", [draftId]);
  await db.runAsync(
    `UPDATE lot_drafts
     SET archived_at = ?, archived_photo_count = ?, archived_video_count = ?, error_message = NULL, server_job_id = NULL, updated_at = ?
     WHERE id = ?`,
    [Date.now(), count, videoCount, Date.now(), draftId]
  );
}

export async function archiveCatalogedDraftIfReady(draftId: string): Promise<boolean> {
  const existing = await getLotDraft(draftId);
  if (existing?.archived_at) return true;
  if (existing && existing.status !== "uploaded") {
    await setDraftStatus(draftId, "uploaded", null);
  }
  await archiveCatalogedDraft(draftId);
  const after = await getLotDraft(draftId);
  return Boolean(after?.archived_at);
}

export async function draftHasPendingLocalVideos(draftId: string): Promise<boolean> {
  const photos = await listDraftPhotos(draftId);
  return photos.some((p) => isVideoDraftRow(p) && !p.uploaded);
}

/** Drop archived phone rows. Website listings stay. */
export async function deleteArchivedDrafts(): Promise<number> {
  const drafts = await listLotDrafts();
  const archived = drafts.filter((d) => d.archived_at);
  for (const draft of archived) {
    await deleteLotDraft(draft.id);
  }
  return archived.length;
}

function preparedDirUri(draftId: string): string | null {
  const doc = FileSystem.documentDirectory;
  return doc ? `${doc}${preparedDirName(draftId)}` : null;
}

/** Folder for this draft's upload-ready JPEGs (see ``prepareCachedUploadJpeg``). */
export function preparedUploadUri(draftId: string, uploadName: string): string | null {
  const dir = preparedDirUri(draftId);
  return dir ? `${dir}${uploadName}` : null;
}

async function deletePreparedDir(draftId: string): Promise<void> {
  const dir = preparedDirUri(draftId);
  if (!dir) return;
  await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => undefined);
}

/** Remove upload-ready JPEG folders whose lot is gone or already archived. */
export async function sweepPreparedDirs(): Promise<number> {
  const doc = FileSystem.documentDirectory;
  if (!doc) return 0;
  let entries: string[] = [];
  try {
    entries = await FileSystem.readDirectoryAsync(`${doc}lot-prepared/`);
  } catch {
    return 0;
  }
  const db = await getDb();
  const live = new Set(
    (
      await db.getAllAsync<{ id: string }>("SELECT id FROM lot_drafts WHERE archived_at IS NULL")
    ).map((r) => String(r.id))
  );
  let removed = 0;
  for (const entry of entries) {
    const id = draftIdFromPreparedEntry(entry);
    if (!id || live.has(id)) continue;
    await deletePreparedDir(id);
    removed += 1;
  }
  return removed;
}

export async function deleteLotDraft(draftId: string): Promise<void> {
  await deletePreparedDir(draftId);
  const photos = await listDraftPhotos(draftId);
  for (const photo of photos) {
    try {
      await FileSystem.deleteAsync(photo.file_uri, { idempotent: true });
    } catch {
      /* file may already be gone */
    }
  }
  const db = await getDb();
  await db.runAsync("DELETE FROM lot_photos WHERE draft_id = ?", [draftId]);
  await db.runAsync("DELETE FROM lot_drafts WHERE id = ?", [draftId]);
}

/** Queue tab badge: lots still on this phone that are not on the website yet. */
export async function countQueueBadge(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM lot_drafts
     WHERE archived_at IS NULL
       AND status IN ('draft', 'queued', 'uploading', 'failed')
       AND EXISTS (SELECT 1 FROM lot_photos WHERE lot_photos.draft_id = lot_drafts.id)`
  );
  return Number(row?.c ?? 0);
}

export async function countPendingDrafts(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM lot_drafts WHERE status IN ('draft', 'queued', 'failed')"
  );
  return Number(row?.c ?? 0);
}

export async function countPhotoJobsPending(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM lot_drafts WHERE status IN ('queued', 'failed', 'uploading')`
  );
  return Number(row?.c ?? 0);
}

export async function countUploadPending(): Promise<number> {
  const db = await getDb();
  // Include "uploading" so Sync Now / foreground sync recover lots stuck after an app kill.
  // Also include leftover "uploaded" notices (timeout / still-cataloging copy) so Phase 0
  // can clear fake errors even when nothing is queued.
  // Unsent local videos must keep Sync alive after photos already look uploaded —
  // catalog usually finishes after Sync's batched status check, and clips attach then.
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM lot_drafts
     WHERE archived_at IS NULL
       AND (
         status IN ('queued', 'failed', 'uploading')
         OR (status = 'uploaded' AND (error_message IS NOT NULL OR server_job_id IS NOT NULL))
         OR EXISTS (
           SELECT 1 FROM lot_photos
           WHERE lot_photos.draft_id = lot_drafts.id
             AND lot_photos.uploaded = 0
             AND lot_photos.upload_blocked IS NULL
             AND ${VIDEO_ROW_SQL}
         )
       )`
  );
  return Number(row?.c ?? 0);
}

/** Lots that still need photos sent — leftover uploaded notices are not uploads. */
export async function countLotsNeedingPhotoUpload(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM lot_drafts
     WHERE archived_at IS NULL AND status IN ('queued', 'failed', 'uploading')
       AND NOT (status = 'failed' AND error_kind = 'permanent')`
  );
  return Number(row?.c ?? 0);
}

export type FollowUpDraftRow = {
  id: string;
  sale_id: string;
  status: string;
  server_job_id: string | null;
  /** Verified lot id only (see ``setDraftServerLotId``). */
  server_lot_id: string | null;
  has_pending_clip: boolean;
};

/**
 * Sent lots with a leftover "Cataloging…" notice, or with clips still waiting for their lot.
 * These drive the bounded follow-up check. Drafts still being shot and clips the website
 * refused for good are not included.
 */
export async function listFollowUpDrafts(): Promise<FollowUpDraftRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, unknown>>(
    `SELECT lot_drafts.id, lot_drafts.sale_id, lot_drafts.status, lot_drafts.server_job_id,
            lot_drafts.server_lot_id, lot_drafts.server_lot_verified,
            EXISTS (
              SELECT 1 FROM lot_photos
              WHERE lot_photos.draft_id = lot_drafts.id
                AND lot_photos.uploaded = 0
                AND lot_photos.upload_blocked IS NULL
                AND ${VIDEO_ROW_SQL}
            ) AS has_pending_clip
     FROM lot_drafts
     WHERE archived_at IS NULL
       AND (
         (status = 'uploaded' AND (error_message IS NOT NULL OR server_job_id IS NOT NULL))
         OR (
           status = 'uploaded'
           AND EXISTS (
             SELECT 1 FROM lot_photos
             WHERE lot_photos.draft_id = lot_drafts.id
               AND lot_photos.uploaded = 0
               AND lot_photos.upload_blocked IS NULL
               AND ${VIDEO_ROW_SQL}
           )
         )
       )`
  );
  return rows.map((r) => ({
    id: String(r.id),
    sale_id: String(r.sale_id),
    status: String(r.status),
    server_job_id: r.server_job_id != null ? String(r.server_job_id) : null,
    server_lot_id:
      r.server_lot_id != null && Number(r.server_lot_verified || 0) === 1 ? String(r.server_lot_id) : null,
    has_pending_clip: Number(r.has_pending_clip || 0) === 1
  }));
}

/** Leftover Sent / cataloging rows plus anything still waiting to upload. */
export async function countLotsNeedingWebsiteCheck(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM lot_drafts
     WHERE archived_at IS NULL AND status IN ('queued', 'failed', 'uploading', 'uploaded')`
  );
  return Number(row?.c ?? 0);
}

/** Small phone-only settings / caches (not secrets — those live in SecureStore). */
export async function getAppValue(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM app_kv WHERE key = ?", [key]);
  return row?.value ?? null;
}

export async function setAppValue(key: string, value: string | null): Promise<void> {
  const db = await getDb();
  if (value == null) {
    await db.runAsync("DELETE FROM app_kv WHERE key = ?", [key]);
    return;
  }
  await db.runAsync(
    `INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, Date.now()]
  );
}
