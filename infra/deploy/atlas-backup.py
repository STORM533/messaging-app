#!/usr/bin/env python3
"""Archive Atlas application data from the Mumbai deployment host."""

import argparse
import base64
import fcntl
import gzip
import hashlib
import json
import os
import re
import resource
import shutil
import signal
import stat
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit


REGION = "ap-south-1"
PROJECT = "messaging-app"
SLOTS = ("app", "app-2", "app-3")
DUMP_NAME = "messaging-atlas-backup-dump"
DUMP_IMAGE = "mongo:8.0.38-noble@sha256:52afee5c058069f3b4c1517eaf65a8326d9f58ce4ef4fd076043b8eab6905112"
DUMP_SECONDS = 45
MAX_BYTES = 1024**3
ROLLOUT_STATE = Path("/var/lib/messaging-rollout") / PROJECT
BACKUP_STATE = Path("/var/lib/messaging-backup")
CONTROL = Path("/etc/messaging-app/backup/control")
CREDENTIAL = CONTROL.parent / "atlas-tools.json"
APP_RUNTIME = CONTROL.parent.parent / "runtime.env"
STAGING = BACKUP_STATE / "archive.gz"
PAUSE = CONTROL / "pause"
STATUS_PROBE = """
const response = await fetch('http://127.0.0.1:3000/internal/backup-status', {
  signal: AbortSignal.timeout(2000)
});
if (!response.ok) process.exit(1);
console.log(JSON.stringify(await response.json()));
"""


def capture(*args, timeout=10):
    return subprocess.run(
        args, check=True, text=True, capture_output=True, timeout=timeout
    ).stdout.strip()


@contextmanager
def exclusive(path, wait_seconds=0):
    until = time.monotonic() + wait_seconds
    with path.open("a") as lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= until:
                    raise RuntimeError(f"Another operation holds {path.name}") from None
                time.sleep(1)
        yield


def containers(slot):
    return capture(
        "docker", "ps", "--quiet", "--no-trunc",
        "--filter", f"label=com.docker.compose.project={PROJECT}",
        "--filter", f"label=com.docker.compose.service={slot}",
    ).splitlines()


def verified_slots():
    journal = json.loads((ROLLOUT_STATE / "releases.json").read_text())
    if journal["project"] != PROJECT or journal["pending"] or not journal["current"]:
        raise RuntimeError("No settled production release")
    image = journal["current"]["API_IMAGE"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}", image):
        raise RuntimeError("No immutable API release in the rollout journal")
    verified = []
    for slot in SLOTS:
        ids = containers(slot)
        if len(ids) != 1 or capture(
            "docker", "inspect", "--format", "{{.Config.Image}}", *ids,
        ) != image:
            raise RuntimeError(f"Expected one running verified API container for {slot}")
        verified.append(ids[0])
    return verified


def status(container):
    return json.loads(capture(
        "docker", "exec", container, "node", "--input-type=module",
        "-e", STATUS_PROBE, timeout=4,
    ))


def wait_for_pause(slots, generation):
    until = time.monotonic() + 10
    while True:
        if all(status(slot) == {"generation": generation, "activeWrites": 0} for slot in slots):
            return
        if time.monotonic() >= until:
            raise RuntimeError("Not all API replicas settled their writes")
        time.sleep(0.25)


def publish_pause(generation):
    temporary = CONTROL / "pause.new"
    with temporary.open("x") as stream:
        stream.write(generation + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.chmod(0o644)
    temporary.replace(PAUSE)


def stop_dump():
    ids = capture("docker", "ps", "-aq", "--filter", f"name=^/{DUMP_NAME}$")
    if ids:
        # A --rm container can finish itself between these two commands.
        subprocess.run(
            ["docker", "rm", "-f", DUMP_NAME], capture_output=True, timeout=10,
        )
        if capture("docker", "ps", "-aq", "--filter", f"name=^/{DUMP_NAME}$"):
            raise RuntimeError("Backup container is still present")


def clear_pause():
    stop_dump()
    PAUSE.unlink(missing_ok=True)
    (CONTROL / "pause.new").unlink(missing_ok=True)


def cap_archive_size():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES, MAX_BYTES))


def preflight():
    bucket = os.environ["BACKUP_BUCKET"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket):
        raise RuntimeError("Invalid backup bucket")
    credential = CREDENTIAL.lstat()
    if (not stat.S_ISREG(credential.st_mode) or credential.st_uid != 0
            or credential.st_mode & 0o077):
        raise RuntimeError("Atlas tools configuration must be a root-owned private file")
    uri = urlsplit(json.loads(CREDENTIAL.read_text())["uri"])
    lines = APP_RUNTIME.read_text().splitlines()
    runtime_line, = (line for line in lines if line.startswith("MONGODB_URI="))
    app_uri = urlsplit(runtime_line.partition("=")[2].strip("'"))
    database = uri.path.removeprefix("/")
    if (uri.scheme != "mongodb+srv" or not uri.hostname
            or not uri.hostname.endswith(".mongodb.net")
            or uri.hostname != app_uri.hostname or uri.path != app_uri.path
            or not uri.username or not app_uri.username
            or unquote(uri.username) == unquote(app_uri.username)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,63}", database)
            or database.lower() in {"admin", "config", "local"}):
        raise RuntimeError("Backup user must be separate and use the live Atlas database")
    if shutil.disk_usage(BACKUP_STATE).free < 2 * MAX_BYTES:
        raise RuntimeError("Insufficient private scratch space for Atlas backup")
    capture("docker", "image", "inspect", "--format", "{{.Id}}", DUMP_IMAGE, timeout=5)
    return bucket, database


def archive(slots, database):
    if any(status(slot).get("generation") is not None for slot in slots):
        raise RuntimeError("API replicas are already paused")
    generation = uuid.uuid4().hex
    try:
        publish_pause(generation)
        wait_for_pause(slots, generation)
        with STAGING.open("xb") as stream:
            command = [
                "docker", "run", "--rm", "--pull", "never", "--name", DUMP_NAME,
                "--network", "bridge", "--read-only", "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges:true", "--pids-limit", "96",
                "--memory", "256m", "--cpus", "0.75",
                "--mount", f"type=bind,src={CREDENTIAL},dst=/run/atlas-tools.json,readonly",
                "--entrypoint", "mongodump", DUMP_IMAGE,
                "--config=/run/atlas-tools.json", f"--db={database}",
                "--excludeCollection=sessions", "--numParallelCollections=1", "--archive", "--gzip",
            ]
            subprocess.run(
                command, check=True, stdout=stream, stderr=subprocess.DEVNULL,
                timeout=DUMP_SECONDS, preexec_fn=cap_archive_size,
            )
        if verified_slots() != slots:
            raise RuntimeError("API replicas changed during the archive")
        wait_for_pause(slots, generation)
    finally:
        clear_pause()


def checksum():
    if not 0 < STAGING.stat().st_size <= MAX_BYTES:
        raise RuntimeError("Backup archive was empty or exceeds its size limit")
    digest = hashlib.sha256()
    with STAGING.open("rb") as stream:
        for block in iter(lambda: stream.read(1024**2), b""):
            digest.update(block)
    with gzip.open(STAGING, "rb") as stream:
        for _ in iter(lambda: stream.read(1024**2), b""):
            pass
    return base64.b64encode(digest.digest()).decode("ascii")


def upload(bucket, key):
    sha = checksum()
    result = capture(
        "aws", "s3api", "put-object", "--region", REGION,
        "--bucket", bucket, "--key", key, "--body", str(STAGING),
        "--if-none-match", "*", "--server-side-encryption", "AES256",
        "--checksum-algorithm", "SHA256", "--checksum-sha256", sha,
        "--query", "ChecksumSHA256", "--output", "text",
        "--no-cli-pager", timeout=150,
    )
    if result != sha:
        raise RuntimeError("S3 did not return the verified archive checksum")
    print(f"Stored verified Atlas backup {key} ({STAGING.stat().st_size} bytes)", flush=True)


def backup():
    key = f"atlas/{datetime.now(timezone.utc).date()}.archive.gz"
    with exclusive(ROLLOUT_STATE / "rollout.lock"):
        bucket, database = preflight()
        if os.path.lexists(PAUSE):
            raise RuntimeError("Recover the previous Atlas backup pause first")
        archive(verified_slots(), database)
    upload(bucket, key)


def recover():
    with exclusive(ROLLOUT_STATE / "rollout.lock", wait_seconds=30):
        clear_pause()
        STAGING.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "recover"))
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise RuntimeError("The Atlas backup must run as root")
    os.umask(0o077)
    wait = 20 if args.action == "recover" else 0
    with exclusive(BACKUP_STATE / "backup.lock", wait_seconds=wait):
        if args.action == "recover":
            recover()
        else:
            try:
                backup()
            finally:
                STAGING.unlink(missing_ok=True)


if __name__ == "__main__":
    def interrupted(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    try:
        main()
    except (KeyboardInterrupt, KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        # Command errors may hold service output. Print only the exception class.
        detail = str(error) if type(error) is RuntimeError else type(error).__name__
        sys.exit(f"Atlas backup failed: {detail}")
