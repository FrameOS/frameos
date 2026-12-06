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

FIRST_RUNTIME = "2026.12.3"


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
    _apps_raw = scene.get("apps")
    apps: dict = _apps_raw if isinstance(_apps_raw, dict) else {}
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


def _config_field_names(sources: Any) -> list[str]:
    """The names of the fields an app's config.json declares, in order, each
    once (the first declaration wins); none when it is no config."""
    from app.utils.app_config import parse_app_config

    if not isinstance(sources, dict):
        return []
    config = parse_app_config(sources.get("config.json"))
    fields = config.get("fields") if isinstance(config, dict) else None
    names: list[str] = []
    for field in fields if isinstance(fields, list) else []:
        name = field.get("name") if isinstance(field, dict) else None
        if isinstance(name, str) and name and name not in names:
            names.append(name)
    return names


def _coordinate(position: Any, axis: str) -> float:
    value = position.get(axis) if isinstance(position, dict) else None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def lower_scene_fields(scene: Any) -> Any:
    """`scene` with a state node and edge for every field a runtime from
    before 2026.12.3 would not give its JS apps by itself ("Fields declared
    once", docs/scene-apps.md): a field of an app's config.json that the
    app's node neither sets in its config nor has wired, named like one of
    the scene's fields. A new dict when anything is added; the scene as it
    is otherwise. Expects the graph (expand first)."""
    if not isinstance(scene, dict):
        return scene
    nodes = scene.get("nodes")
    if not isinstance(nodes, list):
        return scene
    _edges_raw = scene.get("edges")
    edges: list = _edges_raw if isinstance(_edges_raw, list) else []
    _apps_raw = scene.get("apps")
    apps: dict = _apps_raw if isinstance(_apps_raw, dict) else {}
    scene_fields = {
        field.get("name")
        for field in scene.get("fields") or []
        if isinstance(field, dict) and isinstance(field.get("name"), str)
    } if isinstance(scene.get("fields"), list) else set()
    if not scene_fields:
        return scene
    added_nodes: list[dict] = []
    added_edges: list[dict] = []
    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != "app" or not isinstance(node.get("id"), str):
            continue
        _data_raw = node.get("data")
        data: dict = _data_raw if isinstance(_data_raw, dict) else {}
        keyword = data.get("keyword")
        app = apps.get(keyword) if isinstance(keyword, str) else None
        if not isinstance(app, dict) or not isinstance(app.get("sources"), dict):
            continue
        _config_raw = data.get("config")
        config: dict = _config_raw if isinstance(_config_raw, dict) else {}
        node_id = node["id"]
        wired = {
            edge.get("targetHandle")
            for edge in edges
            if isinstance(edge, dict) and edge.get("target") == node_id
        }
        index = 0
        for name in _config_field_names(app["sources"]):
            if name in config or f"fieldInput/{name}" in wired or name not in scene_fields:
                continue
            state_id = f"{node_id}-field-{name}"
            position = node.get("position")
            added_nodes.append(
                {
                    "id": state_id,
                    "type": "state",
                    "position": {
                        "x": _coordinate(position, "x") - 250,
                        "y": _coordinate(position, "y") + 80 * index,
                    },
                    "data": {"keyword": name},
                }
            )
            added_edges.append(
                {
                    "id": f"{state_id}-edge",
                    "type": "codeNodeEdge",
                    "source": state_id,
                    "sourceHandle": "fieldOutput",
                    "target": node_id,
                    "targetHandle": f"fieldInput/{name}",
                }
            )
            index += 1
    if not added_nodes:
        return scene
    return {**scene, "nodes": [*nodes, *added_nodes], "edges": [*edges, *added_edges]}


def scenes_for_scene_app_runtime(scenes: Any, runtime_version: str | None) -> Any:
    """What a runtime of `runtime_version` receives: an older one the graph
    of every scene that is one app, with the scene's fields wired into the
    app fields it would not give them by itself (`lower_scene_fields`)."""
    if runtime_reads_scene_apps(runtime_version):
        return scenes
    expanded = expand_scenes(scenes)
    if not isinstance(expanded, list):
        return expanded
    return [lower_scene_fields(scene) for scene in expanded]


__all__ = [
    "FIRST_RUNTIME",
    "collapse",
    "collapse_scenes",
    "collapsed_app",
    "expand",
    "expand_scenes",
    "lower_scene_fields",
    "runtime_reads_scene_apps",
    "scene_app_edges",
    "scene_app_key",
    "scene_app_nodes",
    "scene_edges",
    "scene_nodes",
    "scenes_for_scene_app_runtime",
]

