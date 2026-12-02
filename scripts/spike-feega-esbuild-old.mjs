// Spike (NET): esbuild-wasm from Vite 4 (0.18) and Vite 5 (0.19) transforms in-VM.
//
//   run:  node scripts/spike-feega-esbuild-old.mjs

import { bootSpikeKernel, writeProject, npmInstall } from "./lib/spike-harness.mjs";

const VERSIONS = ["0.18.20", "0.19.12"];
const h = await bootSpikeKernel({ npm: true });
let failed = 0;

for (const [i, version] of VERSIONS.entries()) {
  const dir = "/p" + i;
  writeProject(h.kernel, dir, {
    "package.json": JSON.stringify({ name: "p" + i, version: "1.0.0", dependencies: { esbuild: version } }),
    "t.cjs": "require('esbuild').transform('let x = 1', {}).then((r) => console.log('OUT', r.code.trim()), (e) => console.log('ERR', e.stack || e));",
  });
  const inst = await npmInstall(h, { dir, extraArgs: ["--ignore-scripts"] });
  const run = await h.kernel.start("node", [dir + "/t.cjs"], { cwd: dir, capture: true });
  const good = inst.code === 0 && /OUT let x = 1;/.test(run.stdout || "");
  console.log((good ? "  ✓ " : "  ✗ ") + `esbuild ${version} transforms`);
  if (!good) {
    failed++;
    console.log(String(run.stdout).slice(0, 800), String(run.stderr || "").slice(0, 800));
  }
}

console.log(failed ? "\nfeega esbuild old: FAILED" : "\nfeega esbuild old: OK");
process.exit(failed ? 1 : 0);
