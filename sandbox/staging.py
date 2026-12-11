"""Bounded output filesystems for individual chat runs."""

import os
import pathlib
import re
import stat
import subprocess
import threading
import time

ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CAPACITY = 4 * 1024 * 1024
INODES = 64
TENANT_IMAGES = 3


def checked_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    entry = path.lstat()
    if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise ValueError("Expected a private staging directory")


def run_command(*args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=12, check=False)
    if result.returncode:
        raise RuntimeError(f"{args[0]}: {result.stderr.strip()[:300]}")


class Staging:
    def __init__(self, root):
        self.root = pathlib.Path(root)
        checked_directory(self.root)
        self.lock = threading.Lock()

    def locations(self, tenant, workspace, run):
        if not all(isinstance(value, str) and ID.fullmatch(value) for value in (tenant, workspace, run)):
            raise ValueError("Invalid staging identity")
        home = self.root / tenant
        directory = home / workspace
        return home, directory, directory / run, directory / (run + ".ext2")

    def prepare(self, tenant, workspace, run):
        home, directory, target, image = self.locations(tenant, workspace, run)
        with self.lock:
            checked_directory(home)
            checked_directory(directory)
            if not target.is_mount():
                checked_directory(target)
            if not image.exists():
                if sum(1 for _ in home.glob("*/*.ext2")) >= TENANT_IMAGES:
                    raise RuntimeError("Tenant staging capacity exhausted")
                with image.open("xb") as stream:
                    stream.truncate(CAPACITY)
                try:
                    run_command("mke2fs", "-q", "-t", "ext2", "-F", "-m", "0", "-N", str(INODES),
                                "-E", f"root_owner={os.getuid()}:{os.getgid()}", str(image))
                except (OSError, RuntimeError, subprocess.SubprocessError):
                    image.unlink(missing_ok=True)
                    raise
            if not target.is_mount():
                run_command("fuse2fs", "-o", "rw,allow_other,default_permissions,nodev,nosuid,noexec",
                            str(image), str(target))
            if target.stat().st_uid != os.getuid():
                raise RuntimeError("Unexpected output filesystem owner")
            limits = os.statvfs(target)
            if not target.is_mount() or limits.f_blocks * limits.f_frsize > CAPACITY or limits.f_files > INODES:
                raise RuntimeError("Could not verify output filesystem limits")
            return target

    def discard(self, tenant, workspace, run):
        _, directory, target, image = self.locations(tenant, workspace, run)
        with self.lock:
            if target.is_mount():
                run_command("fusermount3", "-u", str(target))
            if target.exists():
                target.rmdir()
            image.unlink(missing_ok=True)
            if directory.exists() and not any(directory.iterdir()):
                directory.rmdir()

    def expired(self):
        cutoff = time.time() - 24 * 60 * 60
        for image in self.root.glob("*/*/*.ext2"):
            try:
                expired = image.stat().st_mtime < cutoff
            except FileNotFoundError:
                continue
            if expired:
                yield image.parent.parent.name, image.parent.name, image.stem
