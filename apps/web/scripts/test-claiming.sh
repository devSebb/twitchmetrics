#!/usr/bin/env bash
# Runs the profile-claiming and creators-only scenario tests against a
# throwaway local Postgres.
# Needs a Postgres server on localhost (createdb/dropdb on the PATH).
# Never point this at a real database: the tests also refuse a non-local URL.
set -euo pipefail

DB_NAME="noticed_claiming_test_$$"
DB_URL="postgresql://${PGUSER:-$USER}@localhost:${PGPORT:-5432}/${DB_NAME}"
cd "$(dirname "$0")/.."

createdb -h localhost "$DB_NAME"
trap 'dropdb -h localhost --if-exists "$DB_NAME"' EXIT

DATABASE_URL="$DB_URL" DIRECT_URL="$DB_URL" \
  pnpm --filter @twitchmetrics/database exec prisma migrate deploy >/dev/null

# Rate limiting and email are not under test: leave their backends unset.
run() {
  env -u UPSTASH_REDIS_REST_URL -u UPSTASH_REDIS_REST_TOKEN \
    CLAIMING_TEST=1 DATABASE_URL="$DB_URL" DIRECT_URL="$DB_URL" "$@"
}

# Full product, talent managers included (what staging runs).
run NEXT_PUBLIC_TALENT_MANAGERS_ENABLED=true \
  pnpm exec vitest run src/server/services/claiming.integration.test.ts

# Creators-only launch: the switch off (what production runs).
run NEXT_PUBLIC_TALENT_MANAGERS_ENABLED= \
  pnpm exec vitest run src/server/services/creators-only.integration.test.ts
