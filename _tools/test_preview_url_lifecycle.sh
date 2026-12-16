#!/usr/bin/env bash
# Preview-image URL lifecycle and duplicate-asset-identity regression tests.
# Covers: the 11-character "invalid-url" sentinel regression from alpha.26
# (legitimate public image URLs containing spaces or non-ASCII characters were
# discarded wholesale), the ledger lifecycle, and stable asset-identity
# deduplication rules.
set -o pipefail

SCRIPT_DIR="$(cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" || { echo "FAIL: cannot locate repository root" >&2; exit 1; }
ROOT="$(mktemp -d)" || { echo "FAIL: mktemp -d" >&2; exit 1; }
trap 'rm -rf -- "$ROOT"' EXIT
JQ_CMD="$(command -v jq)" || { echo "FAIL: jq not on PATH" >&2; exit 1; }
export JQ_CMD
pass=0; fail=0

check() { # name expected actual
    if [[ "$2" == "$3" ]]; then
        echo "  PASS  $1"; pass=$((pass+1))
    else
        echo "  FAIL  $1"; echo "        expected: $2"; echo "        actual:   $3"; fail=$((fail+1))
    fi
}

b64() { printf '%s' "$1" | "$JQ_CMD" -Rr '@base64'; }

# ---------------------------------------------------------------------------
# decode_download_url: spaces and non-ASCII are percent-encoded, not discarded

FUNCS="$ROOT/http-functions.sh"
awk '/^decode_download_url\(\) \{/ { emit=1 } emit { print } /^ Jak$|^\}$/ { if (emit && $0 == "}") { emit=0 } }' \
    "$SCRIPT_DIR/mmf-http.sh" > "$FUNCS" 2>/dev/null || true
# Fall back to sourcing the whole module in a scratch SCRIPT_DIR (it only
# defines functions at source time).
mkdir -p "$ROOT/bin"
cat > "$ROOT/run_decode.sh" <<'HARNESS'
set -u
JQ_CMD="$(command -v jq)"
SCRIPT_DIR="$1"
source "$SCRIPT_DIR/mmf-http.sh" || exit 97
b64() { printf '%s' "$1" | "$JQ_CMD" -Rr '@base64'; }
while IFS='|' read -r name url expected; do
    [[ -z "$name" ]] && continue
    actual="$(decode_download_url "$(b64 "$url")")"
    if [[ "$actual" == "$expected" ]]; then
        echo "PASS $name"
    else
        echo "FAIL $name expected=[$expected] actual=[$actual]"
    fi
done < "$2"
HARNESS

cat > "$ROOT/decode_cases.txt" <<'CASES'
clean-url|https://dl4.myminifactory.com/object-images/example.jpg|https://dl4.myminifactory.com/object-images/example.jpg
space-in-filename|https://dl4.myminifactory.com/object-images/My Model Render.jpg|https://dl4.myminifactory.com/object-images/My%20Model%20Render.jpg
non-ascii-filename|https://dl4.myminifactory.com/object-images/Mödel Render.jpg|https://dl4.myminifactory.com/object-images/M%C3%B6del%20Render.jpg
query-preserved|https://dl4.myminifactory.com/a.jpg?w=800&h=600|https://dl4.myminifactory.com/a.jpg?w=800&h=600
trailing-whitespace-trimmed|https://dl4.example.com/a.jpg |https://dl4.example.com/a.jpg
CASES
# the control-character case needs a real control byte: build it with jq
"$JQ_CMD" -rn '"control-character-fail-closed|" + "https://dl4.example.com/a\u0001b.jpg" + "|invalid-url"' >> "$ROOT/decode_cases.txt"
# redaction sentinels pass through verbatim (never percent-encoded into a
# parseable-looking value; alpha.26 regression guard)
"$JQ_CMD" -rn '"redaction-sentinel-verbatim|" + "[URL redacted]" + "|[URL redacted]"' >> "$ROOT/decode_cases.txt"
"$JQ_CMD" -rn '"invalid-url-sentinel-verbatim|invalid-url|invalid-url"' >> "$ROOT/decode_cases.txt"

decode_out="$(bash "$ROOT/run_decode.sh" "$SCRIPT_DIR" "$ROOT/decode_cases.txt" 2>&1)"
decode_exit=$?
echo "$decode_out" | sed 's/^/        /'
if [[ "$decode_exit" -ne 0 ]]; then
    echo "  FAIL  decode harness exited $decode_exit"; fail=$((fail+1))
fi
while IFS= read -r line; do
    [[ "$line" == PASS* ]] && pass=$((pass+1))
    if [[ "$line" == FAIL* ]]; then
        echo "  FAIL  $line"
        fail=$((fail+1))
    fi
done <<< "$decode_out"

# ---------------------------------------------------------------------------
# Ledger lifecycle: resolved image entries leave, other entries stay.
# The per-model ledger lives at <models>/_metadata/<id>_missing_supplementary_assets.txt.
LEDGER="$ROOT/776037_missing_supplementary_assets.txt"
cat > "$LEDGER" <<'ENTRIES'
2026-12-16T10:00:00Z kind=image host=unknown-host reason=destination-policy model=776037 asset=image_1
2026-12-16T10:00:01Z kind=image host=dl4.myminifactory.com reason=transfer-failed model=776037 asset=image_2
2026-12-16T10:00:02Z kind=zip host=dlcc.myminifactory.com reason=destination-policy model=776037 asset=Archive.zip
ENTRIES

FUNCS2="$ROOT/step2-functions.sh"
awk '/^TEST_MODE=false$/ { emit=1 } /^# Step 2 entry point$/ { exit } emit { print }' \
    "$SCRIPT_DIR/mmf_download_stl_files_enhanced.sh" > "$FUNCS2" || { echo "FAIL: awk extraction of Step 2 functions" >&2; exit 1; }
# shellcheck disable=SC1090
source "$FUNCS2" || { echo "FAIL: source extracted Step 2 functions" >&2; exit 1; }
declare -F prune_resolved_supplementary_assets >/dev/null || { echo "FAIL: prune_resolved_supplementary_assets not defined" >&2; exit 1; }
declare -F asset_identity_state >/dev/null || { echo "FAIL: asset_identity_state not defined" >&2; exit 1; }

prune_resolved_supplementary_assets "$ROOT" "776037"
remaining="$(cat "$LEDGER" 2>/dev/null || true)"
check "ledger pruning keeps non-image entries" "1" "$(grep -c 'kind=zip' <<< "$remaining")"
check "ledger pruning removes resolved image entries" "0" "$(grep -c 'kind=image' <<< "$remaining" || true)"

# re-appending this run's failures works after pruning (the ledger lands in
# the _metadata/ subdirectory when MODELS_ROOT is unset in the harness)
model_dir="$ROOT"
record_missing_supplementary_asset "776037" "image" "https://dl4.myminifactory.com/object-images/x.jpg" "destination-policy" "image_1"
check "ledger accepts fresh entries after pruning" "1" "$(grep -c 'kind=image' "$ROOT/_metadata/776037_missing_supplementary_assets.txt")"

# ---------------------------------------------------------------------------
# Stable asset identities: dedupe by route, never by filename or size

reset_model_asset_identities
check "fresh identity is new" "new" "$(asset_identity_state "https://dlcc.example.com/a.zip")"
remember_asset_identity "https://dlcc.example.com/a.zip" 0
check "remembered-but-unverified identity is attempted" "attempted" "$(asset_identity_state "https://dlcc.example.com/a.zip")"
check "a different route with the same filename is NOT a duplicate" "new" "$(asset_identity_state "https://dlcc.example.com/b.zip")"
remember_asset_identity "https://dlcc.example.com/a.zip" 1
check "verified identity is verified" "verified" "$(asset_identity_state "https://dlcc.example.com/a.zip")"
reset_model_asset_identities
check "reset clears identities" "new" "$(asset_identity_state "https://dlcc.example.com/a.zip")"
check "empty identity is never tracked" "new" "$(asset_identity_state "")"

# Same filename and same size but a DIFFERENT route must stay distinct: the
# collision mechanism (name-1.zip) applies instead of deduplication.
remember_asset_identity "https://dlcc.example.com/one.zip" 1
check "identical filename+size with distinct route stays distinct" "new" "$(asset_identity_state "https://dlcc.example.com/two.zip")"

# ---------------------------------------------------------------------------
# Step-1 metadata repair trigger: sentinel image URLs force a metadata refresh

METADATA_FIXTURE="$ROOT/model_776037.json"
"$JQ_CMD" -n '{id: "776037", name: "Fixture", images: [{original: {url: "invalid-url"}}, {original: {url: "https://dl4.myminifactory.com/ok.jpg"}}], files: {items: [{filename: "a.stl", download_url: "https://www.myminifactory.com/download/776037?downloadfile=a.stl"}]}}' > "$METADATA_FIXTURE"
sentinel_images="$($JQ_CMD -r '[.images[]? | (.original.url // "") | select(. == "invalid-url" or . == "[URL redacted]")] | length' "$METADATA_FIXTURE")"
check "sentinel image detection counts damaged entries" "1" "$sentinel_images"
clean_metadata="$ROOT/model_clean.json"
"$JQ_CMD" -n '{id: "1", name: "Clean", images: [{original: {url: "https://dl4.myminifactory.com/ok.jpg"}}], files: {items: []}}' > "$clean_metadata"
clean_count="$($JQ_CMD -r '[.images[]? | (.original.url // "") | select(. == "invalid-url" or . == "[URL redacted]")] | length' "$clean_metadata")"
check "clean metadata triggers no repair" "0" "$clean_count"

echo ""
echo "pass=$pass fail=$fail"
[[ "$fail" -eq 0 ]]
