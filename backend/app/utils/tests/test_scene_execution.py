from datetime import datetime, timezone

from app.utils.scene_execution import (
    NEEDS_CONVERSION_REASON,
    nim_scene_message,
    nim_scenes,
    normalize_scene_execution,
    normalize_scenes_execution,
    retire_compiled_scene,
    retire_compiled_scenes,
    scene_carries_nim,
    sources_carry_nim,
)

NIM_APP = {"sources": {"app.nim": "proc run*() = discard", "config.json": "{}"}}
JS_APP = {"sources": {"app.nim": "proc run*() = discard", "app.ts": "export function run() {}"}}
NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)


def test_nim_only_app_sources_carry_nim():
    assert sources_carry_nim(NIM_APP["sources"])
    assert not sources_carry_nim(JS_APP["sources"])
    assert not sources_carry_nim({"app.ts": "export function get() {}"})
    assert not sources_carry_nim(None)
    assert scene_carries_nim({"apps": {"custom": NIM_APP}})
    assert not scene_carries_nim({"apps": {"custom": JS_APP}})
    assert scene_carries_nim({"nodes": [{"type": "app", "data": {"keyword": "x", "sources": NIM_APP["sources"]}}]})
    assert scene_carries_nim({"apps": {"custom": NIM_APP}, "nodes": [{"type": "app", "data": {"keyword": "custom"}}]})


def test_code_and_source_nodes():
    assert scene_carries_nim({"nodes": [{"type": "code", "data": {"code": "1 + 1"}}]})
    assert not scene_carries_nim({"nodes": [{"type": "code", "data": {"code": "1 + 1", "codeJS": "1 + 1"}}]})
    assert not scene_carries_nim({"nodes": [{"type": "code", "data": {"codeJS": "1 + 1"}}]})
    assert not scene_carries_nim({"nodes": [{"type": "code", "data": {"code": "   "}}]})
    assert scene_carries_nim({"nodes": [{"type": "source", "data": {}}]})
    assert not scene_carries_nim({"nodes": [{"type": "event", "data": {"keyword": "render"}}]})
    assert not scene_carries_nim("not a scene")


def test_nim_scenes_lists_id_and_name_in_order():
    scenes = [
        {"id": "a", "name": "Plain", "nodes": []},
        {"id": "b", "name": "Heat timer", "apps": {"custom": NIM_APP}},
        {"id": "c", "nodes": [{"type": "source", "data": {}}]},
        "junk",
    ]
    assert nim_scenes(scenes) == [{"id": "b", "name": "Heat timer"}, {"id": "c", "name": "c"}]
    assert nim_scenes(None) == []
    message = nim_scene_message("Heat timer")
    assert '"Heat timer"' in message
    assert "2026.12.0" in message
    assert "https://scenes.frameos.net/nim-converter" in message


def test_normalize_stamps_every_scene_interpreted():
    plain = {"id": "a", "nodes": []}
    compiled = {"id": "b", "apps": {"custom": NIM_APP}, "settings": {"execution": "compiled", "refreshInterval": 60}}
    stamped = {"id": "c", "settings": {"execution": "interpreted"}}
    assert normalize_scenes_execution([plain, compiled, stamped]) is True
    assert plain["settings"] == {"execution": "interpreted"}
    assert compiled["settings"] == {"execution": "interpreted", "refreshInterval": 60}
    assert normalize_scene_execution(stamped) is False
    assert normalize_scenes_execution(None) is False


def test_retire_flags_the_nim_of_a_compiled_scene_and_keeps_it():
    scene = {
        "id": "s",
        "settings": {"execution": "compiled"},
        "apps": {"custom": NIM_APP},
        "nodes": [
            {"id": "app", "type": "app", "data": {"keyword": "custom"}},
            {"id": "code", "type": "code", "data": {"code": "state{\"a\"}"}},
            {"id": "js", "type": "code", "data": {"code": "1", "codeJS": "1"}},
            {"id": "src", "type": "source"},
            {"id": "text", "type": "app", "data": {"keyword": "render/text"}},
        ],
    }
    assert retire_compiled_scene(scene, now=NOW) is True
    assert scene["settings"]["execution"] == "interpreted"
    flagged = {node["id"] for node in scene["nodes"] if "needsConversion" in (node.get("data") or {})}
    assert flagged == {"app", "code", "src"}
    assert scene["nodes"][1]["data"]["needsConversion"] == {"reason": NEEDS_CONVERSION_REASON, "at": NOW.isoformat()}
    # The Nim stays for the converter.
    assert scene["nodes"][1]["data"]["code"] == "state{\"a\"}"
    assert scene["apps"]["custom"]["sources"]["app.nim"]
    # A second pass changes nothing.
    assert retire_compiled_scene(scene, now=NOW) is False


def test_retire_keeps_an_existing_needs_conversion():
    reason = {"reason": "mid-chain", "source": "legacy/resize"}
    scene = {"settings": {"execution": "compiled"}, "nodes": [{"type": "code", "data": {"code": "x", "needsConversion": reason}}]}
    retire_compiled_scene(scene, now=NOW)
    assert scene["nodes"][0]["data"]["needsConversion"] is reason


def test_retire_strips_the_nim_a_conversion_replaced():
    scene = {
        "settings": {"execution": "interpreted", "convertedFrom": {"execution": "compiled"}},
        "apps": {"custom": {"sources": {"app.nim": "x", "config.nim": "y", "app.ts": "export function run() {}", "config.json": "{}"}}},
        "nodes": [
            {"type": "code", "data": {"code": "1 + 1", "codeJS": "1 + 1"}},
            {"type": "code", "data": {"code": "left alone"}},
            {"type": "app", "data": {"keyword": "x", "sources": {"app.nim": "x", "app.js": "export function get() {}"}}},
        ],
    }
    assert retire_compiled_scene(scene, now=NOW) is True
    assert scene["apps"]["custom"]["sources"] == {"app.ts": "export function run() {}", "config.json": "{}"}
    assert scene["nodes"][0]["data"] == {"codeJS": "1 + 1"}
    # Nim nothing replaced stays, so the scene still says what is missing.
    assert scene["nodes"][1]["data"] == {"code": "left alone"}
    assert scene["nodes"][2]["data"]["sources"] == {"app.js": "export function get() {}"}


def test_retire_leaves_an_unconverted_interpreted_scene_alone():
    scene = {"settings": {"execution": "interpreted"}, "apps": {"custom": JS_APP}, "nodes": []}
    assert retire_compiled_scene(scene, now=NOW) is False
    # app.nim beside app.ts is only stripped once the converter says so.
    assert "app.nim" in scene["apps"]["custom"]["sources"]


def test_retire_scenes_over_a_list():
    scenes = [{"id": "a"}, {"id": "b", "settings": {"execution": "interpreted"}}]
    assert retire_compiled_scenes(scenes, now=NOW) is True
    assert retire_compiled_scenes(scenes, now=NOW) is False
    assert retire_compiled_scenes(None) is False
