import { router } from "expo-router";
import { Alert } from "react-native";

import { appendCameraRollToLot, pickCameraRollPhotos } from "./queue/cameraRollImport";
import { appendRollMessage } from "./queue/appendRoll";

export type AddPhotosTarget = {
  lotId: string;
  saleId: string;
  saleName: string | null;
  existingPhotoCount: number;
  sku?: string | null;
  title?: string | null;
};

function captureParams(target: AddPhotosTarget) {
  return {
    pathname: "/capture-session" as const,
    params: {
      appendLotId: target.lotId,
      appendExistingCount: String(target.existingPhotoCount || 0),
      ...(target.saleId ? { appendSaleId: target.saleId } : {}),
      ...(target.sku?.trim() ? { appendSku: target.sku.trim() } : {}),
      ...(target.title?.trim() ? { appendTitle: target.title.trim().slice(0, 80) } : {})
    }
  };
}

function lotLabel(target: AddPhotosTarget): string {
  return target.sku?.trim() || target.title?.trim() || "this lot";
}

/**
 * Lots-tab (and lot page) Add photos: the camera, or photos already on this phone.
 * Camera-roll picks append to the website lot. They do not start a new catalog job.
 */
export function promptAddLotPhotos(
  target: AddPhotosTarget,
  hooks: { requestUpload: () => void; onBusy?: (busy: boolean) => void }
): void {
  if (!target.lotId || !target.saleId) {
    Alert.alert("Choose a sale", "This lot is not on a sale yet.");
    return;
  }
  Alert.alert("Add photos", "Take new photos with the camera, or choose photos already on this phone.", [
    { text: "Cancel", style: "cancel" },
    {
      text: "Take photos",
      onPress: () => router.push(captureParams(target))
    },
    {
      text: "Choose from Photos",
      onPress: () => {
        void addFromCameraRoll(target, hooks);
      }
    }
  ]);
}

async function addFromCameraRoll(
  target: AddPhotosTarget,
  hooks: { requestUpload: () => void; onBusy?: (busy: boolean) => void }
): Promise<void> {
  let picked: Awaited<ReturnType<typeof pickCameraRollPhotos>>;
  try {
    picked = await pickCameraRollPhotos();
  } catch (e) {
    Alert.alert("Could not open Photos", e instanceof Error ? e.message : "Try again.");
    return;
  }
  if (!picked?.picks.length) return;
  hooks.onBusy?.(true);
  try {
    const outcome = await appendCameraRollToLot({
      saleId: target.saleId,
      saleName: target.saleName,
      lotId: target.lotId,
      label: target.sku?.trim() || target.title?.trim() || null,
      existingPhotoCount: target.existingPhotoCount || 0,
      picks: picked.picks
    });
    if (outcome.added) hooks.requestUpload();
    const note = appendRollMessage({
      label: lotLabel(target),
      added: outcome.added,
      skipped: outcome.skipped,
      overCap: outcome.overCap,
      truncated: picked.truncated,
      stopped: outcome.stopped
    });
    Alert.alert(note.title, note.body);
  } catch (e) {
    Alert.alert("Could not add photos", e instanceof Error ? e.message : "Try again.");
  } finally {
    hooks.onBusy?.(false);
  }
}
