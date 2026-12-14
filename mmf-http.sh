# Read one cookie from private stdin, then detach stdin from the workflow.
read_mmf_cookie() {
    unset COOKIE MMF_COOKIE MMF_MEDUSA_JWT MMF_PUBLISHABLE_KEY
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

# The desktop supplies its runtime. Standalone workflows use Node.js.
mmf_http_download() {
    local purpose="$1" url="$2" output="$3" accept="$4"
    local runtime="${MMF_HTTP_ELECTRON:-node}"

    if ! command -v "$runtime" >/dev/null 2>&1 || [[ ! -f "$SCRIPT_DIR/electron/mmf-download.js" ]]; then
        printf '%s\n' '[MMF] Download incomplete: HTTP runtime unavailable.' >&2
        return 90
    fi

    # Use stdin for credentials and URLs so neither appears in the transport arguments.
    printf '%s\0%s' "$url" "$COOKIE" | (
        unset MMF_COOKIE MMF_MEDUSA_JWT MMF_PUBLISHABLE_KEY
        if [[ -n "${MMF_HTTP_ELECTRON:-}" ]]; then
            export ELECTRON_RUN_AS_NODE=1
        fi
        exec "$runtime" "$SCRIPT_DIR/electron/mmf-download.js" "$purpose" "$output" "$accept"
    )
}

# Keep data framing separate from URL validation. Reject controls before the shell
# can discard trailing newlines in a command substitution.
decode_download_url() {
    printf '%s\n' "$1" | "$JQ_CMD" -Rr '
        @base64d | if test("[^\u0021-\u007e]") then "invalid-url" else . end
    ' 2>/dev/null || printf '%s' invalid-url
}
