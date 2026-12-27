"""Whether an installed copy of a store scene holds changes of the owner's.

An update writes the source's new version over the whole copy, so nothing
takes one along by itself for a scene whose `origin.edited` is true. The
workspace marks its own edits (frontend utils/sceneEdits.ts, the same rule);
this is for a scene changed without it. An install or an update writes false,
and a copy with no word, from before this was kept, is updated like one.
"""

from typing import Any


def scene_edited(scene: dict[str, Any]) -> bool:
    origin = scene.get("origin")
    return isinstance(origin, dict) and origin.get("edited") is True


def mark_scene_edited(scene: dict[str, Any]) -> dict[str, Any]:
    """The scene marked as changed since its install; one of the owner's own
    (no origin) as it is."""
    origin = scene.get("origin")
    if not isinstance(origin, dict) or not origin:
        return scene
    return {**scene, "origin": {**origin, "edited": True}}
