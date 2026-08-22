#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
port="${RUTBUSINESS_POSTGRES_PORT:-55432}"
project="rutbusiness-postgres-${USER:-test}-$$"
compose=(docker compose -f compose.postgres.yml -p "$project")
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

"${compose[@]}" up --detach --wait
export RUTBUSINESS_POSTGRES_ADMIN_URL="postgres://postgres:rutbusiness_admin_test_only@127.0.0.1:${port}/rutbusiness"
export RUTBUSINESS_POSTGRES_URL="postgres://rutbusiness_runtime:rutbusiness_test_only@127.0.0.1:${port}/rutbusiness"

jobs="${CARGO_BUILD_JOBS:-8}"
CARGO_BUILD_JOBS="$jobs" \
  cargo test -p rutbusiness-storage --features postgres-tests --test postgres_conformance -- --nocapture
CARGO_BUILD_JOBS="$jobs" \
  cargo test -p rutbusiness-storage --features postgres-tests --test backup_restore \
    postgres_and_sqlite_share_one_restore_corpus_and_digest -- --nocapture
