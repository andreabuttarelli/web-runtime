import fs from "node:fs";
import path from "node:path";
import { createAliasedFetcher } from "./lib/aliased-fetcher.mjs";
import { bootSpikeKernel, writeProject, npmInstall, waitListen, httpGet } from "./lib/spike-harness.mjs";

const SRC = process.env.SRC;
const CMD = (process.env.CMD ?? "node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173").split(" ");
const PORT = Number(process.env.PORT ?? 5173);
const EXTRA = (process.env.INSTALL_ARGS ?? "--legacy-peer-deps --ignore-scripts").split(" ");
const SKIP = new Set(["node_modules", ".git", "package-lock.json"]);

function read(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) read(full, base, out);
    else out[path.relative(base, full)] = fs.readFileSync(full);
  }
  return out;
}

const FAIL_HOSTS = (process.env.FAIL_HOSTS ?? "").split(",").filter(Boolean);
const base = createAliasedFetcher();
const fetcher = async (url, init) => {
  if (FAIL_HOSTS.some((host) => String(url).includes(host))) throw new TypeError("Failed to fetch");
  return base(url, init);
};
const h = await bootSpikeKernel({ npm: true, fetcher });
writeProject(h.kernel, "/app", read(SRC));
const inst = await npmInstall(h, { dir: "/app", extraArgs: EXTRA });
console.log("install", inst.code);
const t0 = Date.now();
if (process.env.RUN_ONLY) {
  const r = await Promise.race([h.kernel.start("node", CMD, { cwd: "/app", capture: true }), new Promise((res) => setTimeout(() => res({ stdout: "TIMEOUT", stderr: "" }), 90000))]);
  console.log("RUN", Date.now() - t0, "ms", r.code, String(r.stdout).slice(0, 1500), String(r.stderr || "").slice(0, 1500));
  process.exit(0);
}
try {
  const bound = await waitListen(h, { dir: "/app", port: PORT, argv: CMD });
  console.log("listening", bound ? "yes" : "no", Date.now() - t0, "ms");
  await new Promise((r) => setTimeout(r, Number(process.env.SETTLE_MS ?? 0)));
  for (const u of (process.env.URLPATH ?? "/").split(",")) {
    const t = Date.now();
    const r = await Promise.race([httpGet(h.kernel, PORT, u), new Promise((res) => setTimeout(() => res({ status: "TIMEOUT" }), 60000))]);
    console.log("GET", u, r.status, Date.now() - t, "ms", String(r.body ?? "").slice(0, 120).replace(/\n/g, " "));
  }
} catch (e) {
  console.log("ERR", String(e).slice(0, 600));
}
console.log(String(h.out ?? "").slice(-1500));
process.exit(0);
