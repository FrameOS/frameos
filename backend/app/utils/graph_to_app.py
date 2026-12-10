"""Graphs sent as apps (docs/graph-to-app.md "Sent to a frame").

A scene of nodes and edges goes to a runtime that reads the calls
(`FIRST_RUNTIME` on) as the one app the converter writes from it. The
converter is `frontend/src/utils/sceneGraphToApp.ts`, one file for the
editor, the cloud, a frame and this backend: it is run here by the node the
backend renders with (`backend/tools/graph_to_app.mjs`), never ported.

The backend keeps a scene as its owner wrote it, a graph: the editor draws
it, and a runtime from before `FIRST_RUNTIME` is sent it. What is converted
is the copy a newer runtime receives (`retired_apps.scenes_for_frame`).
A graph the converter refuses goes as the graph, and so does every graph
where node or the converter's file is missing: the runtime still reads one.
"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import shutil
import subprocess
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from app.utils.versions import version_tuple

logger = logging.getLogger(__name__)

# The first runtime that reads every call a converted scene makes
# (`GRAPH_TO_APP_FIRST_RUNTIME` in the converter's file: a test holds the two
# to each other). An older one is sent the graph.
FIRST_RUNTIME = "2026.12.3"

REPO_ROOT = Path(__file__).resolve().parents[3]
CONVERTER = REPO_ROOT / "frontend" / "src" / "utils" / "sceneGraphToApp.ts"
HARNESS = REPO_ROOT / "backend" / "tools" / "graph_to_app.mjs"

# One conversion is a node process (about a tenth of a second): what it
# answered is kept by the scene's own bytes and the converter's, so a scene
# is converted once however many frames pull it and however often.
CACHE_SCENES = 512
CONVERT_TIMEOUT_SECONDS = 10
# A node that could not answer is not asked again for this long: the callers
# are requests (a board's pull of its scenes), and each would wait for it.
RETRY_AFTER_SECONDS = 300
_retry_at = 0.0
_cache: OrderedDict[tuple[str, str], Any] = OrderedDict()
_lock = threading.Lock()
_warned: set[str] = set()
# node before 22.18 strips types only when asked to; one that no longer knows
# the flag is asked without it. None until the first run says which.
_node_flags: list[str] | None = None


def runtime_reads_graph_apps(runtime_version: str | None) -> bool:
    """Whether a runtime reads the calls a converted scene makes. Unknown
    counts as yes: a frame that never told us its version is a fresh install
    of the current release (as `scene_app.runtime_reads_scene_apps`)."""
    reported = version_tuple(runtime_version)
    if reported is None:
        return True
    floor = version_tuple(FIRST_RUNTIME)
    return floor is None or reported >= floor


def _has_nodes(scene: Any) -> bool:
    """A scene the converter may write. Only so that a list with no graph in
    it costs no process: what is written is the converter's to say."""
    nodes = scene.get("nodes") if isinstance(scene, dict) else None
    return isinstance(nodes, list) and len(nodes) > 0


def _warn_once(reason: str) -> None:
    if reason not in _warned:
        _warned.add(reason)
        logger.warning("Graphs are sent as graphs, not as apps: %s", reason)


def _converter_stamp() -> str | None:
    """The converter as it is on disk, for the cache's key. None when it, the
    harness or node is not there."""
    if shutil.which("node") is None:
        _warn_once("node is not installed")
        return None
    try:
        stat = CONVERTER.stat()
    except OSError:
        _warn_once(f"{CONVERTER} is missing")
        return None
    if not HARNESS.is_file():
        _warn_once(f"{HARNESS} is missing")
        return None
    return f"{stat.st_mtime_ns}:{stat.st_size}"


def _run(scenes: list, op: str = "apps") -> list | None:
    """The harness over `scenes`: an answer each (`op`: "apps", each as its
    app or None; "stamps", what each says it was written from). None for all
    of them when the process could not answer."""
    global _node_flags, _retry_at
    node = shutil.which("node")
    if node is None:
        return None
    if time.monotonic() < _retry_at:
        return None
    try:
        payload = json.dumps({"op": op, "scenes": scenes}, separators=(",", ":")).encode()
    except (TypeError, ValueError):
        # Not JSON: no scene a frame could be sent either. Left as it is.
        return None
    attempts = [_node_flags] if _node_flags is not None else [["--experimental-strip-types"], []]
    reason = "the converter did not run"
    for flags in attempts:
        try:
            done = subprocess.run(
                [node, *flags, "--no-warnings", str(HARNESS), str(CONVERTER)],
                input=payload,
                capture_output=True,
                timeout=CONVERT_TIMEOUT_SECONDS,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            reason = f"node: {error}"
            continue
        if done.returncode != 0:
            lines = done.stderr.decode("utf-8", "replace").strip().splitlines()
            reason = f"node exited {done.returncode}: {lines[-1] if lines else ''}"[:300]
            continue
        try:
            written = json.loads(done.stdout)
        except ValueError:
            reason = "the converter answered no JSON"
            continue
        if isinstance(written, list) and len(written) == len(scenes):
            _node_flags = flags
            return written
        reason = "the converter answered another list"
    _retry_at = time.monotonic() + RETRY_AFTER_SECONDS
    _warn_once(reason)
    return None


def graphs_as_apps(scenes: Any) -> Any:
    """`scenes` with each graph the converter writes replaced by its app (a
    new list, the converted scenes copies of their own; every other scene is
    the one given)."""
    if not isinstance(scenes, list):
        return scenes
    graphs = [index for index, scene in enumerate(scenes) if _has_nodes(scene)]
    if not graphs:
        return scenes
    stamp = _converter_stamp()
    if stamp is None:
        return scenes
    keys = {
        index: hashlib.sha256(
            json.dumps(scenes[index], sort_keys=True, separators=(",", ":"), default=str).encode()
        ).hexdigest()
        for index in graphs
    }
    found: dict[int, Any] = {}
    with _lock:
        for index in graphs:
            entry = (stamp, keys[index])
            if entry in _cache:
                _cache.move_to_end(entry)
                found[index] = _cache[entry]
    missing = [index for index in graphs if index not in found]
    if missing:
        written = _run([scenes[index] for index in missing])
        if written is None:
            return scenes
        with _lock:
            for index, scene in zip(missing, written):
                found[index] = scene if isinstance(scene, dict) else None
                _cache[(stamp, keys[index])] = found[index]
            while len(_cache) > CACHE_SCENES:
                _cache.popitem(last=False)
    result = list(scenes)
    for index in graphs:
        if found[index] is not None:
            # A copy: what a frame is sent is changed after this (the apps'
            # test files are taken out in place).
            result[index] = copy.deepcopy(found[index])
    return result


def written_stamps(scenes: list) -> list:
    """What each scene says of the graph it was written from (the
    converter's `writtenFrom`): `{"from": sum, "untouched": bool}`, or None
    for a scene the converter did not write, and for every scene where node
    cannot answer. `from` is the sum of the scene the app was written from;
    `untouched`, that its files are the ones written."""
    asked = [index for index, scene in enumerate(scenes) if isinstance(scene, dict) and not _has_nodes(scene)]
    result: list = [None] * len(scenes)
    if not asked or _converter_stamp() is None:
        return result
    answered = _run([scenes[index] for index in asked], "stamps")
    if answered is None:
        return result
    for index, stamp in zip(asked, answered):
        if isinstance(stamp, dict) and isinstance(stamp.get("from"), str):
            result[index] = {"from": stamp["from"], "untouched": stamp.get("untouched") is True}
    return result


def written_from(scene: Any) -> str | None:
    """The `from` a scene this backend's converter wrote carries (read off
    its config.json: no process), None for any other scene."""
    try:
        config = json.loads(scene["apps"][scene["app"]]["sources"]["config.json"])
        stamp = config["written"]["from"]
    except (KeyError, TypeError, ValueError):
        return None
    return stamp if isinstance(stamp, str) else None


def scenes_for_graph_app_runtime(scenes: Any, runtime_version: str | None) -> Any:
    """What a runtime of `runtime_version` receives of the graphs: one that
    reads the calls, each as its app; an older one, the scenes as they are."""
    if not runtime_reads_graph_apps(runtime_version):
        return scenes
    return graphs_as_apps(scenes)


__all__ = [
    "FIRST_RUNTIME",
    "graphs_as_apps",
    "runtime_reads_graph_apps",
    "scenes_for_graph_app_runtime",
    "written_from",
    "written_stamps",
]
