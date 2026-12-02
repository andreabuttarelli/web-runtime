# Fixes carried by this fork

Base: Vivari 1.3.10 (`fcebdc0`). Each fix has a red-then-green case in
`scripts/spike-feega-fixes.mjs` (run: `node scripts/run-spikes.mjs --offline feega-fixes`,
needs the Wasm VFS built for Node). Written to be sent upstream as separate PRs.

## 1. WASI `fd_readdir` fills the buffer

`packages/runtime/node/lib/wasi.js`. The loop stopped at the first entry that did not
fit, so `bufused < buf_len` even with entries left. Per WASI, `bufused < buf_len` means
end of directory: Rust's `read_dir` stopped early. Seen with Tailwind 4's oxide scanner
(`@tailwindcss/oxide-wasm32-wasi`), which saw a partial tree and generated no CSS. The
last entry that does not fit is now truncated to the buffer, as the spec says, and the
cookie of the previous entry resumes the walk.

Test: 40 files, 50-byte buffer. The first call must use all 50 bytes; walking with
`d_next` cookies must return every name.

## 2. `process.hrtime` / `performance.now` recursion

`packages/runtime/builtins/process.js`. `nowNs()` called `performance.now()` live, and
some code replaces `performance.now` with a function built on `process.hrtime`: infinite
recursion (`Maximum call stack size exceeded at nowNs`), which killed Vite 5 dev servers
(bradtraversy/react-crash-2024). `nowNs()` now holds the native `performance.now`
captured when the process builtin is created.

Test: replace `performance.now` with `() => Number(process.hrtime.bigint()) / 1e6`, call
`process.hrtime.bigint()`.

## 3. `require` / `import()` with a non-string request

`packages/runtime/module.js`. `request.startsWith is not a function` when the request
was a `URL` object (`import(pathToFileURL(x))`, as vite-plugin-eslint2 does). `URL`
objects are accepted as their `href`; any other non-string throws Node's
`ERR_INVALID_ARG_TYPE` TypeError.

## 4. `import("data:text/javascript;...")`

`packages/runtime/module.js`. Data URLs (base64 and percent-encoded) load as ES modules,
cached by URL. Used by the inlang / Paraglide plugins.

## 5. `rollup@^3` did not resolve (`ETARGET`)

`packages/runtime/toolchain-shims.js` (`mergeLockstepPackument`), both fetchers
(`packages/core/src/workers/fetcher-worker.ts`, `scripts/lib/aliased-fetcher.mjs`).
`rollup` is served as `@rollup/wasm-node`, which has no version before 4.0.0-12, so any
range below 4 matched nothing. The aliased packument is now merged with the source's:
versions the drop-in never published (pure-JS rollup 3) come from the source verbatim.

Tests: pure merge in `spike-feega-fixes.mjs`; real `npm install rollup@^3.27.1` in the
VM in `scripts/spike-feega-npm-range.mjs` (network tier).

## 6. In-process esbuild patch for esbuild 0.19 (Vite 5)

`packages/runtime/esbuild-inproc-patch.js`. esbuild-wasm 0.19.x formats one-statement
`if`s without braces over two lines; the exact-text template did not match, so the
worker-pool deadlock fix was dropped with "version drift". The template's one-line ifs
now also match the two-line form. Fixture: `scripts/fixtures/esbuild-wasm-0.19.12-spawn-block.js`.

## 7. Reopen: the kernel worker script request hangs (Vivari.boot() timeout)

Observed in Chromium on a second page right after the first closed (same browser
context, Service Worker already active): `Vivari.boot() did not complete within 60000ms`.
In the stuck page the only pending request was the kernel worker's script
(`/assets/kernel-worker-*.js`), the registration showed an active and a waiting
worker, and the origin's Web Locks were empty. It does not reproduce every run.

Two changes, neither proven to be the whole cause:

- `packages/studio/public/sw.js` (shipped as `dist/assets/sw.js`): a request with
  destination `worker` whose referrer is not a preview is left to the network instead of
  going through `routeByClient` (`clients.get()` + pass-through fetch). A Web Worker a
  preview app starts still goes to the VM. Test: case 15 of `scripts/spike-sw-routing.mjs`.
- `packages/kernel-host/opfs-persistence.js`: restore gives up after 3 s on a file whose
  `createSyncAccessHandle()` never settles and skips that entry (the restore loop's own
  comment records such acquisitions wedging boot). Test: `scripts/spike-opfs-stuck-handle.mjs`.

## 8. WebKit: "Service Worker context closed" fails the page's own module load

`packages/studio/public/sw.js`. Every same-origin request that no earlier branch bypassed
was taken over with `respondWith(routeByClient(...))`, including the embedding page's own
modules, chunks and fetches. Each then waited on `clients.get()` and a pass-through
`fetch()` inside the worker. On WebKit the worker can be terminated mid-load, and the
page's module imports failed with `Service Worker context closed` / `Importing a module
script failed`: the app never started and the open showed no phase for minutes. Loop of
cold+warm opens on WebKit (property-pulse, 3 browsers at once): 1 of 8 hit it; 0 of 20
after the change. A request whose referrer is a same-origin page that is not a preview (and
not the bare origin) is now left to the network synchronously; an absent or origin-only
referrer is still routed by client. Test: case 16 of `scripts/spike-sw-routing.mjs`.

## 9. node:crypto kept the global crypto it saw at load

`packages/runtime/builtins/process.js`, `packages/runtime/node/lib/crypto.js`. esbuild-wasm
0.18's `wasm_exec_node.js` replaces `globalThis.crypto` with a `randomFillSync` wrapper; the
lib read the global when first loaded, so it called the wrapper back (stack overflow, or
`undefined`). It now uses the crypto captured when the process started. Test: the
`randomFillSync` shim case in `spike-feega-fixes.mjs`.

## Known, not fixed: eslint-plugin-prettier hangs (synckit)

`eslint-plugin-prettier` runs prettier through `synckit`: a worker posts its result on a
MessagePort, the caller blocks on `Atomics.wait`, then reads the port with
`receiveMessageOnPort`. A platform MessagePort does not deliver while the thread is
blocked, so `receiveMessageOnPort` returns `undefined` after the wait returns `ok` and the
lint never finishes. Any Vite project with `vite-plugin-eslint2` + `eslint-plugin-prettier`
stops answering requests after the first one (`vite-vanilla-js-template`: "Preview timed
out"). Needs a synchronous side channel for ports handed to a Worker.
