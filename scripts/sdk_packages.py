#!/usr/bin/env python3
"""Export pinned Git sources and identify the exact SDK used by native CI."""

import argparse
import configparser
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tomllib

PACKAGES = (
    "core", "platform", "std", "rich", "serialize", "json", "binary", "log",
    "profile", "ehir-core", "ehir", "ehir-llvm-backend", "toml",
    "llvm", "argparse", "secret-store",
    "network", "http", "ipc", "asyncio", "ehir-interpret", "ehir-dbg", "web", "http_server",
)
EHIR_TOOLS = frozenset(("ehir-interpret", "ehir-dbg"))
BYTECODE_PACKAGES = frozenset(("ehir", "ehir-core", "ehir-llvm-backend")) | EHIR_TOOLS
IN_TREE_PACKAGES = frozenset(("network", "http", "ipc", "asyncio", "web", "http_server")) | EHIR_TOOLS
ROOT = Path(__file__).resolve().parents[1]


def git(root: Path, *args: str) -> bytes:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True)
    if result.returncode:
        raise ValueError(result.stderr.decode("utf-8", "replace").strip())
    return result.stdout


def links(root: Path, ref: str) -> dict[str, str]:
    result = {}
    for entry in git(root, "ls-tree", "-r", "-z", ref).split(b"\0"):
        if entry:
            header, name = entry.split(b"\t", 1)
            mode, kind, commit = header.split()
            if mode == b"160000" and kind == b"commit":
                result[os.fsdecode(name)] = commit.decode("ascii")
    return result


def module_urls(root: Path, ref: str) -> dict[str, str]:
    if not links(root, ref):
        return {}
    config = configparser.RawConfigParser()
    config.read_string(git(root, "show", f"{ref}:.gitmodules").decode("utf-8"))
    result = {}
    for section in config.sections():
        path = config.get(section, "path")
        if path in result:
            raise ValueError(f"duplicate submodule path: {path}")
        result[path] = config.get(section, "url")
    return result


def repository_for_link(root: Path, path: str, commit: str, allow_moved: bool = True) -> Path:
    candidates = [root / path]
    folder = PurePosixPath(path).name
    if allow_moved and folder in BYTECODE_PACKAGES:
        other_dir = "packages" if path.startswith("bytecode/") else "bytecode"
        candidates.append(root / other_dir / folder)
    for repository in candidates:
        try:
            actual = Path(os.fsdecode(git(repository, "rev-parse", "--show-toplevel")).strip()).resolve()
            if actual == repository.resolve():
                git(repository, "cat-file", "-e", f"{commit}^{{commit}}")
                return repository
        except (OSError, ValueError):
            continue
    raise ValueError(f"SDK submodule {path} at {commit} is unavailable; run "
                     "git submodule update --init --recursive")


def _child_paths(path: str, selected: tuple[str, ...]) -> tuple[str, ...] | None:
    if not selected:
        return ()
    children = []
    for item in selected:
        if path == item or path.startswith(item.rstrip("/") + "/"):
            return ()
        if item.startswith(path + "/"):
            children.append(item[len(path) + 1:])
    return tuple(children) if children else None


def export_tree(root: Path, ref: str, destination: Path, paths: tuple[str, ...] = ()) -> None:
    """Materialize a commit, expanding gitlinks at their recorded commits."""
    destination.mkdir(parents=True, exist_ok=True)
    pinned = links(root, ref)
    command = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", ref]
    if paths:
        parent_paths = []
        for selected in paths:
            parent_paths.append(next((path for path in pinned if selected.startswith(path + "/")), selected))
        command.extend(["--", *sorted(set(parent_paths))])
    archive = git(root, *command)
    with tarfile.open(fileobj=io.BytesIO(archive)) as stream:
        stream.extractall(destination, filter="data")
    for path, commit in pinned.items():
        selected = _child_paths(path, paths)
        if selected is None:
            continue
        child = repository_for_link(root, path, commit)
        export_tree(child, commit, destination / path, selected)


def package_path(root: Path, ref: str, folder: str) -> str:
    if folder not in PACKAGES:
        raise ValueError(f"unknown SDK package: {folder}")
    moved = f"bytecode/{folder}"
    if folder in BYTECODE_PACKAGES and git(root, "ls-tree", "--name-only", ref, "--", moved):
        return moved
    return f"packages/{folder}"


def export_package(root: Path, ref: str, folder: str, destination: Path) -> None:
    path = package_path(root, ref, folder)
    pinned = links(root, ref).get(path)
    if pinned:
        export_tree(repository_for_link(root, path, pinned), pinned, destination)
    else:
        export_tree(root, f"{ref}:{path}", destination)


def sdk_manifest(root: Path, ref: str = "HEAD", verify_checkout: bool = False,
                 packages: tuple[str, ...] = PACKAGES) -> dict:
    pinned = links(root, ref)
    urls = module_urls(root, ref)
    version = tomllib.loads(git(root, "show", f"{ref}:encore.toml").decode("utf-8"))["project"]["version"]
    if tuple(map(int, version.split("."))) < (0, 1, 18):
        packages = tuple(folder for folder in packages if folder not in EHIR_TOOLS)
    packages = tuple(folder for folder in packages
                     if folder not in ("http", "web", "http_server")
                     or git(root, "ls-tree", "--name-only", ref, "--", f"packages/{folder}"))
    rows = []
    for folder in packages:
        path = package_path(root, ref, folder)
        if folder in IN_TREE_PACKAGES:
            tree = git(root, "rev-parse", f"{ref}:{path}").decode("ascii").strip()
            manifest = tomllib.loads(git(root, "show", f"{tree}:encore.toml").decode("utf-8"))["project"]
            if verify_checkout and git(root, "diff", "--name-only", ref, "--", path):
                raise ValueError(f"SDK package has tracked changes: {path}")
            rows.append({"path": path, "tree": tree,
                         "name": manifest["name"], "version": manifest["version"]})
            continue
        if path not in pinned or path not in urls:
            raise ValueError(f"expected a pinned SDK submodule: {path}")
        commit = pinned[path]
        repository = repository_for_link(root, path, commit, allow_moved=not verify_checkout)
        manifest = tomllib.loads(git(repository, "show", f"{commit}:encore.toml").decode("utf-8"))["project"]
        if verify_checkout:
            actual = git(repository, "rev-parse", "HEAD").decode("ascii").strip()
            if actual != commit:
                raise ValueError(f"SDK checkout differs from the gitlink: {path}: {actual} != {commit}")
            if git(repository, "status", "--porcelain", "--untracked-files=no"):
                raise ValueError(f"SDK package has tracked changes: {path}")
        rows.append({"path": path, "repository": urls[path], "commit": commit,
                     "name": manifest["name"], "version": manifest["version"]})
    if set(pinned) != {row["path"] for row in rows if "commit" in row}:
        raise ValueError("unexpected or missing SDK submodule in the parent tree")
    return {"schema": 1, "packages": rows}


def manifest_bytes(manifest: dict) -> bytes:
    return (json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def manifest_digest(manifest: dict) -> str:
    return hashlib.sha256(manifest_bytes(manifest)).hexdigest()


def verify_provenance(root: Path, provenance: dict, ref: str = "HEAD") -> None:
    expected = sdk_manifest(root, ref, verify_checkout=True)
    if provenance.get("sdk_packages") != expected["packages"] or provenance.get("sdk_sha256") != manifest_digest(expected):
        raise ValueError("build provenance belongs to a different SDK snapshot")


def working_tree_files(root: Path) -> list[str]:
    """Include edited and untracked inputs inside submodules for benchmarks."""
    names = os.fsdecode(git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")).split("\0")
    out = {name for name in names if name and (root / name).is_file()}
    for entry in git(root, "ls-files", "--stage", "-z").split(b"\0"):
        if not entry:
            continue
        metadata, path = entry.split(b"\t", 1)
        mode, commit, stage = metadata.split()
        if mode != b"160000" or stage != b"0":
            continue
        child = repository_for_link(root, os.fsdecode(path), commit.decode("ascii"))
        prefix = child.relative_to(root).as_posix()
        out.update(f"{prefix}/{name}" for name in working_tree_files(child))
    return sorted(out)


def copy_working_tree(root: Path, destination: Path) -> list[str]:
    names = working_tree_files(root)
    for name in names:
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / name, target)
    return names


def installed_sdk_file(source_path: str, filename: str, content: bytes) -> bytes:
    if source_path.startswith("bytecode/") and filename == "encore.toml":
        # The release index installs bytecode and system packages as siblings.
        for dependency in ("std", "binary", "llvm"):
            content = content.replace(
                f'"path@../../packages/{dependency}"'.encode(), f'"path@../{dependency}"'.encode()
            )
    return content


def check_sdk_archive(archive: Path, prefix: str, manifest: dict, root: Path | None = None, ref: str = "HEAD") -> None:
    import zipfile
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as stream:
            members = stream.namelist()
            files = {name: stream.read(name) for name in members if not name.endswith("/")}
    else:
        with tarfile.open(archive, "r:gz") as stream:
            members = stream.getnames()
            files = {item.name: stream.extractfile(item).read() for item in stream.getmembers() if item.isfile()}
    if any(".git" in PurePosixPath(name).parts for name in members):
        raise ValueError("Git metadata was included in the distribution")
    bundled = json.loads(files[f"{prefix}/SDK.json"])
    if bundled != manifest:
        raise ValueError("bundled SDK manifest differs from the build snapshot")
    if root is not None and sdk_manifest(root, ref, verify_checkout=True) != manifest:
        raise ValueError("archive manifest differs from the pinned SDK")
    for package in manifest["packages"]:
        folder = PurePosixPath(package["path"]).name
        path = f"{prefix}/lib/encore/index/{folder}/encore.toml"
        project = tomllib.loads(files[path].decode("utf-8"))["project"]
        if project["name"] != package["name"] or project["version"] != package["version"]:
            raise ValueError(f"bundled package identity differs: {folder}")
        if root is not None:
            if "tree" in package:
                repository, object_id = root, package["tree"]
            else:
                object_id = package["commit"]
                repository = repository_for_link(root, package["path"], object_id)
            with tarfile.open(fileobj=io.BytesIO(git(repository, "-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", object_id))) as source:
                expected = {
                    item.name: installed_sdk_file(package["path"], item.name, source.extractfile(item).read())
                    for item in source.getmembers() if item.isfile()
                }
            package_prefix = f"{prefix}/lib/encore/index/{folder}/"
            actual = {name[len(package_prefix):]: data for name, data in files.items() if name.startswith(package_prefix)}
            if actual != expected:
                recorded = "recorded source tree" if "tree" in package else "pinned commit"
                raise ValueError(f"bundled package files differ from the {recorded}: {folder}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--ref", default="HEAD")
    actions = parser.add_subparsers(dest="action", required=True)
    export = actions.add_parser("export")
    export.add_argument("--destination", type=Path, required=True)
    export.add_argument("--path", action="append", default=[])
    package = actions.add_parser("export-package")
    package.add_argument("--package", choices=PACKAGES, required=True)
    package.add_argument("--destination", type=Path, required=True)
    sdk = actions.add_parser("export-sdk")
    sdk.add_argument("--destination", type=Path, required=True)
    sdk.add_argument("--manifest", type=Path, required=True)
    manifest = actions.add_parser("manifest")
    manifest.add_argument("--verify-checkout", action="store_true")
    manifest.add_argument("--output", type=Path)
    provenance = actions.add_parser("verify-provenance")
    provenance.add_argument("provenance", type=Path)
    archive = actions.add_parser("verify-archive")
    archive.add_argument("archive", type=Path)
    archive.add_argument("--prefix", required=True)
    archive.add_argument("--manifest", type=Path, required=True)
    args = parser.parse_args()
    try:
        root = args.root.resolve()
        if args.action == "export":
            export_tree(root, args.ref, args.destination, tuple(args.path))
        elif args.action == "export-package":
            export_package(root, args.ref, args.package, args.destination)
        elif args.action == "export-sdk":
            value = sdk_manifest(root, args.ref, verify_checkout=True)
            for entry in value["packages"]:
                folder = PurePosixPath(entry["path"]).name
                destination = args.destination / folder
                export_package(root, args.ref, folder, destination)
                if entry["path"].startswith("bytecode/"):
                    manifest_path = destination / "encore.toml"
                    manifest_path.write_bytes(installed_sdk_file(
                        entry["path"], manifest_path.name, manifest_path.read_bytes()
                    ))
            args.manifest.parent.mkdir(parents=True, exist_ok=True)
            args.manifest.write_bytes(manifest_bytes(value))
        elif args.action == "manifest":
            content = manifest_bytes(sdk_manifest(root, args.ref, args.verify_checkout))
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_bytes(content)
            else:
                sys.stdout.buffer.write(content)
        elif args.action == "verify-provenance":
            verify_provenance(root, json.loads(args.provenance.read_bytes()), args.ref)
        elif args.action == "verify-archive":
            check_sdk_archive(args.archive, args.prefix, json.loads(args.manifest.read_bytes()), root, args.ref)
    except (OSError, ValueError, KeyError, tarfile.TarError, configparser.Error) as error:
        print(f"sdk-packages: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
