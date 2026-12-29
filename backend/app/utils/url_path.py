"""An id somebody handed us, as part of the path of a request we make with a
credential of our own. Pasted in as it is, a "/", a "?" or a ".." in it (which
httpx folds) names another route of the host asked, with that credential."""
from typing import Any
from urllib.parse import quote


def path_segment(value: Any) -> str:
    """`value` as exactly one path segment; ValueError for what is none."""
    text = str(value)
    if text in ("", ".", ".."):
        raise ValueError(f"{text!r} is not an id")
    return quote(text, safe="")


def path_segments(value: Any) -> str:
    """As `path_segment`, for an id that may hold slashes (a scene id like
    "system/index"): each part is quoted, none may be a dot segment."""
    return "/".join(path_segment(part) for part in str(value).split("/"))
