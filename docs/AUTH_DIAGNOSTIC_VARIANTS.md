# Authentication diagnostic variants (live testing)

alpha.8 live testing showed `stage: jwt-empty` with cookies present and the
page loaded, even with the hydration retry. That rules out post-load timing
and leaves the hardened restrictions themselves as suspects. This build adds
a sanitized event log plus four opt-in diagnostic variants, each of which
re-enables **exactly one** pre-hardening behavior from the 2.0.14 baseline
(`3903f00`), so a live session can identify the breaking restriction.

All variants are off by default. Enabling one never weakens filesystem
safety, download integrity, credential storage protections, or the
window/frame sandbox itself.

## How to run

Set **one** environment variable per test session, start the app, sign in,
open your MMF profile page once, then click **Capture session**:

| Variable | Behavior re-enabled (baseline behavior) | What it isolates |
|---|---|---|
| `MMF_AUTH_DIAG_MAINWORLD_JWT=1` | JWT read via `executeJavaScript` in the page's main world | Isolated-world (`executeJavaScriptInIsolatedWorld`) storage visibility |
| `MMF_AUTH_DIAG_GLOBAL_PK=1` | Publishable key captured from any shop-manager request (no window binding, no main-frame-only check, no clearing on navigation) | Main-frame-only + window-bound key capture |
| `MMF_AUTH_DIAG_ALLOW_NAV=1` | No strict single-origin navigation gate on auth windows | Rejected navigations/redirects breaking the login flow |
| `MMF_AUTH_DIAG_PERSIST_PARTITION=1` | Baseline persistent partition `persist:mmf-auth` | Session partition change (ephemeral `mmf-auth`) |

Report for each run:

1. The diagnostics line from Step 1 (stage, cookies/JWT/key presence, page loaded).
2. The event log lines below it (`kind: reason @ origin`).
3. Which variant was active (the app prints "Diagnostic variants active: …").

## What the event log contains

- `main-navigation`, `frame-navigation`, `redirect`: `allowed` / `origin-mismatch`
  / `insecure-scheme` / `embedded-credentials` / `allowed-gate-disabled`, with
  the **origin** of the destination.
- `popup`: `denied` with the origin.
- `api-key`: `captured` / `captured-global` / `no-window` / `window-destroyed`
  / `page-origin-mismatch` / `not-main-frame` / `unexpected-host` /
  `missing-header` / `kept-across-navigation`.
- `jwt-read`: `isolated-world-present` / `isolated-world-empty` /
  `main-world-present` / `main-world-empty` / `navigation-changed` /
  `page-origin-mismatch` / `window-destroyed` / `origin-null-response` /
  error names.

Origins only — never credentials, query strings, signed URLs, or token
values.

## Expected discriminating results

- **Isolated-world read is the regression** if, with
  `MMF_AUTH_DIAG_MAINWORLD_JWT=1`, the log shows
  `jwt-read: isolated-world-empty` followed by
  `jwt-read: main-world-present` and the capture succeeds.
- **PK capture binding is the regression** if, with
  `MMF_AUTH_DIAG_GLOBAL_PK=1`, the log shows `api-key: no-window` (requests
  issued from outside the auth window, e.g. by a service worker) turning into
  `captured-global`, and the capture succeeds.
- **Navigation gate is the regression** if, with `MMF_AUTH_DIAG_ALLOW_NAV=1`,
  the log shows previously rejected `main-navigation`/`redirect`/`popup`
  decisions whose absence lets the flow complete.
- **Partition is the regression** only if the same run loses cookies/JWT
  across an app restart with `MMF_AUTH_DIAG_PERSIST_PARTITION=1` but not
  without it.
