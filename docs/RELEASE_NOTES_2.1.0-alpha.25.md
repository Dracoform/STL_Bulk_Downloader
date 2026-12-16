# Bulk Downloader 2.1.0-alpha.25 (Windows x64, development prerelease)

## Fatal startup regression in alpha.24 — fixed, and now gated

Alpha.24 crashed at startup: `ReferenceError: createCatalogCache is not
defined` (electron/main.js:52). The catalog cache was called but never
imported; every module-level test passed because none of them executed the
production main process.

### Fixed

- The missing import is restored and verified against the module's actual
  exports.
- The full creator-switching dependency surface was audited for the same
  class of defect: main.js's mmf-catalog imports, the preload bridge
  entries the renderer calls (`clearCatalogCache`, `resolveOwnModelIds`),
  and the script load order of `gui/creator-selection.js` before
  `gui/app.js` — all covered by a new static consistency test.
- New **real application startup smoke** (`_tools/test_main_startup.js`):
  launches the production Electron main process with a scratch profile and
  asserts the main window finishes loading with no uncaught exception,
  unhandled rejection, or failed page load. Renderer console errors are
  recorded for visibility but are not startup failures (the shipped UI
  logs non-fatal CSP policy messages while loading correctly).
- The startup smoke is a **mandatory CI release gate** in two layers:
  (1) the production main.js smoke runs inside the unit-test step on every
  CI run, and (2) a new workflow step starts the **packaged Windows
  application** (dist/win-unpacked) with the smoke harness and fails the
  release before checksums and publication if startup fails.

### Known skips (documented, not silent)

The production main.js smoke skips on hosts with no display server and
where the Electron binary is not installed (this development environment);
the Windows CI release gate runs it with Electron installed, where it is
mandatory and passed.

## Verification

22 node suites (107 tests, incl. the startup smoke) + 4 shell suites — all
exit 0; Windows CI green on the exact release commit BEFORE tagging,
including the packaged-application startup smoke and the preload runtime
smoke.

## Unchanged

All alpha.24 creator-switching functionality and all alpha.23 download
functionality; no changes to the download engine, authentication
mechanisms or archive integrity checks.
