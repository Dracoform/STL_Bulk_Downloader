# Bulk Downloader 2.1.0-alpha.31 (Windows x64, development prerelease)

## Corrected: "Loading the creator index failed: require is not defined"

Alpha.30's loading-state controller was loaded with a CommonJS `require()`
inside the sandboxed renderer, where `require` does not exist (no
nodeIntegration, sandbox and contextIsolation on — unchanged, as required).
The module is now exposed as `window.MmfLoadButtonState` following the
existing `gui/creator-selection.js` pattern (IIFE + guarded `module.exports`
for the Node test suites), and `gui/index.html` loads it before `app.js`.
The controller, generation guards and guaranteed cleanup are unchanged.

An audit of all renderer JavaScript found no other unguarded `require()`
calls: `gui/app.js`, `gui/creator-selection.js` and
`gui/load-button-state.js` are the only renderer scripts and none contains
a CommonJS require.

## New mandatory CI gate: real Electron renderer interaction

`_tools/test_renderer_interaction.js` launches real Electron against the
production `gui/index.html` with the production sandboxed preload
(nodeIntegration OFF, contextIsolation ON, sandbox ON) and drives the real
UI through fixture-backed IPC:

- creator browsing (creator index retrieval renders real options),
- creator selection (option click updates the scope label and filter),
- model loading (list populates, button goes Loading... → disabled →
  restored "Load Creator Models"),
- repeated creator switching (switch, load the other creator's models),
- failed retrieval (button restored and enabled, failure in the status line).

It also asserts `typeof require === "undefined"` inside the live renderer —
the sandbox itself is under test. This gate is a dedicated mandatory step in
the Windows CI workflow and is exercised on the exact release commit.

## CI verification hardening

The native jq/zip/unzip suites (archive-layout acceptance, asset
association) previously **silently skipped** on Windows CI: the workflow
installed jq with choco but `GITHUB_PATH` does not affect the running step,
and the tool check did not know about the vendored `tools/*.exe` binaries
the app itself ships. Both fixed: the same step now extends PATH after the
install, and the test harness resolves tools the way the pipeline does
(`which`/PATH, plus the vendored Windows binaries). These suites now run
and pass on the shipping platform instead of being skipped there.

## Preserved from alpha.30

Model 93540 download fix (MMF-CDN whole-model redirects + archival
preservation STL validation), the model 102539 investigation and asset
association regression test, the workspace-root archive layout, creator
resolution, migration and repair, incremental recovery, exit-code-5 partial
handling. All Node and shell regression suites green locally and on Windows
CI, packaged Windows startup smoke passed. Live-unverified: the renderer
interaction flow needs one real GUI test. No merge into main.
