// Spike (OFFLINE): fixes Feega needed in the runtime, one guest case each.
//
//   run:  node scripts/spike-feega-fixes.mjs

import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";
import { mergeLockstepPackument } from "../packages/runtime/toolchain-shims.js";
import { maybePatchEsbuildInProcess } from "../packages/runtime/esbuild-inproc-patch.js";
import fsHost from "node:fs";
import path from "node:path";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const CASES = {
  "wasi fd_readdir fills the buffer and cookies walk every entry": String.raw`
const fs = require('fs');
const { WASI } = require('wasi');
fs.mkdirSync('/t/many');
const names = [];
for (let i = 0; i < 40; i++) { const n = 'file-' + i + '.txt'; names.push(n); fs.writeFileSync('/t/many/' + n, 'x'); }
const wasi = new WASI({ version: 'preview1', preopens: { '/many': '/t/many' } });
const memory = new WebAssembly.Memory({ initial: 1 });
wasi.initialize({ exports: { memory } });
const view = new DataView(memory.buffer);
const bytes = new Uint8Array(memory.buffer);
const BUF = 1024, BUFLEN = 50, RESULT = 4096;
const dirFd = 3;
const first = wasi.wasiImport.fd_readdir(dirFd, BUF, BUFLEN, 0n, RESULT);
const used = view.getUint32(RESULT, true);
console.log('FILLED ' + (first === 0 && used === BUFLEN));
const seen = [];
let cookie = 0n;
for (let guard = 0; guard < 500; guard++) {
  const err = wasi.wasiImport.fd_readdir(dirFd, BUF, BUFLEN, cookie, RESULT);
  if (err !== 0) break;
  const got = view.getUint32(RESULT, true);
  let off = 0;
  let advanced = false;
  while (off + 24 <= got) {
    const next = view.getBigUint64(BUF + off, true);
    const len = view.getUint32(BUF + off + 16, true);
    if (off + 24 + len > got) break;
    seen.push(new TextDecoder().decode(bytes.subarray(BUF + off + 24, BUF + off + 24 + len)));
    cookie = next;
    off += 24 + len;
    advanced = true;
  }
  if (!advanced) break;
}
console.log('WALKED ' + (seen.length === names.length && names.every((n) => seen.includes(n))));
`,
  "performance.now patched to call process.hrtime does not recurse": String.raw`
const original = performance.now.bind(performance);
performance.now = () => Number(process.hrtime.bigint()) / 1e6;
let value;
try { value = process.hrtime.bigint(); } catch (e) { console.log('ERR ' + e.message); }
console.log('NORECURSE ' + (typeof value === 'bigint'));
performance.now = original;
`,
  "dynamic import takes a URL object, require rejects a non-string like Node": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/dep.mjs', 'export const answer = 42;');
const { pathToFileURL } = require('url');
(async () => {
  let viaUrl;
  try { viaUrl = (await import(pathToFileURL('/t/dep.mjs'))).answer; } catch (e) { console.log('ERR ' + e.message); }
  console.log('URLIMPORT ' + (viaUrl === 42));
  let code;
  try { require(123); } catch (e) { code = e.code; if (e.code !== 'ERR_INVALID_ARG_TYPE') console.log('ERR ' + e.message); }
  console.log('REQUIRETYPE ' + (code === 'ERR_INVALID_ARG_TYPE'));
})();
`,
  "a global crypto replaced by a randomFillSync shim before node:crypto loads does not recurse (esbuild-wasm 0.18)": String.raw`
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: { getRandomValues(bytes) { return require('crypto').randomFillSync(bytes); } },
});
const bytes = new Uint8Array(16);
let error = null;
try { globalThis.crypto.getRandomValues(bytes); } catch (e) { error = e; }
if (error) console.log('ERR ' + error.message);
console.log('RANDOM ' + (!error && bytes.some((b) => b !== 0)));
`,
  "import() of a data: URL module": String.raw`
(async () => {
  const src = 'import os from "node:os"; export const x = 42; export default "d"; export const sep = typeof os.EOL;';
  const b64 = 'data:text/javascript;base64,' + Buffer.from(src).toString('base64');
  const plain = 'data:text/javascript,' + encodeURIComponent('export const y = 7;');
  try {
    const a = await import(b64);
    console.log('BASE64 ' + (a.x === 42 && a.default === 'd' && a.sep === 'string'));
    const b = await import(plain);
    console.log('PLAIN ' + (b.y === 7));
    const again = await import(b64);
    console.log('CACHED ' + (again === a));
  } catch (e) { console.log('ERR ' + e.message); console.log('FAILED false'); }
})();
`,
};

{
  const source = {
    name: "rollup",
    "dist-tags": { latest: "4.2.0" },
    versions: {
      "3.30.0": { name: "rollup", version: "3.30.0", dist: { tarball: "src/3.30.0.tgz" } },
      "4.1.0": { name: "rollup", version: "4.1.0", dist: { tarball: "src/4.1.0.tgz" } },
      "4.2.0": { name: "rollup", version: "4.2.0", dist: { tarball: "src/4.2.0.tgz" } },
    },
  };
  const target = {
    name: "@rollup/wasm-node",
    "dist-tags": { latest: "4.2.0" },
    versions: {
      "4.1.0": { name: "@rollup/wasm-node", version: "4.1.0", dist: { tarball: "wasm/4.1.0.tgz" } },
      "4.2.0": { name: "@rollup/wasm-node", version: "4.2.0", dist: { tarball: "wasm/4.2.0.tgz" } },
    },
  };
  const merged = mergeLockstepPackument(source, target, "rollup");
  ok(merged.versions["3.30.0"]?.dist.tarball === "src/3.30.0.tgz", "lockstep alias keeps source versions the drop-in never published");
  ok(merged.versions["4.2.0"]?.dist.tarball === "wasm/4.2.0.tgz", "lockstep alias still serves the drop-in where it exists");
  ok(merged.versions["4.2.0"]?.name === "rollup", "lockstep alias presents the source name");
  ok(merged["dist-tags"].latest === "4.2.0", "lockstep alias keeps dist-tags");
}

{
  const block = fsHost.readFileSync(new URL("./fixtures/esbuild-wasm-0.19.12-spawn-block.js", import.meta.url), "utf8");
  const main = "/app/node_modules/esbuild-wasm/lib/main.js";
  const wasmPresent = { existsSync: () => true };
  const patched = maybePatchEsbuildInProcess(block, main, wasmPresent, path);
  ok(patched != null, "esbuild-wasm 0.19.12 (Vite 5's esbuild, braceless ifs) is patched in-process");
  ok(patched != null && patched.includes('--service=${"0.19.12"}'), "0.19.12 version threaded into --service");
}

{
  const block = fsHost.readFileSync(new URL("./fixtures/esbuild-wasm-0.18.20-spawn-block.js", import.meta.url), "utf8");
  const main = "/app/node_modules/esbuild/lib/main.js";
  const patched = maybePatchEsbuildInProcess(block, main, { existsSync: () => true }, path);
  ok(patched != null, "esbuild 0.18.20 (Vite 4's esbuild, no stopService) is patched in-process");
  ok(patched != null && patched.includes('--service=${"0.18.20"}'), "0.18.20 version threaded into --service");
  ok(patched != null && !/\bstopService\b/.test(patched), "no stopService reference where esbuild 0.18 has no such variable");
}

const h = await bootSpikeKernel();
for (const [name, guest] of Object.entries(CASES)) {
  writeProject(h.kernel, "/t", { "guest.js": guest });
  const r = await h.kernel.start("node", ["/t/guest.js"], { cwd: "/t", capture: true });
  const out = r.stdout || "";
  const verdicts = [...out.matchAll(/^([A-Z]+) (true|false)$/gm)];
  const good = verdicts.length > 0 && verdicts.every((m) => m[2] === "true");
  ok(good, name);
  if (!good) console.log(out.slice(0, 1500), (r.stderr || "").slice(0, 1500));
}

console.log(failed === 0 ? "\nfeega fixes: OK" : `\nfeega fixes: ${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
