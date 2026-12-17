# Investigation: model 102539 STL size discrepancies (reciprocal size pairs)

## Scope

Live testing reported "size discrepancies" for model 102539, including exact
reciprocal size matches between:

- `barbarian-hollow.stl` and `wizard-hollow.stl`
- `barbarian.stl` and `cleric-hollow.stl`
- `monk-hollow.stl` and `warlock-hollow.stl`
- `monk.stl` and `ranger-hollow.stl`

Visual inspection by the operator confirmed the model identities are
correct — the barbarian file is a barbarian, the wizard file is a wizard.
No swapped asset identities occurred. This document records the confirmed
code-path analysis and the conclusion.

## Confirmed: filenames, asset routes and payloads stay associated

Verified by tracing the pipeline and by a targeted regression test
(`_tools/test_asset_association.js`) that deliberately shuffles metadata
entries and swaps their declared sizes pairwise:

1. **Metadata extraction binds all fields per entry.**
   `mmf_download_stl_files_enhanced.sh` extracts download data with one jq
   expression that emits a single record per `files.items[]` object:
   base64-encoded filename, base64-encoded download URL, declared size —
   all read from the same JSON object. Base64 cannot contain `|`, so the
   `IFS='|' read` field split cannot bleed one field into another.

2. **No sorting or reordering.** The download loop iterates `download_data`
   in metadata order; there is no `sort` anywhere on that stream. Any
   size-based reordering bug is structurally impossible.

3. **Deduplication is route-based, never size- or filename-based.**
   `asset_identity_state()` keys on the resolved download URL only. Two
   metadata entries with the same route are treated as the same asset; two
   entries with different routes are always distinct files regardless of
   declared size. A wrong declared size therefore cannot cause a
   cross-association or a wrong skip.

4. **Sanitization is per-entry.** `sanitize_filename` operates on the
   current entry's filename; name collisions are resolved within the entry
   (`[NAME] ... -> ...` diagnostic) and never move payloads between names.

5. **The transfer handoff is one-to-one.** Each loop iteration passes
   exactly one URL and one output path to the transfer worker
   (NUL-separated `url\0cookie` on stdin, output path as argv). The worker
   writes the response body to that path only. The generated model archive
   then packages each downloaded file under its own sanitized name
   (asserted by the regression test: every archive entry contains its own
   distinct payload).

6. **Declared sizes are advisory only.** A size mismatch produces a
   `[NOTE] ... metadata may be stale` diagnostic and never alters routing,
   dedupe, or file identity.

## Conclusion: likely upstream MMF metadata inconsistency

The reciprocal size pairs are most plausibly an inconsistency in MMF's own
metadata for this model: the `size` fields of several `files.items[]`
entries appear to be swapped relative to the actual assets served (e.g. the
size recorded for `barbarian-hollow.stl` matches the bytes of
`wizard-hollow.stl` and vice versa). The downloaded payloads themselves are
correct — confirmed visually by the operator — and the application preserves
them byte-for-byte under their correct names.

Consistent with the operator's instruction, declared-size mismatches are
treated as advisory warnings; no strict metadata-size validation exists and
none will be reinstated. The structural STL check accepts any transferred
payload and rejects only empty files and HTML/login/error responses.
