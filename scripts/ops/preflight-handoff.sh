#!/usr/bin/env bash
# Read-only preflight for Jeb, Pubchi and the private knowledge service.
#
# Checks health-endpoint shapes, migration ledger heads, extensions, least-
# privilege role grants, variable-name sets, and the private knowledge endpoint.
# Never writes to a database, never prints connection strings, tokens, keys, or
# raw libpq/psql/curl stderr (failures are mapped to fixed safe categories), and
# exits non-zero when any check fails or when zero checks run.
#
# Inputs (environment variables; unset non-health sections skip explicitly):
#   JEB_HEALTHZ_URL                  ingest /healthz (JEB_PORT); required unless --db-only
#   JEB_REASON_HEALTHZ_URL           reason /healthz (JEB_PORT+1); required unless --db-only
#   JEB_PUBLISH_HEALTHZ_URL          publish /healthz (JEB_PORT+2); required unless --db-only (verifies publisher_auth:"ok")
#   PUBCHI_HEALTHZ_URL               e.g. https://pubchi.example/healthz
#   PUBCHI_EXPECTED_PRIMARY          default kimi-k3.1-pro
#   PUBCHI_EXPECTED_FALLBACK         default kimi-k3
#   JEB_MAX_POLL_AGE_MS              default 30000
#
# Flags:
#   --jeb-only                       require JEB_DATABASE_URL and check a standalone Jeb
#                                    without the optional admin, Pubchi or knowledge service
#   --db-only                        run database checks only (for Stage C3 before Jeb starts);
#                                    default mode ALWAYS requires all three Jeb /healthz URLs + publisher_auth:"ok"
#   JEB_DATABASE_URL                 Jeb operator database URL (checked as current_user)
#   JEB_DB_URL_INGEST                optional split-role checks, supply all three with JEB_DATABASE_URL
#   JEB_DB_URL_REASON                actual reason login
#   JEB_DB_URL_PUBLISH               actual publish login
#   PUBCHI_RUNTIME_DATABASE_URL      Pubchi runtime role URL (grants checked as current_user)
#   PUBCHI_MIGRATOR_DATABASE_URL     optional; checked for non-superuser, DB ownership, ledger head
#   JEB_ENV_NAMES_FILE               optional; one variable NAME per line as set on Jeb
#   PUBCHI_ENV_NAMES_FILE            optional; same for Pubchi runtime
#   PUBCHI_MIGRATOR_ENV_NAMES_FILE   optional; same for Pubchi migrator
#   KNOWLEDGE_ENV_NAMES_FILE         optional; same for the private knowledge service
#   KNOWLEDGE_PROBE_URL              optional; internal retrieve URL (private network only)
#   KNOWLEDGE_PRIVATE_HOST           optional; Host header override when probing by IP/localhost
#   PUBCHI_KNOWLEDGE_TOKEN           optional; bearer for knowledge probe (never echoed)
#
# Requirements: bash, curl, jq; psql for the database sections.
# Expected migration heads derive from this checkout; run from the same commit
# that built the deployed images.

set -u
DB_ONLY=0
JEB_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --db-only) DB_ONLY=1 ;;
    --jeb-only) JEB_ONLY=1 ;;
    *)
      printf 'unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done

# Match the worker's decimal format and Number.MAX_SAFE_INTEGER.
poll_limit="${JEB_MAX_POLL_AGE_MS-30000}"
if [ "$DB_ONLY" -eq 0 ] && { ! [[ "$poll_limit" =~ ^[1-9][0-9]{0,15}$ ]] || [ "$poll_limit" -gt 9007199254740991 ]; }; then
  printf '%s\n' 'JEB_MAX_POLL_AGE_MS must be a positive decimal safe integer' >&2
  exit 2
fi

if [ "$JEB_ONLY" -eq 1 ]; then
  if [ -z "${JEB_DATABASE_URL:-}" ]; then
    printf '%s\n' '--jeb-only requires JEB_DATABASE_URL' >&2
    exit 2
  fi
  # Never silently drop a requested check for the joint deployment.
  for joint_input in \
    PUBCHI_HEALTHZ_URL PUBCHI_EXPECTED_PRIMARY PUBCHI_EXPECTED_FALLBACK \
    PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL \
    PUBCHI_ENV_NAMES_FILE PUBCHI_MIGRATOR_ENV_NAMES_FILE KNOWLEDGE_ENV_NAMES_FILE \
    KNOWLEDGE_PROBE_URL KNOWLEDGE_PRIVATE_HOST PUBCHI_KNOWLEDGE_TOKEN; do
    if [ -n "${!joint_input:-}" ]; then
      printf '%s\n' '--jeb-only cannot be combined with Pubchi or knowledge checks' >&2
      exit 2
    fi
  done
fi

# The operator connection cannot prove that the workers can use their grants.
JEB_SPLIT=0
if [ -n "${JEB_DB_URL_INGEST+x}${JEB_DB_URL_REASON+x}${JEB_DB_URL_PUBLISH+x}" ]; then
  JEB_SPLIT=1
  for input in JEB_DATABASE_URL JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH; do
    value="${!input:-}"
    if [[ ! "$value" =~ [^[:space:]] ]]; then
      printf 'split Jeb database checks require %s\n' "$input" >&2
      exit 2
    fi
  done
fi

PASS=0
FAIL=0
SKIP=0
WORK_TMP_DIR="$(mktemp -d)"
chmod 700 "$WORK_TMP_DIR" 2>/dev/null || true
trap 'rm -rf "$WORK_TMP_DIR"' EXIT
PSQL_ERR_FILE="$WORK_TMP_DIR/psql_err_category"
: > "$PSQL_ERR_FILE"

last_psql_err() {
  cat "$PSQL_ERR_FILE" 2>/dev/null || true
}

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }
skip() { SKIP=$((SKIP + 1)); printf 'SKIP  %s\n' "$1"; }

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'missing tool: %s\n' "$1" >&2
    exit 3
  fi
}

need curl
need jq

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

latest_migration_num() {
  local dir="$1"
  find "$dir" -maxdepth 1 -type f -name '*.sql' ! -name '._*' 2>/dev/null \
    | sed -E 's#.*/([0-9]+)_.*#\1#' \
    | grep -E '^[0-9]+$' \
    | sort -n \
    | tail -1 \
    | sed 's/^0*//'
}

expected_jeb_head="$(latest_migration_num "$here/apps/jeb/src/infrastructure/database/migrations")"
expected_pubchi_head="$(latest_migration_num "$here/apps/pubchi/src/infrastructure/database/pubchi-migrations")"

if [ -z "$expected_jeb_head" ] || [ -z "$expected_pubchi_head" ]; then
  printf 'could not derive expected migration heads from checkout\n' >&2
  exit 3
fi

HTTP_CODE=""
HTTP_BODY=""
fetch_url() {
  local url="$1"
  local tmp_body raw_code
  tmp_body="$WORK_TMP_DIR/http_body"
  : > "$tmp_body"
  raw_code="$(curl -sS -m 15 -o "$tmp_body" -w '%{http_code}' "$url" 2>/dev/null || true)"
  if [[ "$raw_code" =~ ^[0-9]{3}$ ]]; then
    HTTP_CODE="$raw_code"
  else
    HTTP_CODE="000"
  fi
  HTTP_BODY="$(cat "$tmp_body" 2>/dev/null || true)"
  rm -f "$tmp_body"
}

is_json_object() {
  printf '%s' "$1" | jq -e 'type == "object"' >/dev/null 2>&1
}

# ---------- health: Jeb (all three processes + role + publisher_auth + writer_epoch + held_publishes; no silent skips) ----------
check_jeb_ingest_health() {
  local url="$1"
  if [ -z "$url" ]; then
    bad "jeb ingest /healthz (JEB_HEALTHZ_URL unset)"
    return
  fi
  fetch_url "$url"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "jeb ingest /healthz 200"
  else
    bad "jeb ingest /healthz (http_${HTTP_CODE})"
  fi
  if is_json_object "$HTTP_BODY"; then
    if printf '%s' "$HTTP_BODY" | jq -e '.ok == true' >/dev/null 2>&1; then
      ok "jeb ingest ok:true"
    else
      bad "jeb ingest ok flag (unexpected_health_value)"
    fi
    if printf '%s' "$HTTP_BODY" | jq -e '.role == "ingest"' >/dev/null 2>&1; then
      ok "jeb ingest role:ingest"
    else
      bad "jeb ingest role (mismatch_or_missing)"
    fi
    age="$(printf '%s' "$HTTP_BODY" | jq -r 'if (.lastPollAgeMs | type) == "number" and (.lastPollAgeMs | floor) == .lastPollAgeMs and .lastPollAgeMs >= 0 then (.lastPollAgeMs | tostring) else empty end' 2>/dev/null || true)"
    if [ -n "$age" ] && [[ "$age" =~ ^[0-9]+$ ]] && [ "$age" -le "$poll_limit" ]; then
      ok "jeb ingest lastPollAgeMs=$age"
    elif [ -n "$age" ] && [[ "$age" =~ ^[0-9]+$ ]]; then
      bad "jeb ingest lastPollAgeMs=$age (poll_age_exceeded)"
    else
      bad "jeb ingest lastPollAgeMs (missing_or_invalid)"
    fi
  else
    bad "jeb ingest /healthz body (invalid_json)"
  fi
}

check_jeb_reason_health() {
  local url="$1"
  if [ -z "$url" ]; then
    bad "jeb reason /healthz (JEB_REASON_HEALTHZ_URL unset)"
    return
  fi
  fetch_url "$url"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "jeb reason /healthz 200"
  else
    bad "jeb reason /healthz (http_${HTTP_CODE})"
  fi
  if is_json_object "$HTTP_BODY"; then
    if printf '%s' "$HTTP_BODY" | jq -e '.ok == true' >/dev/null 2>&1; then
      ok "jeb reason ok:true"
    else
      bad "jeb reason ok flag (unexpected_health_value)"
    fi
    if printf '%s' "$HTTP_BODY" | jq -e '.role == "reason"' >/dev/null 2>&1; then
      ok "jeb reason role:reason"
    else
      bad "jeb reason role (mismatch_or_missing)"
    fi
    age="$(printf '%s' "$HTTP_BODY" | jq -r 'if (.lastPollAgeMs | type) == "number" and (.lastPollAgeMs | floor) == .lastPollAgeMs and .lastPollAgeMs >= 0 then (.lastPollAgeMs | tostring) else empty end' 2>/dev/null || true)"
    if [ -n "$age" ] && [[ "$age" =~ ^[0-9]+$ ]]; then
      ok "jeb reason lastPollAgeMs=$age"
    else
      bad "jeb reason lastPollAgeMs (missing_or_invalid)"
    fi
  else
    bad "jeb reason /healthz body (invalid_json)"
  fi
}

check_jeb_publish_health() {
  local url="$1"
  if [ -z "$url" ]; then
    bad "jeb publish /healthz (JEB_PUBLISH_HEALTHZ_URL unset)"
    return
  fi
  fetch_url "$url"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "jeb publish /healthz 200"
  else
    bad "jeb publish /healthz (http_${HTTP_CODE})"
  fi
  if is_json_object "$HTTP_BODY"; then
    if printf '%s' "$HTTP_BODY" | jq -e '.ok == true' >/dev/null 2>&1; then
      ok "jeb publish ok:true"
    else
      bad "jeb publish ok flag (unexpected_health_value)"
    fi
    if printf '%s' "$HTTP_BODY" | jq -e '.role == "publish"' >/dev/null 2>&1; then
      ok "jeb publish role:publish"
    else
      bad "jeb publish role (mismatch_or_missing)"
    fi
    local publisher_auth
    publisher_auth="$(printf '%s' "$HTTP_BODY" | jq -r '.publisher_auth // empty' 2>/dev/null || true)"
    case "$publisher_auth" in
      ok) ok "jeb publish publisher_auth:ok" ;;
      failed|paused|checking) bad "jeb publish publisher_auth ($publisher_auth)" ;;
      *) bad "jeb publish publisher_auth (missing_or_invalid)" ;;
    esac
    if printf '%s' "$HTTP_BODY" | jq -e '.writer_epoch == "confirmed"' >/dev/null 2>&1; then
      ok "jeb publish writer_epoch:confirmed"
    elif printf '%s' "$HTTP_BODY" | jq -e '.writer_epoch == "checking"' >/dev/null 2>&1; then
      bad "jeb publish writer_epoch (checking)"
    elif printf '%s' "$HTTP_BODY" | jq -e '.writer_epoch == "paused"' >/dev/null 2>&1; then
      bad "jeb publish writer_epoch (paused)"
    else
      bad "jeb publish writer_epoch (missing_or_invalid)"
    fi
    if printf '%s' "$HTTP_BODY" | jq -e '(.held_publishes | type) == "number" and .held_publishes == 0' >/dev/null 2>&1; then
      ok "jeb publish held_publishes=0"
    elif printf '%s' "$HTTP_BODY" | jq -e '(.held_publishes | type) == "number" and .held_publishes > 0' >/dev/null 2>&1; then
      held_cnt="$(printf '%s' "$HTTP_BODY" | jq -r '.held_publishes | tostring' 2>/dev/null || printf 'nonzero')"
      bad "jeb publish held_publishes=$held_cnt (nonzero_holds)"
    else
      bad "jeb publish held_publishes (unknown_or_missing)"
    fi
  else
    bad "jeb publish /healthz body (invalid_json)"
  fi
}

if [ "$DB_ONLY" -eq 0 ]; then
  check_jeb_ingest_health "${JEB_HEALTHZ_URL:-}"
  check_jeb_reason_health "${JEB_REASON_HEALTHZ_URL:-}"
  check_jeb_publish_health "${JEB_PUBLISH_HEALTHZ_URL:-}"
fi

# ---------- health: Pubchi ----------
if [ "$DB_ONLY" -eq 0 ]; then
if [ -n "${PUBCHI_HEALTHZ_URL:-}" ]; then
  fetch_url "$PUBCHI_HEALTHZ_URL"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "pubchi /healthz 200"
  else
    bad "pubchi /healthz (http_${HTTP_CODE})"
  fi
  if is_json_object "$HTTP_BODY"; then
    for f in ok config database migrations; do
      if printf '%s' "$HTTP_BODY" | jq -e --arg f "$f" '.[$f] == true' >/dev/null 2>&1; then
        ok "pubchi $f:true"
      else
        bad "pubchi $f (not_true)"
      fi
    done
    role_val="$(printf '%s' "$HTTP_BODY" | jq -r '.role // empty' 2>/dev/null || true)"
    if [ "$role_val" = "pubchi" ]; then
      ok "pubchi role"
    else
      bad "pubchi role (mismatch)"
    fi
    mode_val="$(printf '%s' "$HTTP_BODY" | jq -r '.mode // empty' 2>/dev/null || true)"
    if [ "$mode_val" = "runtime" ]; then
      ok "pubchi mode runtime"
    else
      bad "pubchi mode (mismatch)"
    fi
    primary_val="$(printf '%s' "$HTTP_BODY" | jq -r '.model_routing.primary // empty' 2>/dev/null || true)"
    fallback_val="$(printf '%s' "$HTTP_BODY" | jq -r '.model_routing.fallback // empty' 2>/dev/null || true)"
    if [ "$primary_val" = "${PUBCHI_EXPECTED_PRIMARY:-kimi-k3.1-pro}" ]; then
      ok "pubchi primary $primary_val"
    else
      bad "pubchi primary (mismatch)"
    fi
    if [ "$fallback_val" = "${PUBCHI_EXPECTED_FALLBACK:-kimi-k3}" ]; then
      ok "pubchi fallback $fallback_val"
    else
      bad "pubchi fallback (mismatch)"
    fi
    for leak in url token prompt database_url; do
      if printf '%s' "$HTTP_BODY" | jq -e --arg l "$leak" '[paths | map(tostring) | join(".")] | any(test($l; "i"))' >/dev/null 2>&1; then
        bad "pubchi /healthz exposes a field named like '$leak'"
      fi
    done
  else
    bad "pubchi /healthz body (invalid_json)"
  fi
else
  skip "pubchi health (PUBCHI_HEALTHZ_URL unset)"
fi
fi

# ---------- database helpers ----------
# Map raw libpq/psql stderr strictly to fixed safe error categories.
# Never emit raw psql/libpq stderr (invalid percent-encoding can cause libpq to
# echo password tokens standalone on stderr).
classify_psql_err() {
  local err_file="$1"
  if grep -Eqi 'invalid percent-encoded|invalid uri|missing "=" after|invalid connection option|invalid port|invalid integer value|unterminated quoted string|could not parse' "$err_file" 2>/dev/null; then
    printf 'invalid_connection_uri'
  elif grep -Eqi 'ssl|tls|certificate|no encryption' "$err_file" 2>/dev/null; then
    printf 'db_tls_failed'
  elif grep -Eqi 'authentication failed|password authentication|no password supplied|fe_sendauth|pg_hba\.conf|role .* does not exist' "$err_file" 2>/dev/null; then
    printf 'db_auth_failed'
  elif grep -Eqi 'permission denied|must be owner' "$err_file" 2>/dev/null; then
    printf 'db_permission_denied'
  elif grep -Eqi '(database|relation|schema|sequence|column) .* does not exist' "$err_file" 2>/dev/null; then
    printf 'db_missing_object'
  elif grep -Eqi 'timeout expired|timed out' "$err_file" 2>/dev/null; then
    printf 'db_timeout'
  elif grep -Eqi 'connection refused|could not connect|could not translate host name|could not resolve|network is unreachable|server closed the connection|connection to server' "$err_file" 2>/dev/null; then
    printf 'db_connection_failed'
  else
    printf 'db_query_failed'
  fi
}

# Run one query returning a single scalar. Never echoes the URL or raw stderr.
psqlq() {
  run_psql "$1" -c "$2"
}

run_psql() {
  local url="$1"
  shift
  local err_file out rc cat_code
  err_file="$WORK_TMP_DIR/psql_stderr"
  : > "$err_file"
  : > "$PSQL_ERR_FILE"
  out="$(PGCONNECT_TIMEOUT=10 psql -X -w -A -t -q -v ON_ERROR_STOP=1 -d "$url" "$@" 2>"$err_file")"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    cat_code="$(classify_psql_err "$err_file")"
    printf '%s' "$cat_code" > "$PSQL_ERR_FILE"
    rm -f "$err_file"
    return "$rc"
  fi
  rm -f "$err_file"
  printf '%s' "$out"
}

db_err_code() {
  local fallback="${1:-unexpected_value}"
  local e
  e="$(last_psql_err)"
  if [ -n "$e" ]; then
    printf '%s' "$e"
  else
    printf '%s' "$fallback"
  fi
}

version_at_least() {
  local ver="$1"
  local min_major="$2"
  local min_minor="$3"
  local clean major minor
  clean="$(printf '%s' "$ver" | sed -E 's/^([0-9]+(\.[0-9]+)?).*/\1/')"
  major="${clean%%.*}"
  if [[ "$clean" == *.* ]]; then
    minor="${clean#*.}"
    minor="${minor%%.*}"
  else
    minor=0
  fi
  if ! [[ "$major" =~ ^[0-9]+$ ]] || ! [[ "$minor" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if [ "$major" -gt "$min_major" ]; then
    return 0
  fi
  if [ "$major" -eq "$min_major" ] && [ "$minor" -ge "$min_minor" ]; then
    return 0
  fi
  return 1
}

# Compare the same server, database and ledger object across connections.
# Server-side identity allows aliases and avoids parsing credentials or URLs.
jeb_identity_sql="select json_build_array(current_database(), extract(epoch from pg_postmaster_start_time()), 'public.migrations'::regclass::oid)"
check_jeb_worker() {
  local worker="$1" url="$2" result status
  if ! result="$(run_psql "$url" -c "$jeb_identity_sql" -v "worker=$worker" -f "$here/ops/sql/preflight-jeb-runtime.sql")"; then
    bad "jeb $worker runtime login ($(db_err_code))"
  elif [ "${result%$'\n'*}" != "$jeb_identity" ]; then
    bad "jeb $worker runtime login (database_mismatch)"
  else
    status="${result##*$'\n'}"
    case "$status" in
      ok) ok "jeb $worker runtime login and grants" ;;
      unsafe_login|privilege_missing|privilege_excessive) bad "jeb $worker runtime login ($status)" ;;
      *) bad "jeb $worker runtime login (unexpected_value)" ;;
    esac
  fi
}

# ---------- database: Jeb ----------
if [ -n "${JEB_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if v="$(psqlq "$JEB_DATABASE_URL" "select current_setting('server_version_num')::int/10000")" && [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 16 ]; then
      ok "jeb db server major $v"
    else
      bad "jeb db server version ($(db_err_code unsupported_version))"
    fi

    if vec="$(psqlq "$JEB_DATABASE_URL" "select extversion from pg_extension where extname='vector'")" && [ -n "$vec" ] && version_at_least "$vec" 0 8; then
      ok "jeb db extension vector $vec (>= 0.8)"
    else
      bad "jeb db extension vector ($(db_err_code missing_or_outdated))"
    fi

    if trgm="$(psqlq "$JEB_DATABASE_URL" "select extversion from pg_extension where extname='pg_trgm'")" && [ -n "$trgm" ]; then
      ok "jeb db extension pg_trgm $trgm"
    else
      bad "jeb db extension pg_trgm ($(db_err_code extension_missing))"
    fi

    if h="$(psqlq "$JEB_DATABASE_URL" "select coalesce(max(id),0) from public.migrations")" && [ "$h" = "$expected_jeb_head" ]; then
      ok "jeb migrations head $h"
    else
      bad "jeb migrations head ($(db_err_code head_mismatch))"
    fi

    if su="$(psqlq "$JEB_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "jeb role is not superuser"
    else
      bad "jeb role non-superuser check ($(db_err_code superuser_or_unknown))"
    fi

    if [ "$JEB_SPLIT" -eq 1 ]; then
      if jeb_identity="$(psqlq "$JEB_DATABASE_URL" "$jeb_identity_sql")" && [ -n "$jeb_identity" ]; then
        check_jeb_worker ingest "$JEB_DB_URL_INGEST"
        check_jeb_worker reason "$JEB_DB_URL_REASON"
        check_jeb_worker publish "$JEB_DB_URL_PUBLISH"
      else
        bad "jeb operator database identity ($(db_err_code))"
      fi
    fi

    for t in handled_mentions publish_requests published work_queue knowledge_chunks maintenance_windows; do
      if n="$(psqlq "$JEB_DATABASE_URL" "select count(*) from public.$t")" && [[ "$n" =~ ^[0-9]+$ ]]; then
        ok "jeb table $t rows=$n"
      else
        bad "jeb table $t readable ($(db_err_code unreadable_table))"
      fi
    done

    for t in maintenance_windows publisher_history_cutover; do
      if g="$(psqlq "$JEB_DATABASE_URL" "select has_table_privilege('public','public.$t','SELECT')")" && [ "$g" = "t" ]; then
        ok "jeb table $t PUBLIC SELECT granted"
      else
        bad "jeb table $t PUBLIC SELECT ($(db_err_code privilege_missing))"
      fi
    done

    if held="$(psqlq "$JEB_DATABASE_URL" "select count(*) from public.publish_requests where status='held'")" && [ "$held" = "0" ]; then
      ok "jeb held_publishes=0"
    elif [ -n "${held:-}" ] && [[ "$held" =~ ^[0-9]+$ ]]; then
      bad "jeb held_publishes=$held (nonzero_holds)"
    else
      bad "jeb held_publishes ($(db_err_code unknown_holds))"
    fi

    if pending_col="$(psqlq "$JEB_DATABASE_URL" "select count(*) from public.collection_rules where cardinality(pending_items) > 0")" && [ "$pending_col" = "0" ]; then
      ok "jeb pending_collection_updates=0"
    elif [ -n "${pending_col:-}" ] && [[ "$pending_col" =~ ^[0-9]+$ ]]; then
      bad "jeb pending_collection_updates=$pending_col (nonzero_pending_collections)"
    else
      bad "jeb pending_collection_updates ($(db_err_code unknown_pending_collections))"
    fi
  else
    bad "jeb database (psql not installed)"
  fi
else
  skip "jeb database (JEB_DATABASE_URL unset)"
fi

# ---------- database: Pubchi runtime ----------
if [ -n "${PUBCHI_RUNTIME_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if h="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select coalesce(max(version),0) from public.pubchi_migrations")" && [ "$h" = "$expected_pubchi_head" ]; then
      ok "pubchi migrations head $h"
    else
      bad "pubchi migrations head ($(db_err_code head_mismatch))"
    fi

    if su="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "pubchi runtime role is not superuser"
    else
      bad "pubchi runtime role non-superuser check ($(db_err_code superuser_or_unknown))"
    fi

    for priv in SELECT INSERT DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.scout_queries','$priv')")" && [ "$r" = "t" ]; then
        ok "scout_queries $priv granted to current_user"
      else
        bad "scout_queries $priv ($(db_err_code privilege_missing))"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.scout_queries','UPDATE')")" && [ "$r" = "f" ]; then
      ok "scout_queries UPDATE not granted"
    else
      bad "scout_queries UPDATE absent ($(db_err_code privilege_excessive))"
    fi

    for priv in SELECT INSERT DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_nonces','$priv')")" && [ "$r" = "t" ]; then
        ok "pubchi_nonces $priv granted"
      else
        bad "pubchi_nonces $priv ($(db_err_code privilege_missing))"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_nonces','UPDATE')")" && [ "$r" = "f" ]; then
      ok "pubchi_nonces UPDATE not granted"
    else
      bad "pubchi_nonces UPDATE absent ($(db_err_code privilege_excessive))"
    fi

    for priv in SELECT INSERT UPDATE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_budget_day','$priv')")" && [ "$r" = "t" ]; then
        ok "pubchi_budget_day $priv granted"
      else
        bad "pubchi_budget_day $priv ($(db_err_code privilege_missing))"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_budget_day','DELETE')")" && [ "$r" = "f" ]; then
      ok "pubchi_budget_day DELETE not granted"
    else
      bad "pubchi_budget_day DELETE absent ($(db_err_code privilege_excessive))"
    fi

    # token_usage is least-privilege INSERT-only for pubchi_runtime (budget.ts only INSERTs).
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.token_usage','INSERT')")" && [ "$r" = "t" ]; then
      ok "token_usage INSERT granted"
    else
      bad "token_usage INSERT ($(db_err_code privilege_missing))"
    fi
    for priv in SELECT UPDATE DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.token_usage','$priv')")" && [ "$r" = "f" ]; then
        ok "token_usage $priv not granted"
      else
        bad "token_usage $priv absent ($(db_err_code privilege_excessive))"
      fi
    done

    for t in switches kill_switch pubchi_migrations; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.$t','SELECT')")" && [ "$r" = "t" ]; then
        ok "$t SELECT granted"
      else
        bad "$t SELECT ($(db_err_code privilege_missing))"
      fi
    done

    for seq in public.scout_queries_id_seq public.token_usage_id_seq; do
      for priv in USAGE SELECT; do
        if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_sequence_privilege(current_user,'$seq','$priv')")" && [ "$r" = "t" ]; then
          ok "sequence $seq $priv granted"
        else
          bad "sequence $seq $priv ($(db_err_code privilege_missing))"
        fi
      done
    done

    for t in posts drafts publish_requests work_queue knowledge_chunks; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select to_regclass('public.$t') is null")" && [ "$r" = "t" ]; then
        ok "pubchi db has no Jeb table $t"
      else
        bad "pubchi db absent Jeb table $t ($(db_err_code unexpected_table))"
      fi
    done

    if c="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_schema_privilege(current_user,'public','CREATE')")" && [ "$c" = "f" ]; then
      ok "runtime has no CREATE on schema public"
    else
      bad "runtime schema public CREATE absent ($(db_err_code privilege_excessive))"
    fi

    if tmp="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_database_privilege(current_user,current_database(),'TEMP')")" && [ "$tmp" = "f" ]; then
      ok "runtime has no TEMP on database"
    else
      bad "runtime database TEMP absent ($(db_err_code privilege_excessive))"
    fi
  else
    bad "pubchi database (psql not installed)"
  fi
else
  skip "pubchi runtime database (PUBCHI_RUNTIME_DATABASE_URL unset)"
fi

# ---------- database: Pubchi migrator ----------
if [ -n "${PUBCHI_MIGRATOR_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if su="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "pubchi migrator role is not superuser"
    else
      bad "pubchi migrator non-superuser check ($(db_err_code superuser_or_unknown))"
    fi

    if own="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select pg_get_userbyid(datdba)=current_user from pg_database where datname=current_database()")" && [ "$own" = "t" ]; then
      ok "pubchi migrator owns its database"
    else
      bad "pubchi migrator database ownership ($(db_err_code ownership_mismatch))"
    fi

    if mh="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select coalesce(max(version),0) from public.pubchi_migrations")" && [ "$mh" = "$expected_pubchi_head" ]; then
      ok "pubchi migrator sees ledger head $mh"
    else
      bad "pubchi migrator ledger head ($(db_err_code head_mismatch))"
    fi
  else
    bad "pubchi migrator database (psql not installed)"
  fi
else
  skip "pubchi migrator database (PUBCHI_MIGRATOR_DATABASE_URL unset)"
fi

# ---------- variable names ----------
if [ "$DB_ONLY" -eq 0 ]; then
check_names() {
  local label="$1"
  local file="$2"
  local req="$3"
  local forb="$4"
  local n
  if [ ! -r "$file" ]; then
    bad "$label names file (unreadable_file)"
    return
  fi
  for n in $req; do
    if grep -qx "$n" "$file"; then
      ok "$label has $n"
    else
      bad "$label missing $n"
    fi
  done
  for n in $forb; do
    if grep -qx "$n" "$file"; then
      bad "$label must not set $n"
    else
      ok "$label does not set $n"
    fi
  done
}

if [ -n "${JEB_ENV_NAMES_FILE:-}" ]; then
  jeb_required="DATABASE_URL PUBKY_BOT_SECRET_KEY_HEX JEB_BOT_PK JEB_MODEL_API_KEY JEB_MODEL JEB_MODEL_BASE_URL JEB_HOMESERVER JEB_NEXUS_URL JEB_SCOUT_URL JEB_PORT"
  if [ "$JEB_ONLY" -eq 1 ]; then
    jeb_required="$jeb_required JEB_WRITER_EPOCH"
  else
    jeb_required="$jeb_required ADMIN_TOKEN"
  fi
  jeb_forbidden="PUBKY_BOT_MNEMONIC PUBKY_BOT_SECRET_KEY_FILE JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN PUBCHI_KNOWLEDGE_TOKEN JEB_DATABASE_URL"
  jeb_workers="JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH"
  if [ "$JEB_SPLIT" -eq 1 ]; then
    jeb_required="$jeb_required $jeb_workers JEB_SKIP_MIGRATIONS"
  else
    jeb_forbidden="$jeb_forbidden $jeb_workers"
  fi
  check_names jeb "$JEB_ENV_NAMES_FILE" "$jeb_required" "$jeb_forbidden"
else
  skip "jeb variable names (JEB_ENV_NAMES_FILE unset)"
fi

if [ -n "${PUBCHI_ENV_NAMES_FILE:-}" ]; then
  check_names pubchi "$PUBCHI_ENV_NAMES_FILE" \
    "DATABASE_URL JEB_BRAIN JEB_MODEL_API_KEY JEB_NEXUS_URL JEB_SCOUT_URL PUBCHI_BIND PUBCHI_BIND_DANGEROUS PUBCHI_TRUST_PROXY PUBCHI_AUDIENCE_ORIGINS PUBCHI_ALLOWED_ORIGINS PUBCHI_V1_SUNSET PUBCHI_DELEGATION_CAP_AT PUBCHI_KNOWLEDGE_ENABLED PUBCHI_KNOWLEDGE_URL PUBCHI_KNOWLEDGE_TOKEN PUBCHI_BASIS_V2 PUBCHI_FEED_PROPOSAL_V2 PUBCHI_PLANNER_ENABLED PUBCHI_COMPOSED_CYPHER_ENABLED PUBCHI_WEB_ENABLED PUBCHI_WEB_PROVIDER" \
    "JEB_SKIP_MIGRATIONS PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_SECRET_KEY_FILE PUBKY_BOT_MNEMONIC JEB_SIGNUP_TOKEN ADMIN_TOKEN JEB_HOMESERVER JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL"
else
  skip "pubchi variable names (PUBCHI_ENV_NAMES_FILE unset)"
fi

if [ -n "${PUBCHI_MIGRATOR_ENV_NAMES_FILE:-}" ]; then
  check_names pubchi-migrate "$PUBCHI_MIGRATOR_ENV_NAMES_FILE" \
    "DATABASE_URL" \
    "PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH JEB_SKIP_MIGRATIONS PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_SECRET_KEY_FILE PUBKY_BOT_MNEMONIC JEB_SIGNUP_TOKEN ADMIN_TOKEN JEB_HOMESERVER JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN JEB_MODEL_API_KEY JEB_BRAVE_API_KEY PUBCHI_BIND PUBCHI_PORT"
else
  skip "pubchi-migrate variable names (PUBCHI_MIGRATOR_ENV_NAMES_FILE unset)"
fi

if [ -n "${KNOWLEDGE_ENV_NAMES_FILE:-}" ]; then
  check_names knowledge "$KNOWLEDGE_ENV_NAMES_FILE" \
    "DATABASE_URL JEB_KNOWLEDGE_PRIVATE_HOST PUBCHI_KNOWLEDGE_TOKEN" \
    "PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_SECRET_KEY_FILE PUBKY_BOT_MNEMONIC JEB_SIGNUP_TOKEN
     JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN ADMIN_TOKEN JEB_ADMIN_TOKEN JEB_NLQ_TOKEN
     JEB_MODEL_API_KEY PUBCHI_SELF_HOSTED_BRAIN_API_KEY JEB_BRAVE_API_KEY OPENAI_API_KEY MOONSHOT_API_KEY ANTHROPIC_API_KEY
     JEB_DATABASE_URL JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_DB_URL_PUBLISH PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL"
else
  skip "knowledge variable names (KNOWLEDGE_ENV_NAMES_FILE unset)"
fi

# ---------- knowledge endpoint (inside the private network only) ----------
if [ -n "${KNOWLEDGE_PROBE_URL:-}" ] && [ -n "${PUBCHI_KNOWLEDGE_TOKEN:-}" ]; then
  host_args=()
  if [ -n "${KNOWLEDGE_PRIVATE_HOST:-}" ]; then
    host_args=(-H "Host: ${KNOWLEDGE_PRIVATE_HOST}")
  fi
  k_tmp="$WORK_TMP_DIR/knowledge_body"
  : > "$k_tmp"
  raw_k_code="$(curl -sS -m 10 -o "$k_tmp" -w '%{http_code}' \
    "${host_args[@]}" \
    -H "authorization: Bearer ${PUBCHI_KNOWLEDGE_TOKEN}" \
    -H 'content-type: application/json' \
    --data '{"query":"what is Pubky","k":3}' \
    "$KNOWLEDGE_PROBE_URL" 2>/dev/null || true)"
  if [[ "$raw_k_code" =~ ^[0-9]{3}$ ]]; then
    k_code="$raw_k_code"
  else
    k_code="000"
  fi
  k_body="$(cat "$k_tmp" 2>/dev/null || true)"
  rm -f "$k_tmp"

  if [ "$k_code" = "200" ]; then
    ok "knowledge endpoint 200 with bearer"
    if is_json_object "$k_body" && printf '%s' "$k_body" | jq -e '.audience == "public" and (.chunks | type == "array") and (.chunks | length >= 1)' >/dev/null 2>&1; then
      k_chunks="$(printf '%s' "$k_body" | jq -r '.chunks | length' 2>/dev/null || printf '0')"
      ok "knowledge endpoint payload audience=public chunks=$k_chunks"
    else
      bad "knowledge endpoint payload (invalid_payload)"
    fi
  else
    bad "knowledge endpoint with bearer (http_${k_code})"
  fi

  raw_bad_code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
    "${host_args[@]}" \
    -H 'authorization: Bearer invalid' \
    -H 'content-type: application/json' \
    --data '{"query":"what is Pubky","k":3}' \
    "$KNOWLEDGE_PROBE_URL" 2>/dev/null || true)"
  if [[ "$raw_bad_code" =~ ^[0-9]{3}$ ]]; then
    bad_code="$raw_bad_code"
  else
    bad_code="000"
  fi
  if [ "$bad_code" = "401" ] || [ "$bad_code" = "403" ]; then
    ok "knowledge endpoint rejects invalid bearer ($bad_code)"
  else
    bad "knowledge endpoint invalid bearer rejection (http_${bad_code})"
  fi
else
  skip "knowledge endpoint probe (KNOWLEDGE_PROBE_URL or PUBCHI_KNOWLEDGE_TOKEN unset)"
fi
fi

printf '\n%d passed, %d failed, %d skipped\n' "$PASS" "$FAIL" "$SKIP"
if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
if [ "$PASS" -eq 0 ]; then
  printf 'ERROR: zero checks executed; set at least one target input\n' >&2
  exit 2
fi
exit 0
