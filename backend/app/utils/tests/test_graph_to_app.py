"""Graphs sent as apps (app/utils/graph_to_app.py, docs/graph-to-app.md "Sent
to a frame"): the shared converter run by node, what each runtime receives,
and what the backend does where node cannot answer."""
import copy
import json
import re
import shutil
import subprocess

import pytest

from app.utils import graph_to_app
from app.utils.graph_to_app import (
    CONVERTER,
    FIRST_RUNTIME,
    graphs_as_apps,
    runtime_reads_graph_apps,
    scenes_for_graph_app_runtime,
    written_from,
    written_stamps,
)
from app.utils.retired_apps import REPO_ROOT, scenes_for_frame, scenes_for_runtime

FIXTURES = json.loads((REPO_ROOT / "docs" / "graph-to-app-fixtures.json").read_text())
WRITTEN = [case["scene"] for case in FIXTURES["written"]]
REFUSED = [case["scene"] for case in FIXTURES["refused"]]
GRAPH = WRITTEN[0]
ONE_APP = {
    "id": "one",
    "name": "One app",
    "app": "clock",
    "apps": {"clock": {"sources": {"app.tsx": "export function get() { return null }", "config.json": "{}"}}},
}

needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")


@pytest.fixture(autouse=True)
def fresh():
    """No answer kept from another test, and the flags asked again."""
    graph_to_app._cache.clear()
    graph_to_app._warned.clear()
    graph_to_app._node_flags = None
    graph_to_app._retry_at = 0.0
    yield
    graph_to_app._cache.clear()
    graph_to_app._retry_at = 0.0


def is_app(scene) -> bool:
    return (
        isinstance(scene, dict)
        and not scene.get("nodes")
        and isinstance(scene.get("app"), str)
        and isinstance(scene.get("apps", {}).get(scene["app"], {}).get("sources"), dict)
    )


def test_the_first_runtime_is_the_converters():
    found = re.search(r"export const GRAPH_TO_APP_FIRST_RUNTIME = '([^']+)'", CONVERTER.read_text())
    assert found and found.group(1) == FIRST_RUNTIME


def test_which_runtimes_read_a_written_app():
    assert not runtime_reads_graph_apps("2026.12.2")
    assert not runtime_reads_graph_apps("v2026.11.17")
    assert runtime_reads_graph_apps("2026.12.3")
    assert runtime_reads_graph_apps("2026.12.3+0cd686f")
    assert runtime_reads_graph_apps("2027.1.0")
    # A frame that never said: a fresh install of the current release.
    assert runtime_reads_graph_apps(None)
    assert runtime_reads_graph_apps("")


@needs_node
def test_every_graph_of_the_corpus_is_written_and_every_refused_one_stays():
    given = copy.deepcopy(WRITTEN + REFUSED)
    sent = graphs_as_apps(given)
    assert given == WRITTEN + REFUSED  # nothing given is changed
    assert len(sent) == len(given)
    for scene, original in zip(sent[: len(WRITTEN)], WRITTEN):
        assert is_app(scene), original.get("name")
        # The scene's own keys stay: its id, name, settings and fields.
        for key in ("id", "name", "settings", "fields"):
            assert scene.get(key) == original.get(key)
        if scene["app"] == "scene":
            config = json.loads(scene["apps"]["scene"]["sources"]["config.json"])
            assert isinstance(config.get("permissions"), list)
        else:
            # A graph that is exactly the three nodes a scene that is one app
            # stands for is that scene, its app as it was.
            assert scene["apps"] == {scene["app"]: original["apps"][scene["app"]]}
    for scene, original in zip(sent[len(WRITTEN) :], REFUSED):
        assert scene is given[len(WRITTEN) + REFUSED.index(original)]


@needs_node
def test_a_graph_that_is_one_app_is_sent_as_that_app():
    """The converter's one look at a graph's shape (docs/graph-to-app.md "A
    graph that is one app"): the three nodes `scene_nodes` gives a scene that
    is one app are that scene again, and anything else is a graph."""
    from app.utils.scene_app import scene_edges, scene_nodes

    graph = {**copy.deepcopy(ONE_APP), "nodes": scene_nodes(ONE_APP), "edges": scene_edges(ONE_APP)}
    del graph["app"]
    [sent] = graphs_as_apps([graph])
    assert sent == ONE_APP
    named = copy.deepcopy(graph)
    named["nodes"][1]["data"]["name"] = "Clock"
    contained = copy.deepcopy(graph)
    contained["nodes"][2]["data"]["config"]["placement"] = "contain"
    for other in (named, contained):
        [sent] = graphs_as_apps([other])
        assert sent["app"] == "scene"


@needs_node
def test_what_each_runtime_is_sent():
    stored = [copy.deepcopy(GRAPH), copy.deepcopy(ONE_APP), copy.deepcopy(REFUSED[0])]
    before = copy.deepcopy(stored)
    # A runtime from before the calls: every graph as it is.
    old = scenes_for_frame(stored, "2026.12.2")
    assert old[0] == GRAPH and old[2] == REFUSED[0]
    # One that reads them, and one that never said: the graph as its app, a
    # scene that is one app as it is, a refused graph as the graph.
    for version in ("2026.12.3", "v2026.12.4", None):
        new = scenes_for_frame(stored, version)
        assert is_app(new[0]) and new[0]["id"] == GRAPH["id"]
        assert new[1] == ONE_APP
        assert new[2] == REFUSED[0]
    # What is stored is never touched, and the apps a runtime has are decided
    # before the graph is written: scenes_for_runtime alone converts nothing.
    assert stored == before
    assert scenes_for_runtime(stored, None)[0] == GRAPH
    assert scenes_for_graph_app_runtime(stored, "2026.12.2") is stored


@needs_node
def test_a_scene_is_converted_once(monkeypatch):
    first = graphs_as_apps([copy.deepcopy(GRAPH)])
    assert is_app(first[0])

    def no_process(*args, **kwargs):
        raise AssertionError("a scene already converted asked node again")

    monkeypatch.setattr(subprocess, "run", no_process)
    second = graphs_as_apps([copy.deepcopy(GRAPH)])
    assert second == first and second[0] is not first[0]
    # What a caller does to its copy is not in the next answer.
    second[0]["apps"].clear()
    assert graphs_as_apps([copy.deepcopy(GRAPH)]) == first
    # Another scene is another question.
    with pytest.raises(AssertionError):
        graphs_as_apps([{**copy.deepcopy(GRAPH), "name": "Another"}])


def test_no_graph_asks_nothing(monkeypatch):
    def no_process(*args, **kwargs):
        raise AssertionError("a list with no graph in it started node")

    monkeypatch.setattr(subprocess, "run", no_process)
    scenes = [copy.deepcopy(ONE_APP), {"id": "empty", "nodes": [], "edges": []}, "not a scene", None]
    assert graphs_as_apps(scenes) is scenes
    assert graphs_as_apps("not a list") == "not a list"


def test_without_node_a_graph_goes_as_the_graph(monkeypatch, caplog):
    monkeypatch.setattr(shutil, "which", lambda name: None)
    scenes = [copy.deepcopy(GRAPH)]
    with caplog.at_level("WARNING"):
        assert graphs_as_apps(scenes) is scenes
        assert scenes_for_frame(scenes, None)[0] == GRAPH
    # Said once, not at every pull.
    assert sum("node is not installed" in record.message for record in caplog.records) == 1


@needs_node
def test_a_converter_that_cannot_answer_leaves_the_graphs(monkeypatch, tmp_path, caplog):
    broken = tmp_path / "graph_to_app.mjs"
    broken.write_text("process.stdout.write('not json')\n")
    monkeypatch.setattr(graph_to_app, "HARNESS", broken)
    scenes = [copy.deepcopy(GRAPH)]
    with caplog.at_level("WARNING"):
        assert graphs_as_apps(scenes) is scenes
    assert any("answered no JSON" in record.message for record in caplog.records)
    # It is not asked again at once: the next request does not wait for it.
    monkeypatch.undo()
    started = []
    real_run = subprocess.run
    monkeypatch.setattr(subprocess, "run", lambda *args, **kwargs: started.append(args) or real_run(*args, **kwargs))
    assert graphs_as_apps(scenes) is scenes
    assert started == []
    # Nothing was kept of the failure: asked again, the real one answers the
    # same scene.
    graph_to_app._retry_at = 0.0
    assert is_app(graphs_as_apps(scenes)[0])
    assert len(started) == 1


@needs_node
def test_a_written_app_says_what_it_was_written_from():
    """The converter's `written` (docs/graph-to-app.md "Sent to a frame"):
    which scene an app was written from, and whether its files are still the
    ones written."""
    written = graphs_as_apps(copy.deepcopy(WRITTEN[:3]))
    other = copy.deepcopy(written[0])
    other_sources = other["apps"]["scene"]["sources"]
    other_sources[next(name for name in other_sources if name.startswith("app."))] += "\n// touched\n"
    stamps = written_stamps([*written, other, copy.deepcopy(GRAPH), ONE_APP])
    assert all(stamp and stamp["untouched"] for stamp in stamps[:3])
    # Read off the config.json without a process, the same sum.
    assert [stamp["from"] for stamp in stamps[:3]] == [written_from(scene) for scene in written]
    assert len({stamp["from"] for stamp in stamps[:3]}) == 3
    assert stamps[3] == {"from": stamps[0]["from"], "untouched": False}
    # A graph, and an app the converter did not write, say nothing.
    assert stamps[4] is None and stamps[5] is None
    assert written_from(GRAPH) is None and written_from(ONE_APP) is None


@needs_node
def test_the_test_files_go_before_a_graph_is_written():
    """What is sent has no test files, and the written app's files are the
    ones it says: taken out after, the app would read as touched."""
    scene = copy.deepcopy(next(case["scene"] for case in FIXTURES["written"] if case["scene"].get("apps")))
    key = next(iter(scene["apps"]))
    scene["apps"][key]["sources"]["app.test.ts"] = "describe('nothing', () => {})\n"
    [sent] = scenes_for_frame([scene], None)
    assert is_app(sent)
    assert not any(name.endswith(".test.ts") for name in sent["apps"][sent["app"]]["sources"])
    assert written_stamps([sent])[0]["untouched"] is True


def test_without_node_nothing_is_said_of_a_written_app(monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda name: None)
    assert written_stamps([ONE_APP, GRAPH]) == [None, None]
