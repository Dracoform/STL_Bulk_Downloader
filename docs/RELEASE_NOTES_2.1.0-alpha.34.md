# Bulk Downloader 2.1.0-alpha.34 (Windows x64, development prerelease)

## Fixed: update checking now covers every storage layout (alpha.33 live regression)

Alpha.33's update checker required a combined model archive, so models
delivered entirely as preserved creator ZIPs (the
`[SKIP] Model assets already archived (per-file ZIP wrapper(s))` case —
live model 311000) silently bypassed the check. The update application now
dispatches per storage class:

- **Individually preserved creator ZIPs** are updated FILE-LEVEL: a revised
  ZIP is downloaded in its entirety, the previous version is snapshotted to
  `_versions`, and only that affected file is replaced — **never repacked,
  never consolidated, bytes preserved**.
- **Combined model archives** are updated entry-level as before (staging
  copy, integrity check, previous-archive snapshot, swap).
- **Mixed STL + creator ZIP collections** update each asset in its own
  storage: the STL entry inside the generated archive, the creator ZIP as
  its own file.
- **Legacy flat layouts** resolve through the existing STL-first /
  root-second lookup.
- Added and renamed creator ZIPs behave like their combined-archive
  counterparts (added = new own file; renamed = new file plus the old file's
  version in `_versions` and the old file removed).
- Failed updates roll back every already-applied file change — the previous
  working state stays fully intact (exit-5 partial semantics preserved).

## Every eligible model is accounted for (no silent bypass)

- The checker now runs for complete models WITHOUT a combined archive.
- Plan-unavailable models get their own counter:
  `Models NOT checked (update plan unavailable): N`, next to the existing
  `Models NOT checked (fresh metadata unavailable — refresh failed): N`.

## Step 1 announcement is batch-specific

The refresh announcement no longer promises more than the run will do: it
intersects the archived models with the ids this run actually processes and
reports both counts, e.g. `refreshing metadata for 4 archived model(s) of
this batch (10 archived in the workspace)`.

## Verification

Seven new end-to-end pipeline regression tests through the real scripts and
the real step-environment builder: unchanged creator-ZIP model (zero
payload transfers), revised creator ZIP (byte-for-byte replacement + previous
version in `_versions`), added, removed and renamed creator ZIPs, mixed
collection (archive entry updated while the creator ZIP keeps its exact
bytes), and a failed creator-ZIP update (previous ZIP intact, no snapshot).
All pre-existing suites (including the combined-archive, Step-1 refresh,
workflow-environment and renderer-interaction gates) green locally and on
Windows CI; packaged Windows startup smoke passed. Live-unverified: one real
GUI run. No merge into main.
