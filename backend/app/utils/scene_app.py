"""A scene that is one app (docs/scene-apps.md).

`"app": "<key>"` naming an object entry of the scene's own `apps`, and no
nodes. The runtime runs it as that app; what it stands for, for a reader that
asks about nodes and for a runtime too old to read `app`, is the graph
`render` -> `image` (render/image, stretched) <- `app`.
`docs/scene-app-fixtures.json` pins that graph, which scenes are one app and
what each runtime is sent; the runtime's reader
(frameos/src/frameos/scene_app.nim) and the SPA's and the cloud's
`frontend/src/utils/sceneApp.ts` replay it too.

The backend holds such a scene as it is written. Readers of a scene's nodes
ask `scene_nodes` / `scene_edges`, never `scene["nodes"]`: a scene that is
one app has none. The one place a graph is made from it is
`scenes_for_scene_app_runtime`, for a runtime from before `FIRST_RUNTIME`.
"""

from __future__ import annotations

from typing import Any

from app.utils.versions import version_tuple

# The first runtime that reads `app` (#1268). An older one is sent the graph.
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
    of every scene that is one app; one that reads `app`, the scenes as they
    are."""
    if runtime_reads_scene_apps(runtime_version):
        return scenes
    return expand_scenes(scenes)


__all__ = [
    "FIRST_RUNTIME",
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
