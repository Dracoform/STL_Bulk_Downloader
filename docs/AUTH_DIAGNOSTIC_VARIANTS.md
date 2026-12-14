# Authentication diagnostic variants (live testing)

alpha.8/alpha.9 live results (`stage: jwt-empty`, cookies present, page
loaded, log containing only `isolated-world-empty`, and **no api-key events
at all**) rule out post-load hydration timing and show MMF issued no
shop-manager requests during the tested flow. Two things now distinguish the
remaining hypotheses directly:

1. **A GUI variant selector** (Step 1) — no environment variables needed:
   - **Hardened (default)** — current security policy.
   - **Baseline sequence (2.0.14 reference)** — a controlled reference
     implementation of the original authentication sequence: main-world JWT
     read, global publishable-key capture, no navigation gate. Downstream
     credential containment (encrypted credential store, fail-closed routing,
     redaction) is unchanged.
   - Three single-change variants (main-world JWT read / global key capture /
     no navigation gate) to isolate individual restrictions.
   - **Baseline: persistent partition** requires an app restart to take
     effect; the app says so when selected.
2. **Storage and cookie censuses** — every capture now records:
   - whether `localStorage` still contains `medusa_auth_token`
     (`medusa-key-present` / `medusa-key-absent`) and the **names** of up to
     40 localStorage + 20 sessionStorage keys;
   - the **names** of all cookies in the session partition.
   This answers directly whether MMF changed its authentication mechanism
   (e.g. token moved out of `medusa_auth_token`) without exposing any value.

The diagnostics block always names the **active variant**; the event log
(see below) follows every capture.

## Event log (sanitized)

Origins and reason codes only — never credentials, query strings, signed
URLs, or token values:

- `main-navigation`, `frame-navigation`, `redirect`: `allowed` /
  `origin-mismatch` / `insecure-scheme` / `embedded-credentials` /
  `allowed-gate-disabled`.
- `popup`: `denied`.
- `api-key`: `captured` / `captured-global` / `no-window` /
  `window-destroyed` / `page-origin-mismatch` / `not-main-frame` /
  `unexpected-host` / `missing-header` / `kept-across-navigation`.
- `jwt-read`: `isolated-world-present` / `isolated-world-empty` /
  `main-world-present` / `main-world-empty` / `navigation-changed` /
  `page-origin-mismatch` / `window-destroyed` / `origin-null-response` /
  error names.
- `key-census`: `medusa-key-present` / `medusa-key-absent` /
  `storage-unreadable`, with key names.
- `cookie-census`: cookie names.
- `variant`: `set` / `partition-needs-restart`.

## Interpreting results

- `medusa-key-absent` in the census means **MMF changed its mechanism** — the
  token is no longer under `medusa_auth_token` in localStorage, and the key
  names list will show where it went (or that it is absent everywhere).
- Baseline sequence succeeding while Hardened fails means the regression is
  inside the capture path restrictions; then the single-change variants
  identify which one.
- Environment variables still work for automated runs
  (`MMF_AUTH_DIAG_MAINWORLD_JWT=1`, `MMF_AUTH_DIAG_GLOBAL_PK=1`,
  `MMF_AUTH_DIAG_ALLOW_NAV=1`, `MMF_AUTH_DIAG_PERSIST_PARTITION=1`).

