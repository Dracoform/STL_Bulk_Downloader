# Bulk Downloader 2.1.0-alpha.32 (Windows x64, development prerelease)

## New: "Check existing models for updates" (enabled by default)

A new checkbox in the options panel makes Step 1 refresh every archived
model's metadata into `_metadata/model_<id>.fresh.json` side files (the
archived copy is never clobbered; refreshes are rate-limited like normal
metadata). Step 2 then compares the archived assets against the fresh
metadata with the new pure engine `mmf_update_plan.sh` — matched by asset id,
falling back to exact filename — and transfers ONLY what changed:

- **New assets** are downloaded.
- **Revised assets** (declared size or `created_at` changed) and **renamed
  assets** are re-downloaded; the old archive entry is replaced.
- **Unchanged assets are reused** with zero payload transfers.
- **Assets that disappeared from the remote metadata are preserved** in the
  working archive and reported.
- Before any entry is replaced, the **entire previous working archive is
  snapshotted to `<model>/_versions/<archive>.<UTC timestamp>.zip`** —
  creator-supplied ZIPs included, byte for byte.
- For **locally generated ZIPs the update is entry-level**: only the affected
  entries are deleted/added (`zip -d` / update), the updated staging archive
  must pass the integrity check before it replaces the working archive.
- For **creator-supplied ZIP archives the changed archive is downloaded in
  its entirety** and stored as its own entry; the original bytes of the
  previous version stay recoverable in `_versions`.
- **Metadata is committed only after the archive changes succeeded.** A
  failed update leaves the previous working archive and archived metadata
  fully intact (transfer failures keep the established exit-5 partial
  semantics; the update is retried on the next run).
- **Archive Mode, disk reserve, rate limits and progress reporting are
  unchanged** — updates run through the same guards as first downloads.
- With the checkbox off, the current skip/resume behaviour is kept and no
  metadata is refreshed unnecessarily.

### Report (Step 2 summary, when the check is on)

Models checked (unchanged / updated / failed), new assets, revised assets,
historical archive versions preserved in `_versions`, and assets removed
from the remote metadata (kept in your archive).

### Known limitation (accepted, documented in the summary output)

MMF can replace a payload without changing its id, filename, declared size
or upload time. No exposed metadata indicator differs, so such a replacement
is undetectable without re-downloading the payload. The downloader does not
speculatively re-download to hunt for it.

## Also fixed: interrupted-run data loss (pre-existing)

After an interrupted run, the next run's model-directory resolution created a
fresh, stamped (but otherwise empty) final directory, and the staging
adoption then deleted the staging copy — which was the only existing copy of
that model's archive. Staged work is now adopted over an empty stamp, so an
interrupted run is resumable without losing the archive.

## Verification

New regression suites: `mmf_update_plan.sh` engine (12 tests: unchanged,
added, revised via size/created_at, renamed, removed, combined counts,
filename-fallback matching, advisory null-size rules, malformed-input
exits) and `_tools/test_model_update_check.js` (8 end-to-end pipeline tests:
unchanged zero-transfer, added, replaced, renamed, removed, failed update
with intact archive + uncommitted metadata, interrupted update + resume to
completion, zero-transfer subsequent run). All existing suites green locally
and on Windows CI; packaged Windows startup smoke passed. Live-unverified:
the update flow needs one real GUI test run. No merge into main.
