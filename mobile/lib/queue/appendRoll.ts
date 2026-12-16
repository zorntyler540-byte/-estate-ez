/** Alert copy after choosing camera-roll photos for a lot that is already on the website. */

export function appendRollMessage(opts: {
  label: string;
  added: number;
  skipped: number;
  overCap: number;
  truncated: number;
  stopped: string | null;
}): { title: string; body: string } {
  const label = opts.label.trim() || "this lot";
  if (opts.stopped && opts.added === 0) {
    return { title: "Could not add photos", body: opts.stopped };
  }
  if (opts.added === 0 && opts.overCap > 0 && opts.skipped === 0) {
    return {
      title: "Lot is full",
      body: `${label} already has 40 photos, the most a listing can hold, so nothing new was added.`
    };
  }
  if (opts.added === 0) {
    return {
      title: "No photos added",
      body: "Those photos could not be opened on this phone. They are still in the camera roll."
    };
  }
  const parts = [
    `${opts.added} photo${opts.added === 1 ? "" : "s"} will be added to ${label}. They stay on this phone (Queue tab) until the website has them.`
  ];
  if (opts.skipped) {
    parts.push(
      `${opts.skipped} could not be opened and ${opts.skipped === 1 ? "was" : "were"} left in the camera roll.`
    );
  }
  if (opts.overCap) {
    parts.push(`${opts.overCap} ${opts.overCap === 1 ? "was" : "were"} left out so the lot stays at 40 photos.`);
  }
  if (opts.truncated) {
    parts.push(
      opts.truncated === 1
        ? "1 was past the picker limit and was not included."
        : `${opts.truncated} were past the picker limit and were not included.`
    );
  }
  if (opts.stopped) parts.push(opts.stopped);
  return { title: "Queued for upload", body: parts.join(" ") };
}
