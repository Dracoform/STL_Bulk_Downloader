# Read one cookie from private stdin, then detach stdin from the workflow.
read_mmf_cookie() {
    set +a
    unset COOKIE MMF_COOKIE MMF_MEDUSA_JWT MMF_PUBLISHABLE_KEY
    unset download_url image_url test_line download_data
    if [[ -t 0 ]]; then
        printf '%s\n' '[MMF] Download incomplete: supply the cookie over private stdin.' >&2
        return 90
    fi

    IFS= read -r COOKIE || [[ -n "$COOKIE" ]]
    exec </dev/null
    export -n COOKIE
    if [[ -z "$COOKIE" || "$COOKIE" =~ [[:cntrl:]] ]]; then
        printf '%s\n' '[MMF] Download incomplete: missing or invalid cookie input.' >&2
        return 90
    fi
}

scoped_mmf_cookie() {
    local -a fields
    local field php="" clearance="" value
    local php_pattern='^[[:space:]]*PHPSESSID=([^,;[:space:][:cntrl:]]+)[[:space:]]*$'
    local clearance_pattern='^[[:space:]]*cf_clearance=([^,;[:space:][:cntrl:]]+)[[:space:]]*$'
    export -n fields field php clearance value
    IFS=';' read -r -a fields <<< "$COOKIE"
    for field in "${fields[@]}"; do
        if [[ "$field" =~ $php_pattern ]]; then
            value="${BASH_REMATCH[1]}"
            [[ -z "$php" || "$php" == "$value" ]] || return 90
            php="$value"
        elif [[ "$field" =~ $clearance_pattern ]]; then
            value="${BASH_REMATCH[1]}"
            [[ -z "$clearance" || "$clearance" == "$value" ]] || return 90
            clearance="$value"
        fi
    done
    [[ -n "$php" && -n "$clearance" ]] || return 90
    printf 'PHPSESSID=%s; cf_clearance=%s' "$php" "$clearance"
}

# Transfer state stays in the calling shell so its signal trap can stop and
# reap the actual worker while Bash is waiting for it.
MMF_HTTP_PID=""
MMF_HTTP_STATUS_FILE=""
MMF_HTTP_PART=""
MMF_HTTP_RESULT=""

cancel_mmf_transfer() {
    if [[ -n "$MMF_HTTP_PID" ]]; then
        kill -KILL "$MMF_HTTP_PID" 2>/dev/null || true
        wait "$MMF_HTTP_PID" 2>/dev/null || true
    fi
    if [[ -n "$MMF_HTTP_STATUS_FILE" ]]; then rm -f -- "$MMF_HTTP_STATUS_FILE"; fi
    if [[ -n "$MMF_HTTP_PART" ]]; then rm -f -- "$MMF_HTTP_PART"; fi
}

mmf_http_download() {
    local purpose="$1" url output="$3" accept="$4"
    local runtime="${MMF_HTTP_ELECTRON:-node}" secret="" status
    export -n url secret
    url="$2"
    MMF_HTTP_RESULT=""

    # Credential selection follows the Electron request policy, not a
    # parallel Bash URL regex. The worker classifies the destination and
    # attaches cookies ONLY to first-party account routes; the shell just
    # forwards whatever scoped session cookie is available. Divergence
    # between the two validators previously dropped cookies for approved
    # routes (e.g. creator-supplied ZIP per-file URLs) and surfaced as
    # missing-scoped-cookie. If no usable cookie is available the worker
    # reports it with sanitized credential diagnostics; account cookies are
    # never forwarded for public image purposes.
    case "$purpose" in
        metadata|whole-model|file|test)
            secret="$(scoped_mmf_cookie 2>/dev/null)" || secret=""
            ;;
        *) secret="" ;;
    esac

    if ! command -v "$runtime" >/dev/null 2>&1 || [[ ! -f "$SCRIPT_DIR/electron/mmf-download.js" ]]; then
        printf '%s\n' '[MMF] Download incomplete: HTTP runtime unavailable.' >&2
        return 90
    fi

    MMF_HTTP_STATUS_FILE="$(mktemp "${TMPDIR:-/tmp}/mmf-http.XXXXXX")" || return 23
    MMF_HTTP_PART="$output"
    (
        unset COOKIE MMF_COOKIE MMF_MEDUSA_JWT MMF_PUBLISHABLE_KEY NODE_OPTIONS NODE_PATH
        unset NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR
        unset NODE_USE_ENV_PROXY HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
        if [[ -n "${MMF_HTTP_ELECTRON:-}" ]]; then
            export ELECTRON_RUN_AS_NODE=1
        else
            unset ELECTRON_RUN_AS_NODE
        fi
        exec "$runtime" "$SCRIPT_DIR/electron/mmf-download.js" "$purpose" "$output" "$accept"
    ) < <(printf '%s\0%s' "$url" "$secret") > "$MMF_HTTP_STATUS_FILE" &
    MMF_HTTP_PID=$!
    wait "$MMF_HTTP_PID"
    status=$?
    MMF_HTTP_PID=""
    IFS= read -r MMF_HTTP_RESULT < "$MMF_HTTP_STATUS_FILE" || true
    rm -f -- "$MMF_HTTP_STATUS_FILE"
    MMF_HTTP_STATUS_FILE=""
    MMF_HTTP_PART=""
    return "$status"
}

# Keep URL validation ahead of command substitution's line-ending removal.
#
# A URL containing a space or non-ASCII characters (common in MMF render and
# object-image filenames) is still a legitimate first-party asset URL: it is
# percent-encoded here instead of being discarded. Only control characters
# (including NUL and tab) and undecodable input keep the fail-closed
# "invalid-url" sentinel — a value the download worker is guaranteed to
# reject by destination policy rather than guess at.
decode_download_url() {
    local decoded
    decoded="$(printf '%s\n' "$1" | "$JQ_CMD" -Rr '
        def url_encode: reduce explode[] as $c ("";
            . + (if $c == 32 then "%20"
                 elif $c < 33 or $c > 126 then ([$c] | implode | @uri)
                 else ([$c] | implode) end));
        @base64d
        | sub("^\\s+"; "")
        | sub("\\s+$"; "")
        | if . == "" then ""
          # Redaction sentinels are not URLs: pass them through verbatim so
          # destination policy rejects them with their original diagnostic.
          elif test("^\\[URL redacted\\]$"; "i") or . == "invalid-url" then .
          elif test("[\u0000-\u001f\u007f]") then "invalid-url"
          else url_encode
          end
    ' 2>/dev/null)" || decoded=invalid-url
    printf '%s' "${decoded%$'\r'}"
}
