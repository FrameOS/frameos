"""The bundled templates' scenes (repo/scenes, repo/README.md).

There a template's scenes.json names each file of an app by its path beside
it; everything a backend does with a scene takes the packed one, each file's
text in its place. The reader is frameos/tools/repo_scenes.py, the one the
runtime's asset build and the command line use: the image carries it with the
rest of frameos/, and it needs nothing but the standard library.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

_TOOL = Path(__file__).resolve().parents[3] / "frameos" / "tools" / "repo_scenes.py"


def _load_tool() -> Any:
    spec = importlib.util.spec_from_file_location("frameos_repo_scenes", _TOOL)
    assert spec and spec.loader, _TOOL
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_tool = _load_tool()


def packed_scenes_text(scenes_path: Path) -> str:
    """A template's scenes.json with its apps' files in it."""
    return _tool.packed_scenes_text(scenes_path)


def load_scenes(scenes_path: Path) -> Any:
    """The scenes of a template's scenes.json, with their apps' files in them."""
    return _tool.load_scenes(scenes_path)
