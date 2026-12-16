# Bulk Downloader 2.1.0-alpha.21 (Windows x64, development prerelease)

## Root cause: the credential handoff diverged from the request policy

Alpha.20 live evidence: all six Creator-ZIP transfers failed with
`missing-scoped-cookie (route=mmf-account, hop=0)` while archive reuse,
metadata repair and the disk-reserve behaviour worked.

The transfer worker (`electron/mmf-download.js`) classifies every destination
and only ever attaches the scoped session cookies to first-party account
routes. But the shell bridge (`mmf-http.sh`) decided on its own — with a
parallel set of strict Bash URL regexes — whether a transfer needed cookies
at all. For any approved route shape the regexes did not recognise, the
shell silently spawned the worker WITHOUT credentials, and the worker then
rejected the request as missing-scoped-cookie. The canonical Creator-ZIP
per-file routes fell exactly into that gap.

### Fixed

- **Single source of truth**: the shell now forwards the scoped session
  cookie for all account-bearing purposes (metadata, whole-model, per-file,
  test); the worker's destination classification decides where cookies may
  be attached. Public image transfers never receive account cookies. The
  worker's guard against account cookies on external/CDN destinations is
  unchanged and remains the enforcement point.
- **Sanitized credential diagnostics**: when cookies are missing, malformed
  or ambiguous, the worker reports cookie-name presence, distinct-value
  counts and a coarse verdict (`absent` / `malformed` /
  `incomplete-or-ambiguous`) — never cookie values.
- **Distinct user-visible errors**: missing-scoped-cookie now exits with its
  own code (91) and is reported as a credential problem ("re-capture the
  session"), clearly separated from destination-policy rejections (90).
- **Partial-completion heading**: the summary now reads
  "Download partially completed" whenever required assets remain missing,
  instead of the unconditional "Download Complete!".

### Regression tests

- New `_tools/test_mmf_http_handoff.sh`: exercises the real shell-to-worker
  credential handoff (cookie stdin, scoped derivation, NUL framing) for
  canonical Creator-ZIP routes, whole-model, metadata and image purposes,
  including malformed/ambiguous cookie inputs — with fixture credentials
  only.
- Worker tests assert the canonical per-file request carries the scoped
  cookie and that an empty/malformed handoff is a credential failure, not a
  destination-policy rejection.

## Verification

21 node suites (101 tests) + 4 shell suites — all exit 0; Windows CI green
including the real-Electron preload runtime smoke.

## Unchanged

Archive reuse, metadata repair, the configurable disk reserve, Archive
Mode, partial-completion exit codes and all security controls.

## Open item

Whether the Creator-ZIP payloads now transfer end-to-end requires this
release's live run: the credential handoff gap is closed and tested
offline, but no live evidence exists yet.
