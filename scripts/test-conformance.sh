#!/usr/bin/env bash
set -uo pipefail

cd "$(dirname "$0")/.."
tier="${1:-local}"
case "$tier" in
  local|full) ;;
  *) echo "usage: $0 [local|full]" >&2; exit 2 ;;
esac

requested_jobs="${RUTBUSINESS_CONFORMANCE_WORKERS:-8}"
if ! [[ "$requested_jobs" =~ ^[1-8]$ ]]; then
  echo "RUTBUSINESS_CONFORMANCE_WORKERS must be an integer from 1 through 8" >&2
  exit 2
fi
export CARGO_BUILD_JOBS="$requested_jobs"

run_rust_local() {
  cargo fmt --all --check &&
  cargo clippy --workspace --all-targets -- -D warnings &&
  cargo test --workspace
}

if [[ "$tier" == "local" ]]; then
  # Reduced tier: no browser build and no PostgreSQL claim. It keeps contracts,
  # IndexedDB/fallback scheduling, Rust/SQLite chaos, restore, lint, and clippy.
  npm run lint & web_pid=$!
  node --experimental-strip-types --test \
    tests/contracts-v2.test.ts tests/financial-contract.test.ts tests/offline-sync.test.ts \
    tests/local-report.test.ts tests/ledger-pagination.test.ts tests/large-ledger.test.ts & node_pid=$!
  run_rust_local & rust_pid=$!
  status=0
  wait "$web_pid" || status=1
  wait "$node_pid" || status=1
  wait "$rust_pid" || status=1
  (( status == 0 )) || exit "$status"
  cargo run --quiet -p rutbusiness-storage --bin rutbusiness-conformance-report -- local sqlite
  exit 0
fi

# Full tier runs independent web and Rust matrices in parallel, then the
# destructive PostgreSQL/RLS matrix alone against its disposable container.
(npm run lint && npm test) & web_pid=$!
run_rust_local & rust_pid=$!
status=0
wait "$web_pid" || status=1
wait "$rust_pid" || status=1
(( status == 0 )) || exit "$status"
RUTBUSINESS_REPORT_TIER=full ./scripts/test-postgres.sh
