#!/usr/bin/env python3
"""The repo's scenes, their apps' files as files (repo/README.md).

In the repo a template's scenes.json names each file of an app where its text
would be, by a path beside it:

    "sources": {
      "config.json": "./iCal to Events JSON/config.json",
      "app.ts": "./iCal to Events JSON/app.ts"
    }

Everything else that reads a scene (a frame, both control planes, the store)
reads the packed scene, each file's text in its place. This module is the
Python reader (the backend's bundled repositories, the assets built into the
Linux runtime, the benches) and the command that goes both ways. The other
readers are `frontend/scripts/repoScenes.mjs`, the Nim tests'
`frameos/src/frameos/tests/repo_scenes.nim` and the iOS tests' `RepoFixtures`.

    repo_scenes.py pack <folder> <out>   a copy of the folder with its scenes
                                         packed: a template to zip and upload,
                                         a shelf, or all of repo/scenes
    repo_scenes.py unpack <folder>...    the files written inside a
                                         scenes.json moved out beside it;
                                         --prune removes those of apps it no
                                         longer has
    repo_scenes.py check [<folder>...]   what is wrong, exit 1 if anything is

Packing puts text where a path was and touches nothing else, so a scene
unpacked and packed again is the same bytes: the backend's version of a
template is a hash of them, and a new hash is an update offered to everybody
who installed the scene.

No imports beyond the standard library: the runtime's asset build runs this
from a copy of frameos/ and repo/scenes alone.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from collections.abc import Iterator
from json.decoder import scanstring
from pathlib import Path
from typing import Any

SCENES_FILE = "scenes.json"
# The first FrameOS that reads a scene that is one app: `firstRuntime` of
# docs/scene-app-fixtures.json, which test_repo_scenes.py holds it to.
ONE_APP_RUNTIME = "2026.12.3"
REPO_ROOT = Path(__file__).resolve().parents[2]
# Every folder of templates kept in the repo.
TEMPLATE_ROOTS = (
    REPO_ROOT / "repo" / "scenes",
    REPO_ROOT / "cloud" / "apps" / "auth-web" / "playground-scenes",
)

# A key of the JSON, never text inside a string: there its quotes are escaped.
_SOURCES = re.compile(r'"sources"\s*:\s*\{')
_NAME = re.compile(r'[\s,]*("(?:[^"\\]|\\.)*")\s*:\s*(?=")')
# What a folder's name may not hold on some file system, and a trailing dot or space.
_NOT_IN_A_NAME = re.compile(r'[/\\:*?"<>|\x00-\x1f]|[. ]+$')


def is_file_reference(value: Any) -> bool:
    """Whether a value of an app's `sources` is the path of the file, not its text."""
    return isinstance(value, str) and value.startswith("./") and "\n" not in value


def _source_texts(text: str) -> Iterator[tuple[int, int, int, str, str]]:
    """Every file of every `sources` in a scenes.json, in the order written:
    which `sources` it is in, where its JSON string starts and ends, the
    file's name and the string's value."""
    for index, match in enumerate(_SOURCES.finditer(text)):
        at = match.end()
        while name := _NAME.match(text, at):
            value, at_end = scanstring(text, name.end() + 1, True)
            yield index, name.end(), at_end, json.loads(name.group(1)), value
            at = at_end


def _replace(text: str, changes: list[tuple[int, int, str]]) -> str:
    parts: list[str] = []
    at = 0
    for start, end, value in changes:
        parts += [text[at:start], json.dumps(value, ensure_ascii=False)]
        at = end
    return "".join([*parts, text[at:]])


def _read(path: Path) -> str:
    # Bytes, so that no line ending is translated.
    return path.read_bytes().decode("utf-8")


def _file_of(folder: Path, reference: str) -> Path:
    path = (folder / reference).resolve()
    if not path.is_relative_to(folder.resolve()):
        raise ValueError(f"{folder / SCENES_FILE}: {reference} is outside the template's folder")
    return path


def referenced_files(scenes_path: Path) -> list[Path]:
    """The files a scenes.json takes its apps' sources from, in its order."""
    return [
        _file_of(scenes_path.parent, value)
        for _, _, _, _, value in _source_texts(_read(scenes_path))
        if is_file_reference(value)
    ]


def packed_scenes_text(scenes_path: Path) -> str:
    """The scenes.json with every file's text where its path is. One with its
    sources inline already (a store zip's, a checkout from before) is itself."""
    text = _read(scenes_path)
    return _replace(
        text,
        [
            (start, end, _read(_file_of(scenes_path.parent, value)))
            for _, start, end, _, value in _source_texts(text)
            if is_file_reference(value)
        ],
    )


def load_scenes(scenes_path: Path) -> Any:
    """The packed scenes of a scenes.json, parsed."""
    return json.loads(packed_scenes_text(scenes_path))


def pack_tree(source: Path, target: Path) -> None:
    """Copy a folder of templates (or one template) with its scenes packed and
    without the files that are in them."""
    packed = {path: packed_scenes_text(path) for path in source.rglob(SCENES_FILE)}
    inside = {file for path in packed for file in referenced_files(path)}
    for path in sorted(source.rglob("*")):
        if not path.is_file() or path.resolve() in inside:
            continue
        out = target / path.relative_to(source)
        out.parent.mkdir(parents=True, exist_ok=True)
        if path in packed:
            out.write_bytes(packed[path].encode("utf-8"))
        else:
            shutil.copyfile(path, out)


def _apps_with_sources(value: Any) -> Iterator[dict[str, Any]]:
    """Everything that holds a `sources` object, in the order written (the
    order `_source_texts` counts them in)."""
    if isinstance(value, list):
        for item in value:
            yield from _apps_with_sources(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            if key == "sources" and isinstance(item, dict):
                yield value
            else:
                yield from _apps_with_sources(item)


def _folder_name(app: dict[str, Any]) -> str:
    """The app's name, as the editor's file tree shows it, as a folder's name."""
    name = app.get("name") or (app.get("data") or {}).get("keyword")
    return _NOT_IN_A_NAME.sub("", name.strip() if isinstance(name, str) else "") or "app"


def unpack_scenes(scenes_path: Path) -> list[Path]:
    """Move the text of the apps' files out of a scenes.json, a folder for each
    app beside it. Returns the files written."""
    text = _read(scenes_path)
    holders = list(_apps_with_sources(json.loads(text)))
    files: dict[int, list[tuple[int, int, str, str]]] = {}
    for index, start, end, name, value in _source_texts(text):
        if not is_file_reference(value):
            files.setdefault(index, []).append((start, end, name, value))

    changes: list[tuple[int, int, str]] = []
    written: list[Path] = []
    folders: dict[str, dict[str, str]] = {}
    for index, entries in files.items():
        contents = {name: value for _, _, name, value in entries}
        base = folder = _folder_name(holders[index])
        # Two apps of one name share a folder when they are the same files (the
        # same app in two scenes of the template), else the next one is numbered.
        count = 1
        while folders.get(folder.lower(), contents) != contents:
            count += 1
            folder = f"{base} {count}"
        folders[folder.lower()] = contents
        for start, end, name, value in entries:
            reference = f"./{folder}/{name}"
            path = _file_of(scenes_path.parent, reference)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(value.encode("utf-8"))
            written.append(path)
            changes.append((start, end, reference))
    if changes:
        scenes_path.write_bytes(_replace(text, changes).encode("utf-8"))
    return written


def unnamed_files(scenes_path: Path) -> list[Path]:
    """The files in the folders beside a scenes.json that no path in it names."""
    named = set(referenced_files(scenes_path))
    folders = (path for path in scenes_path.parent.iterdir() if path.is_dir())
    files = (path for folder in folders for path in folder.rglob("*") if path.is_file())
    return sorted(path for path in files if path.resolve() not in named)


def _version(text: Any) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", text)[:3]) if isinstance(text, str) else ()


def _services(scene: dict[str, Any]) -> list[str]:
    """The services whose keys a packed scene's apps ask for."""
    asked: set[str] = set()
    for app in _apps_with_sources(scene):
        config = app["sources"].get("config.json")
        asked.update(json.loads(config).get("settings") or [] if isinstance(config, str) else [])
    return sorted(asked)


def problems(root: Path) -> list[str]:
    """What is wrong with the templates under a folder, in words: a file
    written inside a scenes.json, a path with no file, a file no path names, a
    scene that is one app whose template does not say the FrameOS it needs, a
    scene that reads a service key and has no field to type one into."""
    found: list[str] = []
    for scenes_path in sorted(root.rglob(SCENES_FILE)):
        folder = scenes_path.parent
        for _, _, _, name, value in _source_texts(_read(scenes_path)):
            if not is_file_reference(value):
                found.append(f"{scenes_path}: {name} is written inside it. Run: repo_scenes.py unpack \"{folder}\"")
            elif not _file_of(folder, value).is_file():
                found.append(f"{scenes_path}: there is no {value}")
        for path in unnamed_files(scenes_path):
            found.append(f"{scenes_path}: no app's sources name ./{path.relative_to(folder).as_posix()}")
        for scene in load_scenes(scenes_path) if not found else []:
            fields = scene.get("fields") or []
            if _services(scene) and not any(f.get("secret") and f.get("access") == "public" for f in fields):
                found.append(
                    f"{scenes_path}: reads the service keys of {', '.join(_services(scene))} and has no public secret "
                    "field for one (docs/service-keys.md \"A sample's own field\")"
                )
        if any(isinstance(scene, dict) and scene.get("app") for scene in json.loads(_read(scenes_path))):
            template = folder / "template.json"
            says = json.loads(_read(template)).get("frameosVersion") if template.is_file() else None
            if _version(says) < _version(ONE_APP_RUNTIME):
                found.append(
                    f"{template}: a scene that is one app needs \"frameosVersion\" {ONE_APP_RUNTIME} or newer, "
                    f"and this says {says or 'none'}"
                )
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description="The repo's scenes, their apps' files as files (repo/README.md)")
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("pack", help="copy a folder of templates (or one) with its scenes packed")
    pack.add_argument("folder", type=Path)
    pack.add_argument("out", type=Path)
    unpack = commands.add_parser("unpack", help="move the files written inside scenes.json out beside it")
    unpack.add_argument("folders", type=Path, nargs="+")
    unpack.add_argument("--prune", action="store_true", help="remove the files of the apps' folders nothing names")
    check = commands.add_parser("check", help="say what is wrong with the templates")
    check.add_argument("folders", type=Path, nargs="*", default=list(TEMPLATE_ROOTS))
    args = parser.parse_args()

    if args.command == "pack":
        if args.out.exists() and any(args.out.iterdir()):
            parser.error(f"{args.out} is not empty")
        pack_tree(args.folder, args.out)
        return 0
    if args.command == "unpack":
        for folder in args.folders:
            for scenes_path in sorted(folder.rglob(SCENES_FILE)):
                print(f"{scenes_path}: {len(unpack_scenes(scenes_path))} files")
                for path in unnamed_files(scenes_path) if args.prune else []:
                    print(f"{scenes_path}: removed {path.relative_to(scenes_path.parent).as_posix()}")
                    path.unlink()
                    # And the folders it was the last of.
                    for parent in path.parents:
                        if parent == scenes_path.parent or any(parent.iterdir()):
                            break
                        parent.rmdir()
    found = [problem for folder in args.folders for problem in problems(folder)]
    for problem in found:
        print(problem, file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
