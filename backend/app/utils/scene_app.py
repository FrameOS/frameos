"""A scene that is one app (docs/scene-apps.md).

`"app": "<key>"` naming an object entry of the scene's own `apps`, and no
nodes: the scene stands for the graph `render` -> `image` (render/image,
stretched) <- `app`. `docs/scene-app-fixtures.json` pins the graph, which
scenes are one app, which graphs are written as one app and what each
runtime is sent; the runtime's reader (frameos/src/frameos/scene_app.nim) and
the SPA's and the cloud's `frontend/src/utils/sceneApp.ts` replay it too.

Readers of a scene's nodes ask `scene_nodes` / `scene_edges` (or `expand`
the scene first), never `scene["nodes"]`: a scene that is one app has none.
"""

from __future__ import annotations

from typing import Any

from app.utils.versions import version_tuple

FIRST_RUNTIME = "2026.12.1"


def scene_app_nodes(app: str) -> list[dict]:
    return [
        {"id": "render", "type": "event", "position": {"x": 0, "y": 0}, "data": {"keyword": "render"}},
        {"id": "app", "type": "app", "position": {"x": 0, "y": 200}, "data": {"keyword": app, "config": {}}},
        {
            "id": "image",
            "type": "app",
            "position": {"x": 300, "y": 0},
            "data": {"keyword": "render/image", "config": {"placement": "stretch"}},
        },
    ]


def scene_app_edges() -> list[dict]:
    return [
        {
            "id": "render-image",
            "type": "appNodeEdge",
            "source": "render",
            "target": "image",
            "sourceHandle": "next",
            "targetHandle": "prev",
        },
        {
            "id": "app-image",
            "type": "codeNodeEdge",
            "source": "app",
            "target": "image",
            "sourceHandle": "fieldOutput",
            "targetHandle": "fieldInput/image",
        },
    ]


def scene_app_key(scene: Any) -> str:
    """The key of the app a scene is, "" for a scene of nodes (or anything
    else). Only an object entry of the scene's own `apps` can be one."""
    if not isinstance(scene, dict):
        return ""
    app = scene.get("app")
    if not isinstance(app, str) or not app:
        return ""
    nodes = scene.get("nodes")
    if isinstance(nodes, list) and len(nodes) > 0:
        return ""
    apps = scene.get("apps")
    if not isinstance(apps, dict) or not isinstance(apps.get(app), dict):
        return ""
    return app


def scene_nodes(scene: Any) -> list:
    """A scene's nodes: those of the graph it stands for when it is one app."""
    app = scene_app_key(scene)
    if app:
        return scene_app_nodes(app)
    nodes = scene.get("nodes") if isinstance(scene, dict) else None
    return nodes if isinstance(nodes, list) else []


def scene_edges(scene: Any) -> list:
    if scene_app_key(scene):
        return scene_app_edges()
    edges = scene.get("edges") if isinstance(scene, dict) else None
    return edges if isinstance(edges, list) else []


def expand(scene: Any) -> Any:
    """`scene` as its graph when it is one app (a new dict, `app` dropped);
    anything else as it is."""
    app = scene_app_key(scene)
    if not app:
        return scene
    result = {key: value for key, value in scene.items() if key != "app"}
    result["nodes"] = scene_app_nodes(app)
    result["edges"] = scene_app_edges()
    return result


def expand_scenes(scenes: Any) -> Any:
    if not isinstance(scenes, list):
        return scenes
    return [expand(scene) for scene in scenes]


def _no_keys(value: Any) -> bool:
    return value is None or (isinstance(value, dict) and len(value) == 0)


def _data(node: Any) -> dict | None:
    if not isinstance(node, dict):
        return None
    data = node.get("data")
    return data if isinstance(data, dict) else None


def _zero(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value == 0
    return value == "0"


def collapsed_app(scene: Any) -> str:
    """The app a graph is written as (docs/scene-apps.md, "Which graphs are
    written as one app"), "" for a graph that stays a graph."""
    if not isinstance(scene, dict) or scene_app_key(scene):
        return ""
    nodes = scene.get("nodes")
    edges = scene.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list) or len(nodes) != 3 or len(edges) != 2:
        return ""
    apps = scene.get("apps") if isinstance(scene.get("apps"), dict) else {}
    event = app = image = None
    for node in nodes:
        data = _data(node)
        if data is None:
            return ""
        kind = node.get("type")
        keyword = data.get("keyword")
        if kind == "event":
            if event is not None or keyword != "render" or set(data) - {"keyword", "config"}:
                return ""
            if not _no_keys(data.get("config")):
                return ""
            event = node
        elif kind == "app" and keyword == "render/image":
            if image is not None or set(data) - {"keyword", "config"}:
                return ""
            config = data.get("config")
            if not isinstance(config, dict) or config.get("placement") != "stretch":
                return ""
            for key, value in config.items():
                if key == "placement":
                    continue
                if key == "blendMode" and value == "normal":
                    continue
                if key in ("offsetX", "offsetY") and _zero(value):
                    continue
                return ""
            image = node
        elif kind == "app":
            if app is not None or set(data) - {"keyword", "config"}:
                return ""
            if not isinstance(keyword, str) or not isinstance(apps.get(keyword), dict):
                return ""
            if not _no_keys(data.get("config")):
                return ""
            app = node
        else:
            return ""
    if event is None or app is None or image is None:
        return ""
    wanted = {
        (event.get("id"), image.get("id"), "next", "prev"),
        (app.get("id"), image.get("id"), "fieldOutput", "fieldInput/image"),
    }
    found = set()
    for edge in edges:
        if not isinstance(edge, dict):
            return ""
        found.add((edge.get("source"), edge.get("target"), edge.get("sourceHandle"), edge.get("targetHandle")))
    if found != wanted:
        return ""
    return app["data"]["keyword"]


def collapse(scene: Any) -> Any:
    """`scene` written as one app when its graph is that shape (a new dict,
    without nodes and edges); anything else as it is."""
    app = collapsed_app(scene)
    if not app:
        return scene
    result = {key: value for key, value in scene.items() if key not in ("nodes", "edges")}
    result["app"] = app
    return result


def collapse_scenes(scenes: Any) -> Any:
    if not isinstance(scenes, list):
        return scenes
    return [collapse(scene) for scene in scenes]


def runtime_reads_scene_apps(runtime_version: str | None) -> bool:
    """Whether a runtime reads `app`. Unknown counts as yes: a frame that
    never told us its version is a fresh install of the current release."""
    reported = version_tuple(runtime_version)
    if reported is None:
        return True
    floor = version_tuple(FIRST_RUNTIME)
    return floor is None or reported >= floor


def scenes_for_scene_app_runtime(scenes: Any, runtime_version: str | None) -> Any:
    """What a runtime of `runtime_version` receives: an older one the graph
    of every scene that is one app."""
    if runtime_reads_scene_apps(runtime_version):
        return scenes
    return expand_scenes(scenes)


__all__ = [
    "FIRST_RUNTIME",
    "collapse",
    "collapse_scenes",
    "collapsed_app",
    "expand",
    "expand_scenes",
    "runtime_reads_scene_apps",
    "scene_app_edges",
    "scene_app_key",
    "scene_app_nodes",
    "scene_edges",
    "scene_nodes",
    "scenes_for_scene_app_runtime",
]

