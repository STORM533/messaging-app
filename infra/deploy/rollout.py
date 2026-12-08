#!/usr/bin/env python3
"""Roll out immutable API and Nginx images on a single Compose host."""

import argparse
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SLOTS = ("app", "app-2", "app-3")
BACKUP_CONTROL = Path("/etc/messaging-app/backup/control")
PIN = re.compile(r"[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}")


def release(api, nginx):
    if not all(isinstance(ref, str) and PIN.fullmatch(ref) for ref in (api, nginx)):
        raise ValueError("Both image references must include a repository and sha256 digest")
    return {"API_IMAGE": api, "NGINX_IMAGE": nginx}


def run(args, *, env=None, quiet=False, check=True, data=None, timeout=240):
    return subprocess.run(
        args,
        env=env,
        input=data,
        text=True,
        timeout=timeout,
        check=check,
        stdout=subprocess.PIPE if quiet else None,
        stderr=subprocess.DEVNULL if quiet else None,
    )


def save(path, state):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        json.dump(state, stream)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


class Host:
    def __init__(self, project):
        self.compose = ["docker", "compose", "--project-directory", str(ROOT), "-p", project]
        if env_file := os.environ.get("ROLLOUT_ENV_FILE"):
            self.compose.extend(["--env-file", env_file])
        self.compose.extend(["-f", str(ROOT / "compose.yaml")])
        self.compose.extend(["-f", str(HERE / "compose.production.yaml")])
        if os.environ.get("ROLLOUT_ATLAS") == "true":
            self.compose.extend(["-f", str(HERE / "compose.atlas.yaml")])
            if control := backup_control():
                os.environ["ROLLOUT_BACKUP_CONTROL_DIR"] = str(control)
                self.compose.extend(["-f", str(HERE / "compose.backup.yaml")])
        if tls_directory := os.environ.get("ROLLOUT_TLS_DIRECTORY"):
            if not Path(tls_directory).is_absolute():
                raise ValueError("ROLLOUT_TLS_DIRECTORY must be an absolute path")
            for filename in ("fullchain.pem", "privkey.pem"):
                if not (Path(tls_directory) / filename).is_file():
                    raise ValueError(f"Missing TLS file: {filename}")
            self.compose.extend(["-f", str(HERE / "compose.tls.yaml")])
        self.probe = (HERE / "probe.mjs").read_text()
        self.wait = int(os.environ.get("ROLLOUT_CHECK_SECONDS", "60"))
        if self.wait < 1:
            raise ValueError("ROLLOUT_CHECK_SECONDS must be positive")

    def prepare(self, images):
        run(self.compose + ["config", "--quiet"], env=os.environ | images)
        for ref in images.values():
            inspect = ["docker", "image", "inspect", "--format", "{{.Id}}", ref]
            if run(inspect, quiet=True, check=False).returncode:
                run(["docker", "pull", ref])

    def containers(self, images, *services):
        command = self.compose + ["ps", "--all", "--quiet", *services]
        result = run(command, env=os.environ | images, quiet=True)
        return result.stdout.splitlines()

    def check(self, env, slot, mode):
        print(f"Checking {mode} via {slot}", flush=True)
        deadline = time.monotonic() + self.wait
        while True:
            command = self.compose + ["exec", "-T", slot, "node", "--input-type=module", "-", mode]
            result = run(command, env=env, quiet=True, check=False, data=self.probe, timeout=12)
            if result.returncode == 0:
                return
            if time.monotonic() >= deadline:
                raise RuntimeError(f"{slot}: {mode} check failed")
            time.sleep(1)

    def apply(self, images, *, edge_first):
        env = os.environ | images

        def up(service):
            command = ["up", "-d", "--no-deps", "--no-build", "--pull", "never", service]
            run(self.compose + command, env=env)

        for index, slot in enumerate(SLOTS):
            up(slot)
            self.check(env, slot, "ready")
            if index == 0 and edge_first:
                up("nginx")
            self.check(env, slot, "socket")
        if not edge_first:
            up("nginx")
            self.check(env, SLOTS[0], "socket")


def backup_control():
    if os.environ.get("ROLLOUT_ATLAS") != "true":
        return None
    if explicit := os.environ.get("ROLLOUT_BACKUP_CONTROL_DIR"):
        control = Path(explicit)
        if not control.is_absolute() or not control.is_dir():
            raise ValueError("Backup control must be an existing absolute directory")
        return control
    return BACKUP_CONTROL if BACKUP_CONTROL.is_dir() else None


def operate(args, project, path):
    if (control := backup_control()) and os.path.lexists(control / "pause"):
        raise RuntimeError("Resolve the Atlas backup write pause before rolling out")
    host = Host(project)
    if path.exists():
        state = json.loads(path.read_text())
    else:
        state = {"project": project, "current": None, "previous": None, "pending": None}
    if state["project"] != project:
        raise ValueError("State directory belongs to a different Compose project")
    for pair in (state["current"], state["previous"], state["pending"]):
        if pair is not None:
            release(pair["API_IMAGE"], pair["NGINX_IMAGE"])
    current = state["current"]
    if state["pending"] and current:
        print("Restoring interrupted release to the last verified images", flush=True)
        host.prepare(current)
        host.apply(current, edge_first=True)
        state["pending"] = None
        save(path, state)
    if args.command == "rollback":
        target = state["previous"]
        if not target:
            raise ValueError("No previously verified predecessor is recorded")
    else:
        target = release(args.api, args.nginx)

    if not current and not state["pending"] and host.containers(target, *SLOTS, "nginx"):
        raise ValueError("Unmanaged stateless containers exist; recover their verified state before rollout")
    host.prepare(target)
    if current and current != target:
        host.prepare(current)  # Retain local rollback images before replacing any slot.
    state["pending"] = target
    save(path, state)
    try:
        host.apply(target, edge_first=not current)
    except (Exception, KeyboardInterrupt):
        if current:
            print("Release failed; restoring last verified images", file=sys.stderr, flush=True)
            host.apply(current, edge_first=True)
            state["pending"] = None
            save(path, state)
        raise
    if current != target:
        state.update(previous=current, current=target)
    state["pending"] = None
    save(path, state)
    print("All three replicas and the proxy passed their checks", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    deploy = commands.add_parser("deploy")
    deploy.add_argument("api")
    deploy.add_argument("nginx")
    commands.add_parser("rollback")
    args = parser.parse_args()
    project = os.environ.get("COMPOSE_PROJECT_NAME", "messaging-app")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", project):
        raise ValueError("Invalid Compose project name")
    os.umask(0o077)
    directory = Path(os.environ.get("ROLLOUT_STATE_DIR", f"/var/lib/messaging-rollout/{project}"))
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "rollout.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Another rollout holds the project lock") from None
        operate(args, project, directory / "releases.json")


if __name__ == "__main__":
    def interrupted(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    try:
        main()
    except (ValueError, KeyError, RuntimeError, OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        sys.exit(f"Rollout failed: {error}")
