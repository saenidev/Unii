#!/usr/bin/env python3
"""Consistent Unii snapshots in an existing encrypted Restic repository.
Use RESTIC_REPOSITORY and RESTIC_PASSWORD_FILE. No model calls, host restart,
secret output, deletion of existing snapshots, or restore into a live account.
"""
import argparse
from contextlib import closing
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import struct
import subprocess
import tarfile
import tempfile
import time


def inventory(home):
    root = home / "users"
    if not root.is_dir() or root.is_symlink():
        raise ValueError("No regular account directory")
    files = {}
    for file in [home / "migration.json", *root.rglob("*")]:
        if file.is_symlink():
            raise ValueError("Unexpected link inside account data")
        if not file.is_file() or file.name.endswith(".new") or "up" in file.relative_to(home).parts:
            continue
        st = file.stat()
        files[str(file.relative_to(home))] = (st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    return files


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def database(path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)


def verify_data(root):
    with closing(database(root / "cloud.db")) as db:
        if db.execute("pragma quick_check").fetchone() != ("ok",):
            raise ValueError("Invalid SQLite snapshot")
        accounts = {str(row[0]) for row in db.execute("select id from users")}
    counts = {}
    for folder in (root / "users").iterdir():
        if folder.name not in accounts or not folder.is_dir():
            raise ValueError("Unexpected account directory")
        for name in ("view.json", "memory-rules.json", "recovery.json"):
            if (folder / name).exists():
                json.loads((folder / name).read_bytes())
        for stream in ("main", "tree"):
            day = None
            data = None
            count = 0
            last = {}
            try:
                with (folder / (stream + ".index")).open("rb") as index:
                    for slot, buf in enumerate(iter(lambda: index.read(16), b"")):
                        pos, stamp, size = struct.unpack("<dII", buf)
                        if not stamp and stream == "tree":
                            continue
                        if not stamp or not size or not pos.is_integer() or pos < 0:
                            raise ValueError("Invalid memory index")
                        if day != stamp:
                            if data:
                                data.close()
                            day = stamp
                            date = dt.date(1970, 1, 1) + dt.timedelta(days=stamp)
                            data = (folder / stream / (str(date) + ".jsonl")).open("rb")
                        data.seek(int(pos))
                        last = json.loads(data.read(size))
                        expected = last["i"] if stream == "main" else (2 * last["i"] + 1) * (2 ** last["l"]) - 1
                        if expected != slot or not isinstance(last["text"], str):
                            raise ValueError("Mismatched log and index")
                        count += 1
                if stream == "main" and last.get("more"):
                    raise ValueError("Incomplete message or import")
            finally:
                if data:
                    data.close()
            counts[folder.name + "/" + stream] = count
    if not counts:
        raise ValueError("No account logs to protect")
    return counts


def snapshot(home, target):
    # The writer is append-only. Check both file identity/version and the
    # SQLite change counter around the copy. Never publish a mixed snapshot.
    with closing(database(home / "cloud.db")) as src:
        def version():
            return src.execute("pragma data_version").fetchone(), (home / "cloud.db").stat().st_ino
        for attempt in range(5):
            target.mkdir(mode=0o700)
            try:
                start = version()
                files = inventory(home)
                with closing(sqlite3.connect(target / "cloud.db")) as db:
                    src.backup(db)
                for name in files:
                    out = target / name
                    out.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    shutil.copyfile(home / name, out, follow_symlinks=False)
                    if not out.is_file() or out.is_symlink():
                        raise ValueError("Unexpected file in snapshot")
                if start != version() or inventory(home) != files or start != version():
                    raise ValueError("Account changed during snapshot")
                counts = verify_data(target)
                manifest = {name: digest(target / name) for name in ["cloud.db", *files]}
                (target / "manifest.json").write_text(json.dumps({"format": 1, "files": manifest, "counts": counts}))
                return counts
            except (ValueError, FileNotFoundError, struct.error):
                if attempt == 4:
                    raise
                shutil.rmtree(target)
                time.sleep(0.25 * (attempt + 1))


def check(root):
    receipt = json.loads((root / "manifest.json").read_bytes())
    if receipt["format"] != 1:
        raise ValueError("Unsupported format")
    actual = {"cloud.db": digest(root / "cloud.db"), **{p: digest(root / p) for p in inventory(root)}}
    if receipt["files"] != actual or receipt["counts"] != verify_data(root):
        raise ValueError("Backup integrity check failed")
    return receipt["counts"]


def run(args):
    os.umask(0o077)
    if not os.environ.get("RESTIC_REPOSITORY") or not os.environ.get("RESTIC_PASSWORD_FILE"):
        raise ValueError("Configure the Restic repository and password file")
    dest = args.destination.resolve() if args.destination else None
    if (args.command == "restore") != bool(dest) or (dest and (dest.exists() or not dest.parent.is_dir())):
        raise ValueError("Restore requires a new directory with an existing parent")
    with tempfile.TemporaryDirectory(prefix="unii-snapshot-", dir=dest.parent if dest else None) as tmp:
        base = Path(tmp)
        pack = base / "unii.tar"
        if args.command == "backup":
            root = base / "snapshot"
            snapshot(args.home.resolve(), root)
            with tarfile.open(pack, "w") as tar:
                for file in sorted(root.rglob("*")):
                    if file.is_file():
                        tar.add(file, arcname=str(file.relative_to(root)), recursive=False)
            expected = digest(pack)
            with pack.open("rb") as raw:
                result = subprocess.run(["restic", "backup", "--tag", "unii", "--stdin", "--stdin-filename", "unii.tar", "--json"],
                                        stdin=raw, stdout=subprocess.PIPE, check=True, text=True)
            snap = next(m["snapshot_id"] for m in map(json.loads, result.stdout.splitlines()) if m["message_type"] == "summary")
        else:
            snap = args.id
        if snap != "latest" and (not 8 <= len(snap) <= 64 or any(c not in "0123456789abcdef" for c in snap)):
            raise ValueError("Invalid snapshot ID")
        with pack.open("wb") as raw:
            subprocess.run(["restic", "--no-lock", "dump", "--tag", "unii", snap, "/unii.tar"], stdout=raw, check=True)
        if args.command == "backup" and digest(pack) != expected:
            raise ValueError("Restored archive differs from source")
        restored = base / "restored"
        restored.mkdir(mode=0o700)
        with tarfile.open(pack, "r") as tar:
            for member in tar:
                name = Path(member.name)
                if not member.isfile() or name.is_absolute() or ".." in name.parts or not name.parts:
                    raise ValueError("Invalid backup member")
                file = restored / name
                file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                with tar.extractfile(member) as src, file.open("xb") as out:
                    shutil.copyfileobj(src, out)
        counts = check(restored)
        if dest:
            if dest.exists():
                raise ValueError("Destination appeared during verification")
            restored.rename(dest)
        print(json.dumps({"snapshot": snap, "verified": True, "counts": counts}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("backup", "verify", "restore"))
    parser.add_argument("--home", type=Path, default=Path.home() / ".unii")
    parser.add_argument("--id", default="latest")
    parser.add_argument("--destination", type=Path)
    run(parser.parse_args())
