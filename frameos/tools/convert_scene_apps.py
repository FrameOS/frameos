#!/usr/bin/env python3
"""Write every repo scene that is one app drawn whole as that app.

docs/scene-apps.md: a graph of exactly a `render` event, one of the scene's
own apps and `render/image` stretching its picture is written as
`"app": "<key>"` with no nodes and no edges. This walks every
repo/scenes/**/scenes.json and collapses each such scene with the
backend's rule (backend/app/utils/scene_app.py `collapse`, pinned by
docs/scene-app-fixtures.json), keeping everything else byte for byte where
it can: `app` takes the place `nodes` had, and a file nothing collapses in
is not touched.

    python3 frameos/tools/convert_scene_apps.py          # convert
    python3 frameos/tools/convert_scene_apps.py --check  # exit 1 if any would change

Idempotent: a scene already written as one app stays as it is.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "backend"))

from app.utils.scene_app import collapsed_app  # noqa: E402


def collapsed(scene: dict) -> dict | None:
    """`scene` written as its app, `app` where `nodes` stood; None when it
    stays as it is."""
    app = collapsed_app(scene)
    if not app:
        return None
    result: dict = {}
    for key, value in scene.items():
        if key == "nodes":
            result["app"] = app
        elif key != "edges":
            result[key] = value
    return result


def dumped(scenes: object, like: str) -> str:
    """`scenes` written the way the file it came from was."""
    for ensure_ascii in (False, True):
        candidate = json.dumps(json.loads(like), indent=2, ensure_ascii=ensure_ascii)
        if candidate.rstrip("\n") == like.rstrip("\n"):
            break
    else:
        ensure_ascii = False
    text = json.dumps(scenes, indent=2, ensure_ascii=ensure_ascii)
    return text + "\n" if like.endswith("\n") else text


def convert(path: Path) -> list[str]:
    """Collapse the scenes of one scenes.json in place; their names."""
    text = path.read_text(encoding="utf-8")
    scenes = json.loads(text)
    if not isinstance(scenes, list):
        return []
    names: list[str] = []
    for index, scene in enumerate(scenes):
        if not isinstance(scene, dict):
            continue
        result = collapsed(scene)
        if result is not None:
            scenes[index] = result
            names.append(str(scene.get("name") or scene.get("id")))
    if names:
        path.write_text(dumped(scenes, text), encoding="utf-8")
    return names


def would_convert(path: Path) -> list[str]:
    scenes = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(scenes, list):
        return []
    return [
        str(scene.get("name") or scene.get("id"))
        for scene in scenes
        if isinstance(scene, dict) and collapsed_app(scene)
    ]


def main(argv: list[str]) -> int:
    check = "--check" in argv
    files = sorted((REPO / "repo" / "scenes").rglob("scenes.json"))
    changed = 0
    for path in files:
        names = would_convert(path) if check else convert(path)
        if names:
            changed += len(names)
            print(f"{path.relative_to(REPO)}: {', '.join(names)}")
    if check:
        if changed:
            print(f"{changed} scene(s) are one app but written as a graph: run frameos/tools/convert_scene_apps.py")
            return 1
        print(f"{len(files)} scenes.json files: every scene that is one app is written as one")
        return 0
    print(f"wrote {changed} scene(s) as one app")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
