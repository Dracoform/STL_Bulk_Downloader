#!/bin/bash

# Bulk Downloader — STL/ZIP files, enhanced (Step 2)
# Downloads actual 3D printable files from a list of model IDs
# This is STEP 2 - run AFTER the metadata downloader creates JSON files
# 
# NEW in Enhanced Edition:
# - Cookie validation before starting
# - Automatic HTML error page detection
# - Test mode to verify setup before bulk download
# - Better error messages with troubleshooting steps
# - Stops on systematic errors (e.g., all downloads failing)
# 
# Prerequisites:
# 1. JSON metadata files from Step 1 (model_*.json files)
# 2. Valid MyMiniFactory session cookie
# 3. jq installed (JSON parser) - download from https://github.com/stedolan/jq/releases
#
# Usage:
# 1. Run metadata downloader first (Step 1)
# 2. Supply the session cookie on private standard input
# 3. Place jq or jq.exe in same directory
# 4. Run in test mode first: bash download_stl_files.sh --test
# 5. If test passes, run full: bash download_stl_files.sh

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# ============================================================================
# CONFIGURATION
# ============================================================================
# UPDATE THIS: Get your cookie from browser developer tools
# 
# HOW TO GET YOUR COOKIE (IMPORTANT - READ CAREFULLY):
# 1. Open MyMiniFactory in your browser and log in
# 2. Navigate to any model you own
# 3. Click download button for any file (Resin, FDM, etc.)
# 4. Open Developer Tools (F12)
# 5. Go to Network tab
# 6. Find the request to "myminifactory.com/download/XXXXX?archive_id=XXXXX"
# 7. Click on that request
# 8. Scroll to "Request Headers" section
# 9. Find the "Cookie:" header
# 10. Copy ONLY the value (everything after "Cookie: ")
# 11. Supply the value to the script on private standard input
#
# Your cookie MUST include these parts:
# - PHPSESSID=...
# - cf_clearance=... (Cloudflare token - CRITICAL)
# - Various _ga and _pk tracking cookies
#
# If you're missing cf_clearance, you'll get "enable Javascript" errors
# Locate the trusted sibling with shell operations until stdin is detached.
set +x
script_source="${BASH_SOURCE[0]}"
[[ "$script_source" == */* ]] || script_source="./$script_source"
source "${script_source%/*}/mmf-http.sh" || exit 90
read_mmf_cookie || exit 90
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$script_source")" && pwd -P)" || exit 90
source "$SCRIPT_DIR/mmf-archive-tools.sh" || exit 90
source "$SCRIPT_DIR/mmf-layout.sh" || exit 90
# ============================================================================

# Configuration
TEST_MODE=false
MAX_CONSECUTIVE_FAILURES=3  # Stop if this many downloads fail in a row
STL_FILE_DELAY_SEC="${MMF_STL_FILE_DELAY_SEC:-5}"
IMAGE_DELAY_SEC="${MMF_IMAGE_DELAY_SEC:-3}"

# --- Adaptive pacing -------------------------------------------------------
# Two full-library pulls proved the limiter is not a published quota: one run
# needed ~68s between requests, another did 233 models at a flat 12s with zero
# throttles. A hard-coded rate cannot survive both, so STL_FILE_DELAY_SEC is
# only the *floor*. The live gap widens on every app-level throttle and creeps
# back down after a run of clean responses.
ADAPTIVE_PACING="${MMF_ADAPTIVE_PACING:-1}"
ADAPTIVE_DELAY_MAX_SEC="${MMF_ADAPTIVE_DELAY_MAX_SEC:-120}"
# Widen multiplier (x1.8) and recovery divisor (/1.3), expressed as integer
# percentages so the arithmetic stays inside bash.
ADAPTIVE_WIDEN_PCT="${MMF_ADAPTIVE_WIDEN_PCT:-180}"
ADAPTIVE_NARROW_PCT="${MMF_ADAPTIVE_NARROW_PCT:-77}"
# Clean downloads required before the gap is allowed to narrow one step.
ADAPTIVE_RECOVERY_STREAK="${MMF_ADAPTIVE_RECOVERY_STREAK:-10}"
ADAPTIVE_DELAY_SEC="$STL_FILE_DELAY_SEC"
ADAPTIVE_CLEAN_STREAK=0

# --- Whole-model archive route --------------------------------------------
# /download/<id> returns an entire model in a single request; fetching each
# file from files.items[] separately costs 3-4x the requests against the only
# endpoint that throttles. Prefer the one-request route and fall back to
# per-file only when it is unavailable or incomplete.
WHOLE_MODEL_ROUTE="${MMF_WHOLE_MODEL_ROUTE:-1}"
MMF_BASE_URL="${MMF_BASE_URL:-https://www.myminifactory.com}"
# Configurable disk reserve in GB (application settings; 5-100, default 10).
# The download pauses safely before consuming the reserve and resumes
# automatically when space is available. Metadata file sizes are advisory
# estimates only and never acceptance criteria.
# Legacy override: MMF_MIN_FREE_SPACE_MB (0 disables the proactive check) is
# still honored for existing automation and test harnesses.
if [[ -n "${MMF_MIN_FREE_SPACE_GB:-}" ]]; then
    MIN_FREE_SPACE_GB="${MMF_MIN_FREE_SPACE_GB}"
elif [[ -n "${MMF_MIN_FREE_SPACE_MB:-}" ]]; then
    MIN_FREE_SPACE_GB=$(( MMF_MIN_FREE_SPACE_MB / 1024 ))
else
    MIN_FREE_SPACE_GB=10
fi
DISK_MARGIN_MB_PER_FILE="${MMF_DISK_MARGIN_MB_PER_FILE:-512}"
DISK_MARGIN_MB_MODEL="${MMF_DISK_MARGIN_MB_MODEL:-1024}"
# Pre-flight estimate for a file whose metadata declares no size. Only used to
# sanity-check free space before a model starts; ensure_file_download_space
# re-checks against the real figure before every individual file.
UNKNOWN_FILE_ESTIMATE_MB="${MMF_UNKNOWN_FILE_ESTIMATE_MB:-64}"
ZIP32_LIMIT_BYTES=4294967295
ZIP64_RETRY_BYTES=3500000000
MODEL_IDS_FILTER_RAW="${MMF_MODEL_IDS_FILTER:-}"

# Two distinct transient conditions get mistaken for a dead cookie if lumped
# together, and only the `cf-mitigated` response header reliably tells them
# apart (see _tools/MMF_DOWNLOADER_FINDINGS.md):
#   - A real Cloudflare edge challenge (`cf-mitigated: challenge`) is a long
#     cooldown; the same cf_clearance works again once it passes.
#   - MyMiniFactory's own app-level throttle (403/429/503 with NO cf-mitigated
#     header) is a separate, shorter-lived condition -- also self-healing, not
#     a credential problem, but retrying it fast is what escalates into a real
#     Cloudflare lockout.
# Both wait it out with an escalating ladder instead of counting as a failure.
CLOUDFLARE_COOLDOWN_STEPS_MIN=(30 45 60)
CLOUDFLARE_COOLDOWN_STAGE=0
APP_THROTTLE_STEPS_MIN=(5 10 15)
APP_THROTTLE_STAGE=0
# Unlike a domain-wide Cloudflare challenge, an app-throttle 403 can also mean
# "you genuinely don't have access to this one file" rather than a rate limit.
# Cap how many times a single item waits it out before falling through to the
# normal failure path, so a permanently-forbidden item can't retry forever.
MAX_APP_THROTTLE_ATTEMPTS_PER_ITEM=6

DOWNLOAD_LAST_CURL_EXIT=0
DOWNLOAD_LAST_HTTP_CODE=""
DOWNLOAD_LAST_TMP_FILE=""
DOWNLOAD_LAST_FAILURE_REASON=""
DOWNLOAD_LAST_CF_MITIGATED=""
DISK_CHECK_WARNED=0
MODEL_IDS_FILTER_PADDED=""
MODEL_IDS_FILTER_ACTIVE=0
ASSET_PROGRESS_TOTAL_UNITS=0
ASSET_PROGRESS_DONE_UNITS=0
ASSET_PROGRESS_MODELS_DONE=0
ZIP_VALIDATE_REASON=""
ZIP_COMPRESS_TOOL=""
ZIP_COMPRESS_PHASE=""
ZIP_COMPRESS_FAILURE=""
ZIP_COMPRESS_STDERR=""

emit_progress_event() {
    if [[ "${MMF_EMIT_PROGRESS:-0}" != "1" ]]; then
        return 0
    fi

    printf 'MMF_PROGRESS %s\n' "$1"
}

trim_field() {
    local value="$1"

    value="${value//$'\r'/}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"

    printf "%s" "$value"
}

load_model_ids_filter() {
    local token
    local normalized_filter
    MODEL_IDS_FILTER_PADDED=""
    MODEL_IDS_FILTER_ACTIVE=0

    normalized_filter="${MODEL_IDS_FILTER_RAW//$'\r'/ }"
    normalized_filter="${normalized_filter//,/ }"
    normalized_filter="${normalized_filter//;/ }"

    for token in $normalized_filter; do
        token="$(trim_field "$token")"
        if [[ "$token" =~ ^[0-9]+$ ]] && [[ "$MODEL_IDS_FILTER_PADDED" != *" $token "* ]]; then
            MODEL_IDS_FILTER_PADDED="${MODEL_IDS_FILTER_PADDED} ${token}"
        fi
    done

    if [[ -n "$MODEL_IDS_FILTER_PADDED" ]]; then
        MODEL_IDS_FILTER_PADDED="${MODEL_IDS_FILTER_PADDED} "
        MODEL_IDS_FILTER_ACTIVE=1
    fi
}

is_model_id_selected() {
    local model_id="$1"
    [[ "$MODEL_IDS_FILTER_ACTIVE" -eq 0 || "$MODEL_IDS_FILTER_PADDED" == *" $model_id "* ]]
}

emit_asset_progress_start() {
    emit_progress_event "{\"step\":\"assets\",\"event\":\"start\",\"totalModels\":$1,\"workTotal\":$2,\"workDone\":0,\"modelsDone\":0}"
}

emit_asset_progress_model_start() {
    emit_progress_event "{\"step\":\"assets\",\"event\":\"model-start\",\"modelId\":\"$1\",\"currentModel\":$2,\"totalModels\":$3,\"workTotal\":$ASSET_PROGRESS_TOTAL_UNITS,\"workDone\":$ASSET_PROGRESS_DONE_UNITS,\"modelsDone\":$ASSET_PROGRESS_MODELS_DONE}"
}

emit_asset_progress_unit() {
    local model_id="$1"
    local kind="$2"
    local status="$3"

    ASSET_PROGRESS_DONE_UNITS=$((ASSET_PROGRESS_DONE_UNITS + 1))
    if [[ "$ASSET_PROGRESS_TOTAL_UNITS" -gt 0 && "$ASSET_PROGRESS_DONE_UNITS" -gt "$ASSET_PROGRESS_TOTAL_UNITS" ]]; then
        ASSET_PROGRESS_DONE_UNITS="$ASSET_PROGRESS_TOTAL_UNITS"
    fi

    emit_progress_event "{\"step\":\"assets\",\"event\":\"unit\",\"modelId\":\"$model_id\",\"kind\":\"$kind\",\"status\":\"$status\",\"workTotal\":$ASSET_PROGRESS_TOTAL_UNITS,\"workDone\":$ASSET_PROGRESS_DONE_UNITS,\"modelsDone\":$ASSET_PROGRESS_MODELS_DONE}"
}

emit_asset_progress_model_done() {
    local model_id="$1"
    ASSET_PROGRESS_MODELS_DONE=$((ASSET_PROGRESS_MODELS_DONE + 1))
    emit_progress_event "{\"step\":\"assets\",\"event\":\"model-done\",\"modelId\":\"$model_id\",\"workTotal\":$ASSET_PROGRESS_TOTAL_UNITS,\"workDone\":$ASSET_PROGRESS_DONE_UNITS,\"modelsDone\":$ASSET_PROGRESS_MODELS_DONE}"
}

if [[ ! "$MIN_FREE_SPACE_GB" =~ ^[0-9]+$ ]]; then
    MIN_FREE_SPACE_GB=10
fi
if [[ "$MIN_FREE_SPACE_GB" -lt 5 ]]; then
    MIN_FREE_SPACE_GB=5
fi
if [[ "$MIN_FREE_SPACE_GB" -gt 100 ]]; then
    MIN_FREE_SPACE_GB=100
fi
MIN_FREE_SPACE_MB=$((MIN_FREE_SPACE_GB * 1024))

if [[ ! "$DISK_MARGIN_MB_PER_FILE" =~ ^[0-9]+$ ]]; then
    DISK_MARGIN_MB_PER_FILE=512
fi

if [[ ! "$DISK_MARGIN_MB_MODEL" =~ ^[0-9]+$ ]]; then
    DISK_MARGIN_MB_MODEL=1024
fi

if [[ ! "$UNKNOWN_FILE_ESTIMATE_MB" =~ ^[0-9]+$ ]] || [[ "$UNKNOWN_FILE_ESTIMATE_MB" -eq 0 ]]; then
    UNKNOWN_FILE_ESTIMATE_MB=64
fi



# Parse command line arguments
if [[ "$1" == "--test" ]]; then
    TEST_MODE=true
fi

# Function to validate cookie format
validate_cookie() {
    if ! scoped_mmf_cookie >/dev/null; then
        echo "[MMF] Download incomplete: supply both unambiguous MMF session cookies." >&2
        return 1
    fi
    echo -e "${GREEN}[OK] Both cookie fields are present${NC}"
}

# Function to check if downloaded file is an HTML error page
is_html_error() {
    local file="$1"
    
    if [[ ! -f "$file" ]] || [[ ! -s "$file" ]]; then
        return 1
    fi
    
    # Check if file starts with HTML tags or common error messages
    if head -20 "$file" | grep -qi "<!DOCTYPE\|<html\|enable javascript\|cloudflare"; then
        return 0
    fi

    return 1
}

# Classifies an HTML response body: login/authentication pages indicate a
# global session problem; other HTML (object pages, download landing pages,
# error pages) indicates an endpoint-specific failure.
is_login_page_html() {
    local file="$1"
    if [[ ! -f "$file" ]]; then
        return 1
    fi
    head -60 "$file" | grep -qi "sign in\|log in\|log-in\|login\|authenticate\|create an account\|forgot your password"
}

# A Cloudflare interstitial ("Just a moment...", managed/JS challenge) is a timed
# cooldown, not a dead session: the same cf_clearance cookie starts working again
# on its own once the window passes. Distinguish it from a real expired-cookie or
# logged-out page so it can be waited out instead of treated as a fatal failure.
is_cloudflare_cooldown_page() {
    local file="$1"

    if [[ ! -f "$file" ]] || [[ ! -s "$file" ]]; then
        return 1
    fi

    if head -60 "$file" | grep -qiE "just a moment|checking your browser|cf-chl|cf_chl_opt|cf-browser-verification|challenge-platform|__cf_chl_rt_tk|verifying you are human|cf-please-wait"; then
        return 0
    fi

    return 1
}

# True when the most recent download_file_with_guards call hit a real Cloudflare
# edge challenge rather than an expired cookie. The `cf-mitigated` response
# header is the reliable signal (see _tools/MMF_DOWNLOADER_FINDINGS.md); the
# interstitial-page content check is a fallback for when headers weren't
# captured for some reason.
is_cloudflare_challenge_failure() {
    if [[ "$DOWNLOAD_LAST_CF_MITIGATED" == *[Cc]hallenge* ]]; then
        return 0
    fi

    if [[ -n "$DOWNLOAD_LAST_TMP_FILE" ]] && [[ -f "$DOWNLOAD_LAST_TMP_FILE" ]] && is_cloudflare_cooldown_page "$DOWNLOAD_LAST_TMP_FILE"; then
        return 0
    fi

    return 1
}

# True when the most recent download_file_with_guards call hit MyMiniFactory's
# own app-level throttle: HTTP 403/429/503 with NO cf-mitigated header (so it's
# not Cloudflare stepping in). Also transient/self-healing, not a credential
# problem, but it wants a shorter quiet period than a real Cloudflare challenge.
is_app_throttle_failure() {
    case "$DOWNLOAD_LAST_HTTP_CODE" in
        403|429|503) ;;
        *) return 1 ;;
    esac

    if is_cloudflare_challenge_failure; then
        return 1
    fi

    return 0
}

# Waits out a real Cloudflare edge challenge. Escalates 30 -> 45 -> 60 minutes
# across consecutive hits within a run, then holds at 60; resets the next time
# a download actually succeeds.
wait_out_cloudflare_cooldown() {
    local context="$1"
    local max_index=$((${#CLOUDFLARE_COOLDOWN_STEPS_MIN[@]} - 1))
    local stage_index=$CLOUDFLARE_COOLDOWN_STAGE

    if [[ $stage_index -gt $max_index ]]; then
        stage_index=$max_index
    fi

    local wait_min="${CLOUDFLARE_COOLDOWN_STEPS_MIN[$stage_index]}"
    local wait_sec=$((wait_min * 60))

    echo ""
    echo -e "${YELLOW}=======================================================${NC}"
    echo -e "${YELLOW}Cloudflare challenge cooldown detected while ${context}${NC}"
    echo -e "${YELLOW}This is a timed rate limit, not an expired cookie — the${NC}"
    echo -e "${YELLOW}same cookie should work again once the wait is over.${NC}"
    echo -e "${YELLOW}Retrying immediately would only extend the cooldown, so${NC}"
    echo -e "${YELLOW}waiting ${wait_min} minute(s) before trying again...${NC}"
    echo -e "${YELLOW}=======================================================${NC}"
    emit_progress_event "{\"step\":\"cloudflare_cooldown\",\"event\":\"waiting\",\"minutes\":${wait_min},\"kind\":\"cloudflare\"}"

    sleep "$wait_sec"

    if [[ $CLOUDFLARE_COOLDOWN_STAGE -lt $max_index ]]; then
        CLOUDFLARE_COOLDOWN_STAGE=$((CLOUDFLARE_COOLDOWN_STAGE + 1))
    fi

    widen_adaptive_delay

    echo -e "${CYAN}Resuming after Cloudflare challenge cooldown wait.${NC}"
    emit_progress_event "{\"step\":\"cloudflare_cooldown\",\"event\":\"resumed\",\"kind\":\"cloudflare\"}"
}

# Waits out MyMiniFactory's own app-level throttle (no Cloudflare challenge
# involved). Escalates 5 -> 10 -> 15 minutes, then holds at 15; resets the next
# time a download actually succeeds.
# --- Adaptive pacing -------------------------------------------------------
# A 403 without a cf-mitigated header is the limiter saying "too fast *now*".
# Treat it as permanent information about the pace rather than a one-off: widen
# the inter-request gap and only creep back down after a sustained clean run.
widen_adaptive_delay() {
    local previous="$ADAPTIVE_DELAY_SEC"
    local widened

    ADAPTIVE_CLEAN_STREAK=0

    if [[ "$ADAPTIVE_PACING" != "1" ]]; then
        return 0
    fi

    widened=$(( (ADAPTIVE_DELAY_SEC * ADAPTIVE_WIDEN_PCT + 99) / 100 ))
    if [[ "$widened" -le "$ADAPTIVE_DELAY_SEC" ]]; then
        widened=$((ADAPTIVE_DELAY_SEC + 1))
    fi
    if [[ "$widened" -gt "$ADAPTIVE_DELAY_MAX_SEC" ]]; then
        widened="$ADAPTIVE_DELAY_MAX_SEC"
    fi

    ADAPTIVE_DELAY_SEC="$widened"

    if [[ "$ADAPTIVE_DELAY_SEC" -ne "$previous" ]]; then
        echo -e "  ${YELLOW}[PACE] Widening request gap ${previous}s -> ${ADAPTIVE_DELAY_SEC}s after throttle${NC}"
        emit_progress_event "{\"step\":\"pacing\",\"event\":\"widened\",\"delaySec\":${ADAPTIVE_DELAY_SEC}}"
    fi
}

# Called after each clean download. Narrowing is deliberately slower than
# widening -- a pace that was punished once is more likely to be punished again.
note_adaptive_success() {
    local previous="$ADAPTIVE_DELAY_SEC"
    local narrowed

    if [[ "$ADAPTIVE_PACING" != "1" ]]; then
        return 0
    fi

    if [[ "$ADAPTIVE_DELAY_SEC" -le "$STL_FILE_DELAY_SEC" ]]; then
        ADAPTIVE_CLEAN_STREAK=0
        return 0
    fi

    ADAPTIVE_CLEAN_STREAK=$((ADAPTIVE_CLEAN_STREAK + 1))
    if [[ "$ADAPTIVE_CLEAN_STREAK" -lt "$ADAPTIVE_RECOVERY_STREAK" ]]; then
        return 0
    fi

    ADAPTIVE_CLEAN_STREAK=0
    narrowed=$(( (ADAPTIVE_DELAY_SEC * ADAPTIVE_NARROW_PCT) / 100 ))
    if [[ "$narrowed" -ge "$ADAPTIVE_DELAY_SEC" ]]; then
        narrowed=$((ADAPTIVE_DELAY_SEC - 1))
    fi
    if [[ "$narrowed" -lt "$STL_FILE_DELAY_SEC" ]]; then
        narrowed="$STL_FILE_DELAY_SEC"
    fi

    ADAPTIVE_DELAY_SEC="$narrowed"

    if [[ "$ADAPTIVE_DELAY_SEC" -ne "$previous" ]]; then
        echo -e "  ${CYAN}[PACE] Narrowing request gap ${previous}s -> ${ADAPTIVE_DELAY_SEC}s after ${ADAPTIVE_RECOVERY_STREAK} clean downloads${NC}"
        emit_progress_event "{\"step\":\"pacing\",\"event\":\"narrowed\",\"delaySec\":${ADAPTIVE_DELAY_SEC}}"
    fi
}

adaptive_sleep() {
    local delay="$ADAPTIVE_DELAY_SEC"

    if [[ "$ADAPTIVE_PACING" != "1" ]]; then
        delay="$STL_FILE_DELAY_SEC"
    fi

    if [[ "$delay" -gt 0 ]]; then
        sleep "$delay"
    fi
}

wait_out_app_throttle() {
    local context="$1"
    local max_index=$((${#APP_THROTTLE_STEPS_MIN[@]} - 1))
    local stage_index=$APP_THROTTLE_STAGE

    if [[ $stage_index -gt $max_index ]]; then
        stage_index=$max_index
    fi

    local wait_min="${APP_THROTTLE_STEPS_MIN[$stage_index]}"
    local wait_sec=$((wait_min * 60))

    echo ""
    echo -e "${YELLOW}=======================================================${NC}"
    echo -e "${YELLOW}App-level throttle detected while ${context}${NC}"
    echo -e "${YELLOW}This is a timed rate limit, not an expired cookie — the${NC}"
    echo -e "${YELLOW}same cookie should work again once the wait is over.${NC}"
    echo -e "${YELLOW}Retrying immediately would only extend the cooldown, so${NC}"
    echo -e "${YELLOW}waiting ${wait_min} minute(s) before trying again...${NC}"
    echo -e "${YELLOW}=======================================================${NC}"
    emit_progress_event "{\"step\":\"cloudflare_cooldown\",\"event\":\"waiting\",\"minutes\":${wait_min},\"kind\":\"app_throttle\"}"

    sleep "$wait_sec"

    if [[ $APP_THROTTLE_STAGE -lt $max_index ]]; then
        APP_THROTTLE_STAGE=$((APP_THROTTLE_STAGE + 1))
    fi

    widen_adaptive_delay

    echo -e "${CYAN}Resuming after app-level throttle wait.${NC}"
    emit_progress_event "{\"step\":\"cloudflare_cooldown\",\"event\":\"resumed\",\"kind\":\"app_throttle\"}"
}

get_file_size() {
    local file="$1"
    stat -c%s "$file" 2>/dev/null || stat -f%z "$file" 2>/dev/null || echo "unknown"
}

get_available_kb() {
    local probe_path="$1"
    local check_path="$probe_path"

    if [[ -z "$check_path" ]]; then
        check_path="."
    fi

    if [[ ! -d "$check_path" ]]; then
        check_path="$(dirname "$check_path")"
    fi

    if command -v df >/dev/null 2>&1; then
        df -Pk "$check_path" 2>/dev/null | awk 'NR==2 {print $4}'
        return
    fi

    echo ""
}

ensure_min_free_space() {
    local probe_path="$1"
    local required_mb="$2"
    local context="$3"

    if [[ "$required_mb" -le 0 ]]; then
        return 0
    fi

    local available_kb
    available_kb="$(get_available_kb "$probe_path")"

    if [[ ! "$available_kb" =~ ^[0-9]+$ ]]; then
        if [[ "$DISK_CHECK_WARNED" -eq 0 ]]; then
            echo -e "${YELLOW}! Could not determine free disk space on this system. Continuing without proactive disk check.${NC}"
            DISK_CHECK_WARNED=1
        fi
        return 0
    fi

    local required_kb=$((required_mb * 1024))
    if (( available_kb < required_kb )); then
        local available_mb=$((available_kb / 1024))
        echo -e "${RED}Error: Low disk space (${context}).${NC}"
        echo -e "${RED}Required free space: ${required_mb} MB, available: ${available_mb} MB.${NC}"
        return 1
    fi

    return 0
}

# Stops (or, in Archive Mode, pauses) the run safely when free space reaches
# the configured reserve. There is NO background polling or automatic
# resumption: resuming is always an explicit user decision in the
# application. Completed assets, archives, metadata and ledger entries are
# preserved; exit code 7 tells the application the run stopped for disk
# space — a recoverable condition, never a failed model.
stop_for_disk_space() {
    local probe_path="$1"
    local context="$2"
    if ensure_min_free_space "$probe_path" "$MIN_FREE_SPACE_MB" "$context"; then
        return 0
    fi
    echo -e "${YELLOW}[DISK] Free space is below the configured reserve (${MIN_FREE_SPACE_GB} GB) — ${context}.${NC}"
    if [[ "$MMF_ARCHIVE_MODE" == "1" ]]; then
        echo -e "${CYAN}  Archive Mode: the download is paused. Completed assets are preserved; the application will ask to resume after space is freed.${NC}"
        emit_progress_event "{\"step\":\"assets\",\"event\":\"disk-paused\"}"
    else
        echo -e "${CYAN}  The download is stopped. Completed assets are preserved; free up space (or raise the reserve in settings) and start another run.${NC}"
        emit_progress_event "{\"step\":\"assets\",\"event\":\"disk-stopped\"}"
    fi
    exit 7
}

format_bytes_human() {
    local bytes="$1"

    if [[ ! "$bytes" =~ ^[0-9]+$ ]]; then
        printf "unknown"
        return
    fi

    if (( bytes >= 1073741824 )); then
        printf "%d.%02d GiB" $((bytes / 1073741824)) $(((bytes % 1073741824) * 100 / 1073741824))
        return
    fi

    if (( bytes >= 1048576 )); then
        printf "%d.%02d MiB" $((bytes / 1048576)) $(((bytes % 1048576) * 100 / 1048576))
        return
    fi

    if (( bytes >= 1024 )); then
        printf "%d KiB" $((bytes / 1024))
        return
    fi

    printf "%d B" "$bytes"
}

log_disk_context() {
    local probe_path="$1"
    local context_label="$2"
    local required_mb="${3:-}"
    local available_kb=""

    available_kb="$(get_available_kb "$probe_path")"
    if [[ "$available_kb" =~ ^[0-9]+$ ]]; then
        echo -e "  ${CYAN}[DISK] ${context_label} — free: $(format_bytes_human $((available_kb * 1024)))${NC}"
    else
        echo -e "  ${CYAN}[DISK] ${context_label} — free: unknown on this system${NC}"
    fi

    if [[ "$required_mb" =~ ^[0-9]+$ ]] && [[ "$required_mb" -gt 0 ]]; then
        echo -e "  ${CYAN}[DISK] ${context_label} — need at least: ${required_mb} MB ($(format_bytes_human $((required_mb * 1024 * 1024))))${NC}"
    fi
}

metadata_size_to_bytes() {
    local raw_size="$1"

    if [[ -z "$raw_size" || "$raw_size" == "null" ]]; then
        printf "0"
        return
    fi

    if [[ "$raw_size" =~ ^[0-9]+$ ]]; then
        printf "%s" "$raw_size"
        return
    fi

    # Regex held in a variable: bash 3.2 rejects unquoted parentheses in the
    # =~ right-hand side; variable-held patterns behave identically everywhere.
    numeric_size_re='^[0-9]+(\.[0-9]+)?$'
    if [[ "$raw_size" =~ $numeric_size_re ]]; then
        printf "%.0f" "$raw_size" 2>/dev/null || printf "0"
        return
    fi

    printf "0"
}

required_mb_for_file_download() {
    # Metadata file sizes are advisory estimates for progress reporting only.
    # The transfer requirement is the configured reserve; actual free space is
    # what is checked, never the metadata projection.
    printf "%s" "$MIN_FREE_SPACE_MB"
}

get_model_download_size_stats() {
    local json_file="$1"
    local stats_line=""

    stats_line="$($JQ_CMD -r '
        def to_bytes:
            if . == null then 0
            elif type == "number" then (if . < 0 then 0 else . end)
            elif type == "string" then
                if test("^[0-9]+$") then tonumber
                elif test("^[0-9]+(\\.[0-9]+)?$") then (tonumber | floor)
                else 0
                end
            else 0 end;
        [.files.items[]?
            | select(.download_url != null and .download_url != "" and .download_url != "null")
        ] as $items
        | ($items | map(.size | to_bytes) | add // 0) as $sum
        | ($items | map(select((.size | to_bytes) == 0)) | length) as $unknown
        | ($items | length) as $total
        | "\($sum)|\($unknown)|\($total)"
    ' "$json_file" 2>/dev/null)"

    # Regex in a variable for bash 3.2 compatibility (see numeric_size_re).
    stats_line_re='^[0-9]+\|[0-9]+\|[0-9]+$'
    if [[ ! "$stats_line" =~ $stats_line_re ]]; then
        printf "0|0|0"
        return
    fi

    printf "%s" "$stats_line"
}

ensure_model_download_plan() {
    local json_file="$1"
    local model_id="$2"
    local probe_path="$3"
    local stats_line=""
    local known_bytes=0
    local unknown_count=0
    local file_count=0
    local required_mb="$MIN_FREE_SPACE_MB"

    stats_line="$(get_model_download_size_stats "$json_file")"
    IFS='|' read -r known_bytes unknown_count file_count <<< "$stats_line"

    if [[ ! "$known_bytes" =~ ^[0-9]+$ ]]; then
        known_bytes=0
    fi
    if [[ ! "$unknown_count" =~ ^[0-9]+$ ]]; then
        unknown_count=0
    fi
    if [[ ! "$file_count" =~ ^[0-9]+$ ]]; then
        file_count=0
    fi

    # Metadata sizes are advisory progress estimates only. The download
    # requirement is the configured reserve against ACTUAL free space; an
    # implausibly large metadata size never prevents a download.
    required_mb="$MIN_FREE_SPACE_MB"
    if [[ "$known_bytes" -gt 0 ]]; then
        local known_file_count=$((file_count - unknown_count))
        echo -e "  ${CYAN}[DISK] Model $model_id — metadata reports $(format_bytes_human "$known_bytes") for $known_file_count file(s) with known size (of $file_count total); sizes are estimates only${NC}"
        if [[ "$unknown_count" -gt 0 ]] && [[ "$known_file_count" -gt 0 ]]; then
            local estimated_unknown_bytes=$(( (known_bytes / known_file_count) * unknown_count ))
            echo -e "  ${CYAN}[DISK] Model $model_id — $unknown_count file(s) without size; estimated +$(format_bytes_human "$estimated_unknown_bytes") from average of known sizes (estimate only)${NC}"
        fi
    else
        echo -e "  ${YELLOW}[DISK] Model $model_id — no file sizes in metadata ($file_count file(s)); proceeding against actual free space${NC}"
    fi

    log_disk_context "$probe_path" "before downloading model $model_id" "$required_mb"
    stop_for_disk_space "$probe_path" "before downloading model $model_id"
}

ensure_file_download_space() {
    local probe_path="$1"
    local filename="$2"
    local file_bytes="$3"

    local required_mb
    required_mb="$(required_mb_for_file_download "$file_bytes")"

    if [[ "$file_bytes" =~ ^[0-9]+$ ]] && [[ "$file_bytes" -gt 0 ]]; then
        log_disk_context "$probe_path" "before downloading $filename (~$(format_bytes_human "$file_bytes") from metadata)" "$required_mb"
    else
        log_disk_context "$probe_path" "before downloading $filename (size unknown in metadata)" "$required_mb"
    fi

    stop_for_disk_space "$probe_path" "before downloading $filename"
}

disk_space_is_low() {
    local probe_path="$1"
    local available_kb

    available_kb="$(get_available_kb "$probe_path")"
    if [[ ! "$available_kb" =~ ^[0-9]+$ ]]; then
        return 1
    fi

    (( available_kb < MIN_FREE_SPACE_MB * 1024 ))
}

print_write_failure_hints() {
    echo -e "${CYAN}Free disk space looks sufficient; this is usually not a full-disk issue.${NC}"
    echo ""
    echo -e "${CYAN}Common causes on Windows:${NC}"
    echo "  1. Antivirus or cloud sync (OneDrive, etc.) locking files during download"
    echo "  2. Special characters in filenames — MyMiniFactory often uses Greek lookalike letters in Roman numerals"
    echo "  3. Output folder permissions or a read-only drive"
    echo "  4. Path too long — try a shorter downloads folder path (e.g. D:\\MMF)"
    echo ""
    echo -e "${CYAN}Try:${NC}"
    echo "  - Exclude the downloads folder from real-time antivirus scanning"
    echo "  - Use a short local path (not a synced folder) and re-run Step 2"
}

abort_no_space() {
    local context="$1"
    local probe_path="${2:-.}"

    echo ""
    log_disk_context "$probe_path" "$context" ""
    echo -e "${RED}=======================================================${NC}"
    echo -e "${RED}STOPPING: No space left on device${NC}"
    echo -e "${RED}=======================================================${NC}"
    echo -e "${YELLOW}Context: ${context}${NC}"
    echo "Free disk space and run the script again."
    echo "Only validated complete files are kept; partial files are discarded."
    exit 1
}

abort_write_failure() {
    local context="$1"
    local probe_path="${2:-.}"

    echo ""
    log_disk_context "$probe_path" "$context" ""
    echo -e "${RED}=======================================================${NC}"
    if disk_space_is_low "$probe_path"; then
        echo -e "${RED}STOPPING: No space left on device${NC}"
        echo -e "${RED}=======================================================${NC}"
        echo -e "${YELLOW}Context: ${context}${NC}"
        echo "Free disk space and run the script again."
    else
        echo -e "${RED}STOPPING: Could not write download to disk${NC}"
        echo -e "${RED}=======================================================${NC}"
        echo -e "${YELLOW}Context: ${context}${NC}"
        print_write_failure_hints
    fi
    echo "Only validated complete files are kept; partial files are discarded."
    exit 1
}

describe_archive_tool() {
    local label="$1"
    local exe_path="$2"
    local version_line=""

    if [[ -z "$exe_path" ]]; then
        echo -e "  ${RED}[ZIP-DIAG] ${label}: not found${NC}"
        return 1
    fi

    if [[ ! -f "$exe_path" ]]; then
        echo -e "  ${RED}[ZIP-DIAG] ${label}: file missing (${exe_path})${NC}"
        return 1
    fi

    version_line="$("$exe_path" -v 2>&1 | head -n 1 || true)"
    echo -e "  ${CYAN}[ZIP-DIAG] ${label}: ${exe_path}${NC}"
    if [[ -n "$version_line" ]]; then
        echo -e "  ${CYAN}[ZIP-DIAG]   ${version_line}${NC}"
    fi
    return 0
}

print_archive_toolchain_hint() {
    if resolve_bundled_zip_executable >/dev/null 2>&1; then
        echo -e "  ${YELLOW}[ZIP-DIAG] Bundled tools/zip.exe exists but was not used — reinstall or update the desktop app.${NC}"
        return
    fi

    echo -e "  ${YELLOW}[ZIP-DIAG] Windows \"Compress to ZIP\" in Explorer is NOT the same as the zip command.${NC}"
    echo -e "  ${YELLOW}[ZIP-DIAG] Install Info-ZIP in Git Bash: pacman -S zip — or use a desktop build that includes tools/zip.exe.${NC}"
    echo -e "  ${YELLOW}[ZIP-DIAG] Then restart the app and re-run Step 2 (downloads are skipped; only packaging retries).${NC}"
}

print_archive_failure_report() {
    local archive_path="$1"
    local failure_kind="$2"
    shift 2
    local -a files_to_zip=("$@")
    local zip_exe=""
    local unzip_exe=""
    local archive_size="unknown"

    if [[ -f "$archive_path" ]]; then
        archive_size="$(get_file_size "$archive_path") bytes"
    elif [[ -e "$archive_path" ]]; then
        archive_size="exists but not a regular file"
    else
        archive_size="missing"
    fi

    echo -e "  ${RED}[ZIP-DIAG] Archive packaging failed (${failure_kind})${NC}"
    echo -e "  ${RED}[ZIP-DIAG] Target archive: ${archive_path} (${archive_size})${NC}"

    zip_exe="$(resolve_zip_executable 2>/dev/null || true)"
    unzip_exe="$(resolve_unzip_executable 2>/dev/null || true)"
    describe_archive_tool "zip" "${zip_exe:-}"
    describe_archive_tool "unzip" "${unzip_exe:-}"

    if [[ -n "$ZIP_COMPRESS_TOOL" ]]; then
        echo -e "  ${CYAN}[ZIP-DIAG] zip used for this attempt: ${ZIP_COMPRESS_TOOL}${NC}"
    fi
    if [[ -n "$ZIP_COMPRESS_PHASE" ]]; then
        echo -e "  ${CYAN}[ZIP-DIAG] Last zip phase: ${ZIP_COMPRESS_PHASE}${NC}"
    fi
    if [[ -n "$ZIP_COMPRESS_FAILURE" ]]; then
        echo -e "  ${RED}[ZIP-DIAG] Compress error: ${ZIP_COMPRESS_FAILURE}${NC}"
    fi
    if [[ -n "$ZIP_VALIDATE_REASON" ]]; then
        echo -e "  ${RED}[ZIP-DIAG] Validation: ${ZIP_VALIDATE_REASON}${NC}"
    fi
    if [[ -n "$ZIP_COMPRESS_STDERR" ]]; then
        echo -e "  ${RED}[ZIP-DIAG] zip stderr:${NC}"
        while IFS= read -r line || [[ -n "$line" ]]; do
            if [[ -n "$line" ]]; then
                echo -e "  ${RED}[ZIP-DIAG]   ${line}${NC}"
            fi
        done <<< "$ZIP_COMPRESS_STDERR"
    fi

    echo -e "  ${RED}[ZIP-DIAG] Files to package (${#files_to_zip[@]}):${NC}"
    for file_name in "${files_to_zip[@]}"; do
        echo "    ${file_name}"
    done

    if [[ -n "$zip_exe" ]] && is_nonstandard_zip_executable "$zip_exe"; then
        echo -e "  ${YELLOW}[ZIP-DIAG] The zip in PATH looks like MiKTeX, not Git/Info-ZIP — common cause of packaging failures on Windows.${NC}"
    elif [[ -z "$zip_exe" ]]; then
        echo -e "  ${YELLOW}[ZIP-DIAG] zip was not found in PATH when this report was generated.${NC}"
    fi

    print_archive_toolchain_hint
}

validate_zip_integrity() {
    local zip_file="$1"
    local unzip_exe=""
    local zip_exe=""
    local validate_output=""
    local magic=""

    ZIP_VALIDATE_REASON=""

    if [[ ! -f "$zip_file" ]]; then
        ZIP_VALIDATE_REASON="archive file is missing"
        return 1
    fi

    if [[ ! -s "$zip_file" ]]; then
        ZIP_VALIDATE_REASON="archive file is empty"
        return 1
    fi

    # Estimating work, not deciding whether to trust an archive: check the
    # signature rather than every CRC in it. Uses the read builtin so this
    # costs no process spawn.
    if [[ "${ZIP_VALIDATION_QUICK:-0}" == "1" ]]; then
        IFS= read -r -n 2 magic < "$zip_file" 2>/dev/null
        if [[ "$magic" != "PK" ]]; then
            ZIP_VALIDATE_REASON="archive does not start with the ZIP signature"
            return 1
        fi
        return 0
    fi

    if unzip_exe="$(resolve_unzip_executable 2>/dev/null)"; then
        validate_output="$("$unzip_exe" -tqq "$zip_file" 2>&1)"
        if [[ "$?" -eq 0 ]]; then
            return 0
        fi

        ZIP_VALIDATE_REASON="unzip -t failed"
        if [[ -n "$validate_output" ]]; then
            ZIP_VALIDATE_REASON="${ZIP_VALIDATE_REASON}: ${validate_output}"
        fi
        return 1
    fi

    if zip_exe="$(resolve_zip_executable 2>/dev/null)"; then
        validate_output="$("$zip_exe" -T "$zip_file" 2>&1)"
        if [[ "$?" -eq 0 ]]; then
            return 0
        fi

        ZIP_VALIDATE_REASON="zip -T failed"
        if [[ -n "$validate_output" ]]; then
            ZIP_VALIDATE_REASON="${ZIP_VALIDATE_REASON}: ${validate_output}"
        fi
        return 1
    fi

    # If we cannot validate archive internals, keep prior behavior.
    return 0
}

is_valid_download_file() {
    local file_path="$1"
    local logical_name="$2"
    local normalized_name=""

    if [[ ! -f "$file_path" ]] || [[ ! -s "$file_path" ]]; then
        return 1
    fi

    if is_html_error "$file_path"; then
        return 1
    fi

    normalized_name="$(printf '%s' "$logical_name" | tr '[:upper:]' '[:lower:]')"
    if [[ "$normalized_name" == *.zip ]]; then
        validate_zip_integrity "$file_path" || return 1
    fi

    return 0
}

# Same test, ordered for the scan: check the ZIP signature first so an archive
# never pays for the HTML sniff, which costs a head and a grep.
is_valid_download_file_quick() {
    local file_path="$1"
    local logical_name="$2"

    if [[ ! -f "$file_path" ]] || [[ ! -s "$file_path" ]]; then
        return 1
    fi

    if [[ "$logical_name" == *.[zZ][iI][pP] ]]; then
        # A signature match rules out an HTML error page on its own.
        validate_zip_integrity "$file_path"
        return $?
    fi

    is_html_error "$file_path" && return 1
    return 0
}

# Binary STL layout: 80-byte header, uint32 triangle count, then exactly
# 50 bytes per triangle (size === 84 + 50 * count). ASCII STLs start with
# "solid" and contain facet blocks; they have no byte-length relation.
# Uses the count guard so a corrupt header cannot claim absurd sizes.
is_structurally_valid_stl() {
    local file_path="$1"
    local size count expected

    case "$file_path" in
        *.stl|*.STL|*.Stl) ;;
        *) return 0 ;;
    esac

    size="$(get_file_size "$file_path")"
    [[ "$size" =~ ^[0-9]+$ ]] || return 1
    [[ "$size" -ge 84 ]] || return 1

    count="$(od -An -tu4 -j80 -N4 -- "$file_path" 2>/dev/null | tr -d ' \n')"
    [[ "$count" =~ ^[0-9]+$ ]] || return 1
    [[ "$count" -le 5000000 ]] || return 1

    expected=$((84 + count * 50))
    [[ "$size" -eq "$expected" ]] && return 0

    # ASCII STL fallback: no byte-length relation, accept facet-bearing files.
    if head -c 512 -- "$file_path" 2>/dev/null | grep -aqi '^solid' \
        && grep -aqi 'endsolid\|facet' -- "$file_path" 2>/dev/null; then
        return 0
    fi

    return 1
}

is_reusable_download_file() {
    local file_path="$1"
    local logical_name="$2"
    local expected_bytes="${3:-}"
    local actual_bytes=""

    REUSE_DIAGNOSTIC=""
    is_valid_download_file "$file_path" "$logical_name" || return 1

    if [[ "$expected_bytes" =~ ^[0-9]+$ ]] && [[ "$expected_bytes" -gt 0 ]]; then
        actual_bytes="$(get_file_size "$file_path")"
        [[ "$actual_bytes" =~ ^[0-9]+$ ]] || return 1
        if [[ "$actual_bytes" -ne "$expected_bytes" ]]; then
            # Metadata sizes are advisory estimates, not acceptance criteria:
            # a file that passed completeness/HTML/integrity validation is
            # kept even when its size differs from metadata. A structurally
            # invalid STL is the one exception — it is re-downloaded.
            if is_structurally_valid_stl "$file_path"; then
                REUSE_DIAGNOSTIC="stale-metadata"
                return 0
            fi
            REUSE_DIAGNOSTIC="stale-metadata-unverified"
            return 0
        fi
    fi

    return 0
}

# Records a missing supplementary asset (preview images and similar) in a
# per-model ledger beside the model folder. Origins and names only — never
# query strings, credentials, or signed URLs. Later runs retry these assets;
# the ledger is a report, not a suppression list.
record_missing_supplementary_asset() {
    local model_id="$1"
    local kind="$2"
    local asset_url="$3"
    local reason="$4"
    local asset_name="${5:-}"

    local host="unknown-host"
    if [[ -n "$asset_url" ]]; then
        host="${asset_url%%\?*}"
        host="${host#*://}"
        host="${host%%/*}"
        [[ -n "$host" ]] || host="unknown-host"
    fi

    # Working metadata belongs in _metadata/, not beside the user's
    # archives. The ledger is keyed by model id so migration never has to
    # relocate it.
    local ledger_dir="${MODELS_ROOT:-${model_dir:-.}}/_metadata"
    mkdir -p "$ledger_dir" 2>/dev/null || true
    local ledger="${ledger_dir}/${model_id:-unknown}_missing_supplementary_assets.txt"
    printf '%s kind=%s host=%s reason=%s model=%s asset=%s\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$kind" "$host" "$reason" "${model_id:-unknown}" "$asset_name" \
        >> "$ledger" 2>/dev/null || true
}

# Image entries a previous run recorded are re-judged by the current run:
# images that transfer (or are already present and verified) must no longer
# weigh down the ledger. Non-image entries are kept verbatim. The ledger for
# one model lives at <models>/_metadata/<id>_missing_supplementary_assets.txt.
prune_resolved_supplementary_assets() {
    local ledger_dir="${1:-}"
    local ledger="${ledger_dir}/${2:-unknown}_missing_supplementary_assets.txt"
    [[ -f "$ledger" ]] || return 0
    local tmp="${ledger}.tmp"
    # Match the field with its delimiters: an asset NAME containing the
    # substring "kind=image" must never cause a non-image line to be dropped.
    if grep -v " kind=image " "$ledger" > "$tmp" 2>/dev/null; then
        if [[ -s "$tmp" ]]; then
            mv -f -- "$tmp" "$ledger"
        else
            rm -f -- "$tmp" "$ledger"
        fi
    else
        rm -f -- "$tmp"
    fi
}

# Stable asset-identity bookkeeping for one model's per-file pass. Identity is
# the resolved asset route, never the filename or the declared size: two
# metadata entries that resolve to the same route are one asset, while two
# entries that merely share a filename stay genuinely distinct files.
MODEL_SEEN_ASSET_IDENTITIES=""
MODEL_VERIFIED_ASSET_IDENTITIES=""

reset_model_asset_identities() {
    MODEL_SEEN_ASSET_IDENTITIES=""
    MODEL_VERIFIED_ASSET_IDENTITIES=""
}

asset_identity_state() { # $1 = identity -> "new" | "attempted" | "verified"
    local identity="$1"
    [[ -n "$identity" ]] || { printf new; return; }
    if printf '%s\n' "$MODEL_VERIFIED_ASSET_IDENTITIES" | grep -qxF -- "$identity"; then
        printf verified
        return
    fi
    if printf '%s\n' "$MODEL_SEEN_ASSET_IDENTITIES" | grep -qxF -- "$identity"; then
        printf attempted
        return
    fi
    printf new
}

remember_asset_identity() { # $1 = identity, $2 = 1 when the transfer succeeded or was already present
    [[ -n "$1" ]] || return 0
    MODEL_SEEN_ASSET_IDENTITIES+="$1"$'\n'
    if [[ "$2" == 1 ]]; then
        MODEL_VERIFIED_ASSET_IDENTITIES+="$1"$'\n'
    fi
    return 0
}

download_file_with_guards() {
    local download_url="$1"
    local output_path="$2"
    local accept_header="$3"
    local context_label="$4"
    local logical_name="$5"
    local tmp_path="${output_path}.part"
    local purpose="$6"

    DOWNLOAD_LAST_CURL_EXIT=0
    DOWNLOAD_LAST_HTTP_CODE=""
    DOWNLOAD_LAST_TMP_FILE="$tmp_path"
    DOWNLOAD_LAST_FAILURE_REASON=""
    DOWNLOAD_LAST_CF_MITIGATED=""

    if ! ensure_min_free_space "$output_path" "$MIN_FREE_SPACE_MB" "$context_label"; then
        DOWNLOAD_LAST_CURL_EXIT=23
        return 23
    fi

    rm -f "$tmp_path"
    mmf_http_download "$purpose" "$download_url" "$tmp_path" "$accept_header"
    DOWNLOAD_LAST_CURL_EXIT=$?
    read -r DOWNLOAD_LAST_HTTP_CODE DOWNLOAD_LAST_CF_MITIGATED <<< "$MMF_HTTP_RESULT"

    if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 91 ]]; then
        # Credential-scope failure, NOT destination policy: the route was
        # approved but the session cookies did not reach the transfer worker.
        # Same containment as a blocked destination (model incomplete, batch
        # continues), but the user-visible cause and remedy differ.
        rm -f "$tmp_path"
        emit_asset_progress_unit "${model_id:-unknown}" "download" "blocked"
        if [[ "$TEST_MODE" == "true" ]]; then
            exit 91
        fi
        DOWNLOAD_LAST_FAILURE_REASON="missing-scoped-cookie"
        record_missing_supplementary_asset "${model_id:-unknown}" "$purpose" "$download_url" "credentials" "$logical_name"
        return 91
    fi

    if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 90 ]]; then
        rm -f "$tmp_path"
        emit_asset_progress_unit "${model_id:-unknown}" "download" "blocked"
        if [[ "$TEST_MODE" == "true" ]]; then
            # Test mode is a pass/fail probe: a blocked transfer is exactly
            # what it must report as incomplete.
            exit 90
        fi
        if [[ "$purpose" == "image" ]]; then
            # A blocked preview image must not fail a verified STL backup:
            # record the missing supplementary asset and let the caller skip
            # this image. Later runs retry it automatically.
            DOWNLOAD_LAST_FAILURE_REASON="blocked-destination"
            record_missing_supplementary_asset "${model_id:-unknown}" "image" "$download_url" "destination-policy" "$logical_name"
            return 90
        fi
        # A blocked account download marks the current model incomplete; the
        # run continues with the remaining models (destination policy blocks
        # before any further network request, so continuing is safe).
        DOWNLOAD_LAST_FAILURE_REASON="blocked-destination"
        record_missing_supplementary_asset "${model_id:-unknown}" "$purpose" "$download_url" "destination-policy" "$logical_name"
        return 90
    fi

    if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 24 ]]; then
        # The HTTP transfer completed; local STL structure validation
        # rejected the payload (worker already removed the .part file).
        # A deterministic local-validation outcome, not a session problem:
        # isolated per-item failure with its own diagnostic.
        rm -f "$tmp_path" "${tmp_path}.part"
        DOWNLOAD_LAST_TMP_FILE=""
        DOWNLOAD_LAST_FAILURE_REASON="stl-structure"
        return 24
    fi

    if [[ "$DOWNLOAD_LAST_CURL_EXIT" -ne 0 ]]; then
        if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 23 ]]; then
            log_disk_context "$(dirname "$output_path")" "curl exit 23 (often disk full) while ${context_label}" ""
        fi
        if [[ "$DOWNLOAD_LAST_CURL_EXIT" -ne 23 ]]; then
            rm -f "$tmp_path"
            DOWNLOAD_LAST_TMP_FILE=""
        fi
        return "$DOWNLOAD_LAST_CURL_EXIT"
    fi

    if [[ ! "$DOWNLOAD_LAST_HTTP_CODE" =~ ^2[0-9][0-9]$ ]]; then
        # Keep the response body for 429/503/403: those are the codes Cloudflare's
        # timed cooldown/challenge can use, and the caller needs the body to tell
        # a cooldown apart from a genuinely dead cookie instead of treating it as
        # fatal outright. A 403 without cooldown markers still falls through to
        # the normal failure handling further up the call chain.
        if [[ "$DOWNLOAD_LAST_HTTP_CODE" != "429" ]] && [[ "$DOWNLOAD_LAST_HTTP_CODE" != "503" ]] && [[ "$DOWNLOAD_LAST_HTTP_CODE" != "403" ]]; then
            rm -f "$tmp_path"
            DOWNLOAD_LAST_TMP_FILE=""
        fi
        return 22
    fi

    if ! is_valid_download_file "$tmp_path" "$logical_name"; then
        return 65
    fi

    if ! mv -f "$tmp_path" "$output_path"; then
        rm -f "$tmp_path"
        DOWNLOAD_LAST_TMP_FILE=""
        DOWNLOAD_LAST_FAILURE_REASON="rename"

        if ! ensure_min_free_space "$output_path" "$MIN_FREE_SPACE_MB" "saving ${context_label}"; then
            DOWNLOAD_LAST_CURL_EXIT=23
            return 23
        fi

        echo -e "  ${RED}[FAIL] Downloaded file but could not save as $(basename "$output_path") (rename/move failed)${NC}"
        return 1
    fi

    DOWNLOAD_LAST_TMP_FILE=""
    CLOUDFLARE_COOLDOWN_STAGE=0
    APP_THROTTLE_STAGE=0
    return 0
}

STAGING_ROOT="${MMF_STAGING_ROOT:-.mmf_staging}"
ACTIVE_STAGING_DIR=""
ACTIVE_PAYLOAD_DIR=""
ACTIVE_PAYLOAD_MODEL_DIR=""
PAYLOAD_MOVED_ORIGINALS=()

# Hands back a directory to build this model in. Any work a previous run left
# behind -- whether it was interrupted in staging or had already been moved
# into place -- is adopted so resume stays free.

prepare_model_staging_dir() {
    local model_id="$1"
    local final_dir="$2"
    local staging="${STAGING_ROOT}/${model_id}"

    mkdir -p "$STAGING_ROOT" 2>/dev/null || true

    # The model-dir resolution may have just created a fresh, stamped but
    # otherwise EMPTY final directory. An interrupted run's staged copy is
    # the ONLY real work — the archive included — so adopt it: either the
    # final directory does not exist yet, or it holds nothing but the model
    # stamp. Never drop staged work in favour of an empty stamp.
    if [[ -d "$staging" ]]; then
        if [[ ! -d "$final_dir" ]]; then
            mv "$staging" "$final_dir" 2>/dev/null || true
        elif ! find "$final_dir" -type f ! -name "model_${model_id}.json" -print -quit 2>/dev/null | grep -q .; then
            rm -rf "$final_dir"
            mv "$staging" "$final_dir" 2>/dev/null || true
        fi
    fi

    if [[ -d "$final_dir" ]]; then
        rm -rf "$staging"
        if ! mv "$final_dir" "$staging" 2>/dev/null; then
            # Could not adopt it (locked by Explorer, cross-device, ...) --
            # build in place rather than losing the existing work.
            printf '%s' "$final_dir"
            return 0
        fi
    elif [[ ! -d "$staging" ]]; then
        if ! mkdir -p "$staging" 2>/dev/null; then
            printf '%s' "$final_dir"
            return 0
        fi
    fi

    printf '%s' "$staging"
}

# Moves a finished model into the library. Only called once the archive exists.

finalize_model_staging_dir() {
    local staging="$1"
    local final_dir="$2"
    local attempt=1
    local max_attempts="${MMF_FINALIZE_ATTEMPTS:-5}"
    local wait_sec=2

    if [[ "$staging" == "$final_dir" ]]; then
        return 0
    fi

    if [[ ! -d "$staging" ]]; then
        return 1
    fi

    while [[ "$attempt" -le "$max_attempts" ]]; do
        rm -rf "$final_dir" 2>/dev/null
        if mv "$staging" "$final_dir" 2>/dev/null; then
            if [[ "$attempt" -gt 1 ]]; then
                echo -e "  ${GREEN}[OK] Moved into place on attempt ${attempt}${NC}"
            fi
            return 0
        fi

        if [[ "$attempt" -lt "$max_attempts" ]]; then
            echo -e "  ${YELLOW}! Could not move ${final_dir} into place (attempt ${attempt}/${max_attempts}); retrying in ${wait_sec}s${NC}"
            echo -e "  ${YELLOW}  Usually a virus scanner or sync client still holding the new archive.${NC}"
            sleep "$wait_sec"
            wait_sec=$((wait_sec * 2))
        fi

        attempt=$((attempt + 1))
    done

    echo -e "  ${RED}[FAIL] Could not move finished model into place: ${final_dir}${NC}"
    echo -e "  ${YELLOW}  The completed model is in ${staging} and the next run will finish it.${NC}"
    return 1
}

# ---------------------------------------------------------------------------
# Incremental update check (MMF_CHECK_UPDATES=1, GUI "Check existing models
# for updates").
#
# Step 1 refreshes each archived model's metadata into
# _metadata/model_<id>.fresh.json without clobbering the archived copy. For
# every model that already has a complete assets archive this script compares
# archived vs. fresh metadata with mmf_update_plan.sh and transfers only what
# changed:
#   - keep     -> no transfer (asset reused, verified present);
#   - add      -> new asset downloaded;
#   - replace  -> changed asset re-downloaded, old entry replaced;
#   - rename   -> changed asset downloaded under its new name, old entry
#                 removed;
#   - removed  -> assets that disappeared from the remote metadata are NEVER
#                 deleted; they stay in the working archive and are reported.
# Before any entry is replaced the whole previous working archive is
# snapshotted to <model>/_versions/<archive>.<UTC timestamp>.zip, so every
# replaced asset's previous version (creator-supplied ZIPs included, byte
# for byte) stays recoverable. The archive swap and the metadata commit only
# happen after the update staging archive has validated; a failed update
# leaves the previous working archive and the archived metadata untouched.
#
# Accepted limitation: if MMF replaces a payload without changing id,
# filename, declared size or created_at, no exposed metadata indicator
# differs and the replacement is undetectable without re-downloading the
# payload. This check does not speculatively re-download to hunt for such
# replacements.
# ---------------------------------------------------------------------------

CHECK_UPDATES="${MMF_CHECK_UPDATES:-0}"
UPDATE_PLAN_SCRIPT="${SCRIPT_DIR}/mmf_update_plan.sh"
UPDATE_VERSIONS_DIR_NAME="_versions"

# Flat leaf entry names of a zip archive (one per line).
list_archive_entry_names() {
    local archive="$1" unzip_path
    unzip_path="$(resolve_unzip_executable 2>/dev/null)" || return 1
    "$unzip_path" -Z1 "$archive" 2>/dev/null | tr -d '\r'
}

# Entry name for a planned asset: the sanitized metadata filename, suffixed
# with the model id when that name is already taken by an entry that is not
# the one being replaced (mirrors the layout collision rule).
update_entry_name() { # $1 archive, $2 raw filename, $3 model_id, $4 old entry name
    local archive="$1" raw="$2" model_id="$3" old_entry="$4"
    local entry existing base ext
    entry="$(sanitize_filename "$raw")"
    existing="$(list_archive_entry_names "$archive" || true)"
    if printf '%s\n' "$existing" | grep -qxF -- "$entry" && [[ "$entry" != "$old_entry" ]]; then
        if [[ "$entry" == *.* && "${entry%.*}" != "" ]]; then
            base="${entry%.*}"
            ext="${entry##*.}"
            entry="${base}_${model_id}.${ext}"
        else
            entry="${entry}_${model_id}"
        fi
    fi
    printf '%s' "$entry"
}

# Commits the fresh metadata after the corresponding archive changes
# succeeded: the _metadata working copy is replaced atomically and the
# .fresh side file is consumed.
commit_update_metadata() { # $1 fresh json path, $2 model_id
    local fresh="$1" model_id="$2"
    local working="${MODELS_ROOT}/_metadata/model_${model_id}.json"
    if ! mv -f "$fresh" "$working"; then
        echo -e "  ${RED}[FAIL] Could not commit the refreshed metadata for model ${model_id}${NC}"
        return 1
    fi
    return 0
}

# Applies an update plan to one model's stored assets, dispatching per
# storage class: preserved creator ZIPs are replaced file-level (byte for
# byte, previous version snapshotted into _versions); every other asset is
# updated as an entry of the generated combined archive (staging copy,
# integrity check, _versions snapshot of the previous archive, swap). On any
# failure every already-applied file change is rolled back and the working
# state is untouched.
apply_model_update() { # $1 model_dir, $2 archive_base, $3 staged_dir, $4 plan_file, $5 model_id
    local model_dir="$1" archive_base="$2" staged_dir="$3" plan_file="$4" model_id="$5"
    local base="" versions_dir="" zip_exe="" archive="" staging_archive="" rollback_dir="${staged_dir}/.rollback"
    local action old_name new_name old_entry new_entry staged_file target_dir target old_file
    local archive_updated=0 file_storage=0
    local -a rollback_names=() rollback_paths=() new_targets=() pending_delete=() entry_snapshots=()

    # Storage resolution per asset class:
    #   - declared creator ZIPs live as their OWN file (STL/ first, legacy
    #     root second) and are replaced file-level, byte for byte — never
    #     repacked or consolidated;
    #   - every other asset lives as an ENTRY of the model's generated
    #     combined archive and is updated entry-level in a staging copy.
    # Either storage kind may be absent: an all-creator-ZIP model has no
    # combined archive at all.
    archive="$(find_existing_assets_archive "$model_dir" "$archive_base" || true)"
    if [[ -n "$archive" ]]; then
        archive="$(cd "$(dirname "$archive")" && pwd -P)/$(basename "$archive")"
        versions_dir="$(dirname "$archive")/${UPDATE_VERSIONS_DIR_NAME}"
        staging_archive="${archive}.update.tmp"
        zip_exe="$(resolve_zip_executable 2>/dev/null)" || return 1
        rm -f "$staging_archive"
        if ! cp -p "$archive" "$staging_archive"; then
            echo -e "  ${RED}[FAIL] Could not stage the archive copy for the update: ${archive##*/}${NC}"
            UPDATE_OUTCOME="failed"
            return 1
        fi
    else
        if [[ -d "$model_dir/STL" ]]; then
            versions_dir="${model_dir}/STL/${UPDATE_VERSIONS_DIR_NAME}"
        else
            versions_dir="${model_dir}/${UPDATE_VERSIONS_DIR_NAME}"
        fi
    fi
    base="${archive##*/}"
    base="${base%.zip}"
    rm -rf "$rollback_dir"
    if ! mkdir -p "$rollback_dir"; then
        echo -e "  ${RED}[FAIL] Could not create the rollback directory for the update${NC}"
        UPDATE_OUTCOME="failed"
        return 1
    fi

    local apply_fail=0
    while IFS=$'\t' read -r action old_name new_name; do
        [[ -z "$action" || "$action" == "keep" ]] && continue
        # The "-" placeholder keeps empty old filenames addressable: bash
        # `read` with a non-whitespace IFS merges ADJACENT separators, which
        # would shift every field after an empty one.
        [[ "$old_name" == "-" ]] && old_name=""
        [[ "$new_name" == "-" ]] && new_name=""
        old_entry="$(sanitize_filename "$old_name")"
        new_entry="$(sanitize_filename "$new_name")"
        staged_file="${staged_dir}/${new_entry}"
        if [[ ! -f "$staged_file" ]]; then
            echo -e "  ${RED}[FAIL] Update plan references a payload that was not staged: ${new_entry}${NC}"
            apply_fail=1
            break
        fi

        file_storage=0
        # Case-insensitive ".zip" check via char-class globs: ${var,,} is
        # bash 4.0+ and macOS /bin/bash is bash 3.2, where the expansion is
        # a fatal bad substitution that aborts this function.
        case "$new_entry" in *.[Zz][Ii][Pp]) file_storage=1 ;; esac
        case "$old_entry" in *.[Zz][Ii][Pp]) file_storage=1 ;; esac

        if [[ "$file_storage" == "1" ]]; then
            # File-level storage: preserved creator ZIP.
            old_file="$(find_model_asset_file "$model_dir" "$old_entry" 2>/dev/null || true)"
            if [[ -d "$model_dir/STL" ]]; then target_dir="${model_dir}/STL"; else target_dir="$model_dir"; fi
            target="${target_dir}/${new_entry}"
            if [[ "$action" == "add" && -z "$old_file" && ! -f "$target" ]]; then
                if ! mv -f "$staged_file" "$target"; then
                    echo -e "  ${RED}[FAIL] Could not add ${new_entry} to the model folder${NC}"
                    apply_fail=1
                    break
                fi
                continue
            fi
            if [[ -z "$old_file" ]]; then
                old_file="$target"
            fi
            # Rollback first, mutate second: the previous bytes survive an
            # interruption of any later step.
            if [[ -f "$old_file" ]] && ! cp -p "$old_file" "$rollback_dir/${old_entry}"; then
                echo -e "  ${RED}[FAIL] Could not preserve the previous version of ${old_entry} for rollback${NC}"
                apply_fail=1
                break
            fi
            if ! mv -f "$staged_file" "$target"; then
                echo -e "  ${RED}[FAIL] Could not replace ${old_entry} with ${new_entry}${NC}"
                apply_fail=1
                break
            fi
            rollback_names+=("$old_entry")
            rollback_paths+=("$old_file")
            new_targets+=("$target")
            if [[ "$action" == "rename" && "$old_entry" != "$new_entry" && "$old_file" != "$target" && -f "$old_file" ]]; then
                pending_delete+=("$old_file")
            fi
        else
            # Entry-level storage inside the generated combined archive.
            if [[ -z "$archive" ]]; then
                echo -e "  ${RED}[FAIL] Model ${model_id}: asset ${new_entry} has no combined archive to update — unsupported storage layout.${NC}"
                apply_fail=1
                break
            fi
            local entry_name
            entry_name="$(update_entry_name "$staging_archive" "$new_name" "$model_id" "$old_entry")"
            staged_file="${staged_dir}/${entry_name}"
            if [[ ! -f "$staged_file" ]]; then
                echo -e "  ${RED}[FAIL] Update plan references a payload that was not staged: ${entry_name}${NC}"
                apply_fail=1
                break
            fi
            if [[ "$action" == "replace" || "$action" == "rename" ]]; then
                if printf '%s\n' "$(list_archive_entry_names "$staging_archive" || true)" | grep -qxF -- "$old_entry"; then
                    if ! "$zip_exe" -q -d "$staging_archive" "$old_entry" >/dev/null 2>&1; then
                        echo -e "  ${RED}[FAIL] Could not remove the previous entry ${old_entry} from the staging archive${NC}"
                        apply_fail=1
                        break
                    fi
                fi
            fi
            if ! (cd "$staged_dir" && "$zip_exe" -q "$staging_archive" "$entry_name") >/dev/null 2>&1; then
                echo -e "  ${RED}[FAIL] Could not add ${entry_name} to the staging archive${NC}"
                apply_fail=1
                break
            fi
            if ! validate_zip_integrity "$staging_archive"; then
                echo -e "  ${RED}[FAIL] Update staging archive failed the integrity check (${ZIP_VALIDATE_REASON:-integrity check failed})${NC}"
                apply_fail=1
                break
            fi
            archive_updated=1
        fi
    done < <($JQ_CMD -r '.assets[]? | select(.action != "keep") | [.action, ((.old_filename // "-")), ((.filename // "-"))] | @tsv' "$plan_file" 2>/dev/null)

    if [[ "$apply_fail" == "1" ]]; then
        # Roll every already-applied file replacement back so the failed
        # update leaves the previous working state fully intact.
        local i
        for i in "${!new_targets[@]}"; do
            rm -f "${new_targets[$i]}" 2>/dev/null || true
        done
        for i in "${!rollback_paths[@]}"; do
            if [[ -f "${rollback_paths[$i]}" && -f "${rollback_dir}/${rollback_names[$i]}" ]]; then
                rm -f "${rollback_paths[$i]}"
                mv -f "${rollback_dir}/${rollback_names[$i]}" "${rollback_paths[$i]}" 2>/dev/null || \
                    cp -p "${rollback_dir}/${rollback_names[$i]}" "${rollback_paths[$i]}" 2>/dev/null || true
            fi
        done
        [[ -n "$staging_archive" ]] && rm -f "$staging_archive"
        UPDATE_OUTCOME="failed"
        return 1
    fi

    # All changes applied and validated: create the _versions artifacts for
    # everything that replaced something, then commit.
    if ! mkdir -p "$versions_dir"; then
        echo -e "  ${RED}[FAIL] Could not create the _versions directory for the previous versions${NC}"
        [[ -n "$staging_archive" ]] && rm -f "$staging_archive"
        UPDATE_OUTCOME="failed"
        return 1
    fi
    local ts i rollback_copy
    ts="$(date -u +%Y%m%dT%H%M%SZ)"
    for i in "${!rollback_names[@]}"; do
        rollback_copy="${versions_dir}/${rollback_names[$i]%.zip}.${ts}.zip"
        if ! mv -f "${rollback_dir}/${rollback_names[$i]}" "$rollback_copy"; then
            echo -e "  ${RED}[FAIL] Could not preserve the previous version of ${rollback_names[$i]} in _versions${NC}"
            [[ -n "$staging_archive" ]] && rm -f "$staging_archive"
            UPDATE_OUTCOME="failed"
            return 1
        fi
        UPDATE_LAST_SNAPSHOT="$rollback_copy"
        update_versions_preserved=$((update_versions_preserved + 1))
    done
    for i in "${!pending_delete[@]}"; do
        rm -f "${pending_delete[$i]}" 2>/dev/null || true
    done
    if [[ "$archive_updated" == "1" ]]; then
        local snapshot_target="${versions_dir}/${base}.$(date -u +%Y%m%dT%H%M%SZ).zip"
        if ! cp -p "$archive" "$snapshot_target"; then
            echo -e "  ${RED}[FAIL] Could not preserve the previous archive version in _versions${NC}"
            rm -f "$staging_archive"
            UPDATE_OUTCOME="failed"
            return 1
        fi
        if ! mv -f "$staging_archive" "$archive"; then
            echo -e "  ${RED}[FAIL] Could not move the updated archive into place${NC}"
            rm -f "$staging_archive"
            UPDATE_OUTCOME="failed"
            return 1
        fi
        UPDATE_LAST_SNAPSHOT="$snapshot_target"
    fi
    return 0
}

# Per-model update check. Sets UPDATE_OUTCOME to:
#   "unchanged"  — verified unchanged; fresh metadata committed, no transfers.
#   "committed"  — planned changes downloaded, stored assets updated and
#                  metadata committed.
#   "failed"     — update aborted; the previous archive, creator ZIPs and
#                  metadata are untouched and remain in the staging copy for
#                  the next run.
#   "unavailable" — the plan could not be computed; the caller falls back to
#                  the legacy skip behaviour and the model is counted as not
#                  checked.
# Works for every supported storage layout: the plan's storage dispatch in
# apply_model_update handles combined archives, individually preserved
# creator ZIPs, mixed collections and legacy flat layouts alike.
run_model_update_check() { # $1 model_dir, $2 archived json, $3 model_id, $4 fresh json, $5 archive_base
    local model_dir="$1" archived_json="$2" model_id="$3" fresh_json="$4" archive_base="$5"
    local plan plan_file staged_dir status entry action raw_name download_url declared_size
    local planned=0 downloaded=0 keep_count=0

    UPDATE_OUTCOME="unavailable"
    UPDATE_LAST_SNAPSHOT=""
    plan_file="$(mktemp "${TMPDIR:-/tmp}/mmf-update-plan.${model_id}.XXXXXX")"
    if ! plan="$(bash "$UPDATE_PLAN_SCRIPT" "$archived_json" "$fresh_json" 2>/dev/null)"; then
        echo -e "  ${YELLOW}[UPDCHK] Update plan failed for model ${model_id}: ${plan:-no output}${NC}"
        models_update_unavailable=$((models_update_unavailable + 1))
        rm -f "$plan_file"
        return 0
    fi
    printf '%s' "$plan" > "$plan_file"
    status="$($JQ_CMD -r '.status // ""' "$plan_file" 2>/dev/null)"
    if [[ "$status" != "unchanged" && "$status" != "updates" ]]; then
        echo -e "  ${YELLOW}[UPDCHK] Unusable update plan for model ${model_id}; falling back to the archive skip.${NC}"
        models_update_unavailable=$((models_update_unavailable + 1))
        rm -f "$plan_file"
        return 0
    fi

    models_update_checked=$((models_update_checked + 1))

    if [[ "$status" == "unchanged" ]]; then
        keep_count=$($JQ_CMD -r '[.assets[]? | select(.action == "keep")] | length' "$plan_file" 2>/dev/null)
        [[ "$keep_count" =~ ^[0-9]+$ ]] || keep_count=0
        if commit_update_metadata "$fresh_json" "$model_id"; then
            models_update_unchanged=$((models_update_unchanged + 1))
            skipped_downloads=$((skipped_downloads + keep_count))
            update_removed_preserved=$((update_removed_preserved + $($JQ_CMD -r '[.removed[]?] | length' "$plan_file" 2>/dev/null || echo 0)))
            echo -e "  ${GREEN}[UPDCHK] Model ${model_id} is unchanged — all ${keep_count} asset(s) reused without transfers.${NC}"
            UPDATE_OUTCOME="unchanged"
        else
            models_update_failed=$((models_update_failed + 1))
            UPDATE_OUTCOME="failed"
        fi
        rm -f "$plan_file"
        return 0
    fi

    # Selective download: only add/replace/rename assets, straight into a
    # per-model staging directory. Guards, rate limits, disk reserve and
    # progress reporting are the same machinery the first download uses.
    staged_dir="${model_dir}/.update_dl"
    rm -rf "$staged_dir"
    if ! mkdir -p "$staged_dir"; then
        echo -e "  ${RED}[FAIL] Could not create the update staging directory for model ${model_id}${NC}"
        models_update_failed=$((models_update_failed + 1))
        rm -f "$plan_file"
        return 0
    fi

    while IFS=$'\x1f' read -r action raw_name download_url declared_size; do
        [[ -z "$action" || "$action" == "keep" ]] && continue
        [[ "$download_url" == "-" ]] && download_url=""
        [[ "$declared_size" == "-" ]] && declared_size=""
        planned=$((planned + 1))
        entry="$(sanitize_filename "$raw_name")"
        if [[ -z "$download_url" || "$download_url" == "null" ]]; then
            echo -e "  ${RED}[UPDCHK] Model ${model_id}: planned ${action} of ${entry} has no usable download URL — update aborted, previous archive kept.${NC}"
            models_update_failed=$((models_update_failed + 1))
            UPDATE_OUTCOME="failed"
            rm -rf "$staged_dir"
            rm -f "$plan_file"
            return 0
        fi
        total_downloads=$((total_downloads + 1))
        ensure_file_download_space "$staged_dir" "$entry" "$declared_size"
        if download_file_with_guards "$download_url" "${staged_dir}/${entry}" "application/octet-stream" "updating asset in model ${model_id}" "$entry" file; then
            if is_valid_download_file "${staged_dir}/${entry}" "$entry"; then
                downloaded=$((downloaded + 1))
                successful_downloads=$((successful_downloads + 1))
                bytes_downloaded=$((bytes_downloaded + $(get_file_size "${staged_dir}/${entry}" || echo 0)))
                consecutive_failures=0
                note_adaptive_success
                emit_asset_progress_unit "$model_id" "file" "downloaded"
                adaptive_sleep
            else
                echo -e "  ${RED}[UPDCHK] Model ${model_id}: downloaded ${entry} did not pass validation — update aborted, previous archive kept.${NC}"
                total_downloads=$((total_downloads - 1))
                rm -rf "$staged_dir"
                models_update_failed=$((models_update_failed + 1))
                UPDATE_OUTCOME="failed"
                rm -f "$plan_file"
                return 0
            fi
        else
            echo -e "  ${RED}[UPDCHK] Model ${model_id}: transfer for ${entry} failed (curl exit ${DOWNLOAD_LAST_CURL_EXIT}, HTTP ${DOWNLOAD_LAST_HTTP_CODE:-unknown}) — update aborted, previous archive kept.${NC}"
            rm -rf "$staged_dir"
            models_update_failed=$((models_update_failed + 1))
            UPDATE_OUTCOME="failed"
            rm -f "$plan_file"
            return 0
        fi
    done < <($JQ_CMD -r '.assets[]? | select(.action != "keep") | [.action, .filename, ((.download_url // "-")), ((.declared_size // "-"))] | join("\u001f")' "$plan_file" 2>/dev/null)

    if [[ "$planned" -eq 0 ]]; then
        # Only removals changed — nothing to transfer, nothing to rewrite.
        keep_count=$($JQ_CMD -r '[.assets[]? | select(.action == "keep")] | length' "$plan_file" 2>/dev/null)
        [[ "$keep_count" =~ ^[0-9]+$ ]] || keep_count=0
        if commit_update_metadata "$fresh_json" "$model_id"; then
            models_update_unchanged=$((models_update_unchanged + 1))
            skipped_downloads=$((skipped_downloads + keep_count))
            update_removed_preserved=$((update_removed_preserved + $($JQ_CMD -r '[.removed[]?] | length' "$plan_file" 2>/dev/null || echo 0)))
            echo -e "  ${GREEN}[UPDCHK] Model ${model_id}: only removals detected — ${keep_count} asset(s) reused, removed entries preserved.${NC}"
            UPDATE_OUTCOME="unchanged"
        else
            models_update_failed=$((models_update_failed + 1))
            UPDATE_OUTCOME="failed"
        fi
        rm -f "$plan_file"
        return 0
    fi

    if [[ "$downloaded" -ne "$planned" ]]; then
        echo -e "  ${RED}[UPDCHK] Model ${model_id}: only ${downloaded} of ${planned} planned transfers succeeded — update aborted, previous archive kept.${NC}"
        rm -rf "$staged_dir"
        models_update_failed=$((models_update_failed + 1))
        rm -f "$plan_file"
        return 0
    fi

    if ! apply_model_update "$model_dir" "$archive_base" "$staged_dir" "$plan_file" "$model_id"; then
        echo -e "  ${RED}[UPDCHK] Model ${model_id}: update application failed — previous assets kept, metadata not committed.${NC}"
        rm -rf "$staged_dir"
        models_update_failed=$((models_update_failed + 1))
        UPDATE_OUTCOME="failed"
        rm -f "$plan_file"
        return 0
    fi

    if ! commit_update_metadata "$fresh_json" "$model_id"; then
        # The archive is already updated; the metadata commit failing leaves a
        # resumable state: the archived metadata stays stale, so the NEXT run
        # re-detects the same plan and re-downloads only the changed assets.
        echo -e "  ${YELLOW}[UPDCHK] Model ${model_id}: archive updated but the metadata commit failed; the next run re-detects and completes this update.${NC}"
        rm -rf "$staged_dir"
        models_update_failed=$((models_update_failed + 1))
        rm -f "$plan_file"
        return 0
    fi

    rm -rf "$staged_dir"
    models_update_updated=$((models_update_updated + 1))
    skipped_downloads=$((skipped_downloads + $($JQ_CMD -r '[.assets[]? | select(.action == "keep")] | length' "$plan_file" 2>/dev/null || echo 0)))
    update_new_assets=$((update_new_assets + $($JQ_CMD -r '.counts.new // 0' "$plan_file" 2>/dev/null || echo 0)))
    update_revised_assets=$((update_revised_assets + $($JQ_CMD -r '.counts.revised // 0' "$plan_file" 2>/dev/null || echo 0) + $($JQ_CMD -r '.counts.renamed // 0' "$plan_file" 2>/dev/null || echo 0)))
    update_removed_preserved=$((update_removed_preserved + $($JQ_CMD -r '[.removed[]?] | length' "$plan_file" 2>/dev/null || echo 0)))
    if [[ -n "$UPDATE_LAST_SNAPSHOT" ]]; then
        update_versions_preserved=$((update_versions_preserved + 1))
        echo -e "  ${CYAN}[UPDCHK] Model ${model_id}: previous archive version preserved in _versions/${UPDATE_LAST_SNAPSHOT##*/}${NC}"
    fi
    echo -e "  ${GREEN}[UPDCHK] Model ${model_id} updated: $(( $($JQ_CMD -r '.counts.new // 0' "$plan_file") )) new, $(( $($JQ_CMD -r '.counts.revised // 0' "$plan_file") + $($JQ_CMD -r '.counts.renamed // 0' "$plan_file") )) revised asset(s), transfers: ${downloaded}.${NC}"
    rm -f "$plan_file"
    UPDATE_OUTCOME="committed"
    return 0
}

# A 140 GB run gets killed at least once. Leave nothing half-written behind.
cleanup_on_interrupt() {
    trap - INT TERM
    cancel_mmf_transfer
    echo ""
    echo -e "${YELLOW}Interrupted — cleaning up partial downloads...${NC}"

    if [[ -n "$ACTIVE_PAYLOAD_DIR" ]] && [[ -d "$ACTIVE_PAYLOAD_DIR" ]]; then
        restore_payload_originals "$ACTIVE_PAYLOAD_MODEL_DIR" "$ACTIVE_PAYLOAD_DIR" "${PAYLOAD_MOVED_ORIGINALS[@]}"
    fi

    cleanup_orphan_part_files
    echo -e "${CYAN}Partial work is left in ${STAGING_ROOT}/ and will be resumed on the next run.${NC}"
    exit 130
}

cleanup_orphan_part_files() {
    local removed_count=0

    while IFS= read -r -d '' part_file; do
        rm -f "$part_file"
        removed_count=$((removed_count + 1))
    done < <(find . -type f \( -name "*.part" -o -name "*.headers" \) -print0 2>/dev/null)

    if [[ "$removed_count" -gt 0 ]]; then
        echo -e "${YELLOW}! Removed ${removed_count} leftover temp file(s) from previous interrupted runs.${NC}"
    fi
}

# Map Greek/Cyrillic lookalike letters to Latin (common in MMF Roman-numeral filenames).
# Requires perl (bundled with Git for Windows at usr/bin/perl; usually present on macOS/Linux too).

# Map Greek/Cyrillic lookalike letters to Latin (common in MMF Roman-numeral
# filenames). Pure parameter expansion: this used to shell out to perl, but it
# sits on a path that now runs once per archive member and a single subshell
# costs ~24 ms on Windows.
normalize_unicode_homoglyphs() {
    local out=""
    _fold_homoglyphs "$1" out
    printf '%s' "$out"
}

_fold_homoglyphs() {
    local __h="$1"

    __h="${__h//$'Ι'/I}"; __h="${__h//$'ι'/i}"
    __h="${__h//$'І'/I}"; __h="${__h//$'і'/i}"
    __h="${__h//$'А'/A}"; __h="${__h//$'а'/a}"
    __h="${__h//$'В'/V}"; __h="${__h//$'в'/v}"
    __h="${__h//$'Е'/E}"; __h="${__h//$'е'/e}"
    __h="${__h//$'О'/O}"; __h="${__h//$'о'/o}"
    __h="${__h//$'Р'/R}"; __h="${__h//$'р'/r}"
    __h="${__h//$'С'/S}"; __h="${__h//$'с'/s}"
    __h="${__h//$'Т'/T}"; __h="${__h//$'т'/t}"
    __h="${__h//$'У'/U}"; __h="${__h//$'у'/u}"
    __h="${__h//$'Х'/X}"; __h="${__h//$'х'/x}"

    printf -v "$2" '%s' "$__h"
}

# Cyrillic that is NOT a Latin lookalike still has to go, because curl on
# Windows cannot write a path containing it: asked for "Бeз_имeни-1.jpg" it
# reports success and silently creates "_e____e__-1.jpg" instead, so the script
# then cannot find the file it just downloaded and stops the whole run.
# Transliterating gives a readable ASCII name rather than a row of underscores.
# Runs after _fold_homoglyphs, which has already taken the lookalikes.
_transliterate_cyrillic() {
    local __t="$1"

    case "$__t" in
        *[$'\200'-$'\377']*) ;;    # only worth the substitutions if non-ASCII
        *) printf -v "$2" '%s' "$__t"; return 0 ;;
    esac

    __t="${__t//$'Ж'/Zh}"; __t="${__t//$'ж'/zh}"
    __t="${__t//$'Ч'/Ch}"; __t="${__t//$'ч'/ch}"
    __t="${__t//$'Ш'/Sh}"; __t="${__t//$'ш'/sh}"
    __t="${__t//$'Щ'/Shch}"; __t="${__t//$'щ'/shch}"
    __t="${__t//$'Ю'/Yu}"; __t="${__t//$'ю'/yu}"
    __t="${__t//$'Я'/Ya}"; __t="${__t//$'я'/ya}"
    __t="${__t//$'Ц'/Ts}"; __t="${__t//$'ц'/ts}"
    __t="${__t//$'Є'/Ye}"; __t="${__t//$'є'/ye}"
    __t="${__t//$'Ї'/Yi}"; __t="${__t//$'ї'/yi}"
    __t="${__t//$'Б'/B}"; __t="${__t//$'б'/b}"
    __t="${__t//$'Г'/G}"; __t="${__t//$'г'/g}"
    __t="${__t//$'Ґ'/G}"; __t="${__t//$'ґ'/g}"
    __t="${__t//$'Д'/D}"; __t="${__t//$'д'/d}"
    __t="${__t//$'Ё'/E}"; __t="${__t//$'ё'/e}"
    __t="${__t//$'Э'/E}"; __t="${__t//$'э'/e}"
    __t="${__t//$'З'/Z}"; __t="${__t//$'з'/z}"
    __t="${__t//$'И'/I}"; __t="${__t//$'и'/i}"
    __t="${__t//$'Й'/Y}"; __t="${__t//$'й'/y}"
    __t="${__t//$'Ы'/Y}"; __t="${__t//$'ы'/y}"
    __t="${__t//$'К'/K}"; __t="${__t//$'к'/k}"
    __t="${__t//$'Л'/L}"; __t="${__t//$'л'/l}"
    __t="${__t//$'М'/M}"; __t="${__t//$'м'/m}"
    __t="${__t//$'Н'/N}"; __t="${__t//$'н'/n}"
    __t="${__t//$'П'/P}"; __t="${__t//$'п'/p}"
    __t="${__t//$'Ф'/F}"; __t="${__t//$'ф'/f}"
    # Soft and hard signs carry no sound; dropping them beats an underscore.
    __t="${__t//$'Ъ'/}"; __t="${__t//$'ъ'/}"
    __t="${__t//$'Ь'/}"; __t="${__t//$'ь'/}"

    # Accented Latin, so a European creator's name survives as itself rather
    # than losing letters: "Café" should be Cafe, not Caf_.
    # One substitution per character, never a bracket set: a bracket expression
    # matches single BYTES, so [àáâ] tears multi-byte characters in half and
    # turns "Café" into "Cafae".
    __t="${__t//$'à'/a}"; __t="${__t//$'á'/a}"; __t="${__t//$'â'/a}"
    __t="${__t//$'ã'/a}"; __t="${__t//$'ä'/a}"; __t="${__t//$'å'/a}"
    __t="${__t//$'À'/A}"; __t="${__t//$'Á'/A}"; __t="${__t//$'Â'/A}"
    __t="${__t//$'Ã'/A}"; __t="${__t//$'Ä'/A}"; __t="${__t//$'Å'/A}"
    __t="${__t//$'è'/e}"; __t="${__t//$'é'/e}"; __t="${__t//$'ê'/e}"; __t="${__t//$'ë'/e}"
    __t="${__t//$'È'/E}"; __t="${__t//$'É'/E}"; __t="${__t//$'Ê'/E}"; __t="${__t//$'Ë'/E}"
    __t="${__t//$'ì'/i}"; __t="${__t//$'í'/i}"; __t="${__t//$'î'/i}"; __t="${__t//$'ï'/i}"
    __t="${__t//$'Ì'/I}"; __t="${__t//$'Í'/I}"; __t="${__t//$'Î'/I}"; __t="${__t//$'Ï'/I}"
    __t="${__t//$'ò'/o}"; __t="${__t//$'ó'/o}"; __t="${__t//$'ô'/o}"
    __t="${__t//$'õ'/o}"; __t="${__t//$'ö'/o}"; __t="${__t//$'ø'/o}"
    __t="${__t//$'Ò'/O}"; __t="${__t//$'Ó'/O}"; __t="${__t//$'Ô'/O}"
    __t="${__t//$'Õ'/O}"; __t="${__t//$'Ö'/O}"; __t="${__t//$'Ø'/O}"
    __t="${__t//$'ù'/u}"; __t="${__t//$'ú'/u}"; __t="${__t//$'û'/u}"; __t="${__t//$'ü'/u}"
    __t="${__t//$'Ù'/U}"; __t="${__t//$'Ú'/U}"; __t="${__t//$'Û'/U}"; __t="${__t//$'Ü'/U}"
    __t="${__t//$'ñ'/n}"; __t="${__t//$'Ñ'/N}"
    __t="${__t//$'ç'/c}"; __t="${__t//$'Ç'/C}"
    __t="${__t//$'ý'/y}"; __t="${__t//$'ÿ'/y}"; __t="${__t//$'Ý'/Y}"
    __t="${__t//$'ß'/ss}"; __t="${__t//$'æ'/ae}"; __t="${__t//$'Æ'/AE}"

    printf -v "$2" '%s' "$__t"
}

# Shared front half of both sanitisers: strip control characters, fold
# homoglyphs, DELETE the Windows-reserved set and the apostrophe, collapse
# whitespace runs into single underscores.
#
# Writes to the caller's variable instead of printing so no subshell is forked.
# The internal name is deliberately obscure: bash is dynamically scoped, so a
# plain "local s" here would shadow a caller that passed "s" as the out-param
# and silently hand back an empty string.
_sanitize_core() {
    local __san="$1"

    # Tabs/newlines/CRs become spaces at the whitespace-collapse step below;
    # every other control character is removed outright.
    __san="${__san//$'\t'/ }"; __san="${__san//$'\n'/ }"; __san="${__san//$'\r'/ }"
    __san="${__san//[[:cntrl:]]/}"

    while [[ "$__san" == [[:space:]]* ]]; do __san="${__san#?}"; done
    while [[ "$__san" == *[[:space:]] ]]; do __san="${__san%?}"; done

    _fold_homoglyphs "$__san" __san
    _transliterate_cyrillic "$__san" __san

    # Whatever is still non-ASCII after folding and transliteration — Greek,
    # CJK, emoji, accented Latin — is replaced here. This is the backstop that
    # matters: curl on Windows cannot write these paths and invents its own
    # name instead, which reads to the caller as a failed download and stops
    # the run. Replacement is per byte, so a multi-byte character leaves
    # several underscores; the collapse below reduces them to one.
    # Byte-range replacement via tr instead of a bracket-expression range:
    # the range form evaluates through the locale collator, and bash 3.2
    # (macOS /bin/bash) orders control characters such that even pure-ASCII
    # names matched the negated class and were mangled to underscores. tr is
    # locale-independent and preserves the per-byte behavior everywhere.
    __san="$(printf '%s' "$__san" | LC_ALL=C tr '\200-\377' '_')"

    # The backslash is handled separately and deliberately: inside a bash
    # bracket expression "\" is the escape character, not a member of the set,
    # so '[<>:"/\|?*]' silently means "... or an escaped pipe" and leaves every
    # backslash in the name untouched. sed's bracket expressions treat it as a
    # literal, which is why the old pipeline did strip it.
    local reserved='[<>:"/|?*]'
    __san="${__san//$reserved/}"
    __san="${__san//\\/}"
    __san="${__san//\'/}"

    while [[ "$__san" == *"  "* ]]; do __san="${__san//  / }"; done
    __san="${__san// /_}"
    while [[ "$__san" == *"__"* ]]; do __san="${__san//__/_}"; done

    printf -v "$2" '%s' "$__san"
}


sanitize_filename() {
    local sanitized_name="" base_name="" extension=""

    _sanitize_core "$1" sanitized_name

    if [[ "$sanitized_name" == *.* ]] && [[ "$sanitized_name" != .* ]]; then
        base_name="${sanitized_name%.*}"
        extension=".${sanitized_name##*.}"
    else
        base_name="$sanitized_name"
    fi

    while [[ "$base_name" == *[.\ ] ]]; do base_name="${base_name%?}"; done
    while [[ "$base_name" == [_.]* ]]; do base_name="${base_name#?}"; done
    while [[ "$base_name" == *[_.] ]]; do base_name="${base_name%?}"; done
    while [[ "$base_name" == *"__"* ]]; do base_name="${base_name//__/_}"; done
    while [[ "$extension" == *[.\ ] ]]; do extension="${extension%?}"; done

    if [[ -z "$base_name" ]]; then
        if [[ -n "$extension" ]]; then
            sanitized_name="unnamed_file${extension}"
        else
            sanitized_name="unnamed_file"
        fi
    else
        sanitized_name="${base_name}${extension}"
    fi

    while [[ "$sanitized_name" == *[.\ ] ]]; do sanitized_name="${sanitized_name%?}"; done

    if [[ -n "$sanitized_name" ]] && [[ -z "${sanitized_name//_/}" ]]; then
        sanitized_name="unnamed_file"
    fi

    if [[ -z "$sanitized_name" ]]; then
        sanitized_name="unnamed_file"
    fi

    printf "%s" "$sanitized_name"
}

FOLDER_NAMING_FORMAT="${MMF_NAMING_FORMAT:-ID_NAME}"
MAX_FOLDER_NAME_LENGTH="${MMF_MAX_NAME_LENGTH:-80}"

if [[ "$FOLDER_NAMING_FORMAT" != "NAME_ONLY" ]]; then
    FOLDER_NAMING_FORMAT="ID_NAME"
fi

if [[ ! "$MAX_FOLDER_NAME_LENGTH" =~ ^[0-9]+$ ]]; then
    MAX_FOLDER_NAME_LENGTH=80
fi

if [[ "$MAX_FOLDER_NAME_LENGTH" -lt 10 ]]; then
    MAX_FOLDER_NAME_LENGTH=10
elif [[ "$MAX_FOLDER_NAME_LENGTH" -gt 160 ]]; then
    MAX_FOLDER_NAME_LENGTH=160
fi


sanitize_folder_name() {
    local cleaned=""

    _sanitize_core "$1" cleaned

    while [[ "$cleaned" == *[.\ ] ]]; do cleaned="${cleaned%?}"; done
    while [[ "$cleaned" == [_.]* ]]; do cleaned="${cleaned#?}"; done
    while [[ "$cleaned" == *[_.] ]]; do cleaned="${cleaned%?}"; done

    if [[ -z "$cleaned" ]]; then
        cleaned="unnamed_model"
    fi

    if [[ ${#cleaned} -gt $MAX_FOLDER_NAME_LENGTH ]]; then
        cleaned="${cleaned:0:$MAX_FOLDER_NAME_LENGTH}"
        while [[ "$cleaned" == *_ ]]; do cleaned="${cleaned%?}"; done
    fi

    if [[ -z "$cleaned" ]]; then
        cleaned="unnamed_model"
    fi

    if [[ -n "$cleaned" ]] && [[ -z "${cleaned//_/}" ]]; then
        cleaned="unnamed_model"
    fi

    printf "%s" "$cleaned"
}

build_model_folder_name() {
    local source_json="$1"
    local model_id="$2"
    local name_hint="${3:-}"
    local model_name=""
    local clean_name=""

    if [[ -n "$name_hint" ]]; then
        model_name="$name_hint"
        while [[ "$model_name" == [[:space:]]* ]]; do model_name="${model_name#?}"; done
        while [[ "$model_name" == *[[:space:]] ]]; do model_name="${model_name%?}"; done
    else
        model_name="$(trim_field "$($JQ_CMD -r '.name // ""' "$source_json" 2>/dev/null)")"
    fi
    clean_name=$(sanitize_folder_name "$model_name")

    if [[ "$FOLDER_NAMING_FORMAT" == "NAME_ONLY" ]]; then
        printf '%s' "$clean_name"
        return
    fi

    printf '%s_%s' "$model_id" "$clean_name"
}

unique_model_dir_name() {
    local desired_name="$1"
    local model_id="$2"
    local candidate="$desired_name"

    if [[ ! -e "$candidate" ]]; then
        printf '%s' "$candidate"
        return
    fi

    local suffix=1
    while [[ -e "${desired_name}_${suffix}" ]]; do
        suffix=$((suffix + 1))
    done

    printf '%s' "${desired_name}_${suffix}"
}

# Releases before the sanitiser switched to *deleting* Windows-reserved
# characters wrote them as underscores ("Ork_Warboss" where the convention is
# "OrkWarboss"). Adopting the verified rule must not orphan a library built by
# an older version, so look for any directory already claiming this model id
# before minting a new name.
find_existing_model_dir_by_id() {
    local model_id="$1"
    local candidate=""

    shopt -s nullglob
    for candidate in "${model_id}_"*; do
        if [[ -d "$candidate" ]]; then
            shopt -u nullglob
            printf '%s' "$candidate"
            return 0
        fi
    done
    shopt -u nullglob

    return 1
}

resolve_model_dir() {
    local model_id="$1"
    local json_file="$2"
    local name_hint="${3:-}"
    local legacy="model_${model_id}"
    local existing=""

    # Legacy continuity first: a model already living in the flat tree keeps
    # receiving updates there until the explicit migration moves it. Never
    # split a model across layouts.
    local preferred=""
    if [[ -d "$LEGACY_STL_ROOT" ]]; then
        preferred=$(build_model_folder_name "$json_file" "$model_id" "$name_hint")
        if [[ -d "$LEGACY_STL_ROOT/$preferred" ]]; then
            printf '%s' "$LEGACY_STL_ROOT/$preferred"
            return
        fi
        if [[ -d "$LEGACY_STL_ROOT/$legacy" ]]; then
            printf '%s' "$LEGACY_STL_ROOT/$legacy"
            return
        fi
        if [[ "$FOLDER_NAMING_FORMAT" != "NAME_ONLY" ]]; then
            shopt -s nullglob
            for existing in "$LEGACY_STL_ROOT/${model_id}_"*; do
                if [[ -d "$existing" ]]; then
                    shopt -u nullglob
                    printf '%s' "$existing"
                    return
                fi
            done
            shopt -u nullglob
        fi
    fi

    # Malformed alpha.28 tree (<workspace>/models/<Creator>/<Model>): adopt an
    # existing directory there so nothing re-downloads before the migration
    # repairs the structure. New models never land here.
    if [[ -d "$LEGACY_MODELS_ROOT" ]]; then
        existing="$(find_alpha28_model_dir "$LEGACY_MODELS_ROOT" "$model_id")"
        if [[ -n "$existing" ]]; then
            printf '%s' "$existing"
            return
        fi
    fi

    # New hierarchical layout: models/<Creator>/<Model>[_<id>]/.
    local new_dir
    new_dir="$(layout_resolve_model_dir "$MODELS_ROOT" "$model_id" "$json_file")"
    if [[ -n "$new_dir" ]]; then
        printf '%s' "$new_dir"
        return
    fi

    # Last resort (layout resolution failed): the legacy naming scheme.
    preferred=$(build_model_folder_name "$json_file" "$model_id" "$name_hint")
    preferred=$(unique_model_dir_name "$preferred" "$model_id")
    printf '%s' "$preferred"
}

# Locates a model's directory inside the malformed alpha.28 tree
# (<legacy models root>/<Creator>/<Model or Model_<id>>/model_<id>.json).
find_alpha28_model_dir() { # $1 = legacy models root, $2 = model id
    local root="$1" model_id="$2" creator="" model_dir=""
    [[ -d "$root" ]] || return 0
    shopt -s nullglob
    for creator in "$root"/*/; do
        creator="${creator%/}"
        [[ -d "$creator" ]] || continue
        case "${creator##*/}" in _*|.*) continue ;; esac
        for model_dir in "$creator"/*/; do
            model_dir="${model_dir%/}"
            if compgen -G "$model_dir/model_${model_id}.json" > /dev/null; then
                shopt -u nullglob
                printf '%s' "$model_dir"
                return 0
            fi
        done
    done
    shopt -u nullglob
}

# Lookup-only variant used by the progress scan: finds an EXISTING directory
# for a model (new layout or legacy flat tree) without creating anything.
resolve_existing_model_dir() { # $1 = model id, $2 = metadata json, $3 = name hint
    local model_id="$1"
    local json_file="$2"
    local name_hint="${3:-}"
    local candidate=""

    candidate="$(find_alpha28_model_dir "$LEGACY_MODELS_ROOT" "$model_id")"
    if [[ -n "$candidate" ]]; then
        printf '%s' "$candidate"
        return
    fi

    if [[ -d "$LEGACY_STL_ROOT" ]]; then
        candidate="$LEGACY_STL_ROOT/$(build_model_folder_name "$json_file" "$model_id" "$name_hint")"
        if [[ -d "$candidate" ]]; then
            printf '%s' "$candidate"
            return
        fi
        candidate="$LEGACY_STL_ROOT/model_${model_id}"
        if [[ -d "$candidate" ]]; then
            printf '%s' "$candidate"
            return
        fi
        if [[ "$FOLDER_NAMING_FORMAT" != "NAME_ONLY" ]]; then
            shopt -s nullglob
            for candidate in "$LEGACY_STL_ROOT/${model_id}_"*; do
                if [[ -d "$candidate" ]]; then
                    shopt -u nullglob
                    printf '%s' "$candidate"
                    return
                fi
            done
            shopt -u nullglob
        fi
    fi

    candidate="$(layout_peek_model_dir "$MODELS_ROOT" "$model_id" "$json_file")"
    if [[ -n "$candidate" ]]; then
        printf '%s' "$candidate"
    fi
}

unique_output_path() {
    local base_dir="$1"
    local target_name="$2"
    local candidate_path="${base_dir}/${target_name}"

    if [[ ! -e "$candidate_path" ]]; then
        printf "%s" "$candidate_path"
        return
    fi

    local suffix=1
    local name_without_ext="$target_name"
    local extension=""

    if [[ "$target_name" == *.* ]]; then
        name_without_ext="${target_name%.*}"
        extension=".${target_name##*.}"
    fi

    while true; do
        candidate_path="${base_dir}/${name_without_ext}_${suffix}${extension}"
        if [[ ! -e "$candidate_path" ]]; then
            printf "%s" "$candidate_path"
            return
        fi
        suffix=$((suffix + 1))
    done
}

filename_with_suffix() {
    local target_name="$1"
    local suffix="$2"
    local name_without_ext="$target_name"
    local extension=""

    if [[ "$target_name" == *.* ]] && [[ "$target_name" != .* ]]; then
        name_without_ext="${target_name%.*}"
        extension=".${target_name##*.}"
    fi

    printf "%s_%s%s" "$name_without_ext" "$suffix" "$extension"
}

reserved_output_name_exists() {
    local reserved_names="$1"
    local target_name="$2"
    local reserved_name=""

    while IFS= read -r reserved_name; do
        if [[ -n "$reserved_name" && "$reserved_name" == "$target_name" ]]; then
            return 0
        fi
    done <<< "$reserved_names"

    return 1
}

reserve_model_output_name() {
    local target_name="$1"
    local reserved_names="$2"
    local candidate_name="$target_name"
    local suffix=1

    while reserved_output_name_exists "$reserved_names" "$candidate_name"; do
        candidate_name="$(filename_with_suffix "$target_name" "$suffix")"
        suffix=$((suffix + 1))
    done

    printf "%s" "$candidate_name"
}

model_has_sanitized_filename_collisions() {
    local download_data="$1"
    local raw_filename=""
    local sanitized_name=""
    local sanitized_names=""
    local duplicate_name=""

    while IFS='|' read -r raw_filename _ _; do
        if [[ -z "$raw_filename" ]]; then
            continue
        fi

        raw_filename="$(printf '%s' "$raw_filename" | "$JQ_CMD" -Rr '@base64d')"
        sanitized_name="$(sanitize_filename "$(trim_field "$raw_filename")")"
        if [[ -z "$sanitized_name" ]]; then
            continue
        fi

        sanitized_names="${sanitized_names}${sanitized_name}"$'\n'
    done <<< "$download_data"

    if [[ -z "$sanitized_names" ]]; then
        return 1
    fi

    duplicate_name="$(printf '%s' "$sanitized_names" | sort | uniq -d | head -1)"
    if [[ -n "$duplicate_name" ]]; then
        return 0
    fi

    return 1
}

get_model_archive_basename() {
    local source_json="$1"
    local model_id="$2"
    local name_hint="${3:-}"
    local model_name=""
    local archive_base=""

    if [[ -n "$name_hint" ]]; then
        model_name="$name_hint"
        while [[ "$model_name" == [[:space:]]* ]]; do model_name="${model_name#?}"; done
        while [[ "$model_name" == *[[:space:]] ]]; do model_name="${model_name%?}"; done
    else
        model_name="$(trim_field "$($JQ_CMD -r '.name // ""' "$source_json" 2>/dev/null)")"
    fi
    archive_base=$(sanitize_filename "$model_name")

    if [[ -z "$archive_base" || "$archive_base" == "null" ]]; then
        archive_base="model_${model_id}_assets"
    fi

    printf "%s" "$archive_base"
}

is_valid_archive_file() {
    local file_path="$1"
    local base_name="${file_path##*/}"

    if [[ "${ZIP_VALIDATION_QUICK:-0}" == "1" ]]; then
        is_valid_download_file_quick "$file_path" "$base_name"
        return $?
    fi

    is_valid_download_file "$file_path" "$base_name"
}


# Cheap structural test for "this archive is one we built". Our archives are
# flat and their member names are already sanitised, so a single directory
# separator, an embedded space or an AppleDouble prefix means it is still the
# creator's own file. Reads only the central directory, never the payload.
#
# Both directions of a wrong answer are survivable: a creator archive that is
# already flat and clean repacks to an identical result, and treating one as
# finished leaves an archive that was acceptable anyway.
archive_looks_repacked() {
    local archive_path="$1"
    local names=""
    local entry=""

    local unzip_path
    unzip_path="$(resolve_unzip_executable)" || return 1
    names="$("$unzip_path" -Z1 "$archive_path" 2>/dev/null)" || return 1
    [[ -z "$names" ]] && return 1

    while IFS= read -r entry; do
        [[ -z "$entry" ]] && continue
        case "$entry" in
            */*|*" "*|._*) return 1 ;;
        esac
    done <<< "$names"

    return 0
}

# True when the named archive is really one of the model's declared source
# files rather than something this script packaged. Only consulted when an
# archive appears to already exist, so the jq cost is paid once per model at
# most, and never on the common path.
archive_is_declared_source() {
    local source_json="$1"
    local archive_name="$2"
    local declared=""

    [[ -z "$archive_name" ]] && return 1

    while IFS= read -r declared; do
        [[ -z "$declared" ]] && continue
        if [[ "$(sanitize_filename "$declared")" == "$archive_name" ]]; then
            return 0
        fi
    done < <($JQ_CMD -r '.files.items[]? | .filename // empty' "$source_json" 2>/dev/null)

    return 1
}

find_existing_assets_archive() {
    local model_dir="$1"
    local archive_base="$2"
    local candidate=""
    # Search order: STL/ (new layout) first, then the directory root (legacy
    # flat layout) so pre-migration models keep being recognized.
    local -a search_dirs=()
    if [[ -n "$model_dir" ]]; then
        search_dirs=("$model_dir/STL" "$model_dir")
    fi

    if [[ ! -d "$model_dir" ]]; then
        return 1
    fi

    for model_dir in "${search_dirs[@]}"; do
        if [[ ! -d "$model_dir" ]]; then
            continue
        fi
        candidate="${model_dir}/${archive_base}.zip"
        if is_valid_archive_file "$candidate"; then
            printf "%s" "$candidate"
            return 0
        fi

        shopt -s nullglob
        for candidate in "${model_dir}/${archive_base}"*.zip; do
            if is_valid_archive_file "$candidate"; then
                shopt -u nullglob
                printf "%s" "$candidate"
                return 0
            fi
        done
        shopt -u nullglob
    done

    return 1
}

# Locates one required asset file inside a model directory, checking STL/
# (new layout) before the directory root (legacy flat layout).
find_model_asset_file() { # $1 = model dir, $2 = sanitized file name
    local model_dir="$1" name="$2"
    for candidate in "${model_dir}/STL/$name" "${model_dir}/$name"; do
        if [[ -f "$candidate" ]]; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}

# True when MMF declares this exact filename as one of the model's downloads.
# Compared on the sanitised leaf name, because that is what ends up on disk.
is_declared_zip_name() {
    local source_json="$1"
    local candidate="$2"
    local wanted=""
    local declared=""

    [[ "$candidate" == *.zip || "$candidate" == *.ZIP ]] || return 1
    wanted="$(sanitize_filename "$candidate" | tr '[:upper:]' '[:lower:]')"
    [[ -n "$wanted" ]] || return 1

    while IFS= read -r declared; do
        [[ -z "$declared" ]] && continue
        [[ "$(sanitize_filename "$(trim_field "$declared")" | tr '[:upper:]' '[:lower:]')" == "$wanted" ]] && return 0
    done < <($JQ_CMD -r '.files.items[]? | select((.filename // "") | ascii_downcase | endswith(".zip")) | .filename' "$source_json" 2>/dev/null)

    return 1
}

# How many of the model's declared downloads are archives.
declared_zip_count() {
    # tr -d '\r': jq on Windows emits CRLF, which would break the numeric
    # comparison in the caller.
    $JQ_CMD -r '[.files.items[]? | select((.filename // "") | ascii_downcase | endswith(".zip"))] | length' "$1" 2>/dev/null | tr -d '\r' || printf '0'
}

# The whole-model route fetches one container holding the declared files. To
# keep those files separate we unwrap it a single level into the model folder
# and let the normal per-file handling take over; without this the container
# would be expanded recursively and its groupings flattened.
explode_whole_model_one_level() {
    local archive_path="$1"
    local model_dir="$2"
    local work_dir="${model_dir}/.wm.$$"
    local member_path=""
    local member_name=""
    local sanitized=""
    local target=""
    local macos_icon=""
    local extracted=0

    printf -v macos_icon 'Icon\r'

    local unzip_path
    unzip_path="$(resolve_unzip_executable)" || return 1
    rm -rf "$work_dir"
    mkdir -p "$work_dir" || return 1

    if ! "$unzip_path" -qq -o "$archive_path" -d "$work_dir" >/dev/null 2>&1; then
        rm -rf "$work_dir"
        return 1
    fi

    while IFS= read -r -d '' member_path; do
        member_name="$(basename "$member_path")"
        # Same packaging debris the nested expander drops.
        if [[ "$member_path" == *"/__MACOSX/"* ]] || [[ "$member_name" == ._* ]]; then
            continue
        fi
        if [[ "$member_name" == "$macos_icon" ]] || [[ "$member_name" == "Icon" && ! -s "$member_path" ]]; then
            continue
        fi
        case "$(printf '%s' "$member_name" | tr '[:upper:]' '[:lower:]')" in
            .ds_store|thumbs.db|desktop.ini) continue ;;
        esac

        sanitized="$(sanitize_filename "$member_name")"
        [[ -z "$sanitized" ]] && continue
        target="$sanitized"
        # A member colliding with something already at the model root would
        # clobber it, so give it a suffix rather than lose either file.
        if [[ -e "${model_dir}/${target}" ]]; then
            target="dup_$$_${sanitized}"
        fi
        mv -f "$member_path" "${model_dir}/${target}" || { rm -rf "$work_dir"; return 1; }
        extracted=$((extracted + 1))
    done < <(find "$work_dir" -type f -print0 2>/dev/null)

    rm -rf "$work_dir"
    [[ "$extracted" -gt 0 ]] || return 1
    rm -f "$archive_path"
    return 0
}

sum_compress_input_bytes() {
    local model_dir="$1"
    shift
    local file_name file_path file_size total_bytes=0

    for file_name in "$@"; do
        file_path="${model_dir}/${file_name}"
        if [[ ! -f "$file_path" ]]; then
            continue
        fi

        file_size=$(get_file_size "$file_path")
        if [[ "$file_size" =~ ^[0-9]+$ ]]; then
            total_bytes=$((total_bytes + file_size))
        fi
    done

    printf "%s" "$total_bytes"
}

ensure_compress_free_space() {
    local model_dir="$1"
    local context="$2"
    local total_bytes="$3"
    local required_mb="$MIN_FREE_SPACE_MB"
    local payload_mb=0

    if [[ "$total_bytes" =~ ^[0-9]+$ ]] && [[ "$total_bytes" -gt 0 ]]; then
        payload_mb=$(( (total_bytes + 1024 * 1024 - 1) / 1024 / 1024 ))
        required_mb=$((payload_mb + DISK_MARGIN_MB_MODEL))
        if (( required_mb < MIN_FREE_SPACE_MB )); then
            required_mb=$MIN_FREE_SPACE_MB
        fi
        echo -e "  ${CYAN}[DISK] ${context} — on-disk payload $(format_bytes_human "$total_bytes")${NC}"
        if (( total_bytes > ZIP32_LIMIT_BYTES )); then
            echo -e "  ${YELLOW}[ZIP-WARN] Payload exceeds 4 GiB classic ZIP limit; Zip64 will be used if your zip supports -fz${NC}"
        elif (( total_bytes > ZIP64_RETRY_BYTES )); then
            echo -e "  ${YELLOW}[ZIP-WARN] Large payload (~$(format_bytes_human "$total_bytes")); compression may require Zip64 or extra disk space${NC}"
        fi
    fi

    log_disk_context "$model_dir" "$context" "$required_mb"
    ensure_min_free_space "$model_dir" "$required_mb" "$context"
}

# Expands one .zip into dest_dir, sanitising every member name on the way out
# and recursing into members that are themselves .zip archives. Observed
# nesting runs two deep, so a single pass is not enough; the depth cap is a
# guard against a maliciously or accidentally self-nesting archive.
MAX_NESTED_ZIP_DEPTH="${MMF_MAX_NESTED_ZIP_DEPTH:-4}"

# Creators group their files into separate downloads on purpose: The Last
# Hearth Inn ships as LV1..LV5 plus XTRAS so a buyer can print one floor at a
# time. Merging those into a single archive throws that away, and the creator
# has no way to get it back. With this on, a .zip that MMF declares is kept as
# its own file in the model folder; only loose files are packed together.
# Set MMF_PRESERVE_DECLARED_ZIPS=0 for the old single-archive behaviour.
PRESERVE_DECLARED_ZIPS="${MMF_PRESERVE_DECLARED_ZIPS:-1}"
EXPANDED_FROM_ZIP_COUNT=0
# Entries destined for the flat archive, split by how they should be stored.
# Plain files keep their bytes verbatim (STORED) so entry sizes still match the
# API's declared sizes; anything unpacked out of a .zip goes back in DEFLATED.
PAYLOAD_STORE_NAMES=()
PAYLOAD_DEFLATE_NAMES=()
ZIP_COMPRESS_LEVEL="-0"
ZIP_COMPRESS_APPEND=0
# "<set-aside path>|<original path>" while a colliding source is moved out of
# the way, so any failure path can put the name back.
PAYLOAD_RENAMED_SOURCE=""

expand_zip_into_payload() {
    local zip_path="$1"
    local dest_dir="$2"
    local depth="${3:-1}"
    local work_dir=""
    local member_path=""
    local member_name=""
    local sanitized=""
    local lower_name=""
    local target=""
    local macos_icon=""

    # macOS custom folder icon: a zero-byte file named "Icon" followed by a
    # carriage return. Built with printf so no bare CR sits in this source
    # file, where a line-ending conversion could quietly eat it.
    printf -v macos_icon 'Icon\r'

    if [[ "$depth" -gt "$MAX_NESTED_ZIP_DEPTH" ]]; then
        echo -e "  ${YELLOW}[ZIP-WARN] Nested archive depth limit (${MAX_NESTED_ZIP_DEPTH}) reached; storing $(basename "$zip_path") as-is${NC}"
        sanitized=$(sanitize_filename "$(basename "$zip_path")")
        target="$(reserve_payload_name "$sanitized" "$dest_dir")"
        cp -f "$zip_path" "${dest_dir}/${target}" || return 1
        PAYLOAD_STORE_NAMES+=("$target")
        return 0
    fi

    local unzip_path
    if ! unzip_path="$(resolve_unzip_executable)"; then
        echo -e "  ${YELLOW}[ZIP-WARN] unzip not available; cannot expand nested archive $(basename "$zip_path")${NC}"
        return 1
    fi

    work_dir="${dest_dir}/.expand.$$.${depth}"
    rm -rf "$work_dir"
    mkdir -p "$work_dir" || return 1

    if ! "$unzip_path" -qq -o "$zip_path" -d "$work_dir" >/dev/null 2>&1; then
        echo -e "  ${YELLOW}[ZIP-WARN] Could not expand $(basename "$zip_path"); keeping it as a stored member${NC}"
        rm -rf "$work_dir"
        sanitized=$(sanitize_filename "$(basename "$zip_path")")
        target="$(reserve_payload_name "$sanitized" "$dest_dir")"
        cp -f "$zip_path" "${dest_dir}/${target}" || return 1
        PAYLOAD_STORE_NAMES+=("$target")
        return 0
    fi

    # The target layout is flat, so nested directory structure is discarded and
    # only the leaf names survive (sanitised, and de-duplicated on collision).
    while IFS= read -r -d '' member_path; do
        member_name="${member_path##*/}"
        lower_name="$(printf '%s' "$member_name" | LC_ALL=C tr '[:upper:]' '[:lower:]')"

        # Creators who zip on macOS ship a parallel __MACOSX tree of AppleDouble
        # resource forks alongside the real files. Flattening strips the leading
        # "._", which then collides with the real name, so a 178-byte metadata
        # blob gets stored next to the model as <name>_1.stl and looks like a
        # legitimate file. Nested structure used to hide this; a flat archive
        # cannot, so drop the junk instead.
        if [[ "$member_path" == *"/__MACOSX/"* ]] || [[ "$member_name" == ._* ]]; then
            continue
        fi
        # macOS custom folder icons are a zero-byte file literally named
        # "Icon" followed by a carriage return; the real data lives in the
        # resource fork. Sanitising strips the CR, so several of them from
        # different folders collapse to Icon, Icon_1, Icon_2 ...
        if [[ "$member_name" == "$macos_icon" ]] || [[ "$member_name" == "Icon" && ! -s "$member_path" ]]; then
            continue
        fi
        case "$lower_name" in
            .ds_store|thumbs.db|desktop.ini) continue ;;
        esac

        if [[ "$lower_name" == *.zip ]]; then
            expand_zip_into_payload "$member_path" "$dest_dir" "$((depth + 1))" || {
                rm -rf "$work_dir"
                return 1
            }
            continue
        fi

        sanitized=$(sanitize_filename "$member_name")
        target="$(reserve_payload_name "$sanitized" "$dest_dir")"
        mv -f "$member_path" "${dest_dir}/${target}" || {
            rm -rf "$work_dir"
            return 1
        }
        PAYLOAD_DEFLATE_NAMES+=("$target")
        EXPANDED_FROM_ZIP_COUNT=$((EXPANDED_FROM_ZIP_COUNT + 1))
    done < <(find "$work_dir" -type f -print0 2>/dev/null)

    rm -rf "$work_dir"
    return 0
}

# Flat archives cannot express two members with the same leaf name, which
# nested archives routinely produce. Keep both by suffixing the later one.
# Total on-disk size of a staged payload, used for the Zip64 decision.
sum_payload_bytes() {
    local payload_dir="$1"
    local total_bytes=0
    local file_size=""
    local file_path=""

    while IFS= read -r -d '' file_path; do
        file_size=$(get_file_size "$file_path")
        if [[ "$file_size" =~ ^[0-9]+$ ]]; then
            total_bytes=$((total_bytes + file_size))
        fi
    done < <(find "$payload_dir" -maxdepth 1 -type f -print0 2>/dev/null)

    printf '%s' "$total_bytes"
}

# Packaging failed, so put the staged originals back where the resume logic
# expects to find them. Files expanded out of a .zip need no restoring: the
# source .zip was only read, never moved.
restore_payload_originals() {
    local model_dir="$1"
    local payload_dir="$2"
    shift 2
    local entry=""
    local staged_name=""
    local original_name=""

    # Undo a set-aside rename first: leaving the source under its "__src_"
    # name would make the next run think the declared file is missing.
    if [[ -n "${PAYLOAD_RENAMED_SOURCE:-}" ]]; then
        staged_name="${PAYLOAD_RENAMED_SOURCE%%|*}"
        original_name="${PAYLOAD_RENAMED_SOURCE#*|}"
        if [[ -f "$staged_name" ]]; then
            mv -f "$staged_name" "$original_name" 2>/dev/null || true
        fi
        PAYLOAD_RENAMED_SOURCE=""
    fi

    for entry in "$@"; do
        staged_name="${entry%%|*}"
        original_name="${entry#*|}"
        if [[ -f "${payload_dir}/${staged_name}" ]]; then
            mv -f "${payload_dir}/${staged_name}" "${model_dir}/${original_name}" 2>/dev/null || true
        fi
    done

    rm -rf "$payload_dir"
    ACTIVE_PAYLOAD_DIR=""
    PAYLOAD_MOVED_ORIGINALS=()
}

reserve_payload_name() {
    local desired="$1"
    local dest_dir="$2"
    local base="$desired"
    local ext=""
    local suffix=1

    if [[ ! -e "${dest_dir}/${desired}" ]]; then
        printf '%s' "$desired"
        return
    fi

    if [[ "$desired" == *.* ]] && [[ "$desired" != .* ]]; then
        base="${desired%.*}"
        ext=".${desired##*.}"
    fi

    while [[ -e "${dest_dir}/${base}_${suffix}${ext}" ]]; do
        suffix=$((suffix + 1))
    done

    printf '%s' "${base}_${suffix}${ext}"
}

is_rar_or_7z_name() {
    local lower_name="$1"

    case "$lower_name" in
        *.rar|*.7z)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}


model_assets_already_archived() {
    local model_dir="$1"
    local source_json="$2"
    local model_id="$3"
    local name_hint="${4:-}"
    local archive_base=""

    archive_base=$(get_model_archive_basename "$source_json" "$model_id" "$name_hint")

    # Separately retained creator archives are required ORIGINAL assets.
    # Completion requires every declared creator ZIP to exist AND pass its
    # integrity check — a generated model archive or the download ledger is
    # never sufficient proof on its own. Missing, truncated and corrupted
    # archives make the model incomplete so only the invalid assets are
    # re-downloaded; all remaining valid assets are preserved.
    if [[ "$PRESERVE_DECLARED_ZIPS" == "1" ]]; then
        local declared_zips=0
        declared_zips=$(declared_zip_count "$source_json")
        if [[ "$declared_zips" -gt 0 ]]; then
            local declared_name="" sanitized_name=""
            local verified=0
            while IFS= read -r declared_name; do
                [[ -z "$declared_name" ]] && continue
                case "$declared_name" in
                    *.zip|*.ZIP|*.Zip) ;;
                    *) continue ;;
                esac
                sanitized_name="$(sanitize_filename "$(trim_field "$declared_name")")"
                [[ -z "$sanitized_name" ]] && continue
                declared_path="$(find_model_asset_file "$model_dir" "$sanitized_name")"
                if [[ -z "$declared_path" ]]; then
                    echo -e "  ${YELLOW}[VERIFY] Required creator archive is missing: ${sanitized_name}${NC}"
                    return 1
                fi
                if ! validate_zip_integrity "$declared_path"; then
                    echo -e "  ${YELLOW}[VERIFY] Required creator archive is corrupted or truncated: ${sanitized_name} (${ZIP_VALIDATE_REASON:-integrity check failed}); it will be re-downloaded.${NC}"
                    return 1
                fi
                verified=$((verified + 1))
            done < <($JQ_CMD -r '.files.items[]? | (.filename // empty) | select(ascii_downcase | endswith(".zip"))' "$source_json" 2>/dev/null | tr -d '\r')
            if [[ "$verified" -ne "$declared_zips" ]]; then
                # The declared-archive list could not be enumerated completely
                # (e.g. unreadable metadata): completeness cannot be verified,
                # so the model is treated as incomplete.
                echo -e "  ${YELLOW}[VERIFY] Could not verify all $declared_zips declared creator archive(s) (verified $verified); treating the model as incomplete.${NC}"
                return 1
            fi

            # A model delivered entirely as creator archives has no combined
            # zip to look for, so with all declared archives verified the
            # model is complete. Without this the model looks unfinished
            # forever and re-downloads on every run.
            local total_declared=0
            total_declared=$($JQ_CMD -r '[.files.items[]?] | length' "$source_json" 2>/dev/null | tr -d '\r' || printf '0')
            if [[ "$total_declared" -gt 0 ]] && [[ "$declared_zips" -eq "$total_declared" ]]; then
                return 0
            fi
        fi
    fi

    # Deliberately not "does the directory have files in it" -- a folder of
    # loose .stl files with no archive is a half-built model, not a finished
    # one, and treating it as done is how a model silently goes missing.
    local found=""
    found="$(find_existing_assets_archive "$model_dir" "$archive_base")" || return 1

    # ...and not a downloaded source file that merely shares the archive's
    # name. Once repacked the finished archive keeps that name legitimately,
    # so the structure decides, not the name.
    if archive_is_declared_source "$source_json" "${found##*/}" && ! archive_looks_repacked "$found"; then
        return 1
    fi

    return 0
}

append_zip_compress_stderr() {
    local zip_stderr="$1"

    if [[ ! -s "$zip_stderr" ]]; then
        return
    fi

    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ -n "$line" ]]; then
            if [[ -n "$ZIP_COMPRESS_STDERR" ]]; then
                ZIP_COMPRESS_STDERR+=$'\n'
            fi
            ZIP_COMPRESS_STDERR+="$line"
        fi
    done < "$zip_stderr"
}

run_zip_compress() {
    local model_dir="$1"
    local archive_name="$2"
    local expected_bytes="${3:-0}"
    shift 3
    local -a files_to_zip=("$@")
    local zip_stderr=""
    local zip_exe=""
    local compression_exit=1
    local batch_size=20
    local index=0
    local batch_end=0
    local -a batch_files=()
    local grow_mode=0
    local level_flag="${ZIP_COMPRESS_LEVEL:--0}"
    local append_mode="${ZIP_COMPRESS_APPEND:-0}"
    local zip_store_flags=(-q "$level_flag")
    local zip_grow_flags=(-q "$level_flag" -g)
    local tried_zip64=0

    ZIP_COMPRESS_TOOL=""
    ZIP_COMPRESS_PHASE=""
    ZIP_COMPRESS_FAILURE=""
    ZIP_COMPRESS_STDERR=""

    if [[ ${#files_to_zip[@]} -eq 0 ]]; then
        ZIP_COMPRESS_FAILURE="no files to package"
        return 1
    fi

    if [[ "$expected_bytes" =~ ^[0-9]+$ ]] && (( expected_bytes > ZIP64_RETRY_BYTES )); then
        zip_store_flags=(-q -fz "$level_flag")
        zip_grow_flags=(-q -fz "$level_flag" -g)
        echo -e "  ${CYAN}[ZIP] Using Zip64 mode (-fz) for $(format_bytes_human "$expected_bytes") payload${NC}"
    fi

    if ! zip_exe="$(resolve_zip_executable 2>/dev/null)"; then
        ZIP_COMPRESS_FAILURE="zip executable not found (expected bundled tools/zip.exe or system zip in PATH)"
        return 127
    fi

    ZIP_COMPRESS_TOOL="$zip_exe"
    if is_nonstandard_zip_executable "$zip_exe"; then
        echo -e "  ${YELLOW}[ZIP-WARN] Using non-standard zip: ${zip_exe} (MiKTeX is a common cause — prefer Git /usr/bin/zip)${NC}"
    fi

    zip_stderr="$(mktemp "${TMPDIR:-/tmp}/mmf-zip-err.XXXXXX" 2>/dev/null || mktemp /tmp/mmf-zip-err.XXXXXX)"

    if [[ "$append_mode" -eq 1 ]]; then
        ZIP_COMPRESS_PHASE="batch append (${#files_to_zip[@]} file(s), ${level_flag})"
        grow_mode=1
    else
        rm -f "${model_dir}/${archive_name}"
        ZIP_COMPRESS_PHASE="batch create (${#files_to_zip[@]} file(s), ${level_flag})"
        grow_mode=0
    fi
    : > "$zip_stderr"
    index=0
    while [[ "$index" -lt "${#files_to_zip[@]}" ]]; do
        batch_end=$((index + batch_size))
        batch_files=("${files_to_zip[@]:index:batch_size}")
        if [[ "$grow_mode" -eq 0 ]]; then
            (cd "$model_dir" && "$zip_exe" "${zip_store_flags[@]}" "./$archive_name" "${batch_files[@]/#/./}") 2>>"$zip_stderr"
            compression_exit=$?
            grow_mode=1
        else
            (cd "$model_dir" && "$zip_exe" "${zip_grow_flags[@]}" "./$archive_name" "${batch_files[@]/#/./}") 2>>"$zip_stderr"
            compression_exit=$?
        fi

        if [[ "$compression_exit" -ne 0 ]]; then
            ZIP_COMPRESS_FAILURE="zip exited ${compression_exit} during ${ZIP_COMPRESS_PHASE}"
            append_zip_compress_stderr "$zip_stderr"
            rm -f "$zip_stderr"
            return "$compression_exit"
        fi

        index=$batch_end
    done

    if [[ "$compression_exit" -ne 0 ]] && [[ "$tried_zip64" -eq 0 ]] && [[ "${zip_store_flags[1]}" != "-fz" ]] \
        && [[ "$expected_bytes" =~ ^[0-9]+$ ]] && (( expected_bytes > ZIP64_RETRY_BYTES )); then
        tried_zip64=1
        echo -e "  ${YELLOW}[ZIP] Retrying archive creation with Zip64 (-fz)...${NC}"
        if [[ "$append_mode" -eq 1 ]]; then
            grow_mode=1
        else
            rm -f "${model_dir}/${archive_name}"
            grow_mode=0
        fi
        : > "$zip_stderr"
        ZIP_COMPRESS_PHASE="Zip64 batch retry"
        index=0
        zip_store_flags=(-q -fz "$level_flag")
        zip_grow_flags=(-q -fz "$level_flag" -g)
        while [[ "$index" -lt "${#files_to_zip[@]}" ]]; do
            batch_end=$((index + batch_size))
            batch_files=("${files_to_zip[@]:index:batch_size}")
            if [[ "$grow_mode" -eq 0 ]]; then
                (cd "$model_dir" && "$zip_exe" "${zip_store_flags[@]}" "./$archive_name" "${batch_files[@]/#/./}") 2>>"$zip_stderr"
                compression_exit=$?
                grow_mode=1
            else
                (cd "$model_dir" && "$zip_exe" "${zip_grow_flags[@]}" "./$archive_name" "${batch_files[@]/#/./}") 2>>"$zip_stderr"
                compression_exit=$?
            fi

            if [[ "$compression_exit" -ne 0 ]]; then
                ZIP_COMPRESS_FAILURE="zip exited ${compression_exit} during ${ZIP_COMPRESS_PHASE}"
                append_zip_compress_stderr "$zip_stderr"
                rm -f "$zip_stderr"
                return "$compression_exit"
            fi

            index=$batch_end
        done
    fi

    if [[ "$compression_exit" -ne 0 ]]; then
        ZIP_COMPRESS_FAILURE="zip exited ${compression_exit} during ${ZIP_COMPRESS_PHASE}"
        if [[ "$expected_bytes" =~ ^[0-9]+$ ]] && (( expected_bytes > ZIP32_LIMIT_BYTES )); then
            ZIP_COMPRESS_FAILURE="${ZIP_COMPRESS_FAILURE}; payload exceeds 4 GiB — need zip with Zip64 (-fz)"
        fi
    fi

    append_zip_compress_stderr "$zip_stderr"
    rm -f "$zip_stderr"
    return "$compression_exit"
}


count_model_progress_units() {
    local source_json="$1"
    local model_id="$2"
    local downloadable_count="${3:-}"
    local image_count="${4:-}"
    local name_hint="${5:-}"
    local model_dir

    # Counts and name are normally supplied by the single bulk jq pass in the
    # scan; the per-file fallbacks below keep this callable on its own.
    if [[ ! "$downloadable_count" =~ ^[0-9]+$ ]]; then
        downloadable_count=$($JQ_CMD -r '[.files.items[]? | .download_url | select(. != null and . != "")] | length' "$source_json" 2>/dev/null)
    fi
    if [[ ! "$downloadable_count" =~ ^[0-9]+$ ]]; then
        downloadable_count=0
    fi

    if [[ "$downloadable_count" -eq 0 ]]; then
        echo 1
        return
    fi

    if [[ ! "$image_count" =~ ^[0-9]+$ ]]; then
        image_count=$($JQ_CMD -r '[.images[]? | .original.url | select(. != null and . != "")] | length' "$source_json" 2>/dev/null)
    fi
    if [[ ! "$image_count" =~ ^[0-9]+$ ]]; then
        image_count=0
    fi

    model_dir="$(resolve_existing_model_dir "$model_id" "$source_json" "$name_hint")"
    if [[ -n "$model_dir" ]] && model_assets_already_archived "$model_dir" "$source_json" "$model_id" "$name_hint"; then
        echo $((image_count + 3))
        return
    fi

    echo $((downloadable_count + image_count + 3))
}

write_compact_model_json() {
    local source_json="$1"
    local model_dir="$2"
    local model_id="$3"
    local output_json="${model_dir}/model_${model_id}.json"
    local output_tmp="${output_json}.part"
    local selected_categories_json="${MMF_CATEGORY_SELECTION_JSON:-[]}"
    local selected_category_tag_names_json="${MMF_CATEGORY_SELECTION_TAG_NAMES_JSON:-[]}"
    local cached_description=""
    local live_description=""

    rm -f "$output_tmp"

    # A description is only ever replaced by a non-empty one. An unauthenticated
    # or partially-valid session silently nulls this field, and losing a
    # description that way is invisible until much later.
    live_description="$($JQ_CMD -r '.description // ""' "$source_json" 2>/dev/null)"
    if [[ -z "$live_description" ]] && [[ -f "$output_json" ]]; then
        cached_description="$("$JQ_CMD" -f "$SCRIPT_DIR/mmf-metadata.jq" -- "$output_json" 2>/dev/null |
            "$JQ_CMD" -r '.description // ""' 2>/dev/null)"
        if [[ -n "$cached_description" ]]; then
            echo -e "  ${YELLOW}[META] Live metadata has no description; keeping the one already on disk.${NC}"
        fi
    fi

    if ! ensure_min_free_space "$output_json" "$MIN_FREE_SPACE_MB" "writing compact JSON for model $model_id"; then
        abort_no_space "writing compact JSON for model $model_id"
    fi

    if ! printf '%s' "$selected_categories_json" | $JQ_CMD -e '. | type == "array"' >/dev/null 2>&1; then
        selected_categories_json='[]'
    fi

    if ! printf '%s' "$selected_category_tag_names_json" | $JQ_CMD -e '. | type == "array"' >/dev/null 2>&1; then
        selected_category_tag_names_json='[]'
    fi

    if $JQ_CMD --argjson selected_categories "$selected_categories_json" --argjson selected_category_tag_names "$selected_category_tag_names_json" --arg cached_description "$cached_description" '
    # MyMiniFactory serves the blurb twice: "description" is plain text with
    # every line break already stripped, and "description_html" is what the
    # creator actually wrote. Taking the plain field turned formatted listings
    # into one unbroken wall of text -- measured across 204 models, NONE had a
    # line break in the plain field while 91% had paragraphs in the HTML.
    # Block tags become blank lines (a single newline would be swallowed by
    # anything that renders markdown, putting the wall straight back).
    def html_to_text:
        gsub("\r"; "")
      | gsub("(?i)<br[ \t]*/?>"; "\n")
      | gsub("(?i)</p[ \t]*>"; "\n\n")
      | gsub("(?i)</li[ \t]*>"; "\n")
      | gsub("(?i)<li[^>]*>"; "- ")
      | gsub("(?i)</(h[1-6]|div|tr|ul|ol|blockquote)[ \t]*>"; "\n\n")
      | gsub("<[^>]*>"; "")
      | gsub("&nbsp;"; " ") | gsub("&#160;"; " ") | gsub(" "; " ")
      | gsub("&lt;"; "<") | gsub("&gt;"; ">") | gsub("&quot;"; "\"")
      | gsub("&#39;"; "'"'"'") | gsub("&apos;"; "'"'"'")
      | gsub("&amp;"; "&")
      | gsub("[ \t]+"; " ") | gsub(" +\n"; "\n") | gsub("\n +"; "\n")
      | gsub("\n{3,}"; "\n\n")
      | sub("^[ \t\n]+"; "") | sub("[ \t\n]+$"; "");

    # Prefer the creator'"'"'s formatting, fall back to the flat field, and never
    # return something emptier than what we started with.
    def best_description:
      (.description_html // "") as $html
      | (.description // "") as $plain
      | if ($html | length) > 0
        then ($html | html_to_text) as $t
             | (if ($t | length) > 0 then $t else $plain end)
        else $plain
        end;
    {
        name: (.name // ""),
        # Creator identity is preserved through metadata processing: whatever
        # shape the source used (nested creator/profile object or the flat
        # creator_id/creator_name catalog fields) is normalized here so the
        # archive layout can always resolve the real creator.
        creator: (
            (.creator_name // (.creator.name // "") // "") as $cn
            | (.creator_username // (.creator.username // "") // "") as $cu
            | ((.creator_id // (.creator.id // "") // "") | tostring) as $ci
            | if ($cn == "" and $cu == "" and $ci == "")
              then null
              else { id: (if $ci == "" then null else $ci end),
                     name: $cn,
                     username: $cu }
              end
        ),
        description: (best_description as $d | if ($d | length) > 0 then $d else $cached_description end),
        tags: (
            (
                if .tags == null then []
                elif (.tags | type) == "array" then .tags
                elif (.tags | type) == "string" then
                    if (.tags | length) == 0 then [] else [ .tags ] end
                else
                    [ .tags ]
                end
            )
            | map(
                if type == "string" then .
                elif . == null then ""
                else tostring
                end
            )
            | map(gsub("^\\s+|\\s+$"; ""))
            | map(select(length > 0))
            | if length > 0 then
                .
              else
                (
                    if ($selected_category_tag_names | type) == "array" then
                        $selected_category_tag_names
                        | map(
                            if type == "string" then .
                            elif . == null then ""
                            else tostring
                            end
                        )
                        | map(gsub("^\\s+|\\s+$"; ""))
                        | map(select(length > 0))
                        | unique
                    else
                        []
                    end
                )
              end
        ),
        price: (
            if .price == null or .price == "" then 5
            elif (.price | type) == "number" then .price
            elif (.price | type) == "string" then ((.price | tonumber?) // 5)
            elif (.price | type) == "object" then (
                if .price.value == null or .price.value == "" then 5
                elif (.price.value | type) == "number" then .price.value
                elif (.price.value | type) == "string" then ((.price.value | tonumber?) // 5)
                else 5
                end
            )
            else 5
            end
        ),
        categories: (
            if ($selected_categories | type) == "array" then
                $selected_categories
                | map(
                    if type == "object" then
                        {
                            id: (.id // "" | tostring),
                            subcategories: (
                                if (.subcategoryIds | type) == "array" then .subcategoryIds
                                elif (.subcategories | type) == "array" then .subcategories
                                else []
                                end
                                | map(tostring)
                                | map(select(length > 0))
                                | unique
                            )
                        }
                    else
                        empty
                    end
                )
                | map(select(.id | length > 0))
                | map(select(.subcategories | length > 0))
            else
                []
            end
        )
    }' "$source_json" > "$output_tmp"; then
        if ! mv -f "$output_tmp" "$output_json"; then
            rm -f "$output_tmp"
            abort_no_space "saving compact JSON for model $model_id"
        fi
        echo -e "  ${GREEN}[OK] Wrote compact JSON: model_${model_id}.json${NC}"
        return 0
    fi

    echo -e "  ${RED}[FAIL] Failed to build compact JSON for model $model_id${NC}"
    rm -f "$output_tmp"

    if ! $JQ_CMD -n --arg description "$cached_description" '{name:"",description:$description,tags:[],price:5,categories:[]}' > "$output_tmp"; then
        abort_no_space "writing fallback compact JSON for model $model_id"
    fi

    if ! mv -f "$output_tmp" "$output_json"; then
        rm -f "$output_tmp"
        abort_no_space "saving fallback compact JSON for model $model_id"
    fi

    return 1
}

# Decodes percent-encoded characters in a filename into readable text, but
# ONLY valid %XX sequences: a literal '%' with no valid hex pair after it
# passes through untouched (never corrupted). Control characters that result
# from decoding are removed afterwards by sanitize_filename.
decode_percent_name() {
    local s="$1" out="" hex=""
    if [[ ! "$s" == *%[0-9A-Fa-f][0-9A-Fa-f]* ]]; then
        printf '%s' "$s"
        return
    fi
    while [[ -n "$s" ]]; do
        if [[ "$s" == "%"[0-9A-Fa-f][0-9A-Fa-f]* ]]; then
            hex="${s:1:2}"
            printf -v ch "\x$hex" 2>/dev/null || ch=""
            if [[ -n "$ch" || "$hex" == "00" ]]; then
                out+="$ch"
                s="${s:3}"
                continue
            fi
        fi
        out+="${s:0:1}"
        s="${s:1}"
    done
    printf '%s' "$out"
}

download_model_images() {
    local source_json="$1"
    local model_dir="$2"
    local images_dir_target="$3"

    local image_data
    image_data=$($JQ_CMD -r '.images[]? | "\((.is_primary // false) | tostring)|\((.original.url // "") | @base64)"' "$source_json" 2>/dev/null)

    if [[ -z "$image_data" ]]; then
        echo -e "  ${YELLOW}! No images with original URL found${NC}"
        return 0
    fi

    local images_dir="${images_dir_target:-${model_dir}/Images}"
    mkdir -p "$images_dir"

    local image_index=0

    while IFS='|' read -r is_primary image_url; do
        image_url="$(decode_download_url "$image_url")"
        if [[ -z "$image_url" ]]; then
            continue
        fi

        image_index=$((image_index + 1))

        local url_without_query="${image_url%%\?*}"
        local original_name
        original_name=$(basename "$url_without_query")

        # MMF image URLs often carry percent-encoded names ("My%20Render.jpg").
        # Decode them into readable local filenames where safe: only valid
        # %XX sequences are decoded, everything else (including stray '%')
        # passes through untouched; sanitize_filename then removes any
        # characters the filesystem cannot store.
        original_name="$(decode_percent_name "$original_name")"

        if [[ -z "$original_name" ]]; then
            original_name="image_${image_index}.bin"
        fi

        local target_name
        if [[ "$is_primary" == "true" ]]; then
            local extension=""
            if [[ "$original_name" == *.* ]]; then
                extension=".${original_name##*.}"
            fi
            target_name="thumbnail_image${extension}"
        else
            target_name="$original_name"
        fi

        target_name=$(sanitize_filename "$target_name")
        local canonical_image_path="${images_dir}/${target_name}"

        if [[ -f "$canonical_image_path" ]] && is_valid_download_file "$canonical_image_path" "$target_name"; then
            local existing_image_size
            existing_image_size=$(get_file_size "$canonical_image_path")
            echo -e "  ${GREEN}[SKIP] Image already downloaded: $(basename "$canonical_image_path") (${existing_image_size} bytes)${NC}"
            skipped_downloads=$((skipped_downloads + 1))
            emit_asset_progress_unit "$model_id" "image" "skipped"
            continue
        fi

        if [[ -e "$canonical_image_path" ]]; then
            echo -e "  ${YELLOW}! Removing invalid existing image file: $(basename "$canonical_image_path")${NC}"
            rm -f "$canonical_image_path"
        fi

        local output_path
        output_path=$(unique_output_path "$images_dir" "$target_name")

        total_downloads=$((total_downloads + 1))
        echo -e "  ${YELLOW}Downloading image $image_index${NC}"

        local app_throttle_attempts=0
        while true; do
            if download_file_with_guards "$image_url" "$output_path" "image/*,*/*;q=0.8" "downloading image $image_index" "image_$image_index" image; then
                local image_size
                image_size=$(get_file_size "$output_path")
                echo -e "  ${GREEN}[OK] Downloaded image $(basename "$output_path") (${image_size} bytes)${NC}"
                successful_downloads=$((successful_downloads + 1))
                bytes_downloaded=$((bytes_downloaded + image_size))
                emit_asset_progress_unit "$model_id" "image" "downloaded"
                break
            fi

            if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 23 ]]; then
                rm -f "$output_path" "${output_path}.part"
                emit_asset_progress_unit "$model_id" "image" "failed"
                # A genuinely full disk still has to stop the run. Anything
                # else -- a name the filesystem rejects, an antivirus lock, an
                # over-long path -- costs one image, and a 676-model run should
                # not die at model 178 over a thumbnail. The model's archive,
                # which is the part that matters, is already safe.
                if disk_space_is_low "$(dirname "$output_path")"; then
                    stop_for_disk_space "$(dirname "$output_path")" "writing image $(basename "$output_path")"
                fi
                images_unwritable=$((images_unwritable + 1))
                supplementary_failed_downloads=$((supplementary_failed_downloads + 1))
                echo -e "  ${YELLOW}[SKIP] Could not write image $(basename "$output_path") (curl exit 23); disk is fine, so continuing${NC}"
                continue 2
            fi

            if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "blocked-destination" ]]; then
                rm -f "$output_path" "$DOWNLOAD_LAST_TMP_FILE"
                images_missing=$((images_missing + 1))
                supplementary_failed_downloads=$((supplementary_failed_downloads + 1))
                emit_asset_progress_unit "$model_id" "image" "missing"
                echo -e "  ${YELLOW}[MISSING] Preview image unavailable (blocked destination, recorded in _missing_supplementary_assets.txt); STL backup continues${NC}"
                break
            fi

            if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "rename" ]]; then
                consecutive_failures=$((consecutive_failures + 1))
                rm -f "$output_path" "${output_path}.part"
                emit_asset_progress_unit "$model_id" "image" "failed"
                continue 2
            fi

            if is_cloudflare_challenge_failure; then
                rm -f "$DOWNLOAD_LAST_TMP_FILE"
                wait_out_cloudflare_cooldown "downloading image $(basename "$output_path")"
                continue
            fi

            if is_app_throttle_failure && [[ $app_throttle_attempts -lt $MAX_APP_THROTTLE_ATTEMPTS_PER_ITEM ]]; then
                app_throttle_attempts=$((app_throttle_attempts + 1))
                rm -f "$DOWNLOAD_LAST_TMP_FILE"
                wait_out_app_throttle "downloading image $(basename "$output_path")"
                continue
            fi

            if [[ -n "$DOWNLOAD_LAST_TMP_FILE" ]] && [[ -f "$DOWNLOAD_LAST_TMP_FILE" ]]; then
                if is_html_error "$DOWNLOAD_LAST_TMP_FILE"; then
                    echo -e "  ${RED}[FAIL] Failed image download: received HTML error page${NC}"
                else
                    echo -e "  ${RED}[FAIL] Failed image validation for $(basename "$output_path")${NC}"
                fi
                rm -f "$DOWNLOAD_LAST_TMP_FILE"
            else
                echo -e "  ${RED}[FAIL] Failed to download image $(basename "$output_path") (curl exit ${DOWNLOAD_LAST_CURL_EXIT}, HTTP ${DOWNLOAD_LAST_HTTP_CODE:-unknown})${NC}"
            fi

            rm -f "$output_path"
            # Keep the ledger truthful: only record what the transfer guard
            # has not already recorded (credential events are recorded there).
            case "$DOWNLOAD_LAST_FAILURE_REASON" in
                # The transfer guard already recorded credential events
                # (reason string: missing-scoped-cookie) and blocked
                # destinations; do not double-record those.
                credentials|missing-scoped-cookie) : ;;
                *) record_missing_supplementary_asset "$model_id" "image" "$image_url" "transfer-failed" "image_$image_index" ;;
            esac
            images_missing=$((images_missing + 1))
            supplementary_failed_downloads=$((supplementary_failed_downloads + 1))
            emit_asset_progress_unit "$model_id" "image" "failed"
            break
        done

        sleep "$IMAGE_DELAY_SEC"
    done <<< "$image_data"
}


# ---------------------------------------------------------------------------
# Whole-model route
#
# /download/<id> hands back the entire model in ONE request. Walking
# files.items[] instead costs 3-4x the requests against the only endpoint that
# throttles, and request count -- not delay -- is what actually trips the
# limiter: one library tripped a Cloudflare challenge at model 52 on per-file
# fetches and then ran 102 models straight through on this route.
#
# Returns 0 when a complete archive is sitting at the model root ready for
# packaging, 1 when the caller should fall back to per-file downloads.
# ---------------------------------------------------------------------------
whole_model_archive_path() {
    printf '%s/__whole_model_%s.zip' "$1" "$2"
}

# Confirms the fetched archive actually contains every file the API declares.
# 66 pre-existing archives were missing a file or two versus the current API,
# so "it downloaded" is not the same as "it is complete".
whole_model_archive_is_complete() {
    local archive_path="$1"
    local source_json="$2"
    local members=""
    local expected=""
    local sanitized=""
    local missing=0

    local unzip_path
    unzip_path="$(resolve_unzip_executable)" || return 1
    members="$("$unzip_path" -Z1 "$archive_path" 2>/dev/null)" || return 1
    if [[ -z "$members" ]]; then
        return 1
    fi

    # Compare on sanitised leaf names: the archive may carry directory
    # structure the flat layout will discard later anyway.
    members="$(printf '%s\n' "$members" | while IFS= read -r member; do
        [[ -z "$member" ]] && continue
        [[ "$member" == */ ]] && continue
        printf '%s\n' "$(sanitize_filename "$(basename "$member")" | tr '[:upper:]' '[:lower:]')"
    done)"

    while IFS= read -r expected; do
        [[ -z "$expected" ]] && continue
        sanitized="$(sanitize_filename "$(trim_field "$expected")" | tr '[:upper:]' '[:lower:]')"
        [[ -z "$sanitized" ]] && continue
        if ! printf '%s\n' "$members" | grep -qxF "$sanitized"; then
            echo -e "  ${YELLOW}[WHOLE] Archive is missing ${expected}; falling back to per-file downloads${NC}"
            missing=1
            break
        fi
    done < <($JQ_CMD -r '.files.items[]? | .filename // empty' "$source_json" 2>/dev/null)

    [[ "$missing" -eq 0 ]]
}

try_whole_model_archive() {
    local model_dir="$1"
    local model_id="$2"
    local source_json="$3"
    local archive_path=""
    local archive_url=""
    local app_throttle_attempts=0
    local archive_size=""

    archive_path="$(whole_model_archive_path "$model_dir" "$model_id")"
    archive_url="${MMF_BASE_URL}/download/${model_id}"

    rm -f "$archive_path" "${archive_path}.part"

    echo -e "  ${YELLOW}Trying whole-model archive (1 request)...${NC}"

    while true; do
        if download_file_with_guards "$archive_url" "$archive_path" "application/zip" "fetching whole-model archive for model $model_id" "$(basename "$archive_path")" whole-model; then
            break
        fi

        # An HTML body here means MMF has no generated archive for this model
        # -- an ordinary, expected outcome, not a failure worth retrying.
        if [[ -n "$DOWNLOAD_LAST_TMP_FILE" ]] && [[ -f "$DOWNLOAD_LAST_TMP_FILE" ]] && is_html_error "$DOWNLOAD_LAST_TMP_FILE"; then
            if ! is_cloudflare_challenge_failure; then
                echo -e "  ${CYAN}[WHOLE] No whole-model archive available; using per-file downloads${NC}"
                rm -f "$archive_path" "${archive_path}.part" "$DOWNLOAD_LAST_TMP_FILE"
                return 1
            fi
        fi

        if is_cloudflare_challenge_failure; then
            rm -f "$archive_path" "${archive_path}.part" "$DOWNLOAD_LAST_TMP_FILE"
            wait_out_cloudflare_cooldown "fetching whole-model archive for model $model_id"
            continue
        fi

        if is_app_throttle_failure && [[ $app_throttle_attempts -lt $MAX_APP_THROTTLE_ATTEMPTS_PER_ITEM ]]; then
            app_throttle_attempts=$((app_throttle_attempts + 1))
            rm -f "$archive_path" "${archive_path}.part" "$DOWNLOAD_LAST_TMP_FILE"
            wait_out_app_throttle "fetching whole-model archive for model $model_id"
            continue
        fi

        # Anything else: say so quietly and let the per-file path try, since it
        # may still succeed for the individual files. Deliberately NOT phrased
        # as "HTTP 403" -- the desktop app reads that as proof the session died
        # and would clear a perfectly good saved cookie mid-run.
        echo -e "  ${CYAN}[WHOLE] No whole-model archive for this model (curl exit ${DOWNLOAD_LAST_CURL_EXIT}, status ${DOWNLOAD_LAST_HTTP_CODE:-unknown}); using per-file downloads${NC}"
        rm -f "$archive_path" "${archive_path}.part" "$DOWNLOAD_LAST_TMP_FILE"
        return 1
    done

    if ! whole_model_archive_is_complete "$archive_path" "$source_json"; then
        rm -f "$archive_path"
        return 1
    fi

    note_adaptive_success
    archive_size=$(get_file_size "$archive_path")
    echo -e "  ${GREEN}[WHOLE] Fetched entire model in one request (${archive_size} bytes)${NC}"
    return 0
}

compress_non_json_assets() {
    local model_dir="$1"
    local source_json="$2"
    local model_id="$3"
    local archive_base=""
    local existing_archive=""
    local archive_name=""
    local archive_path=""
    local payload_dir=""
    local -a all_files=()
    local -a moved_originals=()
    local file_name=""
    local lower_name=""
    local sanitized=""
    local target=""
    local input_bytes=0
    local payload_bytes=0
    local compression_exit=0
    local existing_size=""
    local zip_size=""

    archive_base=$(get_model_archive_basename "$source_json" "$model_id")
    existing_archive=$(find_existing_assets_archive "$model_dir" "$archive_base" || true)

    # In preserve mode a declared archive is a finished output even when it
    # shares the model's name, so it must not be set aside and repacked.
    if [[ "$PRESERVE_DECLARED_ZIPS" == "1" ]] && [[ -n "$existing_archive" ]] \
            && is_declared_zip_name "$source_json" "${existing_archive##*/}"; then
        existing_size=$(get_file_size "$existing_archive")
        echo -e "  ${GREEN}[SKIP] Creator archive already in place: $(basename "$existing_archive") (${existing_size} bytes)${NC}"
        return 0
    fi

    if [[ -n "$existing_archive" ]] && archive_is_declared_source "$source_json" "${existing_archive##*/}"         && ! archive_looks_repacked "$existing_archive"; then
        # Same name as the archive we build, but it is the creator's own file
        # and still needs expanding and repacking. Move it aside first: the
        # source collector excludes anything matching the archive name, so
        # leaving it where it is would hide the only file we have to pack.
        # The "__src_" prefix also keeps it clear of the archive-name glob.
        echo -e "  ${CYAN}[ZIP] Declared file shares the archive name; repacking it${NC}"
        if ! mv -f "$existing_archive" "${model_dir}/__src_${existing_archive##*/}"; then
            echo -e "  ${RED}[FAIL] Could not set aside $(basename "$existing_archive") for repacking${NC}"
            return 1
        fi
        PAYLOAD_RENAMED_SOURCE="${model_dir}/__src_${existing_archive##*/}|${existing_archive}"
        existing_archive=""
    fi

    if [[ -n "$existing_archive" ]]; then
        existing_size=$(get_file_size "$existing_archive")
        echo -e "  ${GREEN}[SKIP] Assets archive already exists: $(basename "$existing_archive") (${existing_size} bytes)${NC}"
        return 0
    fi

    archive_name="${archive_base}.zip"

    # Unwrap the whole-model container first so the files MMF declares sit at
    # the model root, where each one can be judged on its own.
    if [[ "$PRESERVE_DECLARED_ZIPS" == "1" ]] && [[ "$(declared_zip_count "$source_json")" -gt 1 ]]; then
        local whole_archive=""
        whole_archive="$(whole_model_archive_path "$model_dir" "$model_id")"
        if [[ -f "$whole_archive" ]]; then
            if explode_whole_model_one_level "$whole_archive" "$model_dir"; then
                echo -e "  ${CYAN}[ZIP] Unwrapped the whole-model download; keeping its files separate${NC}"
            else
                echo -e "  ${YELLOW}[ZIP-WARN] Could not unwrap the whole-model download; packing as one archive${NC}"
            fi
        fi
    fi

    local asset_path
    while IFS= read -r -d '' asset_path; do
        all_files+=("${asset_path##*/}")
    done < <(find "$model_dir" -maxdepth 1 -type f ! -name "*.json" ! -name "$archive_name" -print0 2>/dev/null)

    if [[ ${#all_files[@]} -eq 0 ]]; then
        echo -e "  ${YELLOW}! No non-JSON files to compress${NC}"
        return 0
    fi

    input_bytes=$(sum_compress_input_bytes "$model_dir" "${all_files[@]}")

    # Expansion stages the payload alongside the sources before the archive is
    # written, so budget for roughly twice the raw payload.
    if ! ensure_compress_free_space "$model_dir" "creating ZIP archive for model $model_id" "$((input_bytes * 2))"; then
        stop_for_disk_space "$model_dir" "creating ZIP archive for model $model_id"
    fi

    payload_dir="${model_dir}/.p"
    ACTIVE_PAYLOAD_DIR="$payload_dir"
    ACTIVE_PAYLOAD_MODEL_DIR="$model_dir"
    PAYLOAD_MOVED_ORIGINALS=()
    rm -rf "$payload_dir"
    if ! mkdir -p "$payload_dir"; then
        echo -e "  ${RED}[FAIL] Could not create staging directory for model $model_id${NC}"
        return 1
    fi

    PAYLOAD_STORE_NAMES=()
    PAYLOAD_DEFLATE_NAMES=()
    EXPANDED_FROM_ZIP_COUNT=0
    KEPT_DECLARED_ZIPS=()

    for file_name in "${all_files[@]}"; do
        lower_name=$(printf '%s' "$file_name" | tr '[:upper:]' '[:lower:]')

        # A .zip the creator uploaded stays exactly as it is, in the model
        # folder, as its own download. This is the grouping they chose.
        if [[ "$PRESERVE_DECLARED_ZIPS" == "1" ]] && [[ "$lower_name" == *.zip ]] \
                && is_declared_zip_name "$source_json" "$file_name"; then
            KEPT_DECLARED_ZIPS+=("$file_name")
            continue
        fi

        if [[ "$lower_name" == *.zip ]]; then
            # Left in place until the new archive validates -- unzip only reads
            # it, so there is nothing to roll back if packaging fails.
            if ! expand_zip_into_payload "${model_dir}/${file_name}" "$payload_dir" 1; then
                echo -e "  ${RED}[FAIL] Could not expand ${file_name} for model $model_id${NC}"
                restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
                return 1
            fi
            continue
        fi

        sanitized=$(sanitize_filename "$file_name")
        target="$(reserve_payload_name "$sanitized" "$payload_dir")"
        if ! mv -f "${model_dir}/${file_name}" "${payload_dir}/${target}"; then
            echo -e "  ${RED}[FAIL] Could not stage ${file_name} for model $model_id${NC}"
            restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
            return 1
        fi
        moved_originals+=("${target}|${file_name}")
        PAYLOAD_MOVED_ORIGINALS=("${moved_originals[@]}")
        PAYLOAD_STORE_NAMES+=("$target")
    done

    if [[ ${#PAYLOAD_STORE_NAMES[@]} -eq 0 ]] && [[ ${#PAYLOAD_DEFLATE_NAMES[@]} -eq 0 ]]; then
        # Every declared file was already an archive, so the model is finished
        # and there is nothing left to pack. That is a success, not a failure.
        if [[ ${#KEPT_DECLARED_ZIPS[@]} -gt 0 ]]; then
            rm -rf "$payload_dir"
            ACTIVE_PAYLOAD_DIR=""
            PAYLOAD_MOVED_ORIGINALS=()
            PAYLOAD_RENAMED_SOURCE=""
            echo -e "  ${GREEN}[OK] Kept ${#KEPT_DECLARED_ZIPS[@]} creator archive(s) as separate downloads${NC}"
            for file_name in "${KEPT_DECLARED_ZIPS[@]}"; do
                echo -e "      ${GREEN}${file_name} ($(get_file_size "${model_dir}/${file_name}") bytes)${NC}"
            done
            return 0
        fi
        echo -e "  ${YELLOW}! Nothing to package for model $model_id after expansion${NC}"
        rm -rf "$payload_dir"
        return 1
    fi

    if [[ "$EXPANDED_FROM_ZIP_COUNT" -gt 0 ]]; then
        echo -e "  ${CYAN}[ZIP] Expanded ${EXPANDED_FROM_ZIP_COUNT} member(s) out of nested archive(s)${NC}"
    fi

    payload_bytes=$(sum_payload_bytes "$payload_dir")
    rm -f "$archive_path"

    if ! resolve_zip_executable >/dev/null 2>&1; then
        ZIP_COMPRESS_FAILURE="zip executable not found (expected bundled tools/zip.exe or system zip in PATH)"
        print_archive_failure_report "${model_dir}/${archive_name}" "zip command failed (exit 127)" "${all_files[@]}"
        restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
        return 1
    fi

    # Pass 1: plain files, stored. Entry sizes then match the declared API
    # sizes exactly, which is what makes the byte-total check meaningful.
    if [[ ${#PAYLOAD_STORE_NAMES[@]} -gt 0 ]]; then
        ZIP_COMPRESS_LEVEL="-0"
        ZIP_COMPRESS_APPEND=0
        run_zip_compress "$payload_dir" "$archive_name" "$payload_bytes" "${PAYLOAD_STORE_NAMES[@]}"
        compression_exit=$?
    fi

    # Pass 2: anything expanded out of a .zip, deflated back down.
    if [[ "$compression_exit" -eq 0 ]] && [[ ${#PAYLOAD_DEFLATE_NAMES[@]} -gt 0 ]]; then
        ZIP_COMPRESS_LEVEL="-6"
        if [[ ${#PAYLOAD_STORE_NAMES[@]} -gt 0 ]]; then
            ZIP_COMPRESS_APPEND=1
        else
            ZIP_COMPRESS_APPEND=0
        fi
        run_zip_compress "$payload_dir" "$archive_name" "$payload_bytes" "${PAYLOAD_DEFLATE_NAMES[@]}"
        compression_exit=$?
    fi

    ZIP_COMPRESS_LEVEL="-0"
    ZIP_COMPRESS_APPEND=0

    if [[ "$compression_exit" -ne 0 ]]; then
        print_archive_failure_report "${payload_dir}/${archive_name}" "zip command failed (exit ${compression_exit})" "${all_files[@]}"
        rm -f "${payload_dir}/${archive_name}"
        restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
        echo -e "  ${RED}[FAIL] Failed to create ${archive_name}${NC}"
        return 1
    fi

    # Validate before anything is deleted, while the sources can still be put
    # back.
    if ! is_valid_archive_file "${payload_dir}/${archive_name}"; then
        print_archive_failure_report "${payload_dir}/${archive_name}" "archive failed integrity check after zip reported success" "${all_files[@]}"
        rm -f "${payload_dir}/${archive_name}"
        restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
        echo -e "  ${RED}[FAIL] Created archive failed validation for model $model_id${NC}"
        return 1
    fi

    # Sources go first so the archive can take its proper name even when a
    # declared file was spelled identically. Archives we deliberately kept are
    # outputs now, not sources, so they must survive this sweep.
    for file_name in "${all_files[@]}"; do
        if [[ ${#KEPT_DECLARED_ZIPS[@]} -gt 0 ]] \
                && printf '%s\n' "${KEPT_DECLARED_ZIPS[@]}" | grep -qxF "$file_name"; then
            continue
        fi
        rm -f "${model_dir}/${file_name}"
    done

    archive_path="${model_dir}/${archive_name}"
    if ! mv -f "${payload_dir}/${archive_name}" "$archive_path"; then
        echo -e "  ${RED}[FAIL] Could not move finished archive into ${model_dir}${NC}"
        rm -f "${payload_dir}/${archive_name}"
        restore_payload_originals "$model_dir" "$payload_dir" "${moved_originals[@]}"
        return 1
    fi

    rm -rf "$payload_dir"
    ACTIVE_PAYLOAD_DIR=""
    PAYLOAD_MOVED_ORIGINALS=()
    PAYLOAD_RENAMED_SOURCE=""
    zip_size=$(get_file_size "$archive_path")
    echo -e "  ${GREEN}[OK] Created $(basename "$archive_path") (${zip_size} bytes)${NC}"
    if [[ ${#KEPT_DECLARED_ZIPS[@]} -gt 0 ]]; then
        echo -e "  ${GREEN}[OK] Kept ${#KEPT_DECLARED_ZIPS[@]} creator archive(s) alongside it${NC}"
        for file_name in "${KEPT_DECLARED_ZIPS[@]}"; do
            echo -e "      ${GREEN}${file_name} ($(get_file_size "${model_dir}/${file_name}") bytes)${NC}"
        done
    fi
    return 0
}

# Step 2 entry point
echo -e "${CYAN}========================================================${NC}"
echo -e "${CYAN}   Bulk Downloader — STL/ZIP (Enhanced Edition)        ${NC}"
echo -e "${CYAN}========================================================${NC}"
echo ""

# Workspace layout roots. The configured workspace IS the archive root:
# creator folders live directly under it, whatever the folder is named. The
# legacy flat stl_files/ tree and the malformed alpha.28 models/ tree remain
# recognized (and keep receiving downloads for models that already live
# there) until the user runs the explicit migration. Step-1 working metadata
# lives in _metadata/ (new) with the legacy workspace root and the alpha.28
# alpha.28 models/_metadata location still searched.
WORKSPACE_ROOT="$PWD"
MODELS_ROOT="$WORKSPACE_ROOT"
LEGACY_STL_ROOT="$WORKSPACE_ROOT/stl_files"
LEGACY_MODELS_ROOT="$WORKSPACE_ROOT/models"
declare -a METADATA_SEARCH_DIRS=("$MODELS_ROOT/_metadata" "$WORKSPACE_ROOT")
if [[ -n "${MMF_METADATA_DIR:-}" && -d "$MMF_METADATA_DIR" ]]; then
    METADATA_SEARCH_DIRS=("$MMF_METADATA_DIR" "${METADATA_SEARCH_DIRS[@]}")
elif [[ -d "$LEGACY_MODELS_ROOT/_metadata" ]]; then
    METADATA_SEARCH_DIRS+=("$LEGACY_MODELS_ROOT/_metadata")
fi

# Validate cookie before doing anything else
echo -e "${BLUE}Validating cookie configuration...${NC}"
if ! validate_cookie; then
    exit 1
fi
echo ""

# Check if metadata is available (_metadata/, legacy root or alpha.28 models/_metadata)
metadata_found=0
for metadata_dir in "${METADATA_SEARCH_DIRS[@]}"; do
    if ls "$metadata_dir"/model_*.json >/dev/null 2>&1; then
        metadata_found=1
        break
    fi
done
if [[ "$metadata_found" -ne 1 ]]; then
    echo -e "${RED}Error: No model JSON files found. Run the metadata downloader first (Step 1).${NC}"
    exit 1
fi

# Check if jq is available
JQ_CMD="jq"
if ! command -v jq &> /dev/null; then
    if [[ -f "${SCRIPT_DIR}/jq.exe" ]]; then
        JQ_CMD="${SCRIPT_DIR}/jq.exe"
    elif [[ -f "${SCRIPT_DIR}/jq" ]]; then
        JQ_CMD="${SCRIPT_DIR}/jq"
    else
        echo -e "${RED}Error: jq not found. Download from https://github.com/stedolan/jq/releases${NC}"
        echo "Place jq or jq.exe in the same directory as this script"
        exit 1
    fi
fi

if [[ "$TEST_MODE" == false ]]; then
    if ! archive_tools="$(resolve_step2_archive_tools)"; then
        echo "[MMF] Full Step 2 requires executable zip and unzip tools." >&2
        exit 90
    fi
    echo "[ZIP] Using ${archive_tools%%$'\n'*} and ${archive_tools#*$'\n'}"
fi

# Create the hierarchical models directory and work inside it.
mkdir -p "$MODELS_ROOT"
cd "$MODELS_ROOT" || exit
# From here on the run owns partial files on disk; make sure Ctrl+C does not
# leave them behind.
trap cleanup_on_interrupt INT TERM

cleanup_orphan_part_files

load_model_ids_filter

# Locates the metadata file for one model id across the known locations
# (the sanitized scan view is preferred: it is the same file Step 2 reads).
find_metadata_file_for_id() { # $1 = model id
    local id="$1"
    local view="$METADATA_VIEW/model_${id}.json"
    if [[ -f "$view" ]]; then
        printf '%s' "$view"
        return
    fi
    local dir
    for dir in "${METADATA_SEARCH_DIRS[@]}"; do
        if [[ -f "$dir/model_${id}.json" ]]; then
            printf '%s' "$dir/model_${id}.json"
            return
        fi
    done
    printf '%s' "$METADATA_VIEW/model_${id}.json"
}

# Count JSON files selected for this run. Metadata lives in _metadata/
# (new layout); the legacy workspace root is still read so older libraries
# keep working until they are migrated.
shopt -s nullglob
model_json_files=()
METADATA_VIEW="$(mktemp -d "${TMPDIR:-/tmp}/mmf-metadata.XXXXXX")" || exit 23
trap 'rm -rf -- "$METADATA_VIEW"' EXIT
metadata_seen_files=()
for metadata_dir in "${METADATA_SEARCH_DIRS[@]}"; do
    for json_candidate in "$metadata_dir"/model_*.json; do
        json_name="${json_candidate##*/}"
        # The same id can exist in both locations; the _metadata copy wins
        # (it is enumerated first) and duplicates are skipped.
        case " ${metadata_seen_files[*]-} " in
            *" $json_name "*) continue ;;
        esac
        model_json_name_re='^model_([0-9]+)\.json$'
        [[ "$json_name" =~ $model_json_name_re ]] || continue
        json_model_id="${BASH_REMATCH[1]}"
        if is_model_id_selected "$json_model_id"; then
            safe_json="$METADATA_VIEW/$json_name"
            if ! "$JQ_CMD" -e -f "$SCRIPT_DIR/mmf-metadata.jq" -- "$json_candidate" > "$safe_json" 2>/dev/null; then
                echo "[MMF] Download incomplete: unreadable metadata for model $json_model_id." >&2
                exit 90
            fi
            model_json_files+=("$safe_json")
            metadata_seen_files+=("$json_name")
        fi
    done
done
shopt -u nullglob

json_count=${#model_json_files[@]}

if [[ $json_count -eq 0 ]]; then
    if [[ "$MODEL_IDS_FILTER_ACTIVE" -eq 1 ]]; then
        echo -e "${RED}Error: No model JSON files matched the selected batch. Run Step 1 for this batch first.${NC}"
    else
        echo -e "${RED}Error: No JSON files found${NC}"
    fi
    exit 1
fi

echo -e "${BLUE}Found $json_count JSON files to process${NC}"
if [[ "$MODEL_IDS_FILTER_ACTIVE" -eq 1 ]]; then
    echo -e "${BLUE}Batch filter active: processing only the selected model IDs${NC}"
fi
echo -e "${BLUE}Output folders: $FOLDER_NAMING_FORMAT (readable names; legacy model_<id> still supported)${NC}"
echo -e "${CYAN}Disk checks: ${MIN_FREE_SPACE_MB} MB minimum; uses MMF metadata file sizes when available${NC}"

if ! ensure_min_free_space "." "$MIN_FREE_SPACE_MB" "before starting download loop"; then
    stop_for_disk_space "." "before starting download loop"
fi

# TEST MODE - Download just one file to verify everything works
if [[ "$TEST_MODE" == true ]]; then
    echo -e "${YELLOW}=======================================${NC}"
    echo -e "${YELLOW}   RUNNING IN TEST MODE${NC}"
    echo -e "${YELLOW}=======================================${NC}"
    # Find the first model that is NOT already complete; if every selected
    # model is already complete there is nothing to test and no payload
    # download may occur.
    test_json=""
    test_model_dir=""
    for json_file in "${model_json_files[@]}"; do
        model_id=$(basename "$json_file" | sed 's/model_//; s/.json//')
        local_test_dir=$(resolve_model_dir "$model_id" "$json_file")
        if ! model_assets_already_archived "$local_test_dir" "$json_file" "$model_id"; then
            test_json="$json_file"
            test_model_dir="$local_test_dir"
            break
        fi
    done

    if [[ -z "$test_json" ]]; then
        echo -e "${GREEN}All ${#model_json_files[@]} selected model(s) are already complete; skipping the transfer test (no payload download).${NC}"
        emit_progress_event "{\"step\":\"test\",\"event\":\"done\"}"
        exit 0
    fi

    json_file="$test_json"
    model_dir="$test_model_dir"
    echo "Testing one transfer from the first available model..."
    emit_progress_event "{\"step\":\"test\",\"event\":\"start\"}"
    echo ""

    model_id=$(basename "$json_file" | sed 's/model_//; s/.json//')
    test_line=$($JQ_CMD -r '.files.items[]? | select(.download_url != null and .download_url != "") | "\((.filename // "") | @base64)|\((.download_url // "") | @base64)|\(.size // "")"' "$json_file" 2>/dev/null | head -1)

    if [[ -z "$test_line" ]]; then
        echo -e "${RED}No downloadable files found for testing${NC}"
        echo -e "${YELLOW}If the listed models genuinely ship no files, this is expected. Pick a model with files for --test.${NC}"
        emit_progress_event "{\"step\":\"test\",\"event\":\"failed\"}"
        exit 1
    fi

    echo -e "${BLUE}Testing with model $model_id${NC}"

    # Get first file from this model
    filename="$(printf '%s' "$test_line" | cut -d'|' -f1 | "$JQ_CMD" -Rr '@base64d')"
    download_url="$(decode_download_url "$(printf '%s' "$test_line" | cut -d'|' -f2)")"
    case "$download_url" in
        "//"*) download_url="https:${download_url}" ;;
        "/*") download_url="${MMF_BASE_URL}${download_url}" ;;
    esac
    test_file_size_meta="$(metadata_size_to_bytes "$(trim_field "$(echo "$test_line" | cut -d'|' -f3)")")"

    ensure_model_download_plan "$json_file" "$model_id" "."
    ensure_file_download_space "." "$filename" "$test_file_size_meta"

    echo -e "  Downloading: ${CYAN}$filename${NC}"

    test_file="test_download_${model_id}.tmp"

    echo ""

    app_throttle_attempts=0
    while true; do
        if download_file_with_guards "$download_url" "$test_file" "application/octet-stream" "running test mode download" "$(basename "$test_file")" test; then
            file_size=$(get_file_size "$test_file")
            echo -e "${GREEN}[OK] TEST PASSED${NC}"
            echo -e "  Successfully downloaded ${CYAN}$filename${NC} (${file_size} bytes)"
            echo "  File appears to be valid (not an error page)"
            echo ""
            echo -e "${GREEN}Transfer test passed. You can now run the full download:${NC}"
            echo "  bash $(basename "$0")"
            rm -f "$test_file"
            emit_progress_event "{\"step\":\"test\",\"event\":\"done\"}"
            exit 0
        fi

        if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 23 ]]; then
            rm -f "$test_file" "${test_file}.part"
            emit_progress_event "{\"step\":\"test\",\"event\":\"failed\"}"
            if disk_space_is_low "."; then
                stop_for_disk_space "." "running test mode download"
            fi
            abort_write_failure "running test mode download" "$(dirname "$test_file")"
        fi

        if is_cloudflare_challenge_failure; then
            rm -f "$test_file" "${test_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
            wait_out_cloudflare_cooldown "running test mode download"
            continue
        fi

        if is_app_throttle_failure && [[ $app_throttle_attempts -lt $MAX_APP_THROTTLE_ATTEMPTS_PER_ITEM ]]; then
            app_throttle_attempts=$((app_throttle_attempts + 1))
            rm -f "$test_file" "${test_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
            wait_out_app_throttle "running test mode download"
            continue
        fi

        if [[ -n "$DOWNLOAD_LAST_TMP_FILE" ]] && [[ -f "$DOWNLOAD_LAST_TMP_FILE" ]] && is_html_error "$DOWNLOAD_LAST_TMP_FILE"; then
            echo -e "${RED}[FAIL] TEST FAILED${NC}"
            echo -e "${RED}Downloaded file is an HTML error page, not the actual file${NC}"
            echo ""
            echo ""
            echo -e "${YELLOW}Common causes:${NC}"
            echo "  1. Cookie expired - get a fresh cookie from browser"
            echo "  2. Missing cf_clearance token - copy cookie from download request, not page view"
            echo "  3. Not logged in - make sure you're logged into MyMiniFactory in browser"
            echo "  4. Cookie formatting error - check for extra quotes or special characters"
            echo ""
            echo -e "${CYAN}How to get a fresh cookie:${NC}"
            echo "  1. Open MyMiniFactory in browser, log in"
            echo "  2. Download any file from any model"
            echo "  3. F12 -> Network -> Find 'download' request"
            echo "  4. Copy the Cookie header value"
            echo "  5. Supply the cookie on private standard input"
        else
            echo -e "${RED}[FAIL] TEST FAILED${NC}"
            echo -e "${RED}Download failed (curl exit ${DOWNLOAD_LAST_CURL_EXIT}, HTTP ${DOWNLOAD_LAST_HTTP_CODE:-unknown})${NC}"
            echo "Check cookie validity and your network connection."
        fi

        rm -f "$test_file" "${test_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
        emit_progress_event "{\"step\":\"test\",\"event\":\"failed\"}"
        exit 1
    done
fi

# FULL DOWNLOAD MODE
echo -e "${BLUE}Extracting download URLs, images, and creating per-model ZIP files...${NC}"
echo -e "${YELLOW}This will take a while - respecting rate limits${NC}"
echo -e "${YELLOW}Press Ctrl+C to stop at any time${NC}"
# Unconditional startup diagnostic: the update check is configured in the
# GUI and can otherwise be silently absent from the subprocess environment.
if [[ "$CHECK_UPDATES" == "1" ]]; then
    echo "Update checking: ENABLED — existing models are re-verified against fresh metadata; only changed assets transfer."
else
    echo "Update checking: disabled — already archived models are skipped without refreshing their metadata."
fi
echo ""

current_file=0
total_downloads=0
successful_downloads=0
skipped_downloads=0
models_zip_created=0
bytes_downloaded=0
consecutive_failures=0
images_unwritable=0
images_missing=0
supplementary_failed_downloads=0
models_completed_successfully=0
stale_metadata_notes=0
models_blocked_by_policy=0
blocked_model_ids=""
compact_json_written=0
zip_created_local=0
zip_reused_local=0
models_zip_skipped=0
models_update_checked=0
models_update_unchanged=0
models_update_updated=0
models_update_failed=0
models_update_skipped_no_fresh=0
models_update_unavailable=0
update_new_assets=0
update_revised_assets=0
update_versions_preserved=0
update_removed_preserved=0
UPDATE_OUTCOME="unavailable"
UPDATE_LAST_SNAPSHOT=""
models_with_zero_files=0
models_without_file_downloads=0

ASSET_PROGRESS_TOTAL_UNITS=0
ASSET_PROGRESS_DONE_UNITS=0
ASSET_PROGRESS_MODELS_DONE=0
scan_index=0
echo -e "${CYAN}Checking which of the $json_count model(s) are already complete...${NC}"
emit_progress_event "{\"step\":\"scan\",\"event\":\"start\",\"totalModels\":$json_count}"
ZIP_VALIDATION_QUICK=1

# One jq invocation for every metadata file. Called per model it costs ~88 ms
# each on Windows and the scan needed about five per model -- around a minute
# of process startup before the first download on a 135-model library.
scan_facts=$($JQ_CMD -r '
    (input_filename | split("model_") | last | split(".json") | first) as $id
    | ([.files.items[]? | .download_url | select(. != null and . != "")] | length) as $dl
    | ([.images[]? | .original.url | select(. != null and . != "")] | length) as $img
    | "\($id)\u0001\($dl)\u0001\($img)\u0001\(.name // "")"
' "${model_json_files[@]}" 2>/dev/null)

while IFS=$'\001' read -r scan_id scan_dl scan_img scan_name; do
    [[ -z "$scan_id" ]] && continue
    scan_index=$((scan_index + 1))
    # The scan metadata file may live in _metadata/ (new layout) or the
    # legacy workspace root; the sanitized view already exists either way.
    scan_json="$(find_metadata_file_for_id "$scan_id")"
    model_units=$(count_model_progress_units "$scan_json" "$scan_id" "$scan_dl" "$scan_img" "$scan_name")
    if [[ "$model_units" =~ ^[0-9]+$ ]]; then
        ASSET_PROGRESS_TOTAL_UNITS=$((ASSET_PROGRESS_TOTAL_UNITS + model_units))
    fi
    # Keep an unattended run visibly alive without one line per model.
    if [[ $((scan_index % 25)) -eq 0 ]] || [[ "$scan_index" -eq "$json_count" ]]; then
        echo -e "  ${CYAN}Checked ${scan_index}/${json_count}${NC}"
        emit_progress_event "{\"step\":\"scan\",\"event\":\"progress\",\"done\":${scan_index},\"totalModels\":$json_count}"
    fi
done <<< "$scan_facts"

# If the bulk pass produced nothing usable (unreadable metadata, an unexpected
# jq), fall back to the original per-file walk rather than a bogus total.
if [[ "$scan_index" -eq 0 ]]; then
    for json_file in "${model_json_files[@]}"; do
        model_id_for_count=$(basename "$json_file" | sed 's/model_//; s/.json//')
        model_units=$(count_model_progress_units "$json_file" "$model_id_for_count")
        if [[ "$model_units" =~ ^[0-9]+$ ]]; then
            ASSET_PROGRESS_TOTAL_UNITS=$((ASSET_PROGRESS_TOTAL_UNITS + model_units))
        fi
    done
fi
ZIP_VALIDATION_QUICK=0
emit_progress_event "{\"step\":\"scan\",\"event\":\"done\",\"totalModels\":$json_count}"
if [[ "$ASSET_PROGRESS_TOTAL_UNITS" -eq 0 ]]; then
    ASSET_PROGRESS_TOTAL_UNITS="$json_count"
fi
emit_asset_progress_start "$json_count" "$ASSET_PROGRESS_TOTAL_UNITS"

# Process each JSON file
for json_file in "${model_json_files[@]}"; do
    current_file=$((current_file + 1))
    model_id=$(basename "$json_file" | sed 's/model_//; s/.json//')

    emit_asset_progress_model_start "$model_id" "$current_file" "$json_count"
    echo -e "${BLUE}[$current_file/$json_count] Processing model $model_id...${NC}"

    is_bought=$($JQ_CMD -r 'if has("is_bought") and .is_bought != null then (.is_bought | tostring) else "unknown" end' "$json_file" 2>/dev/null)
    downloadable_file_count=$($JQ_CMD -r '[.files.items[]? | .download_url | select(. != null and . != "")] | length' "$json_file" 2>/dev/null)
    if [[ ! "$downloadable_file_count" =~ ^[0-9]+$ ]]; then
        downloadable_file_count=0
    fi

    # Copyright and ownership guard: if no downloadable STL/ZIP URLs exist,
    # do not create any output for this model (no metadata, no images).
    if [[ "$downloadable_file_count" -eq 0 ]]; then
        models_with_zero_files=$((models_with_zero_files + 1))
        if [[ "$is_bought" == "false" ]]; then
            echo -e "${YELLOW}  ! Model $model_id lists no downloadable files. (is_bought=false does not mean you lack access — subscription and gifted models report false too.)${NC}"
        else
            echo -e "${YELLOW}  ! Model $model_id lists no downloadable files. Nothing to download.${NC}"
        fi
        emit_asset_progress_unit "$model_id" "model" "skipped"
        emit_asset_progress_model_done "$model_id"
        echo ""
        continue
    fi

    # Create directory for this model: models/<Creator>/<Model>/ in the new
    # layout, or the model's legacy flat directory if it already lives there.
    final_model_dir=$(resolve_model_dir "$model_id" "$json_file")
    model_dir=$(prepare_model_staging_dir "$model_id" "$final_model_dir")
    ACTIVE_STAGING_DIR="$model_dir"
    # STL files and archives live in STL/, preview images in Images/.
    MODEL_STL_DIR="$model_dir/STL"
    MODEL_IMAGES_DIR="$model_dir/Images"
    mkdir -p "$MODEL_STL_DIR"
    if [[ "$final_model_dir" != "model_${model_id}" ]]; then
        echo -e "  ${CYAN}Using folder: ${final_model_dir}${NC}"
    fi
    # Explicit diagnostic whenever the creator genuinely could not be
    # determined from metadata AND the authenticated catalog index. Resolved
    # here in the parent shell: layout_resolve_model_dir runs inside command
    # substitution, where globals cannot propagate.
    LAYOUT_CREATOR_SOURCE=""
    creator_dir_name=""
    layout_creator_from_metadata "$json_file" "$model_id" creator_dir_name
    if [[ "${LAYOUT_CREATOR_SOURCE:-}" == "unknown" ]]; then
        echo -e "  ${YELLOW}[META] Creator could not be determined for model $model_id (no creator field in metadata, none in _metadata/creator_index.json); using 'Unknown Creator'.${NC}"
    fi
    model_file_successful_downloads=0
    model_assets_complete=0
    whole_model_ok=0
    model_blocked_by_policy=0
    existing_assets_archive=""

    if model_assets_already_archived "$model_dir" "$json_file" "$model_id"; then
        existing_assets_archive=$(find_existing_assets_archive "$model_dir" "$(get_model_archive_basename "$json_file" "$model_id")" || true)
        update_handled=0
        if [[ "$CHECK_UPDATES" == "1" ]]; then
            fresh_json="${MODELS_ROOT}/_metadata/model_${model_id}.fresh.json"
            if [[ -f "$fresh_json" ]]; then
                # Compare against the RAW archived _metadata copy, not the
                # transient scrubbed view: both sides of the plan must come
                # from the same Step-1 sanitization pipeline. The checker
                # dispatches per storage layout — combined archives,
                # individually preserved creator ZIPs, mixed collections and
                # legacy flat layouts are all eligible.
                run_model_update_check "$model_dir" "${MODELS_ROOT}/_metadata/model_${model_id}.json" "$model_id" "$fresh_json" "$(get_model_archive_basename "$json_file" "$model_id")"
                if [[ "$UPDATE_OUTCOME" == "unchanged" || "$UPDATE_OUTCOME" == "committed" ]]; then
                    # The archived metadata was committed from the fresh side
                    # file; the visible model copy is rewritten from it below.
                    json_file="${MODELS_ROOT}/_metadata/model_${model_id}.json"
                    update_handled=1
                elif [[ "$UPDATE_OUTCOME" == "failed" ]]; then
                    # The previous archive is intact inside the staging copy;
                    # leave everything for the next run instead of deleting
                    # the model output.
                    echo -e "  ${YELLOW}  Model ${model_id}: update not committed; the existing archive is kept for retry.${NC}"
                    emit_asset_progress_unit "$model_id" "model" "failed"
                    emit_asset_progress_model_done "$model_id"
                    echo ""
                    continue
                fi
                # "unavailable": fall back to the legacy skip below.
            else
                models_update_skipped_no_fresh=$((models_update_skipped_no_fresh + 1))
                echo -e "  ${CYAN}[UPDCHK] No fresh metadata side file for model ${model_id} (refresh failed or the model was not refreshed) — not update-checked this run, skipping as before.${NC}"
            fi
        fi
        if [[ "$update_handled" -eq 0 ]]; then
            if [[ -n "$existing_assets_archive" ]]; then
                existing_archive_size=$(get_file_size "$existing_assets_archive")
                echo -e "  ${GREEN}[SKIP] Model assets already archived in $(basename "$existing_assets_archive") (${existing_archive_size} bytes) — skipping STL/ZIP re-download.${NC}"
            else
                echo -e "  ${GREEN}[SKIP] Model assets already archived (per-file ZIP wrapper(s)) — skipping STL/ZIP re-download.${NC}"
            fi
            model_file_successful_downloads=$downloadable_file_count
            model_assets_complete=1
            models_zip_skipped=$((models_zip_skipped + 1))
            skipped_downloads=$((skipped_downloads + downloadable_file_count))
        else
            model_file_successful_downloads=$downloadable_file_count
            model_assets_complete=1
        fi
    fi

    # Extract downloadable files from metadata
    download_data=$($JQ_CMD -r '.files.items[]? | "\((.filename // "") | @base64)|\((.download_url // "") | @base64)|\(.size // "")"' "$json_file" 2>/dev/null)

    if [[ -z "$download_data" ]]; then
        echo -e "${YELLOW}  ! No STL/ZIP file URLs found in metadata. Skipping model output.${NC}"
        rm -rf "$model_dir"
        models_without_file_downloads=$((models_without_file_downloads + 1))
        emit_asset_progress_unit "$model_id" "model" "skipped"
        emit_asset_progress_model_done "$model_id"
        echo ""
        continue
    elif [[ "$model_assets_complete" -eq 0 ]]; then
        whole_model_ok=0
        if [[ "$WHOLE_MODEL_ROUTE" == "1" ]] && try_whole_model_archive "$MODEL_STL_DIR" "$model_id" "$json_file"; then
            whole_model_ok=1
            models_zip_created=$((models_zip_created + 1))
            total_downloads=$((total_downloads + 1))
            successful_downloads=$((successful_downloads + 1))
            archive_size="$(get_file_size "$(whole_model_archive_path "$model_dir" "$model_id")" 2>/dev/null || echo 0)"
            bytes_downloaded=$((bytes_downloaded + ${archive_size:-0}))
            model_file_successful_downloads=$downloadable_file_count
            consecutive_failures=0
            whole_model_unit=0
            while [[ "$whole_model_unit" -lt "$downloadable_file_count" ]]; do
                emit_asset_progress_unit "$model_id" "file" "downloaded"
                whole_model_unit=$((whole_model_unit + 1))
            done
            adaptive_sleep
        fi

        # Only budget for per-file downloads if that is actually what we are
        # about to do. The plan assumes a 2 GB minimum for every file with no
        # declared size, which a model with many null sizes turns into a
        # demand for hundreds of GB that the whole-model route never needs.
        if [[ "$whole_model_ok" -eq 0 ]]; then
            ensure_model_download_plan "$json_file" "$model_id" "$model_dir"
        fi

        reserved_model_output_names=""
        reset_model_asset_identities
        model_sanitized_name_collisions=0
        if model_has_sanitized_filename_collisions "$download_data"; then
            model_sanitized_name_collisions=1
        fi

        while IFS='|' read -r filename download_url file_size_meta; do
            if [[ "$whole_model_ok" -eq 1 ]]; then
                break
            fi

            if [[ -z "$filename" ]]; then
                continue
            fi

            filename="$(printf '%s' "$filename" | "$JQ_CMD" -Rr '@base64d')"
            download_url="$(decode_download_url "$download_url")"
            filename=$(sanitize_filename "$filename")
            file_size_meta="$(metadata_size_to_bytes "$(trim_field "$file_size_meta")")"

            if [[ -z "$download_url" || "$download_url" == "null" ]]; then
                echo -e "  ${YELLOW}! Skipping $filename: no download URL (likely not owned or unavailable).${NC}"
                continue
            fi

            # Cached-metadata healing: MMF delivers some creator-supplied ZIP
            # routes as host-relative paths. Resolve them against the
            # first-party origin so older cached metadata keeps working
            # without regeneration.
            case "$download_url" in
                "//"*) download_url="https:${download_url}" ;;
                "/*") download_url="${MMF_BASE_URL}${download_url}" ;;
            esac

            if [[ "$filename" == *.zip ]] && [[ "$download_url" == "${MMF_BASE_URL}/download/${model_id}?downloadfile="* ]]; then
                # The canonical query route serves raw STL/LYS payloads but
                # returns an HTML page for ZIPs (verified live). A ZIP whose
                # original route was collapsed to the canonical one cannot be
                # healed locally; the model is marked incomplete and the run
                # continues.
                echo -e "  ${YELLOW}! Skipping $filename: the original creator-ZIP route is missing from cached metadata (collapsed by an earlier run).${NC}"
                echo -e "  ${YELLOW}  Delete this model's folder and re-run Step 1 to recover the original route.${NC}"
                models_blocked_by_policy=$((models_blocked_by_policy + 1))
                blocked_model_ids="${blocked_model_ids}${model_id} "
                model_blocked_by_policy=1
                emit_asset_progress_unit "$model_id" "model" "blocked"
                break
            fi

            # Stable-identity duplicate check: two metadata entries resolving
            # to the same asset route are the same file. Filename or size
            # equality alone NEVER deduplicates — distinct routes keep their
            # distinct files via the sanitized-name collision mechanism.
            identity_state="$(asset_identity_state "$download_url")"
            if [[ "$identity_state" != "new" ]]; then
                if [[ "$identity_state" == "verified" ]]; then
                    echo -e "  ${CYAN}[DUPLICATE] ${filename}: identical asset route already transferred for this model — keeping the first copy (deduplicated by asset route, not by filename or size).${NC}"
                    skipped_downloads=$((skipped_downloads + 1))
                    model_file_successful_downloads=$((model_file_successful_downloads + 1))
                    emit_asset_progress_unit "$model_id" "file" "skipped"
                else
                    echo -e "  ${YELLOW}[DUPLICATE] ${filename}: identical asset route was already attempted for this model — not re-requesting the same route.${NC}"
                fi
                continue
            fi
            remember_asset_identity "$download_url" 0

            reserved_filename="$(reserve_model_output_name "$filename" "$reserved_model_output_names")"
            reserved_model_output_names="${reserved_model_output_names}${reserved_filename}"$'\n'
            if [[ "$reserved_filename" != "$filename" ]]; then
                echo -e "  ${CYAN}[NAME] Sanitized filename collision: ${filename} -> ${reserved_filename}${NC}"
                filename="$reserved_filename"
            fi

            ensure_file_download_space "$model_dir" "$filename" "$file_size_meta"

            canonical_output="${MODEL_STL_DIR}/${filename}"
            can_skip_existing=0
            has_known_size=0
            if [[ "$file_size_meta" =~ ^[0-9]+$ ]] && [[ "$file_size_meta" -gt 0 ]]; then
                has_known_size=1
            fi

            REUSE_DIAGNOSTIC=""
            if [[ -f "$canonical_output" ]] && is_reusable_download_file "$canonical_output" "$filename" "$file_size_meta"; then
                if [[ "$model_sanitized_name_collisions" -eq 1 ]] && [[ "$has_known_size" -eq 0 ]]; then
                    echo -e "  ${YELLOW}! Not skipping $(basename "$canonical_output"): multiple metadata files map to the same sanitized name and size is unknown.${NC}"
                elif [[ "$REUSE_DIAGNOSTIC" == "stale-metadata" ]]; then
                    actual_existing_bytes="$(get_file_size "$canonical_output")"
                    echo -e "  ${CYAN}[NOTE] $(basename "$canonical_output"): downloaded ${actual_existing_bytes} bytes, metadata records ${file_size_meta} bytes; STL structure verified — keeping the file, metadata may be stale. No automatic re-download.${NC}"
                    stale_metadata_notes=$((stale_metadata_notes + 1))
                else
                    can_skip_existing=1
                fi
            elif [[ -f "$canonical_output" ]] && is_valid_download_file "$canonical_output" "$filename"; then
                # Metadata sizes are advisory: a validated existing file is
                # kept even when its size differs from the recorded estimate.
                can_skip_existing=1
                if [[ "$has_known_size" -eq 1 ]]; then
                    actual_existing_bytes="$(get_file_size "$canonical_output")"
                    echo -e "  ${CYAN}[NOTE] $(basename "$canonical_output"): downloaded ${actual_existing_bytes} bytes, metadata records ${file_size_meta} bytes; integrity validated — keeping the file (metadata sizes are advisory estimates).${NC}"
                    stale_metadata_notes=$((stale_metadata_notes + 1))
                fi
            fi

            if [[ "$can_skip_existing" -eq 1 ]]; then
                file_size=$(get_file_size "$canonical_output")
                echo -e "  ${GREEN}[SKIP] Already downloaded: $(basename "$canonical_output") (${file_size} bytes)${NC}"
                skipped_downloads=$((skipped_downloads + 1))
                model_file_successful_downloads=$((model_file_successful_downloads + 1))
                remember_asset_identity "$download_url" 1
                consecutive_failures=0
                emit_asset_progress_unit "$model_id" "file" "skipped"
                continue
            fi

            if [[ -e "$canonical_output" ]]; then
                echo -e "  ${YELLOW}! Removing invalid or mismatched existing file: $(basename "$canonical_output")${NC}"
                rm -f "$canonical_output"
            fi

            output_file="$(unique_output_path "$MODEL_STL_DIR" "$filename")"

            total_downloads=$((total_downloads + 1))

            echo -e "  ${YELLOW}Downloading file: $(basename "$output_file")${NC}"

            app_throttle_attempts=0
            while true; do
                if download_file_with_guards "$download_url" "$output_file" "application/octet-stream" "downloading file $(basename "$output_file")" "$(basename "$output_file")" file; then
                    file_size=$(get_file_size "$output_file")
                    echo -e "  ${GREEN}[OK] Downloaded $(basename "$output_file") (${file_size} bytes)${NC}"
                    if [[ "$file_size_meta" =~ ^[0-9]+$ ]] && [[ "$file_size_meta" -gt 0 ]] && [[ "$file_size" -ne "$file_size_meta" ]]; then
                        echo -e "  ${CYAN}[NOTE] Size differs from metadata (downloaded ${file_size}, metadata records ${file_size_meta}). STL structure was verified by the transfer; the file is kept and metadata may be stale.${NC}"
                    fi
                    successful_downloads=$((successful_downloads + 1))
                    model_file_successful_downloads=$((model_file_successful_downloads + 1))
                    remember_asset_identity "$download_url" 1
                    bytes_downloaded=$((bytes_downloaded + $(get_file_size "$canonical_output" || echo 0)))
                    consecutive_failures=0
                    note_adaptive_success
                    emit_asset_progress_unit "$model_id" "file" "downloaded"
                    break
                fi

                if [[ "$DOWNLOAD_LAST_CURL_EXIT" -eq 23 ]]; then
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    emit_asset_progress_unit "$model_id" "file" "failed"
                    if disk_space_is_low "$model_dir"; then
                        # Recoverable: below the reserve. Stop/pause for the user.
                        stop_for_disk_space "$model_dir" "writing $(basename "$output_file")"
                    fi
                    abort_write_failure "downloading file $(basename "$output_file")" "$model_dir"
                fi

                if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "rename" ]]; then
                    consecutive_failures=$((consecutive_failures + 1))
                    rm -f "$output_file" "${output_file}.part"
                    emit_asset_progress_unit "$model_id" "file" "failed"

                    if [[ $consecutive_failures -ge $MAX_CONSECUTIVE_FAILURES ]]; then
                        echo ""
                        echo -e "${RED}=======================================================${NC}"
                        echo -e "${RED}STOPPING: $MAX_CONSECUTIVE_FAILURES consecutive save failures${NC}"
                        echo -e "${RED}=======================================================${NC}"
                        print_write_failure_hints
                        exit 1
                    fi

                    adaptive_sleep
                    continue 2
                fi

                if is_cloudflare_challenge_failure; then
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    wait_out_cloudflare_cooldown "downloading file $(basename "$output_file")"
                    continue
                fi

                if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "blocked-destination" ]]; then
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    model_blocked_by_policy=1
                    emit_asset_progress_unit "$model_id" "model" "blocked"
                    echo -e "  ${YELLOW}[BLOCKED] Download destination rejected by policy; marking model $model_id incomplete and continuing with the next model.${NC}"
                    break
                fi

                if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "missing-scoped-cookie" ]]; then
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    model_blocked_by_policy=1
                    emit_asset_progress_unit "$model_id" "model" "blocked"
                    echo -e "  ${YELLOW}[CREDENTIALS] The session cookies did not reach the transfer worker for model $model_id (route approved, cookies missing or malformed); marking the model incomplete and continuing. Re-capture the session in the app and retry.${NC}"
                    break
                fi

                if [[ "$DOWNLOAD_LAST_FAILURE_REASON" == "stl-structure" ]]; then
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    consecutive_failures=0
                    emit_asset_progress_unit "$model_id" "file" "failed"
                    echo -e "  ${RED}[FAIL] Downloaded payload for $(basename "$output_file") was rejected by local STL structure validation (the HTTP transfer itself completed successfully; see the [MMF] structure diagnostics above).${NC}"
                    break
                fi

                if is_app_throttle_failure && [[ $app_throttle_attempts -lt $MAX_APP_THROTTLE_ATTEMPTS_PER_ITEM ]]; then
                    app_throttle_attempts=$((app_throttle_attempts + 1))
                    rm -f "$output_file" "${output_file}.part" "$DOWNLOAD_LAST_TMP_FILE"
                    wait_out_app_throttle "downloading file $(basename "$output_file")"
                    continue
                fi

                if [[ -n "$DOWNLOAD_LAST_TMP_FILE" ]] && [[ -f "$DOWNLOAD_LAST_TMP_FILE" ]]; then
                    if is_html_error "$DOWNLOAD_LAST_TMP_FILE"; then
                        if is_login_page_html "$DOWNLOAD_LAST_TMP_FILE"; then
                            DOWNLOAD_LAST_RESPONSE_KIND="html-login"
                        else
                            DOWNLOAD_LAST_RESPONSE_KIND="html"
                        fi
                        echo -e "  ${RED}[FAIL] Failed: Downloaded HTML error page instead of file${NC}"

                    else
                        DOWNLOAD_LAST_RESPONSE_KIND="payload"
                        echo -e "  ${RED}[FAIL] Failed validation for $(basename "$output_file")${NC}"
                    fi

                    rm -f "$DOWNLOAD_LAST_TMP_FILE"
                else
                    DOWNLOAD_LAST_RESPONSE_KIND="transport"
                    echo -e "  ${RED}[FAIL] Failed to download $(basename "$output_file") (curl exit ${DOWNLOAD_LAST_CURL_EXIT}, HTTP ${DOWNLOAD_LAST_HTTP_CODE:-unknown})${NC}"
                fi

                # An HTML response on an otherwise-working session is an
                # endpoint-specific failure (e.g. a Creator ZIP route served a
                # landing page), not a global session problem: isolate it to
                # this model and keep processing the rest of the batch. Only
                # login pages / transport failures indicate a possible global
                # problem and count toward the consecutive-failure stop.
                if [[ "$DOWNLOAD_LAST_RESPONSE_KIND" == "html" ]]; then
                    rm -f "$output_file" "${output_file}.part"
                    model_blocked_by_policy=1
                    emit_asset_progress_unit "$model_id" "model" "blocked"
                    echo -e "  ${YELLOW}[ENDPOINT] This model's route returned an HTML page instead of a file payload; marking model $model_id incomplete and continuing with the next model.${NC}"
                    break
                fi

                consecutive_failures=$((consecutive_failures + 1))
                rm -f "$output_file" "${output_file}.part"
                emit_asset_progress_unit "$model_id" "file" "failed"

                if [[ $consecutive_failures -ge $MAX_CONSECUTIVE_FAILURES ]]; then
                    echo ""
                    echo -e "${RED}=======================================================${NC}"
                    echo -e "${RED}STOPPING: $MAX_CONSECUTIVE_FAILURES consecutive failures detected${NC}"
                    echo -e "${RED}=======================================================${NC}"
                    echo ""
                    if [[ "${DOWNLOAD_LAST_RESPONSE_KIND:-}" == "html" ]]; then
                        # HTML responses on authenticated downloads that
                        # otherwise work are an endpoint-specific failure, not
                        # a global session problem — do not send the user
                        # chasing their cookie.
                        echo -e "${YELLOW}The failures were HTML pages returned where a file payload was expected.${NC}"
                        echo -e "${YELLOW}That points at this specific endpoint/route, not at the session:${NC}"
                        echo "  - Earlier downloads in this run authenticated successfully."
                        echo "  - If only certain files (e.g. creator-supplied ZIPs) fail, their route is"
                        echo "    not served by the current endpoint. Delete the affected model folder"
                        echo "    and re-run Step 1 to refresh its metadata, then retry."
                        echo ""
                        echo -e "${CYAN}Completed models are recorded; re-running the batch resumes safely.${NC}"
                    else
                        echo -e "${YELLOW}This indicates a systematic problem (not random failures)${NC}"
                        echo ""
                        echo -e "${CYAN}Most likely causes:${NC}"
                        echo "  1. Cookie expired - get fresh cookie from browser"
                        echo "  2. Missing cf_clearance token in cookie"
                        echo "  3. Session logged out - log back into MyMiniFactory"
                        echo "  4. Account permissions issue"
                        echo ""
                        echo -e "${CYAN}To fix:${NC}"
                        echo "  1. Log into MyMiniFactory in your browser"
                        echo "  2. Download a file manually to verify access"
                        echo "  3. Copy fresh cookie from that download request (F12 -> Network)"
                        echo "  4. Supply the cookie on private standard input"
                        echo "  5. Run in test mode first: bash $(basename "$0") --test"
                    fi
                    exit 1
                fi

                break
            done

            adaptive_sleep
        done <<< "$download_data"
    fi

    if [[ "$model_file_successful_downloads" -eq 0 ]]; then
        if [[ "${model_blocked_by_policy:-0}" -eq 1 ]]; then
            echo -e "${YELLOW}  ! Model $model_id incomplete: download destinations were rejected by policy. Metadata kept for retry.${NC}"
            models_blocked_by_policy=$((models_blocked_by_policy + 1))
            blocked_model_ids="${blocked_model_ids}${model_id} "
            emit_asset_progress_unit "$model_id" "model" "blocked"
            emit_asset_progress_model_done "$model_id"
            echo ""
            continue
        fi
        echo -e "${YELLOW}  ! No files could be downloaded for model $model_id. Removing metadata/images output for copyright compliance.${NC}"
        rm -rf "$model_dir"
        models_without_file_downloads=$((models_without_file_downloads + 1))
        emit_asset_progress_unit "$model_id" "model" "failed"
        emit_asset_progress_model_done "$model_id"
        echo ""
        continue
    fi

    # Build compact JSON only when at least one STL/ZIP file was downloaded.
    if write_compact_model_json "$json_file" "$model_dir" "$model_id"; then
        compact_json_written=$((compact_json_written + 1))
        emit_asset_progress_unit "$model_id" "json" "written"
    else
        emit_asset_progress_unit "$model_id" "json" "failed"
    fi

    # Download images only when the model has at least one successfully downloaded file.
    # Previous runs' image entries are re-judged: resolved ones leave the ledger.
    prune_resolved_supplementary_assets "$MODELS_ROOT/_metadata" "$model_id"
    download_model_images "$json_file" "$model_dir" "$MODEL_IMAGES_DIR"

    # Compress the STL files to a zip archive; images stay in Images/
    if [[ "$model_assets_complete" -eq 1 ]]; then
        zip_reused_local=$((zip_reused_local + 1))
        emit_asset_progress_unit "$model_id" "zip" "skipped"
    elif compress_non_json_assets "$MODEL_STL_DIR" "$json_file" "$model_id"; then
        zip_created_local=$((zip_created_local + 1))
        emit_asset_progress_unit "$model_id" "zip" "created"
    else
        emit_asset_progress_unit "$model_id" "zip" "failed"
    fi

    # Only now does the model become visible to anything walking the library.
    if ! finalize_model_staging_dir "$model_dir" "$final_model_dir"; then
        emit_asset_progress_unit "$model_id" "model" "failed"
        emit_asset_progress_model_done "$model_id"
        echo ""
        continue
    fi
    ACTIVE_STAGING_DIR=""

    emit_asset_progress_unit "$model_id" "model" "completed"
    models_completed_successfully=$((models_completed_successfully + 1))
    if [[ "${model_blocked_by_policy:-0}" -eq 1 ]]; then
        # Count every policy-blocked model exactly once, even when some of its
        # files downloaded successfully before the block.
        models_blocked_by_policy=$((models_blocked_by_policy + 1))
        blocked_model_ids="${blocked_model_ids}${model_id} "
    fi
    emit_asset_progress_model_done "$model_id"
    echo ""
done

rmdir "$STAGING_ROOT" 2>/dev/null || true

emit_progress_event "{\"step\":\"assets\",\"event\":\"done\",\"totalModels\":$json_count,\"workTotal\":$ASSET_PROGRESS_TOTAL_UNITS,\"workDone\":$ASSET_PROGRESS_TOTAL_UNITS,\"modelsDone\":$ASSET_PROGRESS_MODELS_DONE}"

# Supplementary failures (preview images) are nonfatal: they never turn a
# run with all required assets present into a partial result. Required-asset
# failures do.
required_failed_downloads=$(( total_downloads - successful_downloads - supplementary_failed_downloads ))
if ! [[ "$required_failed_downloads" =~ ^[0-9]+$ ]]; then
    required_failed_downloads=0
fi

echo -e "${GREEN}=======================================${NC}"
if [[ "$models_blocked_by_policy" -gt 0 ]] || [[ "$required_failed_downloads" -gt 0 ]]; then
    # Required assets remain missing: never present this run as fully
    # successful. The distinct heading also lets the app distinguish
    # partially completed batches from completed ones in the log.
    echo -e "${YELLOW}   Download partially completed${NC}"
else
    echo -e "${GREEN}   Download Complete!${NC}"
fi
echo -e "${GREEN}=======================================${NC}"
echo -e "${GREEN}New transfers: $successful_downloads of $total_downloads attempted downloads succeeded${NC}"
if [[ "$skipped_downloads" -gt 0 ]]; then
    echo -e "${CYAN}Skipped (already present and verified): $skipped_downloads files and images${NC}"
fi
if [[ $((total_downloads - successful_downloads)) -gt 0 ]]; then
    echo -e "${YELLOW}Failed transfers: $((total_downloads - successful_downloads))${NC}"
fi
if [[ "$models_zip_created" -gt 0 ]]; then
    echo -e "${CYAN}Archives newly created: $models_zip_created${NC}"
fi
if [[ "$models_zip_skipped" -gt 0 ]]; then
    echo -e "${CYAN}Archives reused (already present): $models_zip_skipped${NC}"
fi
if [[ "$models_with_zero_files" -gt 0 ]]; then
    echo -e "${CYAN}Models listing no downloadable files (normal — renders/licences): $models_with_zero_files${NC}"
fi
if [[ "$models_without_file_downloads" -gt 0 ]]; then
    echo -e "${YELLOW}Models whose files could not be downloaded: $models_without_file_downloads${NC}"
fi
# Skipping an image keeps the run alive, but it must never be silent.
if [[ "$images_unwritable" -gt 0 ]]; then
    echo -e "${YELLOW}Images the filesystem would not accept (skipped, run continued): $images_unwritable${NC}"
    echo -e "${CYAN}  Disk space was fine each time. Usually an antivirus lock or an over-long path.${NC}"
fi
if [[ "$images_missing" -gt 0 ]]; then
    echo -e "${YELLOW}Preview images unavailable (skipped, recorded, run continued): $images_missing${NC}"
    echo -e "${CYAN}  See models/_metadata/<model_id>_missing_supplementary_assets.txt. Later runs retry them automatically.${NC}"
fi
if [[ "$stale_metadata_notes" -gt 0 ]]; then
    echo -e "${CYAN}Files whose size differs from the recorded metadata (kept, structure verified): $stale_metadata_notes${NC}"
    echo -e "${CYAN}  The MMF metadata for those models is likely stale. Files were kept and will not be re-downloaded.${NC}"
fi
if [[ "$models_blocked_by_policy" -gt 0 ]]; then
    echo -e "${YELLOW}Models incomplete (destination blocked by policy, kept for retry): $models_blocked_by_policy${NC}"
    echo -e "${CYAN}  Model ids: ${blocked_model_ids}${NC}"
fi
if [[ "$models_zip_skipped" -gt 0 ]]; then
    echo -e "${GREEN}Models skipped (assets ZIP already present): $models_zip_skipped${NC}"
fi
echo -e "${GREEN}Compact JSON files written: $compact_json_written${NC}"
echo -e "${GREEN}Archives created locally from downloaded files: $zip_created_local${NC}"
if [[ "$zip_reused_local" -gt 0 ]]; then
    echo -e "${CYAN}Archives reused (model already complete, zipped locally): $zip_reused_local${NC}"
fi
if [[ "$supplementary_failed_downloads" -gt 0 ]] && [[ "$required_failed_downloads" -le 0 ]] && [[ "$models_blocked_by_policy" -le 0 ]]; then
    echo -e "${GREEN}All $models_completed_successfully models backed up successfully. $supplementary_failed_downloads supplementary images unavailable.${NC}"
fi
if [[ "$CHECK_UPDATES" == "1" ]]; then
echo -e "${GREEN}Update check (existing models for updates):${NC}"
echo -e "  Models checked: $models_update_checked (unchanged: $models_update_unchanged, updated: $models_update_updated, failed: $models_update_failed)"
if [[ "$models_update_skipped_no_fresh" -gt 0 ]]; then
echo -e "  ${YELLOW}Models NOT checked (fresh metadata unavailable — refresh failed): $models_update_skipped_no_fresh${NC}"
fi
if [[ "$models_update_unavailable" -gt 0 ]]; then
echo -e "  ${YELLOW}Models NOT checked (update plan unavailable): $models_update_unavailable${NC}"
fi
echo -e "  New assets: $update_new_assets"
echo -e "  Revised assets: $update_revised_assets"
echo -e "  Historical archive versions preserved in _versions: $update_versions_preserved"
echo -e "  Assets removed from the remote metadata (kept in your archive): $update_removed_preserved"
echo -e "${CYAN}  Limitation: MMF can replace a payload without changing its id, filename, size or upload time.${NC}"
echo -e "${CYAN}  Such a replacement is undetectable without re-downloading the payload; this check does not${NC}"
echo -e "${CYAN}  speculatively re-download to hunt for it.${NC}"
fi
echo -e "${BLUE}Output structure: <workspace>/<Creator>/<Model>/{STL/ archives, Images/ previews, model_<id>.json} — the configured workspace is the archive root${NC}"
echo ""

echo "Sample of generated directories:"
find . -name "model_*" -type d 2>/dev/null | head -5 | while read -r dir; do
    file_count=$(find "$dir" -maxdepth 1 -type f | wc -l)
    echo "  $dir: $file_count files"
done

# Partial completion: policy-blocked models leave required assets missing.
# Exit 0 would report the backup as fully successful; exit 5 tells the app to
# report a partial result instead.
if [[ "$models_blocked_by_policy" -gt 0 ]] || [[ "$required_failed_downloads" -gt 0 ]]; then
    exit 5
fi
exit 0
