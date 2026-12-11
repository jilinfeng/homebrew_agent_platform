"""Promote sandbox project writes only after checking the workspace allowance."""

import contextlib
import ctypes
import hashlib
import os
import shutil
import stat

from staging import checked_directory, run_command

MiB = 1024 * 1024


class StorageFull(Exception):
    pass


def inspect_tree(path, max_bytes=None):
    digest = hashlib.sha256()
    total = 0
    entries = 0

    def visit(folder, depth):
        nonlocal total, entries
        digest.update(repr(os.lstat(folder).st_mode).encode())
        with os.scandir(folder) as children:
            for entry in sorted(children, key=lambda child: child.name):
                entries += 1
                if entries > 25000 or depth > 24:
                    raise ValueError("Project working directory exceeds the supported tree size")
                info = entry.stat(follow_symlinks=False)
                digest.update(repr((entry.name, info.st_mode, info.st_ino, info.st_ctime_ns, info.st_size)).encode())
                if stat.S_ISDIR(info.st_mode) and entry.name.lower() != ".git":
                    visit(entry.path, depth + 1)
                elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and entry.name.lower() != ".git":
                    total += info.st_size
                    if max_bytes is not None and total > max_bytes:
                        raise StorageFull
                    fd = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    with os.fdopen(fd, "rb") as stream:
                        digest.update(hashlib.file_digest(stream, "sha256").digest())
                else:
                    raise ValueError("Project working directory contains a linked or unsupported file")
        digest.update(b"\x00")

    visit(path, 0)
    return total, digest.digest()


def exchange_directories(target, replacement):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(-100, os.fsencode(target), -100, os.fsencode(replacement), 2):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


class ProjectStorage:
    def __init__(self, target, image, mount, promotion):
        self.target = target
        self.image = image
        self.mount = mount
        self.path = mount / "files"
        self.promotion = promotion
        self.before = None
        self.sandbox = None

    def prepare(self, limit):
        self.close()
        size, self.before = inspect_tree(self.target)
        checked_directory(self.mount)
        if limit is not None:
            # The application quota counts logical bytes. Leave space for filesystem
            # metadata and atomic overwrites without using the host filesystem unboundedly.
            capacity = max(size, limit) + max(8 * MiB, size // 10, limit // 20)
            with self.image.open("xb") as stream:
                stream.truncate(capacity)
            run_command("mke2fs", "-q", "-t", "ext2", "-F", "-m", "0", "-N", "25016",
                        "-E", f"root_owner={os.getuid()}:{os.getgid()}", str(self.image))
            run_command("fuse2fs", "-o", "rw,allow_other,default_permissions,nodev,nosuid,noexec",
                        str(self.image), str(self.mount))
            if not self.mount.is_mount() or self.mount.stat().st_uid != os.getuid():
                raise RuntimeError("Could not verify project scratch filesystem")
        shutil.copytree(self.target, self.path)
        self.sandbox = inspect_tree(self.path)[1]

    def promote(self, available, allowed):
        previous_size, previous = inspect_tree(self.target)
        if previous != self.before:
            return "workDirectoryChanged"
        try:
            _, modified = inspect_tree(self.path, None if available is None else previous_size + available)
        except StorageFull:
            return "resourceStorageFull"
        if modified == self.sandbox:
            return "ok"
        if not allowed():
            return "timeout"
        checked_directory(self.promotion.parent.parent)
        checked_directory(self.promotion.parent)
        try:
            shutil.copytree(self.path, self.promotion)
            if not allowed():
                return "timeout"
            exchange_directories(self.target, self.promotion)
        finally:
            with contextlib.suppress(FileNotFoundError):
                shutil.rmtree(self.promotion)
        self.before = inspect_tree(self.target)[1]
        self.sandbox = modified
        return "ok"

    def restore(self):
        os.chmod(self.path, 0o700)
        for entry in self.path.iterdir():
            if stat.S_ISDIR(entry.lstat().st_mode):
                shutil.rmtree(entry)
            else:
                entry.unlink()
        shutil.copytree(self.target, self.path, dirs_exist_ok=True)
        self.sandbox = inspect_tree(self.path)[1]

    def close(self):
        if self.mount.is_mount():
            run_command("fusermount3", "-u", str(self.mount))
        with contextlib.suppress(FileNotFoundError):
            shutil.rmtree(self.mount)
        self.image.unlink(missing_ok=True)
        if self.promotion:
            with contextlib.suppress(FileNotFoundError):
                shutil.rmtree(self.promotion)
