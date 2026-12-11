#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(git rev-parse --show-toplevel)"
baseline_revision="${1:-v0.1.1}"
stage="$(mktemp -d)"
postgres_container="p5-upgrade-$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
web_pid=
stub_pid=
sandbox_pid=

cleanup() {
  result=$?
  if [[ "$result" != 0 ]]; then
    for log in web sandbox stubs; do
      if [[ -f "$stage/$log.log" ]]; then cat "$stage/$log.log"; fi
    done
  fi
  if [[ -n "$web_pid" ]]; then kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true; fi
  if [[ -n "$stub_pid" ]]; then kill "$stub_pid" 2>/dev/null || true; wait "$stub_pid" 2>/dev/null || true; fi
  if [[ -n "$sandbox_pid" ]]; then kill "$sandbox_pid" 2>/dev/null || true; wait "$sandbox_pid" 2>/dev/null || true; fi
  docker rm -f "$postgres_container" >/dev/null 2>&1 || true
  rm -rf -- "$stage"
}
trap cleanup EXIT

random_token() {
  node -p 'require("node:crypto").randomBytes(24).toString("hex")'
}

local_port() {
  node --input-type=module -e '
    import { createServer } from "node:net";
    const server = createServer().listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  '
}

unset DATABASE_URL DEEPSEEK_API_KEY ZAI_API_KEY ZAI_CODING_CN_API_KEY
export P5_CHAT_SANDBOX="${P5_TEST_REAL_SANDBOX:-0}"
export PGHOST=127.0.0.1 PGDATABASE=p5_ci PGUSER=postgres
export POSTGRES_PASSWORD="$(random_token)"
export PGPASSWORD="$POSTGRES_PASSWORD"
export WORKBENCH_WEB_DB_PASSWORD="$(random_token)" WORKBENCH_WORKER_DB_PASSWORD="$(random_token)"
export BETTER_AUTH_SECRET="$(random_token)" P3_CREDENTIAL_SECRET="$(random_token)"
export P5_TEST_ACCOUNT_PASSWORD="$(random_token)"
export P5_TEST_FIXTURE="$stage/fixture.json"
export P3_SANDBOX_SPOOL="$stage/spool"

docker run --rm -d --name "$postgres_container"\
  -e "POSTGRES_DB=$PGDATABASE" -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:17.12-bookworm >/dev/null
export PGPORT="$(docker port "$postgres_container" 5432/tcp | awk -F: '{print $NF}')"
for attempt in {1..60}; do
  if docker exec "$postgres_container" pg_isready -h 127.0.0.1 -U "$PGUSER" -d "$PGDATABASE" >/dev/null; then break; fi
  sleep 0.25
done
docker exec "$postgres_container" pg_isready -h 127.0.0.1 -U "$PGUSER" -d "$PGDATABASE" >/dev/null

mkdir "$stage/baseline" "$stage/p4"
git archive "$baseline_revision" | tar -x -C "$stage/baseline"
ln -s "$PWD/node_modules" "$stage/baseline/node_modules"
export P1_DATA_DIR="$stage/p4/workspace" P1_ARTIFACT_DIR="$stage/p4/artifacts"
(
  cd "$stage/baseline"
  node src/p1/setup.js migrate
  for user in owner-a owner-b admin-a member-a dual-a; do
    printf '%s\n' "$P5_TEST_ACCOUNT_PASSWORD" | node src/p1/setup.js create-account "$user@example.test"
  done
)
node scripts/p5-fixtures.mjs seed "$stage/baseline" "$P5_TEST_FIXTURE"

snapshot() {
  docker exec "$postgres_container" pg_dump -Fc -U "$PGUSER" "$PGDATABASE" > "$stage/$1.dump"
  tar -cf "$stage/$1.tar" -C "$stage/$1" workspace artifacts
}

restore() {
  docker exec "$postgres_container" createdb -U "$PGUSER" "$2"
  docker exec -i "$postgres_container" pg_restore --exit-on-error --no-owner -U "$PGUSER" \
    -d "$2" < "$stage/$1.dump"
  mkdir "$stage/$3"
  tar -xf "$stage/$1.tar" -C "$stage/$3"
}

snapshot p4
restore p4 p5_rollback rollback
diff -r "$stage/p4/artifacts" "$stage/rollback/artifacts"
(
  cd "$stage/baseline"
  PGDATABASE=p5_rollback P1_DATA_DIR="$stage/rollback/workspace" P1_ARTIFACT_DIR="$stage/rollback/artifacts" \
    node src/p1/setup.js migrate
)
test "$(docker exec "$postgres_container" psql -XAtq -v ON_ERROR_STOP=1 -U "$PGUSER" -d p5_rollback \
  -c "SELECT (to_regclass('p5_members') IS NULL AND (SELECT count(*) FROM p1_sessions) = 2)::text")" = true
diff -r "$stage/p4/workspace" "$stage/rollback/workspace"
printf 'P4 database and workspace rollback verified\n'

mkdir "$stage/previous-p5"
git archive v0.2.0 | tar -x -C "$stage/previous-p5"
ln -s "$PWD/node_modules" "$stage/previous-p5/node_modules"
(
  export PGDATABASE=p5_rollback P1_DATA_DIR="$stage/rollback/workspace" P1_ARTIFACT_DIR="$stage/rollback/artifacts"
  (cd "$stage/previous-p5" && node src/p1/setup.js migrate)
  migration_versions() {
    docker exec "$postgres_container" psql -XAtq -v ON_ERROR_STOP=1 -U "$PGUSER" -d "$PGDATABASE" \
      -c 'SELECT version FROM p1_schema_migrations ORDER BY version'
  }
  versions="$(migration_versions)"
  grep -Fxq '../p5/schema.sql' <<< "$versions"
  node src/database/setup.js migrate
  upgraded_versions="$(migration_versions)"
  grep -Fxq 'chat-thinking.sql' <<< "$upgraded_versions"
  grep -Fxq 'chat-sandbox.sql' <<< "$upgraded_versions"
  grep -Fxq 'project-delivery.sql' <<< "$upgraded_versions"
  grep -Fxq 'tool-approval.sql' <<< "$upgraded_versions"
  grep -Fxq 'approval-resume.sql' <<< "$upgraded_versions"
  test "$(grep -Fxv -e 'chat-thinking.sql' -e 'chat-sandbox.sql' -e 'project-delivery.sql' -e 'tool-approval.sql' -e 'approval-resume.sql' <<< "$upgraded_versions")" = "$versions"
  node src/database/setup.js migrate
  test "$(migration_versions)" = "$upgraded_versions"
)
printf 'Existing v0.2.0 migration history preserved and chat thinking migration verified\n'

mv "$stage/p4" "$stage/p5"
export P1_DATA_DIR="$stage/p5/workspace" P1_ARTIFACT_DIR="$stage/p5/artifacts"
node src/database/setup.js migrate
node src/database/setup.js migrate
for tenant in a b; do
  workspace_id="$(node -e 'console.log(require(process.env.P5_TEST_FIXTURE)[process.argv[1]].workspaceId)' "$tenant")"
  printf 'synthetic-model-%s\n' "$tenant" | node src/database/setup.js import-model-credential "$workspace_id" qwen
done
snapshot p5
restore p5 p5_restored restored
diff -r "$stage/p5/workspace" "$stage/restored/workspace"
diff -r "$stage/p5/artifacts" "$stage/restored/artifacts"

export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 P1_ARTIFACT_ACCEL=0
export PGDATABASE=p5_restored
export P1_DATA_DIR="$stage/restored/workspace" P1_ARTIFACT_DIR="$stage/restored/artifacts"
stub_port="$(local_port)"
if [[ "$P5_CHAT_SANDBOX" = 1 ]]; then
  mkdir -m 700 "$P3_SANDBOX_SPOOL"
  export P5_ARTIFACT_STAGING_DIR="$stage/sandbox-artifact-staging"
  export P5_WORKSPACE_HOST_ROOT="$P1_DATA_DIR"
  : "${P3_RUNNER_IMAGE:?Set a locally built sandbox image for the isolation test}"
  python3 sandbox/supervisor.py --serve "$P3_SANDBOX_SPOOL" > "$stage/sandbox.log" 2>&1 &
  sandbox_pid=$!
  for attempt in {1..120}; do
    if grep -q 'chat-sandbox-ready' "$stage/sandbox.log"; then break; fi
    kill -0 "$sandbox_pid" 2>/dev/null || { cat "$stage/sandbox.log"; exit 1; }
    sleep 0.5
  done
  grep -q 'chat-sandbox-ready' "$stage/sandbox.log" || { cat "$stage/sandbox.log"; exit 1; }
  cat "$stage/sandbox.log"
  model_only=model-only
else
  model_only=
fi
node scripts/p5-fixtures.mjs stubs "$P3_SANDBOX_SPOOL" "$stub_port" "$model_only" > "$stage/stubs.log" 2>&1 &
stub_pid=$!
export QWEN_BASE_URL="http://127.0.0.1:$stub_port/v1"
web_port="$(local_port)"
export BETTER_AUTH_URL="http://127.0.0.1:$web_port" P5_TEST_URL="http://127.0.0.1:$web_port"
PGUSER=workbench_web PGPASSWORD="$WORKBENCH_WEB_DB_PASSWORD" \
  node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port "$web_port" > "$stage/web.log" 2>&1 &
web_pid=$!
for attempt in {1..80}; do
  if curl --noproxy '*' --silent --fail "$P5_TEST_URL/" >/dev/null; then break; fi
  kill -0 "$web_pid"
  sleep 0.25
done
curl --noproxy '*' --silent --fail "$P5_TEST_URL/" >/dev/null

node scripts/verify-p5.mjs
if grep -q 'Automation queue error' "$stage/web.log"; then
  echo 'The Web producer emitted a queue error' >&2
  exit 1
fi
printf 'P5 upgraded database and restored volumes verified through HTTP and both runtime roles\n'
