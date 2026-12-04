"""What is left of a scene's execution mode: every scene is interpreted.

Compiled scenes - a scene rendered into Nim and built into a per-frame
binary - were removed in FrameOS 2026.12.0 (docs/convergence-todo.md). Every
frame runs the released binary and every scene runs in its interpreter.

Two rules remain, pinned by docs/scene-nim-fixtures.json on every plane:

- :func:`scene_carries_nim`: the scene holds Nim that nothing runs any more
  (a scene-local app with ``app.nim``/``config.nim`` and no JavaScript
  sibling, a code node with Nim in ``data.code`` and nothing in
  ``data.codeJS``, or a ``source`` node). It still renders what the
  interpreter can; the editor offers the converter
  (docs/nim-to-js-conversion.md) and the deploy log names it.
- :func:`normalize_scene_execution`: ``settings.execution`` is stamped
  ``"interpreted"``, an old ``"compiled"`` included. Frames on runtimes
  before 2026.12.0 still read the key, so it keeps being written.

:func:`retire_compiled_scene` is what the 2026.12.0 migration
(``d8f1a3c5e7b9``) did to stored scenes, and what every ingest path does to a
scene from an older export.
"""
from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timezone
from typing import Any

from app.utils.js_apps import find_js_app_source_key
from app.utils.scene_app import scene_nodes

INTERPRETED = "interpreted"
NIM_SOURCE_FILES = ("app.nim", "config.nim")
NEEDS_CONVERSION_REASON = (
    "Compiled scenes were removed in FrameOS 2026.12.0: convert this scene to run this node"
)
NIM_CONVERTER_URL = "https://scenes.frameos.net/nim-converter"


def _has_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _has_nim_source(sources: object) -> bool:
    return isinstance(sources, dict) and any(_has_text(sources.get(name)) for name in NIM_SOURCE_FILES)


def sources_carry_nim(sources: object) -> bool:
    """Nim app sources with no JavaScript sibling: nothing runs them."""
    if not isinstance(sources, dict) or not _has_nim_source(sources):
        return False
    return find_js_app_source_key(sources) is None


def _code_node_carries_nim(data: dict) -> bool:
    return _has_text(data.get("code")) and not _has_text(data.get("codeJS"))


def _scene_apps(scene: dict) -> dict:
    apps = scene.get("apps")
    return apps if isinstance(apps, dict) else {}


def _node_data(node: dict) -> dict:
    data = node.get("data")
    return data if isinstance(data, dict) else {}


def _node_carries_nim(node: dict, apps: dict) -> bool:
    node_type = node.get("type")
    data = _node_data(node)
    if node_type == "source":
        return True
    if node_type == "code":
        return _code_node_carries_nim(data)
    if node_type == "app":
        if sources_carry_nim(data.get("sources")):
            return True
        keyword = data.get("keyword")
        scene_app = apps.get(keyword) if isinstance(keyword, str) else None
        return isinstance(scene_app, dict) and sources_carry_nim(scene_app.get("sources"))
    return False


def scene_carries_nim(scene: object) -> bool:
    """Mirror of ``sceneCarriesNim`` in frontend/src/utils/sceneApps.ts.

    True when the scene holds Nim that nothing runs: Nim-only app sources (on
    the scene's apps or on an app node), a code node written in Nim with no
    JavaScript twin, or a source node.
    """
    if not isinstance(scene, dict):
        return False
    apps = _scene_apps(scene)
    if any(isinstance(app, dict) and sources_carry_nim(app.get("sources")) for app in apps.values()):
        return True
    return any(isinstance(node, dict) and _node_carries_nim(node, apps) for node in scene_nodes(scene))


def nim_scenes(scenes: Iterable[Any] | None) -> list[dict[str, str]]:
    """``[{id, name}]`` of the scenes that carry Nim, in their order."""
    result: list[dict[str, str]] = []
    for scene in scenes or []:
        if scene_carries_nim(scene):
            result.append({"id": str(scene.get("id") or ""), "name": str(scene.get("name") or scene.get("id") or "")})
    return result


def nim_scene_message(name: str) -> str:
    """The deploy log's line for a scene that carries Nim."""
    return (
        f'Scene "{name}" carries Nim that FrameOS no longer runs (compiled scenes were removed in 2026.12.0): '
        f"convert it in the editor (Convert scene) or at {NIM_CONVERTER_URL}"
    )


def normalize_scene_execution(scene: Any) -> bool:
    """Stamp ``settings.execution = "interpreted"`` in place. True when it changed."""
    if not isinstance(scene, dict):
        return False
    settings = scene.get("settings")
    if not isinstance(settings, dict):
        settings = {}
        scene["settings"] = settings
    if settings.get("execution") == INTERPRETED:
        return False
    settings["execution"] = INTERPRETED
    return True


def normalize_scenes_execution(scenes: Iterable[Any] | None) -> bool:
    """normalize_scene_execution over a list; True when any scene changed."""
    if not isinstance(scenes, list):
        return False
    changed = False
    for scene in scenes:
        if normalize_scene_execution(scene):
            changed = True
    return changed


def _drop_nim_siblings(sources: object) -> bool:
    """Remove app.nim/config.nim where a JavaScript source sits beside them."""
    if not isinstance(sources, dict) or find_js_app_source_key(sources) is None:
        return False
    changed = False
    for name in NIM_SOURCE_FILES:
        if name in sources:
            del sources[name]
            changed = True
    return changed


def _flag_needs_conversion(data: dict, at: str) -> bool:
    if isinstance(data.get("needsConversion"), dict):
        return False
    data["needsConversion"] = {"reason": NEEDS_CONVERSION_REASON, "at": at}
    return True


def retire_compiled_scene(scene: Any, *, now: datetime | None = None) -> bool:
    """Make a scene from before 2026.12.0 what this release runs. True when it changed.

    - A converted scene (``settings.convertedFrom``) loses the Nim its
      JavaScript replaced: ``data.code`` beside a ``data.codeJS``,
      ``app.nim``/``config.nim`` beside an app.ts/js/tsx/jsx.
    - A scene stamped ``compiled`` is stamped ``interpreted``, and each node
      that carries Nim nothing runs gets ``data.needsConversion`` (a scene
      app's Nim is flagged on the nodes that use it). Its Nim stays: the
      converter needs it.
    - Every scene ends up stamped ``interpreted``.

    Frozen copy in migrations/versions/d8f1a3c5e7b9_retire_compiled_scenes.py.
    """
    if not isinstance(scene, dict):
        return False
    changed = False
    settings = scene.get("settings") if isinstance(scene.get("settings"), dict) else {}
    apps = _scene_apps(scene)
    nodes = [node for node in scene_nodes(scene) if isinstance(node, dict)]

    if isinstance(settings.get("convertedFrom"), dict):
        for app in apps.values():
            if isinstance(app, dict) and _drop_nim_siblings(app.get("sources")):
                changed = True
        for node in nodes:
            data = _node_data(node)
            if node.get("type") == "code" and _has_text(data.get("codeJS")) and "code" in data:
                del data["code"]
                changed = True
            elif node.get("type") == "app" and _drop_nim_siblings(data.get("sources")):
                changed = True

    if settings.get("execution") == "compiled":
        at = (now or datetime.now(timezone.utc)).isoformat()
        for node in nodes:
            if _node_carries_nim(node, apps):
                if not isinstance(node.get("data"), dict):
                    node["data"] = {}
                if _flag_needs_conversion(node["data"], at):
                    changed = True

    if normalize_scene_execution(scene):
        changed = True
    return changed


def retire_compiled_scenes(scenes: Iterable[Any] | None, *, now: datetime | None = None) -> bool:
    """retire_compiled_scene over a list; True when any scene changed."""
    if not isinstance(scenes, list):
        return False
    changed = False
    for scene in scenes:
        if retire_compiled_scene(scene, now=now):
            changed = True
    return changed
