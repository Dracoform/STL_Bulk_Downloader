#!/usr/bin/env bash
# mmf_update_plan.sh — pure metadata comparison engine for incremental model
# update detection.
#
# Usage: mmf_update_plan.sh ARCHIVED_METADATA.json FRESH_METADATA.json
#
# Prints EXACTLY ONE line of compact JSON (the update plan) to stdout and
# exits 0. On malformed or missing input it prints a diagnostic starting
# with "mmf_update_plan:" to stderr and exits 2 — never a partial plan.
#
# Comparison contract (shared with mmf_download_stl_files_enhanced.sh):
# - Assets are the entries of .files.items[]; matched by asset id when both
#   sides carry one, otherwise by exact trimmed filename (case-sensitive).
# - filename differs        -> action "rename"   (counts as renamed, NOT revised)
# - size or created_at diff -> action "replace"  (counts as revised; a payload
#   whose size AND upload time both changed is still ONE revised asset)
# - no counterpart          -> action "add"      (new asset)
# - archived asset with no fresh counterpart -> removed[] (preserved locally
#   by the consumer; never deleted here).
#
# Accepted limitation: MMF can replace a payload without changing id,
# filename, declared size or created_at. No exposed metadata indicator
# differs, so such a replacement is undetectable without re-downloading the
# payload. This engine deliberately performs no speculative verification.

set -u

JQ_CMD="${JQ_CMD:-jq}"

error_exit() {
    echo "mmf_update_plan: $1" >&2
    exit 2
}

if [[ $# -ne 2 ]]; then
    error_exit "usage: mmf_update_plan.sh ARCHIVED_METADATA.json FRESH_METADATA.json"
fi
[[ -f "$1" ]] || error_exit "archived metadata file not found: $1"
[[ -f "$2" ]] || error_exit "fresh metadata file not found: $2"
command -v "$JQ_CMD" >/dev/null 2>&1 || error_exit "jq not found (set JQ_CMD)"

"$JQ_CMD" -e . "$1" >/dev/null 2>&1 || error_exit "malformed JSON in $1"
"$JQ_CMD" -e . "$2" >/dev/null 2>&1 || error_exit "malformed JSON in $2"

# One jq pass over both documents. --slurpfile keeps the payload out of argv
# and works on jq 1.6. Keys are normalised so a numeric id matches across
# sides and id-less assets fall back to their trimmed filename. Plain
# inequality already implements the null semantics we need: null equals
# null, and null versus a value differs.
plan=$("$JQ_CMD" -c -n \
    --slurpfile arch "$1" \
    --slurpfile fresh "$2" '
    def items: (.files.items // []) | map({
        id: (if .id == null then null else (.id | tostring) end),
        filename: (((.filename // "") | tostring) | sub("^\\s+|\\s+$"; "")),
        created_at: (.created_at // null),
        size: (.size // null),
        download_url: ((.download_url // "") | tostring)
    });
    def key: if .id != null then "i:\(.id)" else "f:\(.filename)" end;
    ($arch[0] | items) as $a |
    ($fresh[0] | items) as $f |
    ($a | map({(key): .}) | add // {}) as $idx |
    ($f | map(key)) as $fk |
    [ $f[] | . as $x | ($idx[$x | key]) as $m |
        if $m == null then
            {id: $x.id, action: "add", reason: "new", filename: $x.filename,
             old_filename: null, download_url: $x.download_url,
             declared_size: $x.size, created_at: $x.created_at}
        elif $x.filename != $m.filename then
            {id: $x.id, action: "rename", reason: "renamed", filename: $x.filename,
             old_filename: $m.filename, download_url: $x.download_url,
             declared_size: $x.size, created_at: $x.created_at}
        elif $x.size != $m.size or $x.created_at != $m.created_at then
            {id: $x.id, action: "replace", reason: "revised", filename: $x.filename,
             old_filename: $m.filename, download_url: $x.download_url,
             declared_size: $x.size, created_at: $x.created_at}
        else
            {id: $x.id, action: "keep", reason: "unchanged", filename: $x.filename,
             old_filename: $m.filename, download_url: $x.download_url,
             declared_size: $x.size, created_at: $x.created_at}
        end
    ] as $assets |
    [ $a[] | key as $k | select(($fk | index($k)) == null) | {id: .id, filename: .filename} ] as $removed |
    {
        status: (if ($assets | any(.action != "keep")) then "updates" else "unchanged" end),
        counts: {
            new:     ($assets | map(select(.action == "add"))     | length),
            revised: ($assets | map(select(.action == "replace")) | length),
            removed: ($removed | length),
            renamed: ($assets | map(select(.action == "rename"))  | length)
        },
        assets: $assets,
        removed: $removed
    }') || error_exit "jq comparison failed"

# Exactly one line of compact JSON on stdout.
printf '%s\n' "$plan"
