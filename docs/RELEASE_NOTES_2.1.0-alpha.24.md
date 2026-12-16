# Bulk Downloader 2.1.0-alpha.24 (Windows x64, development prerelease)

## Usability fix: switching creators no longer requires a restart

Alpha.23 live evidence: after downloading one creator's models, the Clear
button only emptied the model list — the creator ID filter, the search
field and the finished batch state survived, so switching to another
creator appeared to require closing the application and signing in again.

### Fixed

- **Clear model list now performs a full creator-switch reset**: the
  creator ID filter, the model search field and the model list are
  cleared; the selected IDs, the completed/partial batch state and the
  pipeline progress reset to idle.
- **Guards**: a creator switch during an active or paused download asks
  for confirmation and stops the current batch safely first; if the batch
  cannot be stopped, the selection is left untouched.
- **Session, workspace and data are preserved**: the authenticated MMF
  session, the authorized workspace, application settings (disk reserve,
  Archive Mode), downloaded files and the persistent download ledger are
  all untouched by the reset. No re-login, no application restart.
- **No unnecessary library reload**: a session-scoped catalog cache (main
  process, keyed by session generation, load mode and creator filter) now
  serves a previously loaded catalog for the same creator without any
  network request. Switching to a different creator loads only that
  creator; the cache is invalidated on session change and explicitly on
  the creator-switch reset.
- The reset logic lives in a DOM-free module (`gui/creator-selection.js`)
  shared with the regression tests; the previous batch outcome is
  deliberately not carried into the new selection.

### Regression tests (`_tools/test_creator_switching.js`)

- Switching creators within one authenticated session: each load returns
  only its own creator's models, no cross-creator leakage, one profile
  authentication per load.
- Catalog cache: reuse of a loaded catalog without network; different
  creator is a cache miss; a session change never serves stale entries;
  the creator-switch reset clears the cache.
- Reset semantics after a completed and a partially completed batch:
  fields and batch state cleared, all preservation guarantees asserted.
- A switch is blocked while a download is active or paused.

## Verification

22 node suites (105 tests) + 4 shell suites — all exit 0; Windows CI green
on the exact release commit (verified before tagging) including the
real-Electron preload runtime smoke.

## Unchanged

Download engine, authentication mechanisms, archive integrity checks,
archive reuse, metadata repair, disk reserve, Archive Mode and all
security controls.
