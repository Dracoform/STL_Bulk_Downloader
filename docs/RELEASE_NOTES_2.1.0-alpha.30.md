# Bulk Downloader 2.1.0-alpha.30 (Windows x64, development prerelease)

## Corrected: model 93540 (Free Detailed Skull) download failure

Two root causes, both confirmed from the live diagnostics and the code:

1. **Whole-model redirect to a per-file CDN asset was rejected.** The
   account download route legitimately redirects (302) to a per-file signed
   asset on MyMiniFactory's own CDN family (e.g. `dlcc.myminifactory.com`)
   instead of the generated-zips path for single-file models. The
   destination policy now follows such redirects for whole-model transfers
   under exactly the security model already used for per-file assets: exact
   HTTPS authority under myminifactory.com, cookies never attached to CDN
   routes, signed query preserved verbatim, hop limit and private-address
   rejection unchanged. A non-standard-port gap in the asset-host allowlist
   (e.g. `host:8443`) was found during review and closed for all asset
   classes.

2. **A successful transfer was rejected by local structural validation and
   misreported.** The 108 MiB `skull-armians.stl` payload transferred
   completely (status 200, `application/octet-stream`, attachment), then
   the STL structure check rejected it and the generic error handler
   reported "curl exit 1, HTTP unknown" — indistinguishable from a network
   failure. Per the archival-preservation policy, the structural check now
   rejects only payloads that are clearly NOT the requested asset (empty
   files, HTML/login/error responses); every STL structural anomaly
   (unexpected triangle counts, trailing/padded data, metadata size
   discrepancies, ASCII/binary ambiguity) is an advisory warning and the
   original payload is preserved byte-for-byte. Validation failures use a
   distinct exit code (24) with sanitized diagnostics explicitly stating
   that the HTTP transfer completed successfully. The slicer is responsible
   for determining whether a downloaded model is usable.

The failed model is recovered on a subsequent run without re-downloading
other verified models (existing completion-reconciled resume). The
partial-completion exit-code-5 behavior is unchanged.

## Investigation: model 102539 size discrepancies (no defect)

`docs/INVESTIGATION_102539_SIZE_PAIRS.md` documents the confirmed
analysis: filenames, asset routes, declared sizes and payloads remain
correctly associated through metadata parsing, sanitization, deduplication
(route-based, never size- or filename-based), URL resolution and download
execution. A targeted regression test feeds deliberately shuffled metadata
entries with pairwise-swapped declared sizes and distinct STL payloads and
proves every filename keeps its own payload. The reciprocal size pairs are
therefore a likely upstream MMF metadata inconsistency; declared sizes
remain advisory. Live-unverified: the fix for model 93540 needs one real
download run to confirm.

## Already shipped in alpha.29 (included in this build)

The "Load Models" button stuck at "Loading..." after changing creators is
fixed via a generation-guarded loading-state controller
(`gui/load-button-state.js`): guaranteed cleanup on every exit path, the
label always reflects the current selection, cached retrieval follows the
same transitions, stale responses never overwrite a newer run or a newly
selected creator. Targeted regression tests:
`_tools/test_load_button_state.js`.

## Unchanged

Working hierarchical archive layout and creator resolution, migration,
incremental recovery, authentication, archive integrity checks, destination
security, credential containment, filesystem protection. No merge into main.
