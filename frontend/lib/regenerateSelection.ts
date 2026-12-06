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
