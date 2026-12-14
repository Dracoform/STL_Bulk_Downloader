# Bulk Downloader 2.1.0-alpha.14 (Windows x64, development prerelease)

alpha.13 live testing verified authentication, catalog enumeration, model
selection, metadata retrieval (8/8), transfer testing and four individual STL
downloads; the per-file fallback after a missing whole-model archive member
worked correctly. This build fixes the two remaining live issues. No
authentication changes.

## Fixed: preview-image downloads blocked by the destination policy

`assets.myminifactory.com` — the host serving model preview images — was not
in the image destination allowlist (only `dl4.myminifactory.com` with the
`/object-images/` path prefix was).

- Image transfers now accept `https://<subdomain>.myminifactory.com`
  destinations (MyMiniFactory's own asset-CDN family) without account
  credentials, exactly like individual STL asset redirects.
- **Preview-image failures are nonfatal**: a blocked or failed image no
  longer aborts the pipeline run; the STL backup continues.
- Missing supplementary assets are recorded in
  `_missing_supplementary_assets.txt` inside the affected model folder
  (host, reason and asset name only — no query strings or credentials) and
  reported in the run summary. Later runs retry them automatically; the
  ledger is a report, not a suppression list.
- Image destinations outside the MMF asset family remain blocked, with the
  sanitized scheme/host/port diagnostics.

## Fixed: STL size discrepancies are now explained instead of silently ignored

Per-file transfers had no integrity check, and a downloaded file whose size
differed from the recorded metadata was deleted and re-downloaded on every
run (an endless repeat loop when metadata is stale).

- Every STL transfer is now **structurally verified** in the transfer worker:
  a binary STL must satisfy exactly `size = 84 + 50 × triangleCount` (header
  count read from the file), and ASCII STLs (`solid … facet … endsolid`) are
  accepted without a byte-length relation. A structurally invalid transfer is
  deleted and reported as explicitly incomplete
  (`MMF_STL_STRUCTURE`, with actual and expected sizes) — never kept silently.
- A **structurally verified** STL whose size differs from the metadata is
  **kept** and annotated: `metadata may be stale — no automatic re-download`.
  This answers the size-discrepancy question: structure validity decides
  whether the file or the metadata is wrong.
- Existing files are no longer invalidated by a metadata size mismatch alone;
  a metadata size now only triggers re-downloads when the STL structure
  cannot be verified.
- Run summary reports both counts (missing preview images, stale-metadata
  files).

## Verification

Full offline suite: 12 download-policy tests (including image-destination
and STL-structure regression tests), 17 node suites + 3 shell suites — all
exit 0.

## Fixed: individual-file downloads rejected by the destination policy

The per-file route (`/download/<id>?downloadfile=…`) redirects to a signed
asset URL on MyMiniFactory's own CDN whose path shape is not the documented
`generated-zips` route (STL-039), so the destination policy rejected it
(`unapproved-destination`, route=mmf-account, hop=1) and the download stayed
explicitly incomplete.

- Individual-file transfers (and workflow test transfers) now accept
  `https://<subdomain>.myminifactory.com` asset destinations: MyMiniFactory's
  own CDN family (dl4, dlcc, and siblings), any path.
- Signed query strings are forwarded byte-exact — they are never modified.
- Account cookies are **never** sent to these destinations; cookies only ever
  go to the first-party account route, exactly as before.
- Per-hop redirect validation, the redirect-hop limit, private-network (DNS)
  protection and external→account redirect blocking are unchanged, and
  destination validation is not disabled — blocked downloads remain
  explicitly incomplete.
- Blocked transfers now report the rejected destination's scheme, hostname
  and port (e.g. `destination=scheme:https host:example.invalid port:443`)
  without any query parameters, credentials or signed URLs.

## Fixed: Windows workspace path handling

- All path placeholders show ordinary native paths (e.g. `C:\Models`) — the
  previous example displayed doubled backslashes, suggesting escaped paths.
- Paths typed or pasted into the download folder field are normalized on
  commit: doubled separators collapse, forward slashes are accepted, wrapping
  quotes from pasted JSON are stripped. UNC (`\\NAS\share`) and
  extended-length (`\\?\C:\…`, `\\?\UNC\server\share`) prefixes are preserved
  verbatim. Escaping stays internal to JSON serialization and subprocess
  handling.
- The native folder picker remains the primary way to select a workspace.
- The Step 3 panel shows whether the selected workspace is **authorized and
  writable** before the pipeline starts, and the failure message now explains
  that manually entering a directory does not authorize it — the picker does.
- New Windows path regression suite (`_tools/test_native_path.js`).

## What changed since 2.1.0-alpha.7

- **Authentication capture now reports failures honestly.** A capture that
  cannot produce the cookie, the Medusa JWT and the publishable key returns
  `ok: false` with a named failure stage instead of succeeding with empty
  credentials.
- **Authentication diagnostics are visible in the app** (Step 1, under the
  capture button): failure stage, whether session cookies are present and
  which ones, whether the JWT and the publishable key were captured, and
  whether the page finished loading. Cookie **names** only — never values.
- **Capture retries the JWT read** for a short window after page load to
  cover post-load storefront hydration. The hydration race remains a
  hypothesis until confirmed by live testing.
- A capture left without an MMF window on a JWT failure opens one in home
  mode so the profile page can be browsed before re-capturing.

## What is being tested (Windows focus)

- **Installer**: NSIS x64 installer with per-user install, optional install
  directory, desktop and Start-menu shortcuts.
- **Authentication**: MMF login in the app's sandboxed browser window;
  session-only ("download without catalog login") mode; logout behavior.
- **Downloads**: manual model-ID downloads; archive creation and expansion
  with the bundled Info-ZIP tools; downloaded-model persistence after
  deleting folders.
- **Security controls** (unchanged, verify they hold on Windows): fail-closed
  request routing, restricted desktop IPC, credential redaction in
  diagnostics, folder grants, encrypted credential store with explicit
  legacy-migration consent.

## Known limitations

- Live MyMiniFactory **authentication** is verified on Windows (sign-in,
  catalog enumeration, model selection, metadata downloads — 8/8, 2026-12-14).
  Individual-file STL downloads and the whole-model path are the focus of
  this build's live testing.
- The installer and the executable are **unsigned**; Windows SmartScreen will
  warn on first run ("More info" → "Run anyway"). Code signing is not
  configured in this repository.
- The bundled `zip.exe` tooling is the GnuWin32 Info-ZIP 3.0 build; long
  paths and non-ASCII names are handled by the app's own sanitising, but
  edge cases may remain on Windows.
- The macOS-specific verified-originals workflow is present but untested on
  this platform; Windows testing takes priority for this prerelease.
- The `electron/folder-grants.js` filesystem-boundary tests
  (`_tools/test_folder_grants.js`) currently fail on Windows with `EISDIR` on
  a drive path (an open Windows compatibility issue in the fixture or the
  module) and report as **skipped** on win32 — this is an unresolved defect,
  not a validation, and fixing it is required before the 2.1.0 final release.
  Their source-level check still runs on all platforms.
- The shell-workflow suites (`test_m1r_boundaries.js`, `test_native_step2.js`)
  now resolve Bash through the application's own mechanism
  (`electron/bash-resolver.js`: Git Bash on Windows, native Bash on POSIX).
  `test_native_step2.js` additionally self-skips tests that require native
  Unix archive tools (`/usr/bin/unzip` etc.) — genuinely POSIX-specific
  functionality.
- `_tools/test_batch_folder.js` asserts Windows-style paths and self-skips on
  non-Windows platforms (pre-existing fixture design from `main`).

## SHA-256 checksums

Checksums for the installer are published in `SHA256SUMS.txt` attached to
this release, generated by the build workflow from the final artifacts.
Verify before running (the installer name contains spaces):

```powershell
Get-FileHash ".\Bulk Downloader Setup 2.1.0-alpha.14.exe" | Format-List
```

## Install notes

Development build: no code-signing certificate, no auto-update channel.
Install per-user (no admin required), or pick a directory in the installer.
Uninstall via Windows "Apps & features".
