#!/usr/bin/env python3
"""POSIX probes for interrupted builds, shared-cache writers and incremental GC."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compiler", type=Path, required=True)
    args = parser.parse_args()
    compiler = args.compiler.resolve()
    repository = Path(__file__).resolve().parent.parent
    with tempfile.TemporaryDirectory(prefix="encore-cache-lifecycle-") as directory:
        root = Path(directory)
        project = root / "project"
        (project / "src").mkdir(parents=True)
        (project / "encore.toml").write_text('[project]\nname="lifecycle_probe"\nversion="0.0.0"\ndependencies=[]\n')
        (project / "src/main.enq").write_text(''.join(f'fn helper_{i}() -> u32 {{ ret {i}_u32 }}\n' for i in range(500)) + 'fn main() -> u32 { ret 0_u32 }\n')
        cache = root / "cache"
        env = dict(os.environ, ENCORE_CORE_DIR=str(repository / "packages/core"), ENCORE_BUILD_CACHE=str(cache))
        command = [str(compiler), "build"]
        with (root / "interrupted.log").open("w") as log:
            process = subprocess.Popen(command, cwd=project, env=env, stdout=log, stderr=log, start_new_session=True)
            try:
                deadline = time.monotonic() + 30
                profile = project / "target/dev"
                # The directory is visible before the compiler registers its ownership.
                marker = next(profile.glob("packages-*/.encore-workspace.json"), None)
                while marker is None:
                    if process.poll() is not None or time.monotonic() >= deadline:
                        raise RuntimeError("no registered build workspace was observed")
                    time.sleep(0.01)
                    marker = next(profile.glob("packages-*/.encore-workspace.json"), None)
                os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=30)
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        lease_path = profile / ".encore-leases" / (marker.parent.name + ".lock")
        with lease_path.open("r+") as lease:
            # Reaping the coordinator does not wait for its worker processes.
            deadline = time.monotonic() + 30
            while True:
                try:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise RuntimeError(f"interrupted build still holds {lease_path}")
                    time.sleep(0.01)
        with (root / "concurrent.log").open("w") as log:
            children = [subprocess.Popen(command, cwd=project, env=env, stdout=log, stderr=log, start_new_session=True) for _ in range(2)]
            try:
                for child in children:
                    if child.wait(timeout=180):
                        raise RuntimeError((root / "concurrent.log").read_text())
            finally:
                for child in children:
                    if child.poll() is None:
                        os.killpg(child.pid, signal.SIGTERM)
                        try:
                            child.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            os.killpg(child.pid, signal.SIGKILL)
                            child.wait()
        binary = project / "target/dev/lifecycle_probe"
        subprocess.run([str(binary)], check=True, timeout=10)
        remaining = sorted(path.name for path in profile.glob("packages-*"))
        if remaining:
            raise RuntimeError(f"finished or interrupted workspaces were not collected: {remaining}")

        # Drive collector slices with a warm, minimal build. The larger
        # interruption fixture leaves hundreds of unrelated lowering entries.
        collector = root / "collector"
        (collector / "src").mkdir(parents=True)
        (collector / "encore.toml").write_text('[project]\nname="collector_probe"\nversion="0.0.0"\ndependencies=[]\n')
        (collector / "src/main.enq").write_text("fn main() -> u32 { ret 0_u32 }\n")
        cache = root / "collector-cache"
        collector_env = dict(env, ENCORE_BUILD_CACHE=str(cache))
        collector_command = [*command, "--jobs", "2"]
        subprocess.run(collector_command, cwd=collector, env=collector_env, check=True, capture_output=True, timeout=120)
        outside = root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("external payload")
        (cache / ("f" * 64)).symlink_to(outside, target_is_directory=True)
        entries = []
        # Fit the stale fixtures in one candidate window and exercise the
        # resumed scan without requiring repeated full inventories.
        for i in range(24):
            entry = cache / f"{i:064x}"
            entry.mkdir()
            (entry / "unit.complete").write_text("fixture")
            (entry / "payload").write_bytes(b"x" * 1024)
            (entry / ".last-used").write_text("1")
            entries.append(entry)
        locked = entries[0]
        lock_path = Path(str(locked) + ".lock")
        lock_path.touch(mode=0o600)
        with lock_path.open("r+") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            gc_env = dict(collector_env, ENCORE_BUILD_CACHE_MAX_SIZE="0B")
            samples = []
            # Each build gives the collector a wall-clock slice, so runner
            # speed determines how many builds a complete scan needs.
            deadline = time.monotonic() + 300
            while time.monotonic() < deadline:
                (cache / ".maintenance-last").write_text("0")
                started = time.monotonic()
                run = subprocess.run(collector_command, cwd=collector, env=gc_env, capture_output=True, text=True, timeout=30)
                samples.append(time.monotonic() - started)
                if run.returncode:
                    raise RuntimeError(run.stdout + run.stderr)
                if not locked.is_dir() or not (outside / "keep").is_file():
                    raise RuntimeError("maintenance removed a locked entry or followed a symlink")
                if not any(entry.exists() for entry in entries[1:]):
                    break
            else:
                state_path = cache / ".maintenance-scan.json"
                state = json.loads(state_path.read_text()) if state_path.is_file() else {}
                state = {key: state.get(key) for key in ("bucket", "offset", "bytes", "schema")}
                raise RuntimeError("incremental maintenance did not converge: " + json.dumps({"remaining": sum(entry.exists() for entry in entries[1:]), "state": state, "stamp": (cache / ".maintenance-last").read_text()}))
            if not ((cache / ".maintenance-scan.json").is_file() or (cache / ".maintenance-last").is_file()):
                raise RuntimeError("maintenance did not record progress")
        pruned = subprocess.run([str(compiler), "cache", "prune", "--all", "--json"], cwd=collector, env=collector_env, check=True, capture_output=True, text=True, timeout=30)
        if locked.exists() or not (outside / "keep").is_file():
            raise RuntimeError("explicit prune failed: " + json.dumps({"result": pruned.stdout, "locked_exists": locked.exists(), "outside_exists": (outside / "keep").is_file(), "locked_files": [p.name for p in locked.iterdir()] if locked.is_dir() else []}))
        print(json.dumps({"interrupted_and_concurrent_builds": "passed", "gc_resumes": len(samples),
                          "forced_gc_warm_max_ms": round(max(samples) * 1000),
                          "locks_and_external_symlink": "preserved"}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
