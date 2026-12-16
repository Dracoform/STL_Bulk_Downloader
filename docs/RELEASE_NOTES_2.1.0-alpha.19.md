# Bulk Downloader 2.1.0-alpha.19 (Windows x64, development prerelease)

Alpha.18 acceptance narrowed the Creator-ZIP failure to the URL lifecycle:
the transfer never happened — the route was already destroyed inside the
metadata pipeline. This release identifies and fixes the exact destruction
point. All alpha.18 architectural improvements (configured-workspace trust
model, metadata auto-repair, per-model failure isolation, full transfer
diagnostics) are retained unchanged, as are all security controls.

## Root cause: the metadata redaction boundary destroyed Creator-ZIP routes

The URL lifecycle, stage by stage:

1. **Raw MMF metadata** — MMF delivers creator-ZIP routes as scheme-less
   references (`www.myminifactory.com/…`, `download/…`), unusable as URLs.
2. **JS sanitization** (`electron/mmf-metadata.js`) — preserved the route.
3. **Shell sanitization (`mmf-metadata.jq`) — THE DESTRUCTION POINT.** This
   filter is applied by Step 1 (`sanitize_metadata_file`) AND by the Step 2
   preflight. It redacted **every URL carrying a query parameter** except
   the canonical STL route — so creator-ZIP asset routes became
   `[URL redacted]` in every cached metadata file, fresh or old.
4. **Local persistence** — the redaction placeholder is what got stored.
5. **Asset URL extraction** — `decode_download_url`'s printability check
   rejects the placeholder's brackets and substitutes the sentinel
   `invalid-url`.
6. **Normalization (alpha.18)** — the new resolver then *masked* the
   sentinels into plausible first-party routes, producing the misleading
   `missing-scoped-cookie (route=mmf-account)` instead of the truth.
7. **Destination classification / HTTP** — never reached for these files.

## Fixes

- **`mmf-metadata.jq`**: URLs on MMF-controlled hosts
  (`*.myminifactory.com`) are now preserved **including their query** —
  they are the functional transfer routes for creator-ZIP assets and the
  metadata file is local user data. Third-party URLs, signature-style
  tokens (`sig`/`exp`/`token`/`x-amz-signature`/`access_token` — signed
  asset links stay runtime-only and are never written to metadata),
  encoded/nested credential patterns and session secrets are still
  redacted exactly as before. Verified: canonical STL routes, plain MMF
  ZIP routes and non-credential queries are kept; signed dlcc links,
  third-party URLs and cookie strings are still redacted.
- **`electron/mmf-metadata.js`**: the JS sanitizer aligned with the same
  rule.
- **RFC 3986 reference resolution** (`normalizeAssetUrl`): scheme-less
  (`www.myminifactory.com/…`, `download/…`), scheme-relative and
  host-relative references are resolved against the first-party origin —
  at metadata time AND at the transfer boundary, healing any cached
  metadata in place. No endpoint is invented; only the reference base is
  applied, and the destination policy still classifies every transfer.
- **Sentinels are never normalized**: `[URL redacted]` and `invalid-url`
  are reported as lost routes (with structural facts), never disguised as
  usable URLs.
- **Repair validation**: a metadata refresh only counts as repaired when
  the replacement actually carries usable routes; otherwise the run
  reports the structural facts (`present/isString/empty/shape/hasQuery/
  length`) and the browser-trace request stands.

## Diagnostics

URL lifecycle facts are now logged at the transfer boundary
(`[MMF] URL lifecycle diagnostics: present=… isString=… empty=… shape=…
hasQuery=… length=… normalizedParseable=… stage=…`) — shapes only, never
URL text, query values or credentials.

## Transfer accounting (alpha.18 findings)

- Images are counted as attempted transfers only when actually
  transferred — skips no longer inflate `Failed transfers`.
- Local archive counters unified: `Archives created locally from
  downloaded files`, `Archives reused (model already complete, zipped
  locally)`, alongside the whole-model archive counters.

## Transfer test

The redundant single-file test is now opt-in (unchecked by default):
authentication is verified independently, so the default pipeline runs
Step 1 → Step 2 Full directly. The `--test` mode remains available.

## Known open item: base-cobble.stl size discrepancy

Metadata says 142,132,084 bytes; the transfer delivers 10,215,484 bytes;
the file is a structurally valid STL. This needs the authorized browser
comparison from the trace request (download the same file in a browser,
compare byte size) to determine whether the metadata is stale or the
endpoint serves a different revision. It is tracked, reported, and does
not silently pass validation.

## Verification

Full offline suite: 20 node suites (96 assertions — including the
redaction-boundary, RFC 3986 resolution and sentinel regression tests) +
3 shell suites — all exit 0; `bash -n` on both pipeline scripts; Windows
CI green including the real-Electron preload runtime smoke.

Verified offline: the redaction boundary keeps MMF routes and redacts
third-party/signed/secret values; scheme-less references resolve; sentinels
stay unusable; metadata repair validates its replacement. NOT verified
(requires live MMF): whether the preserved creator-ZIP routes actually
transfer ZIP payloads — the sanitized browser trace remains the requested
evidence if the next live run still fails.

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
Get-FileHash ".\Bulk Downloader Setup 2.1.0-alpha.19.exe" | Format-List
```

## Install notes

Development build: no code-signing certificate, no auto-update channel.
Install per-user (no admin required), or pick a directory in the installer.
Uninstall via Windows "Apps & features".
