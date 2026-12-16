# Bulk Downloader 2.1.0-alpha.26 (Windows x64, development prerelease)

## New: Browse Creators

Previously the user had to know a creator's numeric MMF ID and copy it by
hand — an unacceptable workflow for a user-facing application.

### What changed

- **Searchable creator selector** replaces the mandatory numeric creator ID
  input. The user searches by name, picks a creator, and their models load
  directly; the creator ID is resolved internally and never shown as
  something the user must obtain.
- **Automatic discovery**: the creator index is built from the user's owned
  library using the existing authenticated catalog retrieval (account
  verification, paginated data-library feed, progress events) — no new or
  undocumented endpoints.
- **Alphabetical listing** with the number of owned models per creator
  (from the deduplicated catalog items).
- **Case-insensitive partial search** across creator name, username and ID.
- **Session-scoped index cache**: re-opening the browser or switching
  creators never re-fetches the library; switching creators loads only that
  creator's models (per-creator model cache from alpha.24).
- **Refresh Creators** re-discovers newly acquired content on demand.
- **Honest completeness**: an index built from an unpaginated or partially
  failed feed is explicitly reported as incomplete (with a Refresh hint);
  a failed retrieval is never presented as an index.
- **Clearing the selection keeps the index**: the creator switch reset from
  alpha.24 no longer invalidates the creator index or model caches — only
  the selection and list state reset.
- Workspace authorization, download history, settings, disk reserve,
  Archive Mode and existing files are untouched.

### Regression tests (`_tools/test_creator_browser.js`)

Creator extraction, deduplication by creator ID, alphabetical
case-insensitive sorting with numeric tie-breaks, model counts per creator,
case-insensitive partial search, selection resolution by ID, index
completeness reporting (unpaginated/failed feeds), session-scoped cache
isolation, refresh bypass, and the reset-preserves-index contract.

## Verification

23 node suites (116 tests) + 4 shell suites — all exit 0; Windows CI green
including the production main-process startup smoke and the packaged
application startup smoke.

## Unchanged

Download engine, authentication mechanisms and archive integrity checks.
