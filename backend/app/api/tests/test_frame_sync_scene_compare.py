"""Scene comparison in frame sync must treat a missing execution mode as interpreted."""
from app.api.frame_sync import _scene_sync_values_equal


def test_stamped_and_unstamped_interpreted_scenes_compare_equal():
    device_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": []}
    backend_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": [], "settings": {"execution": "interpreted"}}
    assert _scene_sync_values_equal(device_copy, backend_copy)
    assert _scene_sync_values_equal(backend_copy, device_copy)


def test_the_execution_stamp_is_never_a_difference():
    # Every scene is interpreted since 2026.12.0: a stamp (or an old one a
    # device still holds) never makes a frame look out of sync.
    device_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": []}
    backend_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": [], "settings": {"execution": "compiled"}}
    assert _scene_sync_values_equal(device_copy, backend_copy)
    assert _scene_sync_values_equal(
        {"settings": {"execution": "compiled", "refreshInterval": 60}},
        {"settings": {"refreshInterval": 60, "execution": "compiled"}},
    )


def test_the_installed_copys_event_map_is_part_of_the_scene_on_the_device():
    # docs/events.md "Event map": the map travels beside the scene, so a frame
    # whose scenes.json predates a remap is out of sync until the next push.
    device_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": []}
    mapped = {**device_copy, "eventMap": [{"event": "button", "match": {"label": "REFRESH"}, "as": {"label": "A"}}]}
    assert not _scene_sync_values_equal(device_copy, mapped)
    assert _scene_sync_values_equal({**device_copy, "eventMap": []}, device_copy)


def test_the_layout_an_install_wears_is_part_of_the_scene_on_the_device():
    # docs/scene-layouts.md: like the button map, beside the scene.
    device_copy = {"id": "s1", "name": "Scene", "nodes": [], "edges": []}
    wearing = {**device_copy, "layout": {"sceneId": "bar", "state": {"height": 40}}}
    assert not _scene_sync_values_equal(device_copy, wearing)
    assert _scene_sync_values_equal({**device_copy, "layout": {}}, device_copy)


def _frame(scenes, version=None):
    from types import SimpleNamespace

    return SimpleNamespace(
        scenes=scenes,
        embedded=None,
        last_successful_deploy={"frameos_version": version} if version else None,
    )


def test_a_graph_the_frame_holds_as_the_app_it_was_sent_is_the_stored_graph():
    """docs/graph-to-app.md "Sent to a frame": a runtime that reads the calls
    holds a graph as the app written from it. That is the stored scene, not a
    change to sync, and a merge must never store the written app over the
    graph."""
    import copy
    import json
    import shutil

    import pytest

    from app.api.frame_sync import _build_scene_sync_section, _scenes_as_stored
    from app.utils.retired_apps import REPO_ROOT, scenes_for_frame

    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    corpus = json.loads((REPO_ROOT / "docs" / "graph-to-app-fixtures.json").read_text())
    graph = corpus["written"][0]["scene"]
    other = corpus["written"][1]["scene"]
    assert graph["id"] != other["id"]
    stored = [graph, other]

    for version in (None, "2026.12.3"):
        frame = _frame(copy.deepcopy(stored), version)
        held = scenes_for_frame(stored, version)
        assert held[0].get("app") and not held[0].get("nodes")
        # Without the reading the frame looks out of sync on every scene.
        unread = _build_scene_sync_section({"scenes": stored}, {"scenes": copy.deepcopy(held)})
        assert unread["has_changes"]
        remote = copy.deepcopy(held)
        _scenes_as_stored(remote, frame)
        assert remote == stored
        assert not _build_scene_sync_section({"scenes": stored}, {"scenes": remote})["has_changes"]

    # A frame updated since it last said its version holds the newer form.
    frame = _frame(copy.deepcopy(stored), "2026.12.2")
    remote = copy.deepcopy(scenes_for_frame(stored, None))
    _scenes_as_stored(remote, frame)
    assert remote == stored

    # A scene changed on the frame is still a change, and stays as the frame has it.
    frame = _frame(copy.deepcopy(stored))
    remote = copy.deepcopy(scenes_for_frame(stored, None))
    remote[0]["name"] = "Renamed on the frame"
    edited = copy.deepcopy(remote[0])
    _scenes_as_stored(remote, frame)
    assert remote[0] == edited and remote[1] == other
    assert _build_scene_sync_section({"scenes": stored}, {"scenes": remote})["has_changes"]

    # A scene the backend does not have, and one with no id, are left alone.
    remote = [{"id": "new", "name": "New", "nodes": [], "edges": []}, {"name": "No id"}]
    kept = copy.deepcopy(remote)
    _scenes_as_stored(remote, _frame(copy.deepcopy(stored)))
    assert remote == kept
