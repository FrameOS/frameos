"""Whether an installed copy of a store scene holds changes of the owner's.

An update writes the source's new version over the whole copy, so nothing
takes one along by itself unless `origin.edited` is false, which an install or
an update writes. The workspace marks its own edits (frontend
utils/sceneEdits.ts, the same rule); this is for a scene changed without it. A
copy with no word either way is from before this was kept, and may be edited.
"""

from typing import Any


def scene_may_be_edited(scene: dict[str, Any]) -> bool:
    origin = scene.get("origin")
    return not isinstance(origin, dict) or origin.get("edited") is not False


def mark_scene_edited(scene: dict[str, Any]) -> dict[str, Any]:
    """The scene marked as changed since its install; one of the owner's own
    (no origin) as it is."""
    origin = scene.get("origin")
    if not isinstance(origin, dict) or not origin:
        return scene
    return {**scene, "origin": {**origin, "edited": True}}
