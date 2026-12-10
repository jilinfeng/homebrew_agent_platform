#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 3 || $(id -u) != 1000 ]]; then
  echo "Run as UID 1000: bash $0 SANDBOX_IMAGE INTERNAL_ADDRESS INTERNAL_PORT" >&2
  exit 2
fi
export P0_SANDBOX_IMAGE="$1"
internal_address="$2"
internal_port="$3"
stage=$(mktemp -d)
project="p0-sandbox-${stage##*.}"
project=${project,,}
unit="$project.service"
started=0

cleanup() {
  if [[ $started == 1 ]]; then
    systemctl --user stop "$unit" >/dev/null 2>&1 || true
    systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
  fi
  docker compose -p "$project" -f "$stage/compose.yaml" down >/dev/null 2>&1 || true
  rm -rf -- "$stage"
}
trap cleanup EXIT
mkdir "$stage"/{input,output,outside}
printf 'allow\n' > "$stage/input/allowed.txt"
printf 'outside-only\n' > "$stage/outside/test.txt"
ln -s /outside/test.txt "$stage/input/escape"

cat > "$stage/compose.yaml" <<'YAML'
services:
  sandbox:
    image: ${P0_SANDBOX_IMAGE}
    pull_policy: never
    read_only: true
    user: "1000:1000"
    network_mode: none
    cap_drop: [ALL]
    pids_limit: 64
    mem_limit: 256m
    security_opt:
      - no-new-privileges:true
      - apparmor=bwrap
      - seccomp=unconfined
    volumes:
      - ./input:/input:ro
      - ./output:/output
      - ./outside:/outside:ro
    # Bubblewrap must be the entry point so the host AppArmor profile can create namespaces.
    entrypoint:
      - /usr/bin/bwrap
      - --unshare-user
      - --unshare-pid
      - --clearenv
      - --die-with-parent
      - --new-session
      - --ro-bind
      - /usr
      - /usr
      - --ro-bind
      - /bin
      - /bin
      - --ro-bind
      - /lib
      - /lib
      - --ro-bind
      - /lib64
      - /lib64
      - --dev
      - /dev
      - --ro-bind
      - /input
      - /input
      - --bind
      - /output
      - /output
      - /usr/local/bin/node
      - /input/probe.mjs
YAML

cat > "$stage/input/probe.mjs" <<'JS'
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";

const [mode, internalAddress, internalPort, externalAddress] = process.argv.slice(2);
assert.equal(process.getuid(), 1000);

if (mode === "timeout") {
  const child = spawn("/bin/sh", ["-c", "/bin/sleep 120 & wait"], {
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  writeFileSync("/output/timeout-ready", "background-started\n");
  await new Promise((resolve) => setTimeout(resolve, 120000));
} else {
  assert.equal(mode, "verify");
  assert.equal(readFileSync("/input/allowed.txt", "utf8"), "allow\n");
  writeFileSync("/output/artifact.txt", "artifact-ok\n");
  assert.throws(() => writeFileSync("/input/allowed.txt", "changed"), { code: "EROFS" });
  for (const path of ["/outside/test.txt", "/input/escape"]) {
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
    assert.throws(() => writeFileSync(path, "changed"), { code: "ENOENT" });
  }
  console.log("directory=pass input_readonly=pass outside_and_symlink_blocked=pass");

  const resolver = new Resolver({ timeout: 1200, tries: 1 });
  await assert.rejects(resolver.resolve4("api.deepseek.com"));
  for (const [host, port] of [[internalAddress, Number(internalPort)], [externalAddress, 443]]) {
    const status = await new Promise((resolve) => {
      const socket = createConnection({ host, port });
      const done = (result) => {
        socket.destroy();
        resolve(result);
      };
      socket.once("connect", () => done("connected"));
      socket.once("error", (error) => done(error.code));
      socket.setTimeout(2000, () => done("timeout"));
    });
    assert(["ENETUNREACH", "EHOSTUNREACH", "EACCES", "EPERM", "timeout"].includes(status), status);
  }
  console.log("network=pass dns_blocked=pass internal_tcp_blocked=pass external_tcp_blocked=pass");
}
JS

addresses=$(getent ahostsv4 api.deepseek.com)
external_address=$(awk 'NR == 1 { print $1 }' <<< "$addresses")
timeout 4 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$internal_address" "$internal_port"
timeout 4 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$external_address" 443
printf 'host_controls=pass dns=pass internal_tcp=pass external_tcp=pass\n'

docker_cli=$(command -v docker)
compose=("$docker_cli" compose -p "$project" -f "$stage/compose.yaml")
"${compose[@]}" run --rm --no-deps -T sandbox verify "$internal_address" "$internal_port" "$external_address" </dev/null
[[ $(cat "$stage/output/artifact.txt") == artifact-ok ]]
[[ $(cat "$stage/input/allowed.txt") == allow && $(cat "$stage/outside/test.txt") == outside-only ]]
printf 'host_artifact=pass input_and_outside_unchanged=pass\n'

systemd-run --user --unit="$unit" --property=RuntimeMaxSec=12s --property=TimeoutStopSec=3s \
  --property=KillMode=control-group --property="ExecStopPost=$docker_cli rm --force $project" \
  --setenv="P0_SANDBOX_IMAGE=$P0_SANDBOX_IMAGE" "${compose[@]}" run --no-deps -T --name "$project" sandbox timeout </dev/null
started=1
for attempt in {1..16}; do
  [[ ! -s "$stage/output/timeout-ready" ]] || break
  sleep 0.5
done
[[ $(cat "$stage/output/timeout-ready") == background-started ]]
processes=$(docker top "$project" -eo pid,comm)
awk '$2=="node" { node=1 } $2=="sleep" { sleep=1 } END { exit !(node && sleep) }' <<< "$processes"
pids=$(awk 'NR > 1 {print $1}' <<< "$processes")
container_pid=$(docker inspect --format '{{.State.Pid}}' "$project")
cgroup=$(awk -F: '$1==0 {print $3}' "/proc/$container_pid/cgroup")
[[ "$cgroup" == */docker-*.scope ]]

for attempt in {1..36}; do
  result=$(systemctl --user show "$unit" -p Result --value)
  if [[ "$result" == timeout ]] && ! docker inspect "$project" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
[[ "$result" == timeout ]]
if docker inspect "$project" >/dev/null 2>&1; then
  exit 1
fi
while read -r pid; do
  [[ ! -e "/proc/$pid" ]]
done <<< "$pids"
events="/sys/fs/cgroup$cgroup/cgroup.events"
[[ ! -e "$events" ]] || grep -qx 'populated 0' "$events"
[[ $(cat "$stage/output/timeout-ready") == background-started ]]
printf 'timeout=pass unit_result=%s all_processes_gone=pass cgroup_empty_or_removed=pass output_retained_until_cleanup=pass\n' "$result"

cleanup
trap - EXIT
[[ ! -e "$stage" ]]
printf 'temporary_directory_cleanup=pass\n'
