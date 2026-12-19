#!/usr/bin/env bash
# Filenames MyMiniFactory actually serves, against the sanitiser.
#
# The rule that matters: the output must be pure ASCII. curl on Windows cannot
# write a path containing non-ASCII bytes -- asked for "Бeз_имeни-1.jpg" it
# reports success and silently creates "_e____e__-1.jpg", so the caller cannot
# find the file it just downloaded and the whole run stops. Anything that
# leaks a non-ASCII byte here is that bug coming back.
set -o pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/mmf_download_stl_files_enhanced.sh"
FUNCS="$(mktemp)"
trap 'rm -f "$FUNCS"' EXIT

# Load the production sanitizer functions without running the script's startup.
awk '/^_fold_homoglyphs\(\)/ { emit = 1 }
     /^FOLDER_NAMING_FORMAT=/ { exit }
     emit { print }' "$SRC" > "$FUNCS"
source "$FUNCS" || exit 1
declare -F sanitize_filename >/dev/null || exit 1

pass=0; fail=0
check() { # input expected
    local got; got="$(sanitize_filename "$1")"
    if [[ "$got" == "$2" ]]; then
        printf '  PASS  %-30s -> %s\n' "$1" "$got"; pass=$((pass+1))
    else
        printf '  FAIL  %-30s -> %s (expected %s)\n' "$1" "$got" "$2"; fail=$((fail+1))
    fi
}

ascii_only() { # input
    local got; got="$(sanitize_filename "$1")"
    # Non-ASCII presence check via a byte-range tr delete: the bracket-
    # expression form evaluates through the locale collator, which bash 3.2
    # (macOS /bin/bash) orders differently and misclassified pure-ASCII
    # output as containing non-ASCII.
    local non_ascii
    non_ascii="$(printf '%s' "$got" | LC_ALL=C tr -d '\0-\177')"
    if [[ -n "$non_ascii" ]]; then
        printf '  FAIL  non-ASCII survived: %s -> %s\n' "$1" "$got"; fail=$((fail+1))
    else
        printf '  PASS  pure ASCII out: %-22s -> %s\n' "$1" "$got"; pass=$((pass+1))
    fi
}

echo "=== the case that stopped a 676-model run ==="
check $'Бeз_имeни-1.jpg' 'Bez_imeni-1.jpg'

echo "=== Cyrillic transliterates rather than becoming underscores ==="
check $'Без имени-2.png' 'Bez_imeni-2.png'
check $'Щит и меч.zip'   'Shchit_i_mech.zip'

echo "=== accented Latin keeps its letters ==="
check $'Café.stl'        'Cafe.stl'
check $'Müller Señor.stl' 'Muller_Senor.stl'
check $'Straße.zip'      'Strasse.zip'

echo "=== Greek lookalikes in Roman numerals still fold (pre-existing rule) ==="
check $'Crypt ΙΙ.stl'         'Crypt_II.stl'

echo "=== ordinary names are untouched ==="
check 'plain_v2.stl'                 'plain_v2.stl'
check 'Example Corner Set.zip'       'Example_Corner_Set.zip'
check 'part-a_v1.1.stl'              'part-a_v1.1.stl'

echo "=== anything else degrades to ASCII rather than breaking the run ==="
ascii_only $'日本語.jpg'
ascii_only $'emoji 🎲 dice.stl'
ascii_only $'Ελληνικά.stl'
ascii_only $'混合 mixed Бeз.zip'

echo
echo "passed: $pass   failed: $fail"
[[ "$fail" -eq 0 ]]
