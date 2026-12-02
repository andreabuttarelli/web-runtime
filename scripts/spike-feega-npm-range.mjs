// Spike (NET): a project pinned to rollup 3 installs. @rollup/wasm-node only
// starts at 4.0.0-12, so serving it alone as `rollup` left `rollup@^3.27.1` with
// no matching version (ETARGET).
//
//   run:  node scripts/spike-feega-npm-range.mjs

import { bootSpikeKernel, writeProject, npmInstall } from "./lib/spike-harness.mjs";

const h = await bootSpikeKernel({ npm: true });
writeProject(h.kernel, "/p", {
  "package.json": JSON.stringify({ name: "p", version: "1.0.0", devDependencies: { rollup: "^3.27.1" } }),
});
const r = await npmInstall(h, { dir: "/p", extraArgs: ["--ignore-scripts"] });
const good = r.code === 0;
console.log((good ? "  ✓ " : "  ✗ ") + "npm install rollup@^3.27.1 resolves");
if (!good) console.log(String(r.stderr || "").slice(-1500));
console.log(good ? "\nfeega npm range: OK" : "\nfeega npm range: FAILED");
process.exit(good ? 0 : 1);
