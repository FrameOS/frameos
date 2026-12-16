from __future__ import annotations

import json
import hashlib
import re
from pathlib import Path
from app.utils.js_apps import find_js_app_source_filename, find_js_app_source_key
from app.utils.scene_app import scene_nodes

repo_root = Path(__file__).resolve().parents[3]
local_apps_path = str(repo_root / "frameos" / "src" / "apps")


def _iter_local_app_dirs():
    frame_apps_root = Path(local_apps_path)
    if frame_apps_root.exists():
        for category_dir in sorted(frame_apps_root.iterdir()):
            if not category_dir.is_dir():
                continue
            for app_dir in sorted(category_dir.iterdir()):
                if not app_dir.is_dir():
                    continue
                keyword = f"{category_dir.name}/{app_dir.name}"
                yield keyword, app_dir


def get_local_app_path(keyword: str | None) -> str | None:
    if not keyword:
        return None

    app_path = Path(local_apps_path) / keyword
    if app_path.is_dir():
        return str(app_path)
    return None


def is_repo_app(keyword: str | None) -> bool:
    return bool(keyword and keyword.startswith("repo/"))


def get_scene_app_id(keyword: str, sources: dict | None = None) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_]+", "_", keyword).strip("_") or "app"
    digest_input = keyword
    if sources is not None:
        digest_input += "\0" + json.dumps(sources, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha1(digest_input.encode("utf-8")).hexdigest()[:8]
    return f"sceneapp_{slug}_{digest}"


def get_app_configs() -> dict[str, dict]:
    configs = {}
    for keyword, app_dir in _iter_local_app_dirs():
        config_path = app_dir / "config.json"
        if config_path.exists():
            try:
                with config_path.open('r') as f:
                    config = json.load(f)
                    if 'name' in config:
                        configs[keyword] = config
            except Exception as e:
                print(f"Error loading config for {keyword}: {e}")
    return configs


def get_offered_app_configs() -> dict[str, dict]:
    """The built-in apps to pick from or to tell an AI about: not the ones on
    their way out (``deprecated`` in config.json). A scene that has one keeps
    working, so whatever checks or reads a scene asks get_app_configs."""
    return {keyword: config for keyword, config in get_app_configs().items() if not config.get("deprecated")}


def get_offered_app_configs_for_scene(scene: dict) -> dict[str, dict]:
    """The offered apps and the ones `scene` has already: an AI told that a
    list is all there is would take a deprecated app out of the scene it edits."""
    datas = [node.get("data") for node in scene_nodes(scene) if isinstance(node, dict)]
    used = [data.get("keyword") for data in datas if isinstance(data, dict)]
    return {
        keyword: config for keyword, config in get_app_configs().items() if keyword in used or not config.get("deprecated")
    }


def get_local_frame_apps() -> list[str]:
    clean_apps: list[str] = []
    for keyword, app_dir in _iter_local_app_dirs():
        # Most built-in apps are their config.json alone: the frame's graph
        # interpreter does what they do (docs/graph-interpreter.md).
        if (app_dir / "config.json").exists():
            clean_apps.append(keyword)
    return clean_apps


def get_one_app_sources(keyword: str | None) -> dict[str, str]:
    sources: dict[str, str] = {}
    local_app_path = get_local_app_path(keyword)
    if local_app_path and keyword in get_local_frame_apps():
        app_path = Path(local_app_path)
        has_js_source = find_js_app_source_filename(local_app_path) is not None
        for path in sorted(app_path.iterdir()):
            if not path.is_file() or path.name == "app_loader.nim":
                continue
            if has_js_source and path.name == "app.nim":
                continue
            # TODO: also support folders and binary files
            with path.open('r') as f:
                sources[path.name] = f.read()
    return sources


def get_apps_from_scenes(scenes: list[dict]) -> dict[str, dict]:
    apps = {}
    for scene in scenes:
        for node in scene.get('nodes', []):
            sources = node.get('data', {}).get('sources', None)
            if (
                node.get('type') == 'app'
                and isinstance(sources, dict)
                and "app.nim" in sources
                and find_js_app_source_key(sources) is None
            ):
                apps[node['id']] = sources
    return apps


def get_scene_apps_from_scenes(scenes: list[dict]) -> dict[str, dict]:
    apps = {}
    for scene in scenes:
        scene_apps = scene.get("apps", {}) or {}
        if isinstance(scene_apps, dict):
            for keyword, app in scene_apps.items():
                sources = app.get("sources", {}) if isinstance(app, dict) else {}
                if (
                    isinstance(sources, dict)
                    and "app.nim" in sources
                    and find_js_app_source_key(sources) is None
                ):
                    apps[get_scene_app_id(keyword, sources)] = sources

        for node in scene_nodes(scene):
            if node.get("type") != "app":
                continue
            keyword = node.get("data", {}).get("keyword")
            if not is_repo_app(keyword) or keyword in scene_apps:
                continue
            sources = get_one_app_sources(keyword)
            if "app.nim" in sources and find_js_app_source_key(sources) is None:
                apps[get_scene_app_id(keyword, sources)] = sources
    return apps
