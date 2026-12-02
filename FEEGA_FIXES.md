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

## 7. Boot stalls on an OPFS handle that never arrives

`packages/kernel-host/opfs-persistence.js`. Restore opened each file with an unbounded
`createSyncAccessHandle()`. A handle still held by the worker of a page that just closed
can make that wait indefinitely (the restore loop's own comment records acquisitions that
"never settle, wedging boot"), and `Vivari.boot()` then fails with "The kernel worker
never reported ready" after 60 s. A read now gives up after 3 s and skips that entry.
Not reproduced in a real browser: the cause (a closed page's worker holding the handle)
is inferred, the bound is the defensive fix. Test: `scripts/spike-opfs-stuck-handle.mjs`
(fake OPFS with a file whose handle never settles; restore must finish and restore the
files around it).
