#!/usr/bin/env bash
# Regression tests for the shell -> worker credential handoff (mmf-http.sh).
#
# Alpha.20 live evidence: creator-supplied ZIP per-file downloads failed with
# missing-scoped-cookie (route=mmf-account, hop=0) because the shell decided
# cookie-need with its own strict URL regexes. Any approved route the regexes
# did not recognise went out WITHOUT cookies while the worker still classified
# it as account-bearing. The fix forwards the scoped cookie for all account
# purposes and lets the Electron policy decide where cookies may be attached.
#
# These tests exercise the REAL shell handoff (read_mmf_cookie,
# scoped_mmf_cookie, NUL framing on the worker's stdin) using a stub runtime
# in place of the transfer worker. Fixture credentials only; no network.
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd -P)"
FIXTURE_COOKIE='PHPSESSID=fixture-php; cf_clearance=fixture-cf'
PASS=0
FAIL=0

note() { printf '%s\n' "$*"; }
ok() { PASS=$((PASS + 1)); note "ok - $1"; }
bad() { FAIL=$((FAIL + 1)); note "not ok - $1"; }

# Stub transfer worker: captures the NUL-framed stdin (url, secret), checks
# the secret WITHOUT printing any credential value, and reports its verdict
# through the same status-file channel the real worker uses.
STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT
cat > "$STUB_DIR/stub-runtime.sh" <<'STUB'
#!/usr/bin/env bash
chunks=()
while IFS= read -r -d '' chunk || [[ -n "$chunk" ]]; do
    chunks+=("$chunk")
done
url="${chunks[0]:-}"
secret="${chunks[1]:-}"
out="${STUB_ASSERT_FILE:?}"
{
    printf 'url=%s\n' "$url"
    if [[ "$secret" == "PHPSESSID=fixture-php; cf_clearance=fixture-cf" ]]; then
        printf 'cookie=fixture-scoped\n'
    elif [[ -z "$secret" ]]; then
        printf 'cookie=empty\n'
    else
        printf 'cookie=other\n'
    fi
} > "$out"
printf '200 \n'
STUB
chmod +x "$STUB_DIR/stub-runtime.sh"

run_handoff() {
    local purpose="$1" url="$2" expect_cookie="$3" label="$4"
    local assert_file="$STUB_DIR/assert-$label.txt"
    rm -f "$assert_file"
    local exit_code=0
    bash -c '
        set -euo pipefail
        source "$1"
        read_mmf_cookie < <(printf "%s\n" "$2")
        SCRIPT_DIR="$3"
        export STUB_ASSERT_FILE="$8"
        MMF_HTTP_ELECTRON="$4" MMF_HTTP_RESULT="" mmf_http_download "$5" "$6" "$7" "application/octet-stream"
    ' fixture \
        "$REPO_ROOT/mmf-http.sh" \
        "$FIXTURE_COOKIE"         "$REPO_ROOT"         "$STUB_DIR/stub-runtime.sh"         "$purpose" "$url" "$STUB_DIR/out-$label.bin" "$assert_file" > /dev/null 2>&1 || exit_code=$?
    printf 'exit=%s\n' "$exit_code"
    if [[ -f "$assert_file" ]]; then cat "$assert_file"; fi
}

handoff_case() {
    local purpose="$1" url="$2" expect="$3" label="$4"
    local observed
    observed="$(run_handoff "$purpose" "$url" "" "$label")"
    if [[ "$observed" == *"exit=0"* && "$observed" == *"cookie=$expect"* ]]; then
        ok "$label forwards $expect credentials to the transfer worker"
    else
        bad "$label (expected exit=0 cookie=$expect, observed: $(echo "$observed" | tr '\n' ' '))"
    fi
}

# Canonical per-file creator-ZIP route: the exact shape that failed live in
# alpha.20 with missing-scoped-cookie.
handoff_case file \
    "https://www.myminifactory.com/download/221153?downloadfile=Northem_FemaleReaper.zip" \
    "fixture-scoped" "canonical-creator-zip"
handoff_case file \
    "https://www.myminifactory.com/download/350774?downloadfile=Wizard.zip" \
    "fixture-scoped" "canonical-creator-zip-second"
handoff_case whole-model \
    "https://www.myminifactory.com/download/221153" \
    "fixture-scoped" "whole-model"
handoff_case metadata \
    "https://www.myminifactory.com/api/v2/objects/221153" \
    "fixture-scoped" "metadata"

# Public image transfers never receive account cookies.
handoff_case image \
    "https://dl4.myminifactory.com/object-images/fixture.webp" \
    "empty" "image-no-cookies"

# The URL itself must survive the handoff byte-for-byte (query included).
zip_url="https://www.myminifactory.com/download/278628?downloadfile=PInupKnight.zip"
observed="$(run_handoff file "$zip_url" "" "url-integrity")"
if [[ "$observed" == *"url=$zip_url"* ]]; then
    ok "handoff preserves the full per-file URL including its query"
else
    bad "url integrity (observed: $(echo "$observed" | tr '\n' ' '))"
fi

# Malformed / ambiguous cookies are forwarded as unusable (empty): the worker
# owns the decision and reports sanitized credential diagnostics.
for bad_cookie in "PHPSESSID=only-one" "PHPSESSID=a; PHPSESSID=b; cf_clearance=c" "garbage-input"; do
    assert_file="$STUB_DIR/assert-malformed.txt"
    rm -f "$assert_file"
    exit_code=0
    bash -c '
        set -euo pipefail
        source "$1"
        read_mmf_cookie < <(printf "%s\n" "$2")
        SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$1")" && pwd -P)"
        export STUB_ASSERT_FILE="$5"
        MMF_HTTP_ELECTRON="$3" mmf_http_download file "https://www.myminifactory.com/download/221153?downloadfile=Northem_FemaleReaper.zip" "$4" "application/octet-stream"
    ' fixture "$REPO_ROOT/mmf-http.sh" "$bad_cookie" "$STUB_DIR/stub-runtime.sh" \
        "$STUB_DIR/out-malformed.bin" "$assert_file" > /dev/null 2>&1 || exit_code=$?
    if [[ "$exit_code" -eq 0 ]] && grep -q "cookie=empty" "$assert_file"; then
        ok "malformed cookie input is forwarded as unusable (worker decides)"
    else
        bad "malformed cookie input handling (exit=$exit_code)"
    fi
done

# No cookie at all: read_mmf_cookie must still stop the run before any spawn.
no_cookie_exit=0
bash -c '
    set -euo pipefail
    source "$1"
    read_mmf_cookie < /dev/null || exit 90
    exit 0
' fixture "$REPO_ROOT/mmf-http.sh" > /dev/null 2>&1 || no_cookie_exit=$?
if [[ "$no_cookie_exit" -eq 90 ]]; then
    ok "absent cookie input stops before any transfer"
else
    bad "absent cookie input handling (exit=$no_cookie_exit)"
fi

note ""
note "credential handoff: $PASS passed, $FAIL failed"
if [[ "$FAIL" -ne 0 ]]; then
    exit 1
fi
exit 0
