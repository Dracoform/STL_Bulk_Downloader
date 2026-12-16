# Bulk Downloader 2.1.0-alpha.18 (Windows x64, development prerelease)

Alpha.17 acceptance testing failed on workspace authorization, Creator ZIP
downloads and cached-metadata handling. This release changes the workspace
architecture, adds automatic metadata repair, isolates endpoint-specific
failures, and completes the transfer diagnostics. **The Creator ZIP download
mechanism is still NOT fixed** — see "Open item: Creator ZIP downloads" for
what is needed to close it. No authentication changes; all existing security
controls are retained.

## Changed: workspace architecture — the configured workspace is the trust anchor

The picker-grant architecture is removed. It repeatedly blocked a valid,
writable, previously configured directory behind an application-specific
authorization ritual, which is the opposite of what a backup tool should do.

- A workspace is established through trusted application-level user
  interaction: **manually entered paths and picker-selected paths are
  equivalent.** The main process validates the path before every use:
  absolute canonical path, existing real directory, writability, volume-root
  rejection, and top-level link/junction safety.
- A previously configured workspace is restored and usable at startup with
  **zero additional interaction**. If validation fails, the actual
  filesystem reason is reported (does not exist / not writable / unsafe
  path), never a generic "not authorized" list.
- The custom grant-persistence layer (`workspace-grants.json`) is deleted —
  the saved workspace configuration itself is the persistent state. No
  migration layer is added.
- Workspace containment is retained: untrusted renderer IPC, remote content
  and downloaded metadata cannot move filesystem operations outside the
  configured workspace. Path traversal protection, symlink/junction safety,
  safe archive extraction, destination validation and credential isolation
  are all unchanged.

## Changed: pipeline failure isolation

- An HTML response on an otherwise-working session is classified as an
  **endpoint-specific failure**: the affected model is marked incomplete and
  the run continues with the remaining models. It no longer counts toward
  the consecutive-failure stop.
- Only login pages and transport failures count as possible global session
  problems and can stop the pipeline.
- A failed Step 2 Test no longer aborts the batch: authentication is verified
  separately, so the full run continues with per-model isolation.
- Zero-payload resume is retained: a fully complete batch is reconciled
  before any transfer, in test mode and in the full run.

## New: automatic, non-destructive metadata repair

Metadata is treated as a regenerable cache:

- Step 1 detects cached metadata whose Creator-ZIP routes were damaged by
  earlier versions (collapsed to the canonical query route, redacted, or
  left relative), refreshes the metadata for the affected model id only,
  validates the replacement, and replaces the cache — **existing verified
  archives, assets, images and ledger entries are preserved.**
- The repair is bounded (one refresh per run per model) and reported in the
  runtime log (`Metadata refreshed (repaired Creator-ZIP routes): N`).
- No manual deletion of model folders or metadata files is required.

## New: full sanitized transfer diagnostics

Every account transfer now logs
`[MMF] Transfer diagnostics: route=<class> status=<code> contentType=<mime> contentDisposition=<attachment|inline|none> hops=<n>`.
HTML response bodies are classified (login page vs. other HTML) to
distinguish global session failures from endpoint-specific failures. No
cookies, credentials, JWTs or signed query values are ever logged.

## Statistics

Added `Payload downloaded this run: <size>` and
`Metadata refreshed (repaired Creator-ZIP routes): N` to the summaries. The
separated counters from alpha.17 (new transfers / skipped / failed /
archives created / archives reused) are unchanged.

## Open item: Creator ZIP downloads — NOT fixed, live evidence required

Creator ZIPs still return HTML pages on their original routes (alpha.17
live evidence: `route=initial status=200` with an HTML body). Per the
remediation directive, **no further speculative routing change was
implemented.** Closing this requires establishing the actual browser
download mechanism for a Creator ZIP under an authorized session. Precise
sanitized-trace instructions (no cookies, no signed query values needed):

1. Open MyMiniFactory in Chrome/Edge, sign in, and open model 221153
   (Female Reaper Northern).
2. Press F12 → **Network** tab → check "Preserve log".
3. Click the download for `Northem_FemaleReaper.zip` and let it start.
4. In the request list, find the request that returned the ZIP (large size,
   `application/zip` or `application/octet-stream`).
5. Right-click it → Copy → **Copy as cURL (bash)**, then REDACT before
   sending: remove every `-H 'cookie: …'` header and strip all query
   parameter **values** (keep parameter names, e.g. `?exp=…&sig=…`).
6. Also note for the first request in the chain: HTTP method, host + path,
   status, content type, content-Disposition, and each redirect Location
   (host + path only, query values stripped).

With that trace, the destination policy can be scoped to the observed,
verified route precisely — without broadening the allowlist.

## Verification

Full offline suite: 19 node suites (94 assertions) + 3 shell suites — all
exit 0; `bash -n` on both pipeline scripts; Windows CI green including the
real-Electron preload runtime smoke. Verified offline: workspace validation
semantics (configured-workspace containment, manual-vs-picker equivalence),
metadata-repair detection against alpha.15/16/17 metadata shapes, HTML
classification, and per-model isolation wiring. NOT verified (requires
live MMF): the actual Creator ZIP download mechanism.

## Known limitations

- Creator ZIP downloads remain broken pending the sanitized browser trace
  described above. Affected models are marked incomplete and the rest of
  the batch completes.
- Test assets are not yet reused between Step 2 Test and the full run.
- Per-model "not attempted" accounting is not yet reported separately.

## Fixed: the workspace stays authorized across restarts

The Save to field remembered the folder, but the app refused to use it until
the same folder was picked again.

- Picker-authorized workspaces are now persisted (path + filesystem identity,
  no secrets) in `workspace-grants.json` inside the app data folder.
- On startup and before every pipeline step, each persisted workspace is
  revalidated: canonical path unchanged, same folder identity (device id +
  inode), real directory, writable, and tree safety check (no links). On
  success the authorization is restored automatically.
- A moved/renamed/deleted/tampered folder is not restored — it needs the
  folder picker again, and the Step 3 status line shows exactly that instead
  of presenting a remembered path as usable.
- Regression suite `_tools/test_workspace_persistence.js` covers restart
  restore, rename/delete/identity-tamper rejection and store hygiene.

## Fixed: whole-model redirects and per-model failure isolation

Model 221153 failed with `unapproved-destination (route=mmf-account, hop=1,
destination=… host:www.myminifactory.com)`: the whole-model route legitimately
302s to another first-party path (per-file download or the object page) when
no whole archive exists — the policy blocked that same-origin redirect.

- First-party redirect targets (`https://www.myminifactory.com/…`) for
  account-bearing transfers are now accepted: the scoped cookies already
  apply to the whole origin, so the cookie scope is unchanged. The external,
  insecure and credentialed destination rules are untouched, per-hop
  validation, hop limit, private-network protection and external→account
  blocking all retained.
- The whole-model result is still zip-validated; a non-archive response
  triggers the existing per-file fallback exactly as before.
- If a model's individual-file downloads are blocked by policy, that model is
  marked **incomplete** (metadata kept for retry) and the run continues with
  the remaining models. The batch summary reports blocked/incomplete models
  with their ids. Test mode (`--test`) still exits 90 on a blocked transfer —
  it is the pass/fail probe.
- Sanitized diagnostics gained a **path type** on every blocked destination
  (`per-file-download`, `whole-model-download`, `object-page`, `profile-page`,
  `api-route`, `cdn-asset`, `other-first-party`) — path shapes only, never
  slugs, identifiers, queries, credentials, or signed URLs.

## Verification

Full offline suite: 20 node suites (97 assertions, including
workspace-persistence, first-party-redirect, path-type and STL-structure
regression tests) + 3 shell suites — all exit 0.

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
Get-FileHash ".\Bulk Downloader Setup 2.1.0-alpha.18.exe" | Format-List
```

## Install notes

Development build: no code-signing certificate, no auto-update channel.
Install per-user (no admin required), or pick a directory in the installer.
Uninstall via Windows "Apps & features".
