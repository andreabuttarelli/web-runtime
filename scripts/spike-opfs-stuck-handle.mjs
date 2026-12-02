// Spike (OFFLINE, Wasm-free): boot does not wait forever on an OPFS file whose
// sync access handle never arrives.
//
// A closed page's worker can keep a handle on a file for a while. Restore opened
// files one after another and awaited each handle with no limit, so one that never
// settled held the kernel at "booting" until Vivari.boot()'s 60 s timeout. A handle
// that does not arrive within a bound now costs that one file, not the boot.
//
//   run:  node scripts/spike-opfs-stuck-handle.mjs

import { createOpfsPersistence } from "../packages/kernel-host/opfs-persistence.js";
import { fakeOpfs, fakeLocks, fakeVfs, bytes, text } from "./lib/fake-opfs.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const STUCK_FILE_COST_LIMIT_MS = 15000;
const originalNavigator = globalThis.navigator;
const setOrigin = (storage) =>
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { storage, locks: fakeLocks() },
  });

try {
  console.log("== a file whose handle never settles does not stall restore ==");
  const sharedStorage = fakeOpfs();
  setOrigin(sharedStorage);
  const first = fakeVfs();
  const writer = await createOpfsPersistence({ access: first });
  await writer.restore();
  for (const name of ["a.txt", "stuck.txt", "z.txt"]) {
    first.writeFile("/app/" + name, bytes(name));
    writer.onWrite("/app/" + name);
  }
  await writer.flush();

  const reopened = fakeOpfs({ hangOn: (name) => name.includes("stuck") });
  for (const name of ["a.txt", "z.txt", "stuck.txt"]) {
    const raw = sharedStorage.readRaw("vv-vfs", "files", "app", name);
    if (raw) reopened.writeRaw(raw, "vv-vfs", "files", "app", name);
  }
  reopened.writeRaw(sharedStorage.readRaw("vv-vfs", "manifest.json"), "vv-vfs", "manifest.json");
  setOrigin(reopened);

  const second = fakeVfs();
  const reader = await createOpfsPersistence({ access: second });
  const started = Date.now();
  const restore = reader.restore();
  const outcome = await Promise.race([
    restore.then(() => "done"),
    new Promise((r) => setTimeout(() => r("stalled"), STUCK_FILE_COST_LIMIT_MS)),
  ]);
  ok(outcome === "done", `restore finishes (${Date.now() - started}ms), not stalled on the stuck file`);
  ok(second.read("/app/a.txt") && text(second.read("/app/a.txt").bytes) === "a.txt", "the file before the stuck one is restored");
  ok(second.read("/app/z.txt") && text(second.read("/app/z.txt").bytes) === "z.txt", "the file after the stuck one is restored");
} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log("\nRESULT: " + (failed ? `FAIL (${failed})` : "PASS: a stuck OPFS handle costs one file, not the boot"));
process.exit(failed ? 1 : 0);
