/** A lot the dashboard can offer to Regenerate AI. */
export type RegeneratableLot = {
  id: string;
  photo_count: number;
};

export type RegenerateSelection<T extends RegeneratableLot> = {
  /** Checked lots that have photos. Only these may be sent. */
  run: T[];
  /** Checked lots with no photos. They are not sent. */
  skippedNoPhotos: T[];
};

/**
 * Lots to regenerate from the dashboard checkboxes.
 * An empty selection returns nothing — never the rest of the list.
 */
export function selectedLotsForRegenerate<T extends RegeneratableLot>(
  visibleLots: readonly T[],
  selectedIds: ReadonlySet<string>
): RegenerateSelection<T> {
  const run: T[] = [];
  const skippedNoPhotos: T[] = [];
  if (selectedIds.size < 1) return { run, skippedNoPhotos };
  for (const lot of visibleLots) {
    if (!selectedIds.has(lot.id)) continue;
    if ((lot.photo_count || 0) > 0) run.push(lot);
    else skippedNoPhotos.push(lot);
  }
  return { run, skippedNoPhotos };
}

/** A row checkbox can be checked when the lot has photos, posted or not. */
export function lotCanBeChecked(lot: RegeneratableLot): boolean {
  return (lot.photo_count || 0) > 0;
}

/**
 * Keep every checked id that is still on the sale.
 * Posted lots and lots missing a SKU stay checked. Ids that left the sale drop off.
 */
export function retainExistingLotSelection(
  selectedIds: ReadonlySet<string>,
  lotIds: readonly string[]
): Set<string> {
  if (selectedIds.size < 1) return new Set();
  const alive = new Set(lotIds);
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (alive.has(id)) next.add(id);
  }
  return next;
}

/** Check or uncheck every visible lot that has photos. Other checked ids stay. */
export function toggleVisibleLotSelection(
  visibleLots: readonly RegeneratableLot[],
  selectedIds: ReadonlySet<string>,
  checked: boolean
): Set<string> {
  const next = new Set(selectedIds);
  for (const lot of visibleLots) {
    if (!lotCanBeChecked(lot)) continue;
    if (checked) next.add(lot.id);
    else next.delete(lot.id);
  }
  return next;
}

export type AiRegenProgress = {
  total: number;
  started: number;
  finished: number;
  phase: "running" | "done";
  message: string;
};

/** Status line shown on the dashboard for the whole regenerate run. */
export function aiRegenProgressText(progress: AiRegenProgress): string {
  if (progress.phase === "done") return progress.message;
  if (progress.started < progress.total) {
    return `Starting AI for ${progress.total} lot${progress.total === 1 ? "" : "s"}. ${progress.started} started.`;
  }
  const running = Math.max(0, progress.started - progress.finished);
  return `Regenerating AI for ${progress.total} lot${progress.total === 1 ? "" : "s"}. ${progress.finished} finished, ${running} still running. Each row updates when that lot is done.`;
}
