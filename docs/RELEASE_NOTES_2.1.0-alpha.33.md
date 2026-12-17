# Bulk Downloader 2.1.0-alpha.33 (Windows x64, development prerelease)

## Fixed: update-check settings never reached the pipeline (alpha.32 live regression)

The GUI configured `MMF_METADATA_REFRESH` (Step 1) and `MMF_CHECK_UPDATES`
(Step 2), but `electron/workflow-environment.js`'s per-step allowlists
silently stripped both before subprocess execution. Live result with update
checking enabled: Step 1 skipped every existing metadata record and Step 2
produced no update-check summary. Both variables are now in their steps'
allowlists.

### Audit of the remaining step allowlists (same defect class)

Two MORE product variables had been silently stripped from Step 2:

- `MMF_MIN_FREE_SPACE_GB` — the GUI's disk reserve ran at the pipeline
  default (10 GB) instead of the configured value.
- `MMF_ARCHIVE_MODE` — Archive Mode was ignored entirely.

Both are now allowlisted. The security boundary is unchanged: only
explicitly configured step variables pass, ambient values of the same names
never leak into a subprocess, and steps without an update-check surface stay
clean (covered by the extended allowlist regression tests).

## Startup diagnostics (unconditional)

Both scripts now print whether update checking is enabled or disabled at
startup, so a silently missing configuration can never go unnoticed again:

- Step 1: `Update checking: ENABLED — metadata for archived models is
  refreshed into .fresh side files...` / `disabled ...`.
- Step 2: `Update checking: ENABLED — existing models are re-verified
  against fresh metadata; only changed assets transfer.` / `disabled ...`.

## New summary counter: models not checked

Step 2 reports a separate line for models that could NOT be checked because
their fresh metadata was unavailable (refresh failure):
`Models NOT checked (fresh metadata unavailable — refresh failed): N`.
These never inflate the checked/unchanged/updated/failed numbers.

## Verification

- The existing `buildWorkflowEnvironment` regression suite now exercises the
  real production allowlists for the update-check variables in both states
  (enabled, disabled, ambient non-leak, wrong-step stripping, Windows
  case-insensitivity).
- The pipeline integration suites (model update check, asset association,
  archive layout) build their product environment through the REAL
  `buildWorkflowEnvironment` instead of injecting variables directly — the
  exact path the packaged app takes.
- New end-to-end Step-1 refresh suite: enabled → fresh side file written
  with the new upload time, archived copy untouched, summary counter
  incremented; disabled → no side file, skip as before.
- Expected live behaviour with four unchanged archived models and update
  checking enabled is covered by the suites: four refresh retrievals, four
  models checked, four unchanged, zero payload transfers, zero failed
  updates.
- All suites green locally and on Windows CI; packaged Windows startup smoke
  passed. Live-unverified: one real GUI run. No merge into main.
