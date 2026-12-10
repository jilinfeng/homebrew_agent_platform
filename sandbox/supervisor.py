#!/usr/bin/env python3
"""Run the fixed script registry on a Linux Docker host under a systemd user manager."""

import argparse
import concurrent.futures
import fcntl
import json
import math
import os
import pathlib
import platform
import re
import shutil
import shlex
import signal
import stat
import subprocess
import tempfile
import time
import uuid

ROOT = pathlib.Path(__file__).resolve().parent
DOCKER = shutil.which("docker")
PROTOCOL = 2
SCRIPT = "/opt/workbench/text-summary.mjs"
PROBE = "/opt/workbench/verify.mjs"
TOKEN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json")
BASE_ENV = {key: os.environ[key] for key in ("PATH", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if key in os.environ}
BASE_ENV["P3_RUNNER_IMAGE"] = os.environ.get("P3_RUNNER_IMAGE", "agent-workbench-sandbox:p3")
BASE_ENV["P3_SECCOMP"] = str(ROOT / "seccomp-x86_64.json")


def now():
    return time.time_ns() // 1_000_000


def command(args, timeout=5):
    return subprocess.run(args, env=BASE_ENV, capture_output=True, text=True, timeout=timeout, check=False)


def sandbox(input_dir, file, *args, baseline=False, outside="/dev/null", observe=None):
    token = "p3-sandbox-" + uuid.uuid4().hex
    unit = token + ".service"
    compose = [DOCKER, "compose", "-p", token, "-f", str(ROOT / "compose.yaml")]
    env = {**BASE_ENV, "P3_RUN_INPUT": str(input_dir), "P3_RUN_OUTSIDE": str(outside)}
    runtime = 5 if args == ("timeout",) else 12
    cleanup = shlex.quote(f"exec {shlex.quote(DOCKER)} rm --force {token} >/dev/null")
    launch = [
        "systemd-run", "--user", "--wait", "--pipe", "--collect", f"--unit={unit}",
        f"--property=RuntimeMaxSec={runtime}s", "--property=TimeoutStopSec=3s",
        "--property=KillMode=control-group", f"--property=ExecStopPost=-/bin/sh -c {cleanup}",
        *[f"--setenv={key}={env[key]}" for key in ("P3_RUNNER_IMAGE", "P3_SECCOMP", "P3_RUN_INPUT", "P3_RUN_OUTSIDE")],
        *compose, "run", "--no-deps", "-T", "--name", token, "baseline" if baseline else "sandbox", file, *args,
    ]
    with subprocess.Popen(launch, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, env=BASE_ENV) as process:
        try:
            if observe:
                observe(token)
            stdout, stderr = process.communicate(timeout=runtime + 10)
            return process.returncode, stdout, stderr
        finally:
            if process.poll() is None:
                command(["systemctl", "--user", "stop", unit], timeout=8)
                process.kill()
                process.communicate()


def verify():
    if platform.system() != "Linux" or platform.machine() != "x86_64" or os.getuid() != 1000 or not DOCKER:
        raise RuntimeError("The sandbox requires the verified Linux x86_64 Docker host and UID 1000")
    if not pathlib.Path("/sys/fs/cgroup/cgroup.controllers").is_file():
        raise RuntimeError("The sandbox requires cgroup v2")
    image = command([DOCKER, "image", "inspect", "--format", "{{.Id}}", BASE_ENV["P3_RUNNER_IMAGE"]])
    if image.returncode or not re.fullmatch(r"sha256:[0-9a-f]{64}", image.stdout.strip()):
        raise RuntimeError("Build the pinned local sandbox image first")
    BASE_ENV["P3_RUNNER_IMAGE"] = image.stdout.strip()
    with tempfile.TemporaryDirectory(prefix="p3-check-") as stage:
        stage = pathlib.Path(stage)
        input_dir, outside = stage / "input", stage / "outside"
        input_dir.mkdir()
        outside.mkdir()
        (input_dir / "text.txt").write_text("隔离检查\n")
        (outside / "marker.txt").write_text("outside-only")
        (input_dir / "escape").symlink_to("/outside/marker.txt")
        result, stdout, stderr = sandbox(input_dir, PROBE, outside=outside)
        if result != 0 or stdout.strip() != "isolation-ok":
            raise RuntimeError(f"Isolation probe failed ({result}): {(stderr or stdout)[-1200:]}")
        if (input_dir / "text.txt").read_text() != "隔离检查\n" or (outside / "marker.txt").read_text() != "outside-only":
            raise RuntimeError("Isolation probe changed read-only data")

        result, stdout, stderr = sandbox(input_dir, SCRIPT)
        if result != 0 or "Text summary" not in script_artifacts(stdout)[0]["content"]:
            raise RuntimeError("Sandbox artifact publication failed: " + stderr[-800:])

        observed = {}

        def observe(name):
            for _ in range(20):
                top = command([DOCKER, "top", name, "-eo", "pid,comm"])
                names = {line.split()[-1] for line in top.stdout.splitlines()}
                if top.returncode == 0 and {"node", "sleep"} <= names:
                    observed["name"] = name
                    observed["pids"] = [line.split()[0] for line in top.stdout.splitlines()[1:]]
                    settings = command([DOCKER, "inspect", "--format", "{{.HostConfig.NetworkMode}} {{.State.Pid}}", name])
                    network, init_pid = settings.stdout.strip().split()
                    cgroup = (pathlib.Path("/proc") / init_pid / "cgroup").read_text().strip().split("::", 1)[1]
                    if network != "none" or not re.search(r"/docker[-/]", cgroup):
                        raise RuntimeError("Network or Docker cgroup isolation is absent")
                    observed["cgroup"] = pathlib.Path("/sys/fs/cgroup") / cgroup.lstrip("/")
                    return
                time.sleep(.15)
            raise RuntimeError("Timeout probe did not start both processes")

        result, stdout, stderr = sandbox(input_dir, PROBE, "timeout", outside=outside, observe=observe)
        if result == 0 or "child-started" not in stdout or "timeout" not in stderr:
            raise RuntimeError("Expected a systemd timeout and a started child: " + stderr[-800:])
        if command([DOCKER, "inspect", observed["name"]]).returncode == 0 or any(
            (pathlib.Path("/proc") / pid).exists() for pid in observed["pids"]
        ):
            raise RuntimeError("Processes survived the sandbox timeout")
        events = observed["cgroup"] / "cgroup.events"
        if events.exists() and "populated 0" not in events.read_text():
            raise RuntimeError("Container cgroup is populated after timeout")
    print("sandbox-ready input=read-only output=tmpfs outside=blocked network=none timeout=clean", flush=True)


def put(path, message):
    temporary = path.with_name("." + uuid.uuid4().hex)
    try:
        with temporary.open("x") as stream:
            json.dump(message, stream, separators=(",", ":"))
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def read(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 420000:
            raise ValueError("Invalid request file")
        return json.loads(stream.read(420001))


def script_artifacts(stdout):
    if len(stdout.encode()) > 2 * 1024 * 1024:
        raise ValueError("Script publication exceeds the output limit")
    files = json.loads(stdout)["artifacts"]
    if not isinstance(files, list) or not 1 <= len(files) <= 8:
        raise ValueError("Invalid script publication")
    for file in files:
        if not (isinstance(file["name"], str) and len(file["name"]) <= 120
                and isinstance(file["content"], str) and 0 < len(file["content"].encode()) <= 256 * 1024):
            raise ValueError("Invalid script artifact")
    if sum(len(file["content"].encode()) for file in files) > 256 * 1024:
        raise ValueError("Script artifacts exceed the output limit")
    return files


def handle(request, response):
    answer = {"status": "failed"}
    try:
        data = read(request)
        text = data["text"]
        if data["protocol"] != PROTOCOL or data["script"] != "text-summary" or not isinstance(text, str) or len(
            text.encode()
        ) > 65536:
            return
        if not isinstance(data["expiresAt"], int) or not now() < data["expiresAt"] <= now() + 45000:
            return
        with tempfile.TemporaryDirectory(prefix="p3-run-") as stage:
            input_dir = pathlib.Path(stage)
            (input_dir / "text.txt").write_text(text, encoding="utf-8", newline="")
            result, stdout, stderr = sandbox(input_dir, SCRIPT)
            if 0 <= result <= 255:
                answer["exitCode"] = result
            if result == 0:
                answer.update(status="ok", artifacts=script_artifacts(stdout))
            elif "Finished with result: timeout" in stderr:
                answer["status"] = "timeout"
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        pass
    finally:
        if request.exists():
            put(response, answer)


def expired(path, max_age=90000):
    try:
        return now() - path.stat().st_mtime * 1000 > max_age
    except FileNotFoundError:
        return False


def serve_locked(spool):
    for name in ("requests", "responses"):
        (spool / name).mkdir(mode=0o700, exist_ok=True)
    ready = spool / "ready.json"
    ready.unlink(missing_ok=True)
    verify()
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as worker:
        job = None
        try:
            while True:
                put(ready, {"protocol": PROTOCOL, "at": now()})
                if job is None or job.done():
                    if job is not None:
                        job.result()
                    job = None
                    for response in (spool / "responses").iterdir():
                        if TOKEN.fullmatch(response.name) and expired(response):
                            response.unlink(missing_ok=True)
                    for request in sorted((spool / "requests").iterdir()):
                        if not TOKEN.fullmatch(request.name):
                            continue
                        response = spool / "responses" / request.name
                        if response.exists():
                            continue
                        if expired(request):
                            request.unlink(missing_ok=True)
                            continue
                        job = worker.submit(handle, request, response)
                        break
                time.sleep(.35)
        finally:
            ready.unlink(missing_ok=True)


def serve(spool):
    def shutdown(_signum, _frame):
        raise SystemExit()

    signal.signal(signal.SIGTERM, shutdown)
    with open(spool / "supervisor.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        serve_locked(spool)


def benchmark(count):
    timings = {"bubblewrap": [], "docker": []}
    failures = dict.fromkeys(timings, 0)
    with tempfile.TemporaryDirectory(prefix="p3-bench-") as stage:
        input_dir = pathlib.Path(stage)
        (input_dir / "text.txt").write_text("你好 Agent工作台\n")
        for _ in range(count):
            for name in timings:
                started = time.monotonic()
                result, output, _ = sandbox(input_dir, SCRIPT, baseline=name == "docker")
                if result or "Text summary" not in output:
                    failures[name] += 1
                else:
                    timings[name].append(round((time.monotonic() - started) * 1000))
    for name, samples in timings.items():
        samples.sort()
        percentiles = [samples[math.ceil(len(samples) * p) - 1] if samples else None for p in (.5, .95)]
        print(json.dumps({"mode": name, "runs": count, "p50_ms": percentiles[0], "p95_ms": percentiles[1],
                          "failures": failures[name]}))
    if any(failures.values()):
        raise SystemExit(1)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--verify", action="store_true")
    modes.add_argument("--serve", type=pathlib.Path)
    modes.add_argument("--benchmark", type=int, choices=range(1, 51), metavar="1..50")
    options = parser.parse_args()
    if options.verify:
        verify()
    elif options.serve:
        serve(options.serve.resolve(strict=True))
    else:
        verify()
        benchmark(options.benchmark)
