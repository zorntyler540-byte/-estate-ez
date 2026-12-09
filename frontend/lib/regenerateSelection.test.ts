import assert from "node:assert/strict";
import test from "node:test";

import {
  aiRegenProgressText,
  retainExistingLotSelection,
  selectedLotsForRegenerate,
  toggleVisibleLotSelection
} from "./regenerateSelection.ts";

const page = [
  { id: "a", photo_count: 3 },
  { id: "b", photo_count: 0 },
  { id: "c", photo_count: 2 }
];

test("an empty selection does not regenerate the page", () => {
  const none = selectedLotsForRegenerate(page, new Set());
  assert.equal(none.run.length, 0);
  assert.equal(none.skippedNoPhotos.length, 0);
});

test("only checked lots with photos are regenerated", () => {
  const one = selectedLotsForRegenerate(page, new Set(["c"]));
  assert.deepEqual(
    one.run.map((lot) => lot.id),
    ["c"]
  );
  assert.equal(one.skippedNoPhotos.length, 0);

  const mixed = selectedLotsForRegenerate(page, new Set(["a", "b"]));
  assert.deepEqual(
    mixed.run.map((lot) => lot.id),
    ["a"]
  );
  assert.deepEqual(
    mixed.skippedNoPhotos.map((lot) => lot.id),
    ["b"]
  );
});

test("a checked id that is not on the list is ignored", () => {
  const hidden = selectedLotsForRegenerate(page, new Set(["missing"]));
  assert.equal(hidden.run.length, 0);
});

test("posted lots stay checked, and lots that left the sale do not", () => {
  const kept = retainExistingLotSelection(new Set(["posted", "gone", "plain"]), ["posted", "plain"]);
  assert.deepEqual([...kept].sort(), ["plain", "posted"]);
});

test("the header checkbox selects every visible lot that has photos", () => {
  const selected = toggleVisibleLotSelection(page, new Set(["posted-elsewhere"]), true);
  assert.deepEqual([...selected].sort(), ["a", "c", "posted-elsewhere"]);
  const cleared = toggleVisibleLotSelection(page, selected, false);
  assert.deepEqual([...cleared], ["posted-elsewhere"]);
});

test("the regenerate banner stays up while lots are still running", () => {
  assert.match(
    aiRegenProgressText({ total: 4, started: 4, finished: 1, phase: "running", message: "" }),
    /4 lots.*1 finished, 3 still running/
  );
  assert.equal(
    aiRegenProgressText({
      total: 4,
      started: 4,
      finished: 4,
      phase: "done",
      message: "AI finished on 4 lots."
    }),
    "AI finished on 4 lots."
  );
});
