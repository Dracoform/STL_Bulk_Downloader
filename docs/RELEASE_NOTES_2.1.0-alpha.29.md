# Bulk Downloader 2.1.0-alpha.29 (Windows x64, development prerelease)

## Corrected: the workspace IS the archive root

Alpha.28 appended an extra `models/` level inside the configured workspace
(`...\models\models\Unknown Creator\...`). The configured workspace is now
always the archive root, whatever its name:

```
<workspace>/<Creator Name>/<Model Name>/STL/
<workspace>/<Creator Name>/<Model Name>/Images/
<workspace>/<Creator Name>/<Model Name>/model_<id>.json
<workspace>/_metadata/
<workspace>/_downloaded/
```

No special-casing: a workspace literally named "models" is used directly,
with a regression test proving no extra level is appended.

## Corrected: creator resolution from real MMF metadata

Alpha.28's synthetic fixtures did not cover real catalog shapes, so real
models landed in "Unknown Creator". Now:

- Every creator shape observed in MMF catalog and object metadata is
  recognized: nested `creator`/`profile`/`author`/`owner`/`user` objects and
  the flat catalog fields (`creator_id`, `creator_name`, `creator_username`).
- The **authenticated catalog index** backs this up: every catalog load
  records each model's creator into `<workspace>/_metadata/creator_index.json`,
  and the layout layer falls back to it when a model's own object metadata
  carries no creator field. This is data from the user's own authenticated
  library — never the GUI selection — so entire-library downloads resolve
  creators exactly like filtered ones.
- Creator identity is preserved through metadata processing: the compact
  model JSON normalizes whichever shape the source used.
- "Unknown Creator" is used only when the creator genuinely cannot be
  determined, with an explicit `[META] Creator could not be determined for
  model <id>` diagnostic in the run log.
- New regression fixtures use the real-world shapes (flat catalog fields,
  index-only resolution, genuinely-unresolvable), not invented schemas.

## Corrected: recovery from the malformed alpha.28 structure

The migration now **repairs** alpha.28 output without re-downloading
anything: each creator folder (with its complete STL/Images/model JSON
structure) moves up exactly one level in a single journaled move; alpha.28
`_metadata/` and `_downloaded/` contents join the root-level locations; the
empty `models/` directory is removed only when everything moved. All
safety properties hold: byte-for-byte moves, conflict-safe, resumable via
the journal, preview before apply. The original flat `stl_files/` migration
is unchanged. Step 2 also adopts an existing alpha.28 model directory so
nothing re-downloads before the user runs the migration.

## Verification

10 archive-layout acceptance tests (including the alpha.28 repair, the
"models"-named workspace, and real-world creator shapes) plus all other
node/shell regression suites exit 0 locally and on Windows CI on the exact
release commit, including the packaged Windows application startup smoke.

## Unchanged

Download engine, authentication mechanisms, archive integrity checks,
destination security (no allowlist changes), credential storage.
