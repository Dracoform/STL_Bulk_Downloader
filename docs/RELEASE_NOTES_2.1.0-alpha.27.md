# Bulk Downloader 2.1.0-alpha.27 (Windows x64, development prerelease)

## Preview-image transfers: root cause fixed

Every failed preview image in the alpha.26 live test shared one diagnostic
signature: an 11-character, path-relative, query-less value at the download
entry point. That value was the literal sentinel `invalid-url` (exactly 11
characters).

### Root cause

`decode_download_url` (mmf-http.sh) discarded ANY decoded URL that contained
a character outside printable ASCII — including spaces and accented
characters, which are common in MMF render/object-image filenames — and
replaced it wholesale with the fail-closed `invalid-url` sentinel. The
destination policy then correctly rejected the sentinel. Legitimate public
image URLs were being destroyed by our own decoder, not redacted for
security.

### Fixed

- URLs containing spaces or non-ASCII characters are now percent-encoded
  (spaces to `%20`, non-ASCII to UTF-8 percent sequences) instead of being
  discarded. Leading/trailing whitespace is trimmed. Control characters
  (NUL, tab, DEL, …) and undecodable input still fail closed to
  `invalid-url`. The destination allowlist is unchanged: the encoded URL
  must still be a first-party HTTPS asset host, account cookies are still
  never sent to asset hosts.
- Redaction sentinels (`[URL redacted]`, `invalid-url`) pass through the
  decoder verbatim, so they are still rejected by destination policy with
  their original diagnostic — they must never be re-encoded into a
  parseable-looking value.
- Cached metadata was verified intact: the sentinel existed only in the
  transfer path, not on disk. As a safety net, Step 1 now also refreshes a
  model's metadata when cached `images[].original.url` entries contain a
  sentinel (same repair flow as damaged creator-ZIP routes).
- Failed preview images are retried automatically on later runs (existing
  mechanism) without re-downloading existing verified model archives.
- The per-model missing-supplementary-assets ledger is pruned of image
  entries at the start of each model's image pass: resolved entries leave
  the ledger, current failures are re-recorded.

## Duplicate creator archive filenames (model 776037)

Two metadata entries with identical filename and size are now compared by
their stable asset identity — the resolved asset route, optionally the
metadata file id — never by filename or size alone:

- Identical routes within one model are transferred once (the duplicate is
  skipped and counted as already present).
- Distinct routes sharing a sanitized filename remain genuinely distinct
  files and keep the existing sanitized-name collision mechanism.

## Completion reporting

- Preview-image failures are supplementary and nonfatal: a run whose
  required assets all succeeded now reports
  `All <N> models backed up successfully. <M> supplementary images unavailable.`
  and completes with exit code 0.
- Required-asset failures still produce the "Download partially completed"
  heading and exit code 5.
- Generic image transfer failures are now recorded in the ledger (they
  previously vanished from it).

## Included maintenance

- safeStorage deprecation migration from commit 4f4bc83 (async availability
  probe; deprecated sync call never runs on the bundled Electron version).

## Regression tests

New `_tools/test_preview_url_lifecycle.sh` (20 checks): URL decoding for
spaces, non-ASCII, queries, whitespace, control characters, sentinel
pass-through; ledger pruning and re-recording; stable identity dedupe
(distinct routes stay distinct, empty identity never tracked, reset);
Step-1 sentinel repair trigger.

## Verification

24 node suites (120 tests) + 5 shell suites — all exit 0; Windows CI green
on the exact release commit before tagging, including the production
main-process and packaged-application startup smokes.

## Unchanged

Creator browsing, archive verification, incremental reuse, workspace
persistence, Archive Mode, download engine, authentication mechanisms,
archive integrity checks.
