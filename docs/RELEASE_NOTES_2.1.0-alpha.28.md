# Bulk Downloader 2.1.0-alpha.28 (Windows x64, development prerelease)

## New: hierarchical archive layout

The flat `stl_files/<id>_<name>/` structure is replaced by a hierarchy built
for multi-terabyte libraries from hundreds of creators:

```
models/
    <Creator Name>/
        <Model Name>/
            STL/      original creator ZIPs, generated archives, meshes
            Images/   thumbnails and preview images
            model_<id>.json
    _metadata/   Step-1 working metadata, per-model supplementary ledgers
    _downloaded/ download-history ledgers
```

- The creator is resolved from **each model's own metadata**, never from the
  GUI selection — whole-library downloads group correctly by creator.
- Folder names are **human-readable**: spaces and valid Unicode are kept;
  only Windows-invalid characters, control characters, reserved device names
  (CON, NUL, COM1…), trailing dots/spaces and over-long components are made
  safe. Stable numeric model IDs are appended only when needed to resolve
  collisions (including case-insensitive ones).
- URL-encoded image filenames are decoded into readable local names where
  safe (`My%20Render.jpg` → `My Render.jpg`).
- A single shared implementation drives every subsystem: `mmf-layout.sh`
  (Step 1, Step 2, migration) and `electron/archive-layout.js` (download
  history, workspace scanning, workflow path defaults). Verification, resume,
  test mode, full download, supplementary recovery and disk-space handling
  all resolve paths through it.
- Legacy recognition: existing flat `stl_files/` models keep receiving
  updates and remain recognized by the download-history scan both before and
  after migration.

## Explicit migration

A new "Migrate archive layout…" action (workspace tools) shows a **preview**
of every planned move and asks for confirmation before changing anything:

- Existing verified archives and images are **moved, never re-downloaded**;
  creator ZIPs are preserved byte-for-byte.
- Metadata, download history (both generations), verification receipts and
  missing-supplementary-asset ledgers are relocated into `_metadata/` and
  `_downloaded/`.
- Conflicting files are **never overwritten or deleted**; they are reported
  and remain in the flat tree.
- Migration is **resumable**: a journal records completed units; an
  interrupted run resumes and re-checks remaining files.
- Workspace containment and all existing filesystem security guarantees are
  unchanged.

## Regression tests (`_tools/test_archive_layout.js`)

Multiple creators in one workspace; entire-library grouping by metadata
creator; identically named models from different creators; collisions within
one creator; migration preview → apply without network transfers; byte-for-
byte ZIP preservation; interrupted migration and recovery (conflicts
preserved, never overwritten); zero-transfer rerun after migration; missing
archive recovery under the new layout; shared Electron/bash layout parity.

## Included from earlier pending work

- Persisted creator-selection restore on startup with the scope-aware load
  button (Load All Models / Load Creator Models) — commits 80400ab, cf0416a.
- The alpha.27 supplementary-image reporting stays: required-asset failures
  remain partial completion (exit 5); supplementary failures stay nonfatal.

## Verification

25 node suites + 6 shell suites — all exit 0 locally and on Windows CI on the
exact release commit, including the production main-process startup smoke and
the packaged Windows application startup smoke.

## Unchanged

Download engine, authentication mechanisms, archive integrity checks,
destination security (no allowlist changes), credential storage.
