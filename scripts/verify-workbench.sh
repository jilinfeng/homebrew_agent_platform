#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(git rev-parse --show-toplevel)"
stage="$(mktemp -d)"
postgres_container="p5-private-$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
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
  if [[ -n "$sandbox_pid" ]]; then
    kill "$sandbox_pid" 2>/dev/null || true
    wait "$sandbox_pid" 2>/dev/null || true
    for output in "$stage"/sandbox-artifact-staging/*/*; do
      if [[ -d "$output" ]] && mountpoint -q "$output"; then fusermount3 -u "$output"; fi
    done
  fi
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
export WORKBENCH_BUDGET_TIMEZONE=Asia/Shanghai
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

export P1_DATA_DIR="$stage/workspace" P1_ARTIFACT_DIR="$stage/artifacts"
node src/database/setup.js migrate
node src/database/setup.js migrate
for user in owner-a owner-b fresh; do
  printf '%s\n' "$P5_TEST_ACCOUNT_PASSWORD" | node src/database/setup.js create-account "$user@example.test"
done
printf '%s\n' "$P5_TEST_ACCOUNT_PASSWORD" | node src/database/setup.js create-admin ops@example.test
node scripts/verify-image-migration.mjs
node scripts/p5-fixtures.mjs seed "$P5_TEST_FIXTURE"
for account in a b; do
  workspace_id="$(node -e 'console.log(require(process.env.P5_TEST_FIXTURE)[process.argv[1]].workspaceId)' "$account")"
  printf 'synthetic-model-%s\n' "$account" | node src/database/setup.js import-model-credential "$workspace_id" qwen
done

if [[ "${W6_TEST_ORGANIZER:-0}" = 1 ]]; then
  node scripts/verify-organizer.mjs
  exit 0
fi

# The image submission fixture cancels its run before the Worker starts.
image_workspace="$(node -e 'console.log(require(process.env.P5_TEST_FIXTURE).a.workspaceId)')"
printf '%s\n' synthetic-image-credential | node src/database/setup.js import-model-credential "$image_workspace" deepseek

export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 P1_ARTIFACT_ACCEL=0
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
# Exercise project browsing in Chrome even when the local Worker uses fixtures.
web_sandbox="$P5_CHAT_SANDBOX"
if [[ -n "${P5_TEST_CHROME:-}" ]]; then web_sandbox=1; fi
P5_CHAT_SANDBOX="$web_sandbox" PGUSER=workbench_web PGPASSWORD="$WORKBENCH_WEB_DB_PASSWORD" \
  node --import ./scripts/p5-feishu-fetch.mjs node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port "$web_port" > "$stage/web.log" 2>&1 &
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
printf 'Private workspaces verified through HTTP and both runtime database roles\n'
