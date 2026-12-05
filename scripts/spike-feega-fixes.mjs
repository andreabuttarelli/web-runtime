// Spike (OFFLINE): fixes Feega needed in the runtime, one guest case each.
//
//   run:  node scripts/spike-feega-fixes.mjs

import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";
import { mergeLockstepPackument } from "../packages/runtime/toolchain-shims.js";
import { maybePatchEsbuildInProcess } from "../packages/runtime/esbuild-inproc-patch.js";
import fsHost from "node:fs";
import path from "node:path";

process.env.VV_STRICT_FETCH = "1";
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
  "receiveMessageOnPort after Atomics.wait returns what the worker posted (synckit)": String.raw`
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const sab = new SharedArrayBuffer(8);
const int = new Int32Array(sab);
const { port1, port2 } = new MessageChannel();
const code = "const { workerData } = require('worker_threads'); const int = new Int32Array(workerData.sab); workerData.port.postMessage({ id: 1, result: 'formatted' }); Atomics.store(int, 0, 1); Atomics.notify(int, 0);";
const w = new Worker(code, { eval: true, workerData: { sab, port: port2 }, transferList: [port2] });
Atomics.wait(int, 0, 0, 8000);
const got = receiveMessageOnPort(port1);
console.log('SYNC ' + (got && got.message && got.message.result === 'formatted'));
w.terminate();
`,
  "a message handed out synchronously is not delivered again, and the next one still is": String.raw`
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const sab = new SharedArrayBuffer(8);
const int = new Int32Array(sab);
const { port1, port2 } = new MessageChannel();
const code = "const { workerData } = require('worker_threads'); const int = new Int32Array(workerData.sab); workerData.port.postMessage({ n: 1 }); workerData.port.postMessage({ n: 2 }); Atomics.store(int, 0, 1); Atomics.notify(int, 0);";
const w = new Worker(code, { eval: true, workerData: { sab, port: port2 }, transferList: [port2] });
Atomics.wait(int, 0, 0, 8000);
const first = receiveMessageOnPort(port1);
const seen = [];
port1.on('message', (m) => seen.push(m.n));
setTimeout(() => {
  console.log('FIRST ' + (first && first.message.n === 1));
  console.log('NODUP ' + (seen.length === 1 && seen[0] === 2));
  w.terminate();
  port1.close();
}, 1500);
`,
  "a message that is not plain JSON is not handed out synchronously and still arrives asynchronously": String.raw`
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const sab = new SharedArrayBuffer(8);
const int = new Int32Array(sab);
const { port1, port2 } = new MessageChannel();
const code = "const { workerData } = require('worker_threads'); const int = new Int32Array(workerData.sab); workerData.port.postMessage({ when: new Date(0) }); Atomics.store(int, 0, 1); Atomics.notify(int, 0);";
const w = new Worker(code, { eval: true, workerData: { sab, port: port2 }, transferList: [port2] });
Atomics.wait(int, 0, 0, 8000);
const sync = receiveMessageOnPort(port1);
const seen = [];
port1.on('message', (m) => seen.push(m));
setTimeout(() => {
  console.log('NOSYNC ' + (sync === undefined));
  console.log('ASYNC ' + (seen.length === 1 && seen[0].when instanceof Date));
  w.terminate();
  port1.close();
}, 1500);
`,
  "import() waits for a module with top-level await to finish (astro-compress)": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/tla.mjs', 'const dep = await new Promise((r) => setTimeout(() => r({ make: () => 42 }), 50)); export default dep.make;');
fs.writeFileSync('/t/outer.mjs', 'export const value = (await import("./tla.mjs")).default();');
(async () => {
  const direct = await import('/t/tla.mjs');
  console.log('DIRECT ' + (typeof direct.default === 'function'));
  const nested = await import('/t/outer.mjs');
  console.log('NESTED ' + (nested.value === 42));
})();
`,
  "a static import of a module with top-level await sees its default export (adapter-auto in a Vite 8 config)": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/adapter.mjs', 'const make = await new Promise((r) => setTimeout(() => r(() => ({ name: "auto" })), 50)); export default () => make();');
fs.writeFileSync('/t/config.mjs', 'import adapter from "./adapter.mjs"; export const name = adapter().name;');
fs.writeFileSync('/t/chain.mjs', 'import { name } from "./config.mjs"; export const seen = name;');
fs.writeFileSync('/t/adapter2.mjs', 'const v = await new Promise((r) => setTimeout(() => r("two"), 20)); export default () => ({ name: v });');
fs.writeFileSync('/t/two.mjs', 'import a from "./adapter.mjs"; import b from "./adapter2.mjs"; export const both = a().name + b().name;');
(async () => {
  const direct = await import('/t/config.mjs');
  console.log('STATIC ' + (direct.name === 'auto'));
  const chained = await import('/t/chain.mjs');
  console.log('CHAIN ' + (chained.seen === 'auto'));
  const two = await import('/t/two.mjs');
  console.log('TWO ' + (two.both === 'autotwo'));
})().catch((e) => console.log('ERR ' + e.message));
`,
  "worker_threads has markAsUncloneable (undici 7)": String.raw`
const wt = require('worker_threads');
const o = {};
console.log('UNCLONEABLE ' + (typeof wt.markAsUncloneable === 'function' && wt.markAsUncloneable(o) === undefined));
`,
  "a re-export read through an import cycle is live (cssnano 9)": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/lib.mjs', 'export function isInvalid() { return "ok"; }');
fs.writeFileSync('/t/merge.mjs', 'import { isInvalid } from "./idx.mjs"; export const run = () => isInvalid();');
fs.writeFileSync('/t/idx.mjs', 'import { run } from "./merge.mjs"; export { isInvalid } from "./lib.mjs"; export const go = () => run();');
(async () => {
  let value;
  try { value = (await import('/t/idx.mjs')).go(); } catch (e) { console.log('ERR ' + e.message); }
  console.log('LIVE ' + (value === 'ok'));
})();
`,
  "an imported name exported with export { } (cssnano 9)": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/b.mjs', 'export function isInvalid() { return "ok"; } export const other = 1;');
fs.writeFileSync('/t/a.mjs', 'import { isInvalid } from "./b.mjs";\nimport other from "./b.mjs";\nexport {\n  isInvalid,\n  other,\n};');
(async () => {
  let value;
  try { value = (await import('/t/a.mjs')).isInvalid(); } catch (e) { console.log('ERR ' + e.message); }
  console.log('REEXPORT ' + (value === 'ok'));
})();
`,
  "named exports survive next to export { x as 'module.exports' } (cssnano 9)": String.raw`
const fs = require('fs');
fs.writeFileSync('/t/plug.mjs', 'function creator() { return 1; }\ncreator.postcss = true;\nfunction named() { return "ok"; }\nexport { creator as default, creator as "module.exports", named };');
fs.writeFileSync('/t/user.mjs', 'import { named } from "./plug.mjs";\nexport const result = named();');
(async () => {
  const viaRequire = require('/t/plug.mjs');
  console.log('REQUIRE ' + (typeof viaRequire === 'function' && viaRequire.postcss === true));
  let value;
  try { value = (await import('/t/user.mjs')).result; } catch (e) { console.log('ERR ' + e.message); }
  console.log('NAMED ' + (value === 'ok'));
})();
`,
  "fetch called as a method of another object still reaches the host fetch (astro fonts)": String.raw`
const holder = { fetch: globalThis.fetch };
holder.fetch('http://example.invalid/font.woff2').then(
  () => console.log('FETCHTHIS true'),
  (e) => console.log('FETCHTHIS ' + !/Illegal invocation/.test(String(e && (e.cause?.message ?? e.message)))),
);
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
