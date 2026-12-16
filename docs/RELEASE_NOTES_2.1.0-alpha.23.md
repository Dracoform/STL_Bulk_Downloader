# Bulk Downloader 2.1.0-alpha.23 (Windows x64, development prerelease)

## Root cause: the generated model archive was accepted as proof of completeness

Alpha.21 live evidence: the missing Creator-ZIP recovery test exposed a
false-positive completion check. Model 221153 kept a small locally generated
archive (Female_Reaper_Northern.zip, 557 bytes) while the required original
creator archive (Northem_FemaleReaper.zip, 318,235,165 bytes) had been
removed — and the downloader reported the model complete and skipped all
transfers.

### Fixed

- **Completion now verifies every required original asset**: each declared
  creator ZIP must exist in the model folder AND pass its integrity check
  (full `zip -T` CRC validation) before the model is considered complete —
  in both test-mode and full-download completion detection, which share the
  same verification path.
- **Generated model ZIP and download ledger are never sufficient proof**:
  the completeness gate runs independently of any generated archive, and it
  inspects the actual files on disk, never the download history.
- **Missing, truncated and corrupted creator archives are detected** and
  reported with a `[VERIFY]` diagnostic naming the file and the integrity
  failure.
- **Recovery is surgical**: only missing or invalid assets are downloaded;
  all remaining valid assets and preview images are preserved (the existing
  per-file reuse logic keeps validated files untouched).
- Single-declared-ZIP models now also benefit: a lone, verified creator
  archive satisfies completeness without a generated wrapper.

### Regression tests (extended `_tools/test_preserve_declared_zips.sh`, real
zip files on disk)

1. Complete model with a separately retained creator archive: skip.
2. Missing creator archive with the generated ZIP still present: recover.
3. Corrupted creator archive: recover.
4. Model with two creator archives, one missing: recover only that one.
5. Existing completion ledger with missing required local assets: the
   ledger never falsifies completeness.

### Windows CI fix carried into this release

The creator-archive verification is jq-driven, and jq on Windows emits CRLF
line endings, which broke both the filename matching and the numeric
comparisons in the verification loop (the gate silently deactivated — this
also masked the feature on Windows CI). The verification now strips CR from
all jq output, the verify-count is fail-closed (an incompletely enumerated
declared-archive list marks the model incomplete), and the Windows workflow
installs jq before running the shell suites, whose harness now fails loudly
when jq is missing.

## Verification

21 node suites (101 tests) + 4 shell suites (incl. the new completeness
scenarios, 18 checks) — all exit 0; Windows CI green including the
real-Electron preload runtime smoke.

## Unchanged

All alpha.21 functionality: credential handoff, archive reuse, metadata
repair, disk reserve, Archive Mode, sanitized diagnostics and every
security control.
