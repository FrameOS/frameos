"""Write a scenes.json the way the repo writes them: `json.dumps(indent=2)`,
non-ASCII kept as the file kept it (most files as UTF-8, a few escaped).

Of 165 files, 147 were exactly that on 2026-12-04; 18 were prettier's, whose
one-line objects cannot be rebuilt from the parsed JSON (prettier keeps an
object open when its input breaks after `{`, and closes one written on a
line), so a converter that rewrites one of those writes it the common way.
"""

import json


def dumped(scenes, like: str, path: str = "scenes.json") -> str:
    """`scenes` written as the repo writes them, in `like`'s escaping."""
    old = json.loads(like)
    end = "\n" if like.endswith("\n") else ""
    for ensure_ascii in (False, True):
        if json.dumps(old, indent=2, ensure_ascii=ensure_ascii).rstrip("\n") == like.rstrip("\n"):
            return json.dumps(scenes, indent=2, ensure_ascii=ensure_ascii) + end
    return json.dumps(scenes, indent=2, ensure_ascii=False) + end
