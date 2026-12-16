import { appendRollMessage } from "./appendRoll";

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(msg);
}

{
  const full = appendRollMessage({
    label: "LV101",
    added: 0,
    skipped: 0,
    overCap: 4,
    truncated: 0,
    stopped: null
  });
  assert(full.title === "Lot is full", "full title");
  assert(full.body.includes("LV101") && full.body.includes("40"), "full names the lot");
}

{
  const ok = appendRollMessage({
    label: "LV101",
    added: 2,
    skipped: 1,
    overCap: 3,
    truncated: 1,
    stopped: null
  });
  assert(ok.title === "Queued for upload", "queued title");
  assert(ok.body.includes("2 photos") && ok.body.includes("LV101"), "queued count");
  assert(ok.body.includes("1 could not be opened"), "skipped");
  assert(ok.body.includes("3 were left out"), "over cap");
  assert(ok.body.includes("1 was past the picker"), "truncated");
}

{
  const one = appendRollMessage({
    label: "",
    added: 1,
    skipped: 0,
    overCap: 0,
    truncated: 0,
    stopped: null
  });
  assert(one.body.startsWith("1 photo will be added to this lot"), "singular and blank label");
}

{
  const disk = appendRollMessage({
    label: "LV101",
    added: 0,
    skipped: 0,
    overCap: 0,
    truncated: 0,
    stopped: "This phone is out of space."
  });
  assert(disk.title === "Could not add photos" && disk.body === "This phone is out of space.", "disk before any copy");
}

console.log("appendRoll selftest ok");
