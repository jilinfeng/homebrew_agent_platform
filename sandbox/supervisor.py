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
import select
import shutil
import shlex
import signal
import stat
import subprocess
import tempfile
import time
import uuid
from staging import Staging, ID

ROOT = pathlib.Path(__file__).resolve().parent
DOCKER = shutil.which("docker")
PROTOCOL = 2
SCRIPT = "/opt/workbench/text-summary.mjs"
PROBE = "/opt/workbench/verify.mjs"
CHAT = "/opt/workbench/chat.mjs"
TOKEN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json")
CHAT_TOKEN = re.compile(r"([0-9a-f]{32})\.([0-9a-f]{32})\.json")
CHAT_PROTOCOL = 2
CHAT_MAX = 2 * 1024 * 1024
BASE_ENV = {key: os.environ[key] for key in ("PATH", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if key in os.environ}
BASE_ENV["P3_RUNNER_IMAGE"] = os.environ.get("P3_RUNNER_IMAGE", "agent-workbench-sandbox:p3")
BASE_ENV["P3_SECCOMP"] = str(ROOT / "seccomp-x86_64.json")


def now():
    return time.time_ns() // 1_000_000


def command(args, timeout=5):
    return subprocess.run(args, env=BASE_ENV, capture_output=True, text=True, timeout=timeout, check=False)


def launch_args(token, input_dir, file, args, runtime, baseline=False, outside="/dev/null", output=None, work=None):
    unit = token + ".service"
    compose = [DOCKER, "compose", "-p", token, "-f", str(ROOT / "compose.yaml")]
    env = {**BASE_ENV, "P3_RUN_INPUT": str(input_dir), "P3_RUN_OUTSIDE": str(outside)}
    if output:
        env["P5_RUN_OUTPUT"] = str(output)
        if work:
            env["P5_RUN_WORK"] = str(work)
        # Private subdirectories on the run's size- and inode-limited filesystem
        # survive releasing a container while its owner reviews a tool call.
        for subdir in ("files", "tmp", "output"):
            (output / subdir).mkdir(mode=0o700, exist_ok=True)
        sandbox_args = ["--bind", "/run-work" if work else "/run-output/files", "/work",
                        "--bind", "/run-output/tmp", "/tmp"]
        sandbox_args += ["--bind", "/run-output/output", "/output", "--", "/usr/local/bin/node", file]
        service = "chat"
    else:
        sandbox_args = [file] if baseline else ["--", "/usr/local/bin/node", file]
        service = "baseline" if baseline else "sandbox"
    cleanup = shlex.quote(f"exec {shlex.quote(DOCKER)} rm --force {token} >/dev/null")
    launch = [
        "systemd-run", "--user", "--wait", "--pipe", "--collect", f"--unit={unit}",
        f"--property=RuntimeMaxSec={runtime}s", "--property=TimeoutStopSec=3s",
        "--property=KillMode=control-group", f"--property=ExecStopPost=-/bin/sh -c {cleanup}",
        *[f"--setenv={key}={value}" for key, value in env.items() if key.startswith(("P3_", "P5_"))],
        *compose, "run", "--no-deps", "-T", "--name", token, service, *sandbox_args, *args,
    ]
    return launch


def sandbox(input_dir, file, *args, baseline=False, outside="/dev/null", observe=None):
    token = "p3-sandbox-" + uuid.uuid4().hex
    unit = token + ".service"
    runtime = 5 if args == ("timeout",) else 12
    launch = launch_args(token, input_dir, file, args, runtime, baseline, outside)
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


def read(path, limit=420000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError("Invalid request file")
        return json.loads(stream.read(limit + 1))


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


def chat_name(run):
    return "p5-chat-" + run


def stop_chat(run, session):
    name = chat_name(run)
    command(["systemctl", "--user", "stop", name + ".service"], timeout=8)
    command([DOCKER, "rm", "--force", name], timeout=8)
    remaining = command([DOCKER, "ps", "-aq", "--filter", "name=^/" + name + "$"], timeout=5)
    if remaining.returncode or remaining.stdout.strip():
        raise RuntimeError("Could not confirm sandbox removal")
    if session:
        process, directory = session
        if process.poll() is None:
            process.kill()
        process.wait(timeout=2)
        process.stdin.close()
        process.stdout.close()
        directory.cleanup()


def chat_reply(process, request, seconds):
    deadline = time.monotonic() + seconds
    received = bytearray()
    while time.monotonic() < deadline and request.exists():
        if not select.select([process.stdout], [], [], .15)[0]:
            continue
        block = os.read(process.stdout.fileno(), 65536)
        if not block:
            break
        received.extend(block)
        if len(received) > CHAT_MAX:
            break
        if received.endswith(b"\n"):
            result = json.loads(received)
            if isinstance(result, dict):
                return result
            break
    raise RuntimeError("Sandbox exchange did not complete")


def work_location(payload):
    project = payload.get("project")
    if project is None:
        return None
    root = os.environ.get("P5_WORKSPACE_HOST_ROOT")
    if not root or not pathlib.Path(root).is_absolute():
        raise ValueError("Expected a host workspace volume")
    tenant, workspace, session = (payload.get(key) for key in ("tenant", "workspace", "session"))
    if not all(isinstance(value, str) and ID.fullmatch(value) for value in (tenant, workspace, project, session)):
        raise ValueError("Invalid sandbox project identity")
    directory = pathlib.Path(root) / "projects" / tenant / workspace / project
    if payload.get("git") is True:
        return directory / "worktrees" / session / "files"
    return directory / "files"


def handle_chat(run, request, response, sessions, closed, staging):
    answer = {"status": "unavailable"}
    operation = "request"
    try:
        try:
            data = read(request, CHAT_MAX)
        except FileNotFoundError:
            return
        if data["protocol"] != CHAT_PROTOCOL or not now() < data["expiresAt"] <= now() + 30000:
            return
        operation = data["operation"]
        run_id = str(uuid.UUID(hex=run))
        if operation == "cleanup":
            payload = data["payload"]
            if run in sessions:
                return
            stop_chat(run, None)
            staging.discard(payload["tenant"], payload["workspace"], run_id)
            answer = {"status": "cleaned"}
            return
        if operation == "close":
            closed[run] = now()
            stop_chat(run, sessions.get(run))
            sessions.pop(run, None)
            answer = {"status": "closed"}
            return
        if operation == "resume":
            closed.pop(run, None)
        if run in closed:
            return
        if operation in ("start", "resume"):
            if run not in sessions:
                payload = data["payload"]
                output = staging.prepare(payload["tenant"], payload["workspace"], run_id)
                work = work_location(payload)
                directory = tempfile.TemporaryDirectory(prefix="p5-chat-input-")
                try:
                    launch = launch_args(chat_name(run), directory.name, CHAT, (), 190, output=output, work=work)
                    process = subprocess.Popen(launch, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                               stderr=subprocess.DEVNULL, env=BASE_ENV)
                except BaseException:
                    directory.cleanup()
                    raise
                sessions[run] = (process, directory)
                if chat_reply(process, request, 10) != {"status": "ready"}:
                    raise RuntimeError("Unexpected sandbox startup response")
            answer = {"status": "ready"}
            return
        if operation not in ("read", "write", "edit", "bash", "import", "export", "inspect", "fingerprint") or run not in sessions:
            return
        process, _ = sessions[run]
        payload = {**data["payload"], "operation": operation}
        process.stdin.write(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
        process.stdin.flush()
        answer = chat_reply(process, request, 11)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"chat-sandbox-error run={run} operation={operation}: {type(error).__name__}: {error}", flush=True)
        closed[run] = now()
        try:
            stop_chat(run, sessions.get(run))
            sessions.pop(run, None)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass
    finally:
        if request.exists():
            put(response, answer)


def dispatch_chat(spool, executor, jobs, sessions, closed, staging):
    for run, job in list(jobs.items()):
        if job.done():
            job.result()
            del jobs[run]
    for run, stamp in list(closed.items()):
        if now() - stamp > 240000 and run not in jobs and run not in sessions:
            del closed[run]
    for response in (spool / "chat-responses").iterdir():
        if CHAT_TOKEN.fullmatch(response.name) and expired(response):
            response.unlink(missing_ok=True)
    for request in sorted((spool / "chat-requests").iterdir()):
        if request.name.endswith(".tmp") and CHAT_TOKEN.fullmatch(request.name.removesuffix(".tmp")):
            if expired(request):
                request.unlink(missing_ok=True)
            continue
        token = CHAT_TOKEN.fullmatch(request.name)
        if not token:
            continue
        response = spool / "chat-responses" / request.name
        run = token[1]
        if run in jobs or response.exists():
            continue
        if expired(request):
            request.unlink(missing_ok=True)
        elif len(jobs) < 4:
            jobs[run] = executor.submit(handle_chat, run, request, response, sessions, closed, staging)
    for run, (process, _) in list(sessions.items()):
        if process.poll() is not None and run not in jobs and len(jobs) < 4:
            try:
                closed[run] = now()
                stop_chat(run, sessions.get(run))
                sessions.pop(run, None)
            except (OSError, RuntimeError, subprocess.SubprocessError):
                pass


def verify_chat(staging):
    run = uuid.uuid4().hex
    tenant, workspace, run_id = (str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.UUID(hex=run)))
    directory = tempfile.TemporaryDirectory(prefix="p5-chat-check-")
    process = None
    try:
        output = staging.prepare(tenant, workspace, run_id)
        launch = launch_args(chat_name(run), directory.name, CHAT, (), 35, output=output)
        request = pathlib.Path(directory.name)
        with tempfile.TemporaryFile() as diagnostics:
            process = subprocess.Popen(launch, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=diagnostics, env=BASE_ENV)
            try:
                if chat_reply(process, request, 10) != {"status": "ready"}:
                    raise RuntimeError("Unexpected startup response")
            except RuntimeError as error:
                diagnostics.seek(0)
                raise RuntimeError(f"Chat sandbox did not initialize: {diagnostics.read(1600).decode(errors='replace').strip()}") from error
        settings = command([DOCKER, "inspect", "--format",
                            "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}", chat_name(run)])
        if settings.returncode or settings.stdout.strip() != "none true":
            raise RuntimeError("Chat sandbox network isolation is absent")
        for op, expected in (
            ({"operation": "write", "name": "probe.txt", "content": "old"}, {"status": "ok"}),
            ({"operation": "edit", "name": "probe.txt", "oldText": "old", "newText": "new"}, {"status": "ok"}),
            ({"operation": "read", "name": "probe.txt"}, {"status": "ok", "content": "new"}),
            ({"operation": "inspect", "name": "probe.txt"}, {"status": "ok", "content": "new"}),
        ):
            process.stdin.write(json.dumps(op).encode() + b"\n")
            process.stdin.flush()
            if chat_reply(process, request, 8) != expected:
                raise RuntimeError("Chat sandbox could not process a probe")
        process.stdin.write(b'{"operation":"bash","command":"cat probe.txt && rm probe.txt"}\n')
        process.stdin.flush()
        result = chat_reply(process, request, 8)
        if result.get("exitCode") != 0 or result.get("stdout", {}).get("text") != "new":
            raise RuntimeError("Chat sandbox Bash probe failed")
    finally:
        if process:
            stop_chat(run, (process, directory))
        else:
            directory.cleanup()
        staging.discard(tenant, workspace, run_id)
    print("chat-sandbox-ready network=none root=read-only read=ok write=ok edit=ok bash=ok", flush=True)


def serve_locked(spool):
    for name in ("requests", "responses", "chat-requests", "chat-responses"):
        (spool / name).mkdir(mode=0o700, exist_ok=True)
    ready = spool / "ready.json"
    ready.unlink(missing_ok=True)
    verify()
    chat_ready = False
    staging = None
    try:
        root = pathlib.Path(os.environ.get("P5_ARTIFACT_STAGING_DIR", str(spool.parent / "sandbox-artifact-staging")))
        staging = Staging(root)
        verify_chat(staging)
        chat_ready = True
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"chat-sandbox-unavailable: {error}", flush=True)
    sessions, closed, jobs = {}, {}, {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as worker, \
         concurrent.futures.ThreadPoolExecutor(max_workers=4) as chat_worker:
        job = None
        heartbeat = 0
        sweep = 0
        try:
            while True:
                if now() >= heartbeat:
                    put(ready, {"protocol": PROTOCOL, "chatProtocol": CHAT_PROTOCOL if chat_ready else None, "at": now()})
                    heartbeat = now() + 350
                if staging:
                    dispatch_chat(spool, chat_worker, jobs, sessions, closed, staging)
                    if now() >= sweep:
                        for tenant, workspace, expired_run in staging.expired():
                            if not ID.fullmatch(expired_run):
                                continue
                            token = uuid.UUID(expired_run).hex
                            if token not in jobs and token not in sessions:
                                try:
                                    stop_chat(token, None)
                                    staging.discard(tenant, workspace, expired_run)
                                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
                                    pass
                        sweep = now() + 60000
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
                time.sleep(.08)
        finally:
            ready.unlink(missing_ok=True)
            chat_worker.shutdown(wait=True, cancel_futures=True)
            for run, session in list(sessions.items()):
                stop_chat(run, session)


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
